import { isArtifactWorkspaceFile, PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts";
import type {
  ProviderRemoteMediaFile,
  ProviderRemoteMediaReader,
  ProviderRemoteMediaStat,
} from "@t3tools/provider-core/server/driver";
import { markdownFlowLineLookup } from "@t3tools/shared/markdownChunks";
import { isPosixAbsolutePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import type { HermesSettings } from "../settings.ts";
import {
  asRuntimeDescription,
  decodeMatchingTextReceipt,
  hermesAssistantIdentity,
} from "./adapter.ts";
import { HermesGateway, HermesSessionStore, hermesOrigin } from "./gateway.ts";

const STAT_TIMEOUT_MS = 10_000;
const OPEN_HEADER_TIMEOUT_MS = 15_000;
const MAX_REVISION_LENGTH = 256;
const CONTENT_RANGE_TOTAL_PATTERN = /^bytes\s+(?:\d+-\d+|\*)\/(\d+)$/i;
const CONTENT_LENGTH_PATTERN = /^\d+$/;

export function hermesDeliveryPaths(text: string, profileId: string): string[] {
  if (!text.includes("MEDIA:") || !isPosixAbsolutePath(profileId)) return [];
  const root = `${profileId.replace(/\/$/, "")}/cache/generated/`;
  const lineKind = markdownFlowLineLookup(text);
  const paths = new Set<string>();
  for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
    const marker = line.trim();
    if (!marker.startsWith("MEDIA:")) continue;
    const kind = lineKind(index + 1);
    if (kind !== "paragraph") continue;
    const path = marker.slice("MEDIA:".length).trim();
    if (
      !path.startsWith(root) ||
      path.includes("//") ||
      /[\\\p{Cc}]/u.test(path) ||
      !isArtifactWorkspaceFile(path.slice(root.length))
    ) {
      continue;
    }
    paths.add(path);
  }
  return [...paths];
}

class HermesRemoteMediaError extends Schema.TaggedError<HermesRemoteMediaError>()(
  "HermesRemoteMediaError",
  {
    cause: Schema.Defect(),
  },
) {}

const resolveDownloadUrl = (
  settings: HermesSettings,
  environment: NodeJS.ProcessEnv,
  filePath: string,
): { readonly url: URL; readonly token: string } | null => {
  if (!settings.enabled || !filePath || filePath.includes("\0")) {
    return null;
  }
  const token = environment.HERMES_SESSION_TOKEN;
  if (!token || environment.HERMES_GATEWAY_URL !== settings.endpoint) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(settings.endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    return null;
  }
  if (
    url.protocol === "ws:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    environment.HERMES_ALLOW_CLEARTEXT !== "1"
  ) {
    return null;
  }
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/api/fs/download";
  url.search = "";
  url.searchParams.set("path", filePath);
  return { url, token };
};

const parseNonNegativeInt = (raw: string | null): number | undefined => {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!CONTENT_LENGTH_PATTERN.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

const parseContentRangeTotal = (raw: string | null | undefined): number | undefined => {
  if (!raw) return undefined;
  const match = CONTENT_RANGE_TOTAL_PATTERN.exec(raw.trim());
  if (!match?.[1]) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

const formatRevision = (
  etag: string | undefined,
  lastModified: string | undefined,
  sizeBytes: number | undefined,
): string | undefined => {
  const raw =
    etag ??
    (lastModified !== undefined || sizeBytes !== undefined
      ? `${lastModified ?? ""}:${sizeBytes ?? ""}`
      : undefined);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_REVISION_LENGTH) : undefined;
};

const cancelBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore body cancellation failures when discarding an aborted or error response.
  }
};

