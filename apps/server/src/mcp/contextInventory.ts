import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { catalogMaxAgeMs } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { Catalog } from "./StdioMcp.ts";

export interface CachedMcpCatalogStats {
  readonly toolCount: number;
  readonly schemaBytes: number;
}

const MAX_CATALOG_FILE_BYTES = 4 * 1024 * 1024;
const FUTURE_CLOCK_SKEW_MS = 60_000;
const INITIAL_TOOLS_LIST_KEY = JSON.stringify(["tools/list", null]);

const SavedCatalogEntry = Schema.Struct({
  time: Schema.Number,
  revision: Schema.optionalKey(Schema.String),
  serverName: Schema.optionalKey(Schema.String),
  transportSummary: Schema.optionalKey(Schema.String),
  catalog: Catalog,
});

const decodeSavedCatalogEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(SavedCatalogEntry),
);

interface ParsedCatalogRecord {
  readonly key: string;
  readonly time: number;
  readonly stats: CachedMcpCatalogStats;
}

const fileParseCache = new Map<
  string,
  { readonly mtimeMs: number; readonly size: number; readonly record: ParsedCatalogRecord | null }
>();

export function cachedCatalogStatsKey(serverName: string, transportSummary: string): string {
  return `${serverName}\0${transportSummary}`;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function estimateSkillMetadataBytes(skill: {
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly shortDescription?: string | undefined;
}): number {
  const parts = [skill.name];
  if (skill.displayName !== undefined && skill.displayName !== skill.name) {
    parts.push(skill.displayName);
  }
  const description = skill.description ?? skill.shortDescription;
  if (description !== undefined && description.length > 0) {
    parts.push(description);
  }
  return utf8ByteLength(parts.join("\n"));
}

function extractCatalogRecord(entry: typeof SavedCatalogEntry.Type): ParsedCatalogRecord | null {
  const serverName = entry.serverName ?? "";
  const transportSummary = entry.transportSummary ?? "";
  if (serverName.length === 0 || transportSummary.length === 0) return null;

  const initialPage = entry.catalog.pages[INITIAL_TOOLS_LIST_KEY];
  const result =
    Predicate.isReadonlyObject(initialPage) && Predicate.isReadonlyObject(initialPage.result)
      ? initialPage.result
      : null;
  if (result === null || result.nextCursor) return null;
  if (!Array.isArray(result.tools) || result.tools.length === 0) return null;

  return {
    key: cachedCatalogStatsKey(serverName, transportSummary),
    time: entry.time,
    stats: {
      toolCount: result.tools.length,
      schemaBytes: utf8ByteLength(JSON.stringify(result.tools)),
    },
  };
}

function readBoundedFile(fs: FileSystem.FileSystem, filePath: string, maxBytes: number) {
  return Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(filePath, { flag: "r" });
      const fileStat = yield* file.stat;
      if (fileStat.type !== "File") return undefined;
      const reportedSize = Number(fileStat.size);
      if (!Number.isFinite(reportedSize) || reportedSize <= 0 || reportedSize > maxBytes) {
        return undefined;
      }

      const chunks: Uint8Array[] = [];
      let total = 0;
      const buf = new Uint8Array(Math.min(64 * 1024, maxBytes + 1));
      while (true) {
        const bytesRead = Number(yield* file.read(buf));
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total > maxBytes) return undefined;
        chunks.push(buf.slice(0, bytesRead));
      }

      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }

      return {
        content: new TextDecoder("utf-8").decode(combined),
        size: total,
        mtimeMs: Option.match(fileStat.mtime, {
          onNone: () => 0,
          onSome: (date) => date.getTime(),
        }),
      };
    }),
  ).pipe(Effect.orElseSucceed(() => undefined));
}

/**
 * Reads already-cached MCP stdio catalogs from disk without spawning any server or
 * reading secret-materialized configs. Matches strictly by exact configured server name +
 * transport summary and enforces the runtime catalog TTL and read size bound.
 */
export const readCachedMcpCatalogStats = Effect.fn("ContextInventory.readCachedMcpCatalogStats")(
  function* (catalogDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const now = yield* Clock.currentTimeMillis;

    const entries = yield* fs
      .readDirectory(catalogDirectory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

    const entrySet = new Set(entries);
    const candidateFiles: string[] = [];
    for (const entry of entries) {
      if (
        entry.startsWith(".") ||
        entry.startsWith("settings-") ||
        entry.includes(".") ||
        entrySet.has(`${entry}.stale`)
      ) {
        continue;
      }
      candidateFiles.push(path.join(catalogDirectory, entry));
    }

    const activeFileSet = new Set(candidateFiles);
    const dirPrefix = catalogDirectory.endsWith(path.sep)
      ? catalogDirectory
      : `${catalogDirectory}${path.sep}`;
    for (const cachedPath of fileParseCache.keys()) {
      if (cachedPath.startsWith(dirPrefix) && !activeFileSet.has(cachedPath)) {
        fileParseCache.delete(cachedPath);
      }
    }

    const records = yield* Effect.forEach(
      candidateFiles,
      (filePath) =>
        Effect.gen(function* () {
          const info = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => undefined));
          if (info === undefined || info.type !== "File") return null;
          const size = Number(info.size);
          if (!Number.isFinite(size) || size <= 0 || size > MAX_CATALOG_FILE_BYTES) return null;
          const mtimeMs = Option.match(info.mtime, {
            onNone: () => 0,
            onSome: (date) => date.getTime(),
          });

          const cached = fileParseCache.get(filePath);
          if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) {
            return cached.record;
          }

          const read = yield* readBoundedFile(fs, filePath, MAX_CATALOG_FILE_BYTES);
          if (read === undefined) return null;
          const decoded = Option.getOrUndefined(decodeSavedCatalogEntry(read.content));
          const record = decoded === undefined ? null : extractCatalogRecord(decoded);
          fileParseCache.set(filePath, {
            mtimeMs: read.mtimeMs,
            size: read.size,
            record,
          });
          return record;
        }),
      { concurrency: 8 },
    );

    const newestByKey = new Map<string, ParsedCatalogRecord>();
    for (const record of records) {
      if (record === null) continue;
      if (now - record.time >= catalogMaxAgeMs || record.time > now + FUTURE_CLOCK_SKEW_MS) {
        continue;
      }
      const existing = newestByKey.get(record.key);
      if (existing === undefined || record.time >= existing.time) {
        newestByKey.set(record.key, record);
      }
    }

    const result = new Map<string, CachedMcpCatalogStats>();
    for (const [key, record] of newestByKey.entries()) {
      result.set(key, record.stats);
    }
    return result as ReadonlyMap<string, CachedMcpCatalogStats>;
  },
);
