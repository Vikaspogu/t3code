import {
  artifactContentType,
  isArtifactWorkspaceFile,
  ArtifactLibraryError,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";

import { mediaFileRevision, openMediaFile, statMediaFile } from "../assets/MediaFile.ts";
import { attachmentStoragePaths, resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  parseAttachmentFileExtension,
  removeAttachmentFiles,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as ServerConfig from "../config.ts";

export const MinimumFreeBytes = Context.Reference<number>("t3/artifactLibrary/MinimumFreeBytes", {
  defaultValue: () => 1024 ** 3,
});

export const invalidSource = new ArtifactLibraryError({
  code: "invalid_source",
  message: "Select a supported file inside this thread’s workspace.",
});
export const insufficientSpace = new ArtifactLibraryError({
  code: "insufficient_space",
  message: "Free up disk space and retry the Library save.",
});
const invalidObject = new ArtifactLibraryError({
  code: "unavailable",
  message: "The saved file is unavailable.",
});

export const makeArtifactFiles = Effect.fn("ArtifactFiles.make")(function* () {
  const { stateDir, attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Digest.Digest;
  const reserve = yield* MinimumFreeBytes;
  const root = path.join(stateDir, "artifacts");
  const pending = path.join(root, "pending");
  const objects = path.join(root, "objects");

  const internal = yield* makeIsServerInternalPath;
  const available = Effect.tryPromise({
    try: () => NodeFSP.statfs(stateDir),
    catch: () => invalidObject,
  }).pipe(
    Effect.map((stats) => Math.max(0, stats.bavail * stats.bsize)),
    Effect.orElseSucceed(() => 0),
  );

  const free = available.pipe(Effect.map((bytes) => Math.max(0, bytes - reserve)));
  const hash = Effect.fn("ArtifactFiles.hash")(function* (bytes: Uint8Array) {
    return Hex.encode(yield* crypto.digest(Digest.sha256, bytes));
  });

  const checkDirectory = Effect.fn("ArtifactFiles.checkDirectory")(function* (directory: string) {
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    if ((yield* fs.lstat(directory)).type !== "Directory") return yield* invalidObject;
  });

  const objectPath = Effect.fn("ArtifactFiles.objectPath")(function* (digest: string) {
    if (!/^[a-f0-9]{64}$/.test(digest)) return yield* invalidObject;
    yield* checkDirectory(root);
    yield* checkDirectory(objects);
    return path.join(objects, digest);
  });

  const inventory = Effect.gen(function* () {
    if (!(yield* fs.exists(root))) return new Set<string>();
    yield* checkDirectory(root);
    yield* checkDirectory(objects);
    yield* checkDirectory(pending);
    // No installer is active while startup reconciliation owns the worker.
    // An incomplete temporary file is never a published object.
    for (const id of yield* fs.readDirectory(pending))
      if (/^(?:0|[1-9][0-9]*)$/.test(id)) yield* fs.remove(path.join(pending, id), { force: true });
    return new Set(
      (yield* fs.readDirectory(objects)).filter((name) => /^[a-f0-9]{64}$/.test(name)),
    );
  });
  const readBytes = Effect.fn("ArtifactFiles.readBytes")(function* (digest: string, size: number) {
    const name = yield* objectPath(digest);
    const file = yield* fs.open(name, { flag: "r", noFollow: true });
    const stat = yield* file.stat;
    if (stat.type !== "File" || Number(stat.size) !== size) return yield* invalidObject;
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = yield* file.read(bytes.subarray(offset));
      if (count === 0) return yield* invalidObject;
      offset += count;
    }
    if ((yield* hash(bytes)) !== digest) return yield* invalidObject;
    return bytes;
  }, Effect.scoped);

  const read = (digest: string, size: number) =>
    readBytes(digest, size).pipe(
      Effect.map((bytes) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)),
    );
  const install = Effect.fn("ArtifactFiles.install")(function* (
    rowId: number,
    digest: string,
    bytes: Uint8Array,
  ) {
    const name = yield* objectPath(digest);
    yield* checkDirectory(pending);
    const temp = path.join(pending, String(rowId));
    // The SQL claim owns this name across crashes. Only one worker installs
    // or collects objects, and a retry always rewrites an unfinished file.
    yield* fs.remove(temp, { force: true });
    if (yield* fs.exists(name)) {
      yield* readBytes(digest, bytes.length);
      return;
    }
    if ((yield* free) < bytes.length) return yield* insufficientSpace;
    yield* Effect.gen(function* () {
      const file = yield* fs.open(temp, { flag: "wx", mode: 0o600, noFollow: true });
      yield* file.writeAll(bytes);
      yield* file.sync;
      yield* fs.link(temp, name).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => readBytes(digest, bytes.length),
        ),
      );
      // Some filesystems do not support opening or syncing directories.
      yield* fs.open(objects, { flag: "r", noFollow: true }).pipe(
        Effect.flatMap((directory) => directory.sync),
        Effect.ignore,
      );
    }).pipe(Effect.scoped, Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)));
  });

  const release = Effect.fn("ArtifactFiles.release")(function* (
    rowId: number,
    digest: string,
    last: boolean,
  ) {
    const object = yield* objectPath(digest);
    yield* checkDirectory(pending);
    yield* fs.remove(path.join(pending, String(rowId)), { force: true });
    if (last) yield* fs.remove(object, { force: true });
  });

  const readSelected = Effect.fn("ArtifactFiles.readSelected")(function* (filePath: string) {
    const file = yield* openMediaFile(filePath);
    if (!file || file.info.size > BigInt(PROVIDER_SEND_TURN_MAX_FILE_BYTES))
      return yield* invalidSource;
    const bytes = new Uint8Array(Number(file.info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = yield* Effect.tryPromise({
        try: () =>
          file.handle.read(bytes, offset, Math.min(256 * 1024, bytes.length - offset), offset),
        catch: () => invalidObject,
      });
      if (bytesRead === 0) return yield* invalidObject;
      offset += bytesRead;
    }
    if (mediaFileRevision(file.info) !== mediaFileRevision(yield* statMediaFile(filePath, file)))
      return yield* invalidObject;
    return bytes;
  }, Effect.scoped);

  const workspace = Effect.fn("ArtifactFiles.workspace")(
    function* (cwd: string, selection: string) {
      if (
        selection.includes("\0") ||
        /^(?:[\\/]{2}|[a-z]+:\/\/)/i.test(selection) ||
        selection.split(/[\\/]/).includes("..")
      )
        return yield* invalidSource;
      const resolved = path.resolve(cwd, selection);
      const relative = path.relative(path.resolve(cwd), resolved);
      const base = yield* fs.realPath(cwd);
      const filePath = path.resolve(base, relative);
      const name = path.basename(filePath);
      const mimeType = artifactContentType(name);
      if (
        !mimeType ||
        !isWithinRoot(path, filePath, base) ||
        !isArtifactWorkspaceFile(relative) ||
        (yield* internal(filePath)) ||
        isWithinRoot(path, filePath, attachmentsDir) ||
        (yield* fs.realPath(filePath)) !== filePath
      )
        return yield* invalidSource;
      const bytes = yield* readSelected(filePath);
      if ((mimeType.startsWith("text/") || mimeType === "application/json") && bytes.includes(0))
        return yield* invalidSource;
      return { bytes, name, mimeType, relative };
    },
    Effect.mapError(() => invalidSource),
  );

  const attachmentPath = (attachmentId: string) =>
    resolveAttachmentPathById({ attachmentsDir, attachmentId });
  const attachmentFile = Effect.fn("ArtifactFiles.attachmentFile")(function* (id: string) {
    const name = attachmentPath(id);
    if (!name) return yield* invalidObject;
    const root = yield* fs.realPath(attachmentsDir);
    return path.join(root, path.basename(name));
  });
  const attachment = (id: string) => Effect.flatMap(attachmentFile(id), readSelected);
  const attachmentSize = Effect.fn("ArtifactFiles.attachmentSize")(function* (id: string) {
    const file = yield* openMediaFile(yield* attachmentFile(id));
    if (!file || file.info.size > BigInt(PROVIDER_SEND_TURN_MAX_FILE_BYTES))
      return yield* invalidSource;
    return Number(file.info.size);
  }, Effect.scoped);
  const sidecars = Effect.fn("ArtifactFiles.sidecars")(function* (id: string) {
    const name = attachmentPath(id);
    if (!name) return 0;
    let total = 0;
    for (const candidate of attachmentStoragePaths(name).slice(1)) {
      const stat = yield* fs.lstat(candidate).pipe(Effect.orElseSucceed(() => null));
      if (stat?.type === "File") total += Number(stat.size);
    }
    return total;
  });
  const releaseAttachment = Effect.fn("ArtifactFiles.releaseAttachment")(function* (id: string) {
    const extension = parseAttachmentFileExtension(id);
    const name =
      attachmentPath(id) ??
      (extension
        ? resolveAttachmentRelativePath({ attachmentsDir, relativePath: `${id}.${extension}` })
        : null);
    if (name) yield* removeAttachmentFiles(fs, name);
  });
  return {
    free,
    available,
    inventory,
    reserve,
    hash,
    read,
    readBytes,
    install,
    release,
    workspace,
    attachment,
    attachmentSize,
    sidecars,
    releaseAttachment,
  };
});