const readBoundedBytes = async (
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | undefined> => {
  if (!body || maxBytes <= 0) {
    try {
      await body?.cancel();
    } catch {
      // Ignore cancellation failures when no header bytes are needed.
    }
    return undefined;
  }
  const reader = body.getReader();
  const chunks: Array<Uint8Array> = [];
  let collected = 0;
  try {
    while (collected < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - collected;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      collected += slice.byteLength;
      if (collected >= maxBytes) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors after reading the header prefix.
    }
    reader.releaseLock();
  }
  if (collected === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(collected);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
};

const fetchWithHeaderTimeout = async (
  url: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  outerSignal: AbortSignal,
): Promise<{ readonly response: Response; readonly controller: AbortController }> => {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (outerSignal.aborted) {
    controller.abort();
  } else {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  // oxlint-disable-next-line effecttsgo/global-timers -- Bound upstream header latency without aborting a live body stream.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // oxlint-disable-next-line effecttsgo/global-fetch -- Matches HermesGateway HTTP transport and supports AbortSignal + redirect:error.
    const response = await fetch(url, {
      method: "GET",
      headers,
      signal: controller.signal,
      redirect: "error",
    });
    return { response, controller };
  } finally {
    clearTimeout(timer);
    outerSignal.removeEventListener("abort", onOuterAbort);
  }
};

const statRemoteDownload = async (
  target: { readonly url: URL; readonly token: string },
  filePath: string,
  maxHeaderBytes: number,
  outerSignal: AbortSignal,
): Promise<ProviderRemoteMediaStat | null> => {
  const rangeHeader = maxHeaderBytes > 0 ? `bytes=0-${maxHeaderBytes - 1}` : "bytes=0-0";
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (outerSignal.aborted) {
    controller.abort();
  } else {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  // oxlint-disable-next-line effecttsgo/global-timers -- Bound total stat fetch and header prefix read latency.
  const timer = setTimeout(() => controller.abort(), STAT_TIMEOUT_MS);
  try {
    // oxlint-disable-next-line effecttsgo/global-fetch -- Matches HermesGateway HTTP transport and supports AbortSignal + redirect:error.
    const response = await fetch(target.url, {
      method: "GET",
      headers: {
        "X-Hermes-Session-Token": target.token,
        Range: rangeHeader,
      },
      signal: controller.signal,
      redirect: "error",
    });
    const etag = response.headers.get("etag")?.trim() || undefined;
    const lastModified = response.headers.get("last-modified")?.trim() || undefined;
    if (response.status === 416) {
      const total = parseContentRangeTotal(response.headers.get("content-range"));
      await cancelBody(response);
      if (total === 0) {
        const revision = formatRevision(etag, lastModified, 0);
        return {
          filePath,
          sizeBytes: 0,
          ...(revision !== undefined ? { revision } : {}),
        };
      }
      return null;
    }
    if (response.status !== 200 && response.status !== 206) {
      await cancelBody(response);
      return null;
    }
    const sizeBytes =
      response.status === 206
        ? parseContentRangeTotal(response.headers.get("content-range"))
        : parseNonNegativeInt(response.headers.get("content-length"));
    const headerBytes = await readBoundedBytes(response.body, maxHeaderBytes);
    const revision = formatRevision(etag, lastModified, sizeBytes);
    return {
      filePath,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(revision !== undefined ? { revision } : {}),
      ...(headerBytes !== undefined ? { headerBytes } : {}),
    };
  } finally {
    clearTimeout(timer);
    outerSignal.removeEventListener("abort", onOuterAbort);
    controller.abort();
  }
};

// The managed read returns the resolved path and bytes in one response. The preview
// download only names the basename, so it cannot distinguish a link outside generated/.
const decodeManagedFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      path: Schema.String,
      size: Schema.Int,
      data_url: Schema.String,
    }),
  ),
);
const maxEncodedBytes = 4 * Math.ceil(PROVIDER_SEND_TURN_MAX_FILE_BYTES / 3);
const maxResponseBytes = maxEncodedBytes + 16 * 1024;

const readDelivery = (target: { readonly url: URL; readonly token: string }, path: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const url = new URL("/api/files/read", target.url);
      url.searchParams.set("path", path);
      // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Use the same pinned origin, token and redirect policy as preview.
      const response = await fetch(url, {
        headers: { "X-Hermes-Session-Token": target.token },
        redirect: "error",
        signal,
      });
      if (response.status !== 200 || response.headers.has("content-range")) {
        await cancelBody(response);
        if (response.status >= 500 || response.status === 429)
          throw new Error("Hermes is unavailable");
        return null;
      }
      const body = await readBoundedBytes(response.body, maxResponseBytes + 1);
      if (!body || body.length > maxResponseBytes) return null;
      const decoded = decodeManagedFile(new TextDecoder().decode(body));
      if (decoded._tag === "None") return null;
      const file = decoded.value;
      if (file.path !== path || file.size < 0 || file.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
        return null;
      const prefix = /^data:[^,;]+;base64,/.exec(file.data_url);
      if (!prefix || file.data_url.length - prefix[0].length > maxEncodedBytes) return null;
      const bytes = Result.getOrNull(Base64.decode(file.data_url.slice(prefix[0].length)));
      if (
        !bytes ||
        bytes.byteLength > PROVIDER_SEND_TURN_MAX_FILE_BYTES ||
        file.size !== bytes.byteLength
      )
        return null;
      return bytes;
    },
    catch: (cause) => new HermesRemoteMediaError({ cause }),
  }).pipe(Effect.timeout("1 minute"));

