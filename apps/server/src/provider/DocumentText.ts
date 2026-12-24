// oxlint-disable effecttsgo/node-builtin-import -- the isolated parser process is an external runtime boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { artifactContentType, type ChatAttachment } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { extractedTextPath, hasVersionedText } from "../attachmentPaths.ts";
import { attachmentFileExtension, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import {
  boundedText,
  MAX_ARTIFACT_INPUT,
  MAX_ARTIFACT_TEXT,
  type ArtifactText,
} from "./artifactText.ts";

// In a bundle import.meta.url is bin.mjs; development and tests use this source module.
const sourceModule = import.meta.url.endsWith(".ts");
const entry = NodeURL.fileURLToPath(
  new URL(sourceModule ? "../bin.ts" : "./bin.mjs", import.meta.url),
);
const readPaths = (
  sourceModule
    ? ["../", "../../node_modules/", "../../../../node_modules/", "../../../../scripts/lib/"]
    : ["./"]
).map((folder) => {
  const path = NodeURL.fileURLToPath(new URL(folder, import.meta.url));
  return `--allow-fs-read="${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
});
const unavailable: ArtifactText = { status: "unavailable", text: "" };
// Indexing and snippet requests share the same budget for native and WASM allocations.
const artifactParsers = Semaphore.makeUnsafe(1);

export const extractArtifactText = Effect.fn("DocumentText.extractArtifactText")(function* (
  bytes: Uint8Array,
  extension: string,
): Effect.fn.Return<ArtifactText> {
  const mime = artifactContentType(extension);
  const plain = (mime?.startsWith("text/") && mime !== "text/html") || mime === "application/json";
  if (!plain && !hasVersionedText(extension) && mime !== "text/html" && mime !== "application/pdf")
    return { status: "metadata", text: "" };
  if (bytes.length > MAX_ARTIFACT_INPUT) return unavailable;
  if (plain) return boundedText(bytes);
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const output = yield* Effect.tryPromise({
    try: (signal) =>
      new Promise<string>((resolve, reject) => {
        const child = NodeChildProcess.execFile(
          executable,
          [...(isExecutable ? [] : [entry]), "__artifact-text", extension],
          {
            signal,
            timeout: 15_000,
            killSignal: "SIGKILL",
            maxBuffer: MAX_ARTIFACT_TEXT + 16,
            encoding: "utf8",
            windowsHide: true,
            env: {
              ELECTRON_RUN_AS_NODE: "1",
              NODE_OPTIONS: `--max-old-space-size=192 --disallow-code-generation-from-strings --permission ${readPaths.join(" ")}`,
            },
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
        child.stdin?.on("error", reject);
        child.stdin?.end(bytes);
      }),
    catch: (cause) => new DocumentTextError({ operation: "extract", path: "", extension, cause }),
  }).pipe(
    artifactParsers.withPermits(1),
    Effect.orElseSucceed(() => ""),
  );
  const separator = output.indexOf("\n");
  const status = output.slice(0, separator);
  if (separator === -1 || (status !== "full" && status !== "partial" && status !== "metadata"))
    return unavailable;
  const text = output.slice(separator + 1);
  return Buffer.byteLength(text) <= MAX_ARTIFACT_TEXT ? { text, status } : unavailable;
});

class DocumentTextError extends Schema.TaggedError<DocumentTextError>()("DocumentTextError", {
  operation: Schema.Literal("extract"),
  path: Schema.String,
  extension: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to ${this.operation} ${this.extension} document text.`;
  }
}

export const resolveExtractedTextPath = Effect.fn("DocumentText.resolveExtractedTextPath")(
  function* (path: string) {
    if (!hasVersionedText(attachmentFileExtension(path))) return;
    const fs = yield* FileSystem.FileSystem;
    const sidecar = extractedTextPath(path);
    return yield* fs.exists(sidecar).pipe(
      Effect.map((exists) => (exists ? sidecar : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  },
);

export class DocumentText extends Context.Service<
  DocumentText,
  {
    readonly ensure: (path: string) => Effect.Effect<string | undefined>;
  }
>()("t3/provider/DocumentText") {}

export const makeAttachmentTextPreparer = Effect.fn("DocumentText.makeAttachmentTextPreparer")(
  function* () {
    const storage = yield* Effect.all({
      config: Effect.serviceOption(ServerConfig.ServerConfig),
      documents: Effect.serviceOption(DocumentText),
    }).pipe(Effect.map(Option.all));
    return (attachments: readonly ChatAttachment[]) => {
      if (Option.isNone(storage)) return Effect.void;
      const { config, documents } = storage.value;
      return Effect.forEach(
        attachments,
        (attachment) => {
          if (
            attachment.type !== "file" ||
            !hasVersionedText(attachmentFileExtension(attachment.name))
          ) {
            return Effect.void;
          }
          const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
          return path ? documents.ensure(path) : Effect.void;
        },
        { discard: true },
      );
    };
  },
);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const environment = yield* HostProcess.Environment;
  const clock = yield* Clock.Clock;
  // A very large Word file can take 800 MiB while it is parsed, so only two run at once.
  const lock = yield* Semaphore.make(2);
  const failed = new Map<string, number>();
  // A cancelled extraction can still be publishing while its retry runs in the other slot.
  let attempt = 0;
  const extract = Effect.fn("DocumentText.extract")(function* (path: string) {
    const extension = path.split(".").at(-1)!.toLowerCase();
    const sidecar = extractedTextPath(path);
    if (yield* fs.exists(sidecar)) return sidecar;
    if ((failed.get(path) ?? 0) > clock.currentTimeMillisUnsafe()) return;
    const info = yield* fs.stat(path);
    if (Number(info.size) > MAX_ARTIFACT_INPUT) return;
    const content = yield* Effect.tryPromise({
      try: (signal) =>
        new Promise<string>((resolve, reject) => {
          NodeChildProcess.execFile(
            executable,
            [...(isExecutable ? [] : [entry]), "__document-text", path, `.${extension}`],
            {
              signal,
              timeout: 15_000,
              maxBuffer: 4 * 1024 * 1024 + 1024,
              encoding: "utf8",
              windowsHide: true,
              env: {
                ...environment,
                ELECTRON_RUN_AS_NODE: "1",
                NODE_OPTIONS: `${environment.NODE_OPTIONS ?? ""} --max-old-space-size=192`,
              },
            },
            (error, stdout) => (error ? reject(error) : resolve(stdout)),
          );
        }),
      catch: (cause) => new DocumentTextError({ operation: "extract", path, extension, cause }),
    }).pipe(
      Effect.tapError(({ cause }) => {
        if (failed.size >= 1024) failed.delete(failed.keys().next().value!);
        failed.set(
          path,
          cause instanceof Error && "code" in cause && cause.code === 2
            ? Infinity
            : clock.currentTimeMillisUnsafe() + 1_000,
        );
        return Effect.logWarning("Document text extraction failed.", { extension });
      }),
    );
    const pending = `${sidecar}.${attempt++}.part`;
    yield* fs
      .writeFileString(pending, content)
      .pipe(
        Effect.andThen(fs.rename(pending, sidecar)),
        Effect.ensuring(fs.remove(pending, { force: true }).pipe(Effect.ignore)),
        Effect.uninterruptible,
      );
    return sidecar;
  }, lock.withPermits(1));
  const extracting = yield* Cache.make({ capacity: Infinity, timeToLive: 0, lookup: extract });
  const ensure = Effect.fn("DocumentText.ensure")(
    function* (path: string) {
      if (!hasVersionedText(attachmentFileExtension(path))) return;
      const sidecar = extractedTextPath(path);
      if (yield* fs.exists(sidecar)) return sidecar;
      return yield* Cache.get(extracting, path);
    },
    Effect.orElseSucceed(() => undefined),
  );
  return DocumentText.of({ ensure });
});

export const layer = Layer.effect(DocumentText, make);
