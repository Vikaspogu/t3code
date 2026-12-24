import {
  ArtifactLibraryError,
  type EnvironmentId,
  OrchestratorMcpFailure,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { ArtifactLibrary } from "../../../artifactLibrary/ArtifactLibrary.ts";
import { resolveSelection } from "../../../artifactLibrary/ArtifactSelections.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { ArtifactLibraryToolkit } from "./tools.ts";

const unavailable = new ArtifactLibraryError({
  code: "not_found",
  message: "This Library item is unavailable.",
});
const denied = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Library tools require a local agent with an active thread.",
});
const disabled = new ArtifactLibraryError({
  code: "library_disabled",
  message: "Artifact Library is disabled.",
});

const authorize = Effect.fn("ArtifactLibraryTools.authorize")(function* (
  environmentId: EnvironmentId | undefined,
) {
  const context = yield* loadCaller();
  const { scope, caller } = context;
  if (
    scope.client ||
    !scope.thread ||
    !scope.capabilities.has("artifact-library") ||
    !caller?.activeRunId ||
    caller.linkOrigin ||
    (environmentId !== undefined && environmentId !== scope.environmentId)
  )
    return yield* denied;
  if (!scope.artifactLibrary) return yield* disabled;
  yield* assertLiveCaller(context);
  const library = yield* ArtifactLibrary;
  const generation = yield* library.assetGeneration;
  return {
    library,
    generation,
    threadId: caller.id,
    runId: caller.activeRunId,
    projectId: caller.projectId,
    reader: { sessionId: scope.thread.providerSessionId, scopes: [...scope.capabilities] },
  };
});

const recheck = Effect.fn("ArtifactLibraryTools.recheck")(function* (
  caller: Effect.Success<ReturnType<typeof authorize>>,
  environmentId: EnvironmentId | undefined,
) {
  const current = yield* authorize(environmentId);
  if (
    current.generation !== caller.generation ||
    current.runId !== caller.runId ||
    current.projectId !== caller.projectId
  )
    return yield* unavailable;
});

const grantedProject = Effect.fn("ArtifactLibraryTools.grantedProject")(function* (
  caller: { readonly threadId: ThreadId; readonly runId: RunId },
  id: string,
  version: number,
  createSeparately: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* resolveSelection(
    sql,
    { threadId: caller.threadId, runId: caller.runId, id, version },
    createSeparately,
  ).pipe(Effect.mapError(() => unavailable));
});

export const layer = McpToolAccess.toLayer(ArtifactLibraryToolkit, {
  search_artifacts: McpToolAccess.readsAsCaller(
    (input) =>
      Effect.gen(function* () {
        const caller = yield* authorize(input.environmentId);
        const { library, projectId, reader } = caller;
        const { items, nextCursor } = yield* library.list(
          {
            projectId,
            kind: "artifact",
            limit: 10,
            ...(input.query ? { query: input.query } : {}),
            ...(input.cursor ? { cursor: input.cursor } : {}),
          },
          reader,
        );
        yield* recheck(caller, input.environmentId);
        return { items, nextCursor };
      }),
    { history: true },
  ),
  read_artifact: McpToolAccess.readsAsCaller(
    (input) =>
      Effect.gen(function* () {
        const caller = yield* authorize(input.environmentId);
        const { id, version, offset = 0 } = input;
        const project =
          version === undefined ? undefined : yield* grantedProject(caller, id, version, false);
        const result = yield* caller.library.read(
          { id, ...(version === undefined ? {} : { version }) },
          project ?? caller.projectId,
          true,
        );
        const selectedElsewhere = project !== undefined && project !== caller.projectId;
        if (
          selectedElsewhere &&
          (version === undefined || (yield* grantedProject(caller, id, version, false)) !== project)
        )
          return yield* unavailable;
        yield* recheck(caller, input.environmentId);
        const { versions, approvedVersions, markdown, ...details } = result;
        if (offset > markdown.length || (offset && /[\uDC00-\uDFFF]/u.test(markdown[offset]!)))
          return yield* unavailable;
        let end = Math.min(offset + 16_000, markdown.length);
        if (end < markdown.length && /[\uD800-\uDBFF]/u.test(markdown[end - 1]!)) end--;
        return {
          ...details,
          markdown: markdown.slice(offset, end),
          ...(selectedElsewhere || !versions ? {} : { versions }),
          ...(selectedElsewhere || !approvedVersions ? {} : { approvedVersions }),
          ...(end === markdown.length ? {} : { nextOffset: end }),
        };
      }),
    { history: true },
  ),
  save_artifact: McpToolAccess.actsAsCaller((input, activeRunId) =>
    Effect.gen(function* () {
      const caller = yield* authorize(input.environmentId);
      if (caller.runId !== activeRunId) return yield* denied;
      const { id, baseVersion, from, createSeparately, operationId, name, text } = input;
      if (
        (id === undefined) !== (baseVersion === undefined) ||
        (id && (from || createSeparately)) ||
        (from && !createSeparately)
      )
        return yield* new ArtifactLibraryError({
          code: "invalid_source",
          message: "Append with id and baseVersion, or create a new artifact.",
        });
      const owner = from && (yield* grantedProject(caller, from.id, from.version, true));
      if (from && (!owner || owner === caller.projectId)) return yield* unavailable;
      const item = yield* caller.library.save({
        threadId: caller.threadId,
        runId: caller.runId,
        operationId,
        expectedGeneration: caller.generation,
        expectedProjectId: caller.projectId,
        source: { kind: "content", name, text },
        ...(id === undefined || baseVersion === undefined ? {} : { id, baseVersion }),
        ...(createSeparately ? { createSeparately: true } : {}),
        ...(from && owner ? { from: { ...from, projectId: owner } } : {}),
      });
      return { item };
    }),
  ),
});