export const makeHermesRemoteMediaReader = (
  settings: HermesSettings,
  environment: NodeJS.ProcessEnv = process.env,
): ProviderRemoteMediaReader => ({
  targetKey: resolveDownloadUrl(settings, environment, "/")?.url.origin ?? "",
  resolveDeliveries: Effect.fn("HermesRemoteMedia.resolveDeliveries")(function* (input) {
    const target = resolveDownloadUrl(settings, environment, "/");
    const directory = HermesSessionStore.stateDirectoryFromEnv(environment);
    if (!target || !directory || !settings.principalId.startsWith("uid:")) return [];
    const turn = yield* Effect.try({
      try: () =>
        HermesSessionStore.completedTurn(directory, {
          ...input,
          profileId: settings.profileId,
          principalId: settings.principalId,
        }),
      catch: (cause) => new HermesRemoteMediaError({ cause }),
    });
    if (!turn || hermesAssistantIdentity(turn.receipt.admission_id).messageId !== input.messageId)
      return [];
    const paths = new Set(hermesDeliveryPaths(input.text, settings.profileId));
    const final = turn.receipt.result?.final_response;
    if (final && final !== input.text) {
      for (const path of hermesDeliveryPaths(final, settings.profileId)) paths.add(path);
    }
    if (!paths.size) return [];
    // Verify once, only if the Library needs bytes from this reply.
    const verified = yield* Effect.cached(
      Effect.gen(function* () {
        const gateway = yield* HermesGateway.connect(
          settings.endpoint,
          target.token,
          hermesOrigin(settings.endpoint),
          environment,
        );
        const connection = yield* gateway.connection;
        const description = yield* connection.request("runtime.describe", {});
        const runtime = yield* Effect.try({
          try: () => asRuntimeDescription(description),
          catch: (cause) => new HermesRemoteMediaError({ cause }),
        });
        if (runtime.profile_id !== settings.profileId) return false;
        const original = turn.receipt;
        if (runtime.instance_id === turn.instanceId)
          return runtime.authority_epoch === original.authority_epoch;

        // A restarted gateway can prove ownership by returning the original terminal receipt.
        if (runtime.authority_epoch <= original.authority_epoch || !original.result?.final_response)
          return false;
        const raw = yield* connection.request("prompt.receipt", {
          session_id: original.ref.session_id,
          admission_id: original.admission_id,
          include_result: true,
        });
        const receipt = Result.getOrNull(
          Result.try(() => decodeMatchingTextReceipt(original, raw)),
        );
        return (
          receipt?.status === "terminal" &&
          receipt.outcome === "completed" &&
          !receipt.result?.error &&
          receipt.result?.final_response === original.result.final_response
        );
      }).pipe(Effect.scoped),
    );
    return Array.from(paths, (path) => ({
      path,
      read: Effect.flatMap(verified, (ok) =>
        ok ? readDelivery(target, path) : Effect.succeed(null),
      ),
    }));
  }),

  statMediaFile: Effect.fn("HermesRemoteMedia.statMediaFile")(function* (input) {
    const target = resolveDownloadUrl(settings, environment, input.path);
    if (!target) return null;
    const maxHeaderBytes = Math.max(0, input.maxHeaderBytes ?? 0);
    return yield* Effect.tryPromise({
      try: (signal) => statRemoteDownload(target, input.path, maxHeaderBytes, signal),
      catch: (cause) => new HermesRemoteMediaError({ cause }),
    }).pipe(Effect.orElseSucceed(() => null));
  }),

  openMediaFile: Effect.fn("HermesRemoteMedia.openMediaFile")(function* (input) {
    const target = resolveDownloadUrl(settings, environment, input.path);
    if (!target) return null;
    const method = input.method ?? "GET";
    return yield* Effect.tryPromise({
      try: async (signal): Promise<ProviderRemoteMediaFile | null> => {
        const headers: Record<string, string> = {
          "X-Hermes-Session-Token": target.token,
        };
        if (input.ifNoneMatch) {
          headers["If-None-Match"] = input.ifNoneMatch;
        }
        if (input.ifModifiedSince) {
          headers["If-Modified-Since"] = input.ifModifiedSince;
        }
        // Hermes exposes /api/fs/download as GET-only; probe HEAD via a 1-byte Range request.
        if (method === "HEAD") {
          headers.Range = "bytes=0-0";
        } else if (input.range) {
          headers.Range = input.range;
          if (input.ifRange) {
            headers["If-Range"] = input.ifRange;
          }
        }

        const { response, controller } = await fetchWithHeaderTimeout(
          target.url,
          headers,
          OPEN_HEADER_TIMEOUT_MS,
          signal,
        );
        const etag = response.headers.get("etag")?.trim() || undefined;
        const lastModified = response.headers.get("last-modified")?.trim() || undefined;
        const acceptRanges = response.headers.get("accept-ranges")?.trim() || undefined;
        const contentRange = response.headers.get("content-range")?.trim() || undefined;
        const contentLength = parseNonNegativeInt(response.headers.get("content-length"));

        if (response.status === 304) {
          await cancelBody(response);
          controller.abort();
          return {
            status: 304,
            body: Stream.empty,
            ...(etag !== undefined ? { etag } : {}),
            ...(lastModified !== undefined ? { lastModified } : {}),
          };
        }

        if (method === "HEAD") {
          await cancelBody(response);
          controller.abort();
          if (response.status === 416) {
            if (parseContentRangeTotal(contentRange) === 0) {
              return {
                status: 200,
                body: Stream.empty,
                contentLength: 0,
                ...(acceptRanges !== undefined ? { acceptRanges } : {}),
                ...(etag !== undefined ? { etag } : {}),
                ...(lastModified !== undefined ? { lastModified } : {}),
              };
            }
            return null;
          }
          if (response.status === 206) {
            const totalLength = parseContentRangeTotal(contentRange);
            return {
              status: 200,
              body: Stream.empty,
              ...(totalLength !== undefined ? { contentLength: totalLength } : {}),
              ...(acceptRanges !== undefined ? { acceptRanges } : {}),
              ...(etag !== undefined ? { etag } : {}),
              ...(lastModified !== undefined ? { lastModified } : {}),
            };
          }
          if (response.status === 200) {
            return {
              status: 200,
              body: Stream.empty,
              ...(contentLength !== undefined ? { contentLength } : {}),
              ...(acceptRanges !== undefined ? { acceptRanges } : {}),
              ...(etag !== undefined ? { etag } : {}),
              ...(lastModified !== undefined ? { lastModified } : {}),
            };
          }
          return null;
        }

        if (response.status === 416) {
          await cancelBody(response);
          controller.abort();
          return {
            status: 416,
            body: Stream.empty,
            ...(contentRange !== undefined ? { contentRange } : {}),
          };
        }

        if (response.status !== 200 && response.status !== 206) {
          await cancelBody(response);
          controller.abort();
          return null;
        }

        const responseBody = response.body;
        const body = responseBody
          ? Stream.fromReadableStream({
              evaluate: () => responseBody,
              onError: (cause) => new HermesRemoteMediaError({ cause }),
            }).pipe(Stream.ensuring(Effect.sync(() => controller.abort())))
          : Stream.empty;

        return {
          status: response.status,
          body,
          ...(contentLength !== undefined ? { contentLength } : {}),
          ...(contentRange !== undefined ? { contentRange } : {}),
          ...(acceptRanges !== undefined ? { acceptRanges } : {}),
          ...(etag !== undefined ? { etag } : {}),
          ...(lastModified !== undefined ? { lastModified } : {}),
        };
      },
      catch: (cause) => new HermesRemoteMediaError({ cause }),
    }).pipe(Effect.orElseSucceed(() => null));
  }),
});
