import { artifactContentType } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { extractArtifactText } from "../provider/DocumentText.ts";
import { MAX_ARTIFACT_INPUT, type ArtifactText } from "../provider/artifactText.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type { makeArtifactFiles } from "./ArtifactFiles.ts";
import { words } from "./ArtifactSearch.ts";
import { sanitizerVersion } from "./CommandSanitizer.ts";

type Files = Effect.Success<ReturnType<typeof makeArtifactFiles>>;

interface Document {
  rowId: number;
  name: string | null;
  mime: string | null;
  kind: string;
  digest: string | null;
  attachmentId: string | null;
  size: number;
  state: string | null;
  metadata: string;
  detached: number;
}

export function documentExtension(row: Pick<Document, "name" | "mime" | "kind">) {
  if (row.kind === "plan" || row.kind === "message") return ".md";
  if (!row.name || !row.mime || artifactContentType(row.name) !== row.mime) return "";
  return row.name.slice(row.name.lastIndexOf(".")).toLowerCase();
}

// Strip credentials before both indexing and excerpting. Match whole lines
// without backtracking across unbounded runs in uploaded documents.
function readableBody(text: string) {
  return text
    .normalize("NFKC")
    .replace(
      /-----BEGIN [^\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n-]*PRIVATE KEY-----|$)/gu,
      " ",
    )
    .replace(
      /(?:\b(?:authorization|bearer|password|passwd|api[-_ ]?key|credentials?)\b|(?:token|secret|key|pass)\b["']?\s*[:=]|\b(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA|AIza)[\w-]{8,}|:\/\/[^\s/@]+@)[^\r\n]*/giu,
      " ",
    )
    .replaceAll("[redacted]", " ");
}

export const artifactSnippet = Effect.fn("ArtifactIndex.snippet")(function* (
  bytes: Uint8Array,
  extension: string,
  query: string,
) {
  const wanted = new Set(words(query));
  if (!wanted.size) return;
  const extracted = yield* extractArtifactText(bytes, extension);
  const text = readableBody(extracted.text);
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!wanted.has(match[0].toLowerCase())) continue;
    const start = Math.max(0, match.index - 100);
    return text.slice(start, start + 380).trim();
  }
});

const unavailable: ArtifactText = { status: "unavailable", text: "" };
const extract = Effect.fn("ArtifactIndex.extract")(
  function* (files: Files, row: Document, extension: string) {
    if (row.state === "linked" || !extension) return { status: "metadata", text: "" } as const;
    if (row.state !== "saved" || row.size > MAX_ARTIFACT_INPUT) return unavailable;
    const bytes = row.digest
      ? yield* files.readBytes(row.digest, row.size)
      : row.attachmentId
        ? yield* files.attachment(row.attachmentId)
        : null;
    if (!bytes || bytes.length !== row.size) return unavailable;
    const extracted = yield* extractArtifactText(bytes, extension);
    return {
      status: extracted.status,
      text: readableBody(extracted.text)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " "),
    };
  },
  Effect.orElseSucceed(() => unavailable),
);

export const makeArtifactIndex = Effect.fn("ArtifactIndex.make")(function* (options: {
  sql: SqlClient.SqlClient;
  files: Files;
  settings: ServerSettings.ServerSettingsService["Service"];
  fullText: boolean;
  current: () => number | undefined;
  reservePending: () => Effect.Effect<boolean, SqlError.SqlError>;
  reserve: (bytes: number) => boolean;
  worker: Semaphore.Semaphore;
}) {
  const { sql, files, settings, current } = options;
  const lock = yield* Semaphore.make(1);
  let paused = false;
  const fill = Effect.gen(function* () {
    const before = current();
    if (before === undefined || !options.fullText) return;
    paused = false;
    while (before === current()) {
      const rows = yield* sql<Document>`
        SELECT row_id AS "rowId",digest,attachment_id AS "attachmentId",size_bytes AS size,kind,detached,
          file_name AS name,mime_type AS mime,save_state AS state,coalesce(search_text,'') AS metadata
        FROM artifact_plan_versions WHERE version IS NOT NULL AND index_status='indexing' AND save_state<>'saving'
        ORDER BY row_id LIMIT 128`;
      const commands = yield* sql<{ rowId: number; command: string; request: string }>`
        SELECT row_id AS "rowId",command_words AS command,request_words AS request FROM artifact_commands
        WHERE indexed=0 AND sanitizer_version=${sanitizerVersion} ORDER BY row_id LIMIT 64`;
      if (!rows.length && !commands.length) return;
      if ((yield* files.free) < 65536) {
        paused = true;
        return;
      }
      const cache = new Map<string, ArtifactText>();
      const batch: { row: Document; body: ArtifactText }[] = [];
      let budget = 65536;
      for (const row of rows) {
        if (before !== current()) return;
        const ext = documentExtension(row);
        const key = row.digest && `${row.digest}${ext}:${row.size}:${row.state}`;
        const body = (key && cache.get(key)) || (yield* extract(files, row, ext));
        if (key) cache.set(key, body);
        batch.push({ row, body });
        budget += (row.metadata.length + body.text.length) * 8 + 1024;
        if (budget >= 8 * 1024 * 1024 || ext === ".pdf" || ext.endsWith("x")) break;
      }
      for (const row of commands) budget += (row.command.length + row.request.length) * 8 + 1024;
      // Parsing never holds the capture lock, a settings snapshot or a SQL
      // transaction. Revalidate every input after the asynchronous file read.
      yield* Effect.gen(function* () {
        if (before !== current()) return;
        yield* options.reservePending();
        if (!options.reserve(budget)) {
          paused = true;
          return;
        }
        yield* settings.withSettingsSnapshot((snapshot) =>
          !snapshot.enableArtifactLibrary || before !== current()
            ? Effect.void
            : sql.withTransaction(
                Effect.gen(function* () {
                  let indexed = false;
                  for (const { row, body } of batch) {
                    const updated =
                      yield* sql`UPDATE artifact_plan_versions SET index_status=${body.status}
                WHERE row_id=${row.rowId} AND index_status='indexing' AND version IS NOT NULL
                  AND digest IS ${row.digest} AND attachment_id IS ${row.attachmentId} AND size_bytes=${row.size}
                  AND file_name IS ${row.name} AND mime_type IS ${row.mime} AND kind=${row.kind}
                  AND detached=${row.detached} AND save_state=${row.state} AND coalesce(search_text,'')=${row.metadata}
                RETURNING row_id`;
                    if (!updated.length) continue;
                    yield* sql`INSERT INTO artifact_search(rowid,text) VALUES(${row.rowId},${row.metadata + " " + body.text})`;
                    indexed = true;
                  }
                  for (const row of commands) {
                    const updated = yield* sql`UPDATE artifact_commands SET indexed=1
                WHERE row_id=${row.rowId} AND indexed=0 AND sanitizer_version=${sanitizerVersion}
                  AND command_words=${row.command} AND request_words=${row.request} RETURNING row_id`;
                    if (!updated.length) continue;
                    yield* sql`INSERT INTO artifact_search(rowid,text) VALUES(${-row.rowId},${row.command + " " + row.request})`;
                    indexed = true;
                  }
                  if (indexed)
                    yield* sql`UPDATE artifact_library_state SET generation=generation+1`;
                }),
              ),
        );
      }).pipe(options.worker.withPermits(1));
      if (paused) return;
      yield* Effect.yieldNow;
    }
  }).pipe(lock.withPermits(1));
  return { fill, paused: () => paused };
});
