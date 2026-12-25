import {
  ProjectLanguageResult,
  type ProjectLanguageInput,
  type ProjectLanguageQuery,
} from "@t3tools/contracts";
import { languageForPath, languageIdForPath } from "@t3tools/shared/languageServerCommands";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspaceLanguagePool from "./WorkspaceLanguagePool.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const decodeResult = Schema.decodeEffect(ProjectLanguageResult);

class DocumentKey extends Data.Class<{
  readonly connectionId: string;
  readonly cwd: string;
  readonly relativePath: string;
  readonly documentId: string;
}> {}

type Authorize = (root: string, language: string) => Effect.Effect<boolean>;

export class WorkspaceLanguage extends Context.Service<
  WorkspaceLanguage,
  {
    readonly resolveTarget: (
      cwd: string,
      relativePath: string,
    ) => Effect.Effect<{ root: string; file: string; language: string } | null>;
    readonly request: (
      input: ProjectLanguageInput,
      connectionId: string,
    ) => Effect.Effect<ProjectLanguageResult>;
    readonly requestFromDisk: (
      input: ProjectLanguageQuery,
      cwd: string,
      authorize: Authorize,
    ) => Effect.Effect<ProjectLanguageResult>;
    readonly disconnect: (connectionId: string) => Effect.Effect<void>;
  }
>()("t3/workspace/WorkspaceLanguage") {}

const make = Effect.gen(function* () {
  const known = yield* KnownWorkspaces.KnownWorkspaces;
  const paths = yield* WorkspacePaths.WorkspacePaths;
  const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const internal = yield* makeIsServerInternalPath;
  const pool = yield* WorkspaceLanguagePool.make;
  // A close can overtake a slow first lookup or arrive after the file was removed.
  const closed = yield* Cache.make<DocumentKey | string, void>({
    capacity: 1024,
    timeToLive: "1 minute",
    lookup: () => Effect.void,
  });

  const resolve = Effect.fn("WorkspaceLanguage.resolve")(
    function* (cwd: string, relativePath: string) {
      if (!path.isAbsolute(cwd) || isNetworkPath(cwd) || isNetworkPath(relativePath)) return null;
      const root = yield* fs.realPath(path.resolve(cwd));
      yield* known.assertContains(root);
      const target = yield* paths.resolveRelativePathWithinRoot({
        workspaceRoot: root,
        relativePath,
      });
      const file = yield* fs.realPath(target.absolutePath);
      if (
        !KnownWorkspaces.isWithinRoot(path, file, root) ||
        (yield* internal(file)) ||
        (yield* fs.stat(file)).type !== "File"
      )
        return null;
      return { root, file };
    },
    Effect.orElseSucceed(() => null),
  );

  const resolveTarget = Effect.fn("WorkspaceLanguage.resolveTarget")(function* (
    cwd: string,
    relativePath: string,
  ) {
    const target = yield* resolve(cwd, relativePath);
    if (!target) return null;
    // A checkout's parent directory must not select Ansible, nor may a symlink change the grant.
    const canonical = path.relative(target.root, target.file);
    const language = languageForPath(canonical);
    const languageId = languageIdForPath(canonical);
    return language && languageId && languageForPath(relativePath) === language
      ? { ...target, language, languageId }
      : null;
  });

  const query = Effect.fn("WorkspaceLanguage.query")(function* (
    input: ProjectLanguageInput | ProjectLanguageQuery,
    cwd: string,
    connectionId: string | null,
    authorize?: Authorize,
  ): Effect.fn.Return<ProjectLanguageResult> {
    const editor = "documentId" in input && connectionId !== null ? input : null;
    const version = editor?.version ?? 1;
    const id = new DocumentKey({
      connectionId: connectionId ?? "",
      cwd,
      relativePath: input.relativePath,
      documentId: editor?.documentId ?? "",
    });
    if (editor?.action === "close" && connectionId !== null) {
      yield* Cache.set(closed, id, undefined);
      yield* pool.close(connectionId, editor);
      return { version };
    }
    if (editor?.contents !== undefined && Buffer.byteLength(editor.contents) > 1024 * 1024)
      return { version, unavailable: "unsupported" };
    if (!languageForPath(input.relativePath)) return { version, unavailable: "unsupported" };
    const target = yield* resolveTarget(cwd, input.relativePath);
    if (!target) return { version, unavailable: "outside-workspace" };
    const { language, languageId } = target;
    const key = new WorkspaceLanguagePool.ServerKey({ root: target.root, language, connectionId });
    const allowed =
      connectionId === null
        ? Effect.suspend(() => authorize?.(target.root, language) ?? Effect.succeed(false))
        : Effect.gen(function* () {
            return !(yield* Cache.has(closed, connectionId)) && !(yield* Cache.has(closed, id));
          });
    const denied = { version, unavailable: editor ? ("stale" as const) : ("inactive" as const) };
    if (!(yield* allowed)) return denied;
    let document: ProjectLanguageInput;
    if (editor) {
      document = editor;
    } else {
      // The file reader otherwise expands a literal workspace folder named "~" to the host home.
      const relativePath = `./${path.relative(target.root, target.file)}`;
      const disk = yield* files
        .readFile({ cwd: target.root, relativePath })
        .pipe(Effect.orElseSucceed(() => null));
      if (!disk) return { version, unavailable: "failed" };
      if (disk.readOnly) return { version, unavailable: "outside-workspace" };
      if (disk.truncated) return { version, unavailable: "unsupported" };
      document = {
        ...input,
        cwd,
        version,
        contents: disk.contents,
        documentId: SecureRandom.uuidV4Unsafe(),
        keepOpen: false,
      };
    }
    const answer = yield* pool.request(key, document, target.file, languageId, allowed);
    const result = yield* decodeResult(answer).pipe(Effect.orElseSucceed(() => null));
    if (!result) return { version, unavailable: "failed" };
    let locations = result.locations;
    if (locations) {
      const uniquePaths = new Set(locations.map((location) => location.relativePath));
      const safe = new Set(
        yield* Effect.filter(
          uniquePaths,
          (relativePath) =>
            resolve(target.root, relativePath).pipe(Effect.map((value) => value !== null)),
          { concurrency: 8 },
        ),
      );
      locations = locations.filter((location) => safe.has(location.relativePath));
    }
    if (!(yield* allowed)) return denied;
    return locations ? { ...result, locations } : result;
  });
  const request: WorkspaceLanguage["Service"]["request"] = Effect.fn("WorkspaceLanguage.request")(
    function* (input, connectionId) {
      return yield* query(input, input.cwd, connectionId);
    },
  );
  const requestFromDisk: WorkspaceLanguage["Service"]["requestFromDisk"] = Effect.fn(
    "WorkspaceLanguage.requestFromDisk",
  )(function* (input, cwd, authorize) {
    return yield* query(input, cwd, null, authorize);
  });
  const disconnect = Effect.fn("WorkspaceLanguage.disconnect")(function* (connectionId: string) {
    yield* Cache.set(closed, connectionId, undefined);
    yield* pool.close(connectionId);
  });
  return WorkspaceLanguage.of({ request, requestFromDisk, disconnect, resolveTarget });
});

export const layer = Layer.effect(WorkspaceLanguage, make);
