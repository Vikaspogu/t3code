import {
  ARTIFACT_LIBRARY_QUERY_MAX_LENGTH,
  ArtifactLibraryError,
  isManagedSettingPath,
  type ArtifactLibraryItem,
  type ArtifactContextRecord,
  type ArtifactLibraryListInput,
  type ArtifactLibraryListResult,
  type ArtifactLibraryReadInput,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-i18n";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import {
  type AtomCommand,
  createEnvironmentRpcCommand,
  environmentConnectionAtom,
  refreshEveryUntilFinal,
  runAtomCommand,
} from "./runtime.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

export * from "./artifactLibraryActions.ts";
export { formatBytes as formatArtifactBytes } from "@t3tools/shared/formatBytes";

const isLibraryError = Schema.is(ArtifactLibraryError);

export function artifactLibraryVersionConflict(error: unknown) {
  return isLibraryError(error) && error.code === "version_conflict";
}

export type ArtifactLibraryScope = "thread" | "project" | "all";
export interface ArtifactLibraryTarget {
  readonly environmentId: EnvironmentId;
  readonly pickEnvironment?: boolean;
  readonly projectId?: ProjectId;
  readonly threadId?: ThreadId;
  readonly scope?: ArtifactLibraryScope;
  readonly query?: string;
  readonly kind?: "artifact" | "command";
}

export function threadArtifactsQuery({ environmentId, threadId }: ScopedThreadRef) {
  return { environmentId, input: { threadId, kind: "artifact", limit: 2 } } as const;
}

export function recentThreadArtifacts(
  result: AsyncResult.AsyncResult<ArtifactLibraryListResult, unknown>,
  compact: boolean,
) {
  if (!AsyncResult.isSuccess(result) || result.value.items.length === 0) return null;
  const { items, nextCursor } = result.value;
  const visible = compact ? items.slice(0, 1) : items;
  return { items: visible, hasMore: nextCursor !== null || visible.length < items.length };
}

export function threadArtifactLibraryTarget(
  { environmentId, threadId }: ScopedThreadRef,
  projectId: ProjectId,
) {
  return { environmentId, projectId, threadId, scope: "thread", kind: "artifact" } as const;
}

export function artifactLibraryInitialScope(
  initial: ArtifactLibraryTarget,
  workspace: boolean,
  environmentId = initial.environmentId,
): ArtifactLibraryScope {
  if (environmentId === initial.environmentId && initial.scope) return initial.scope;
  return workspace || initial.query ? "all" : "project";
}

export function artifactLibraryFilterFrom(days: 7 | 30 | 90) {
  const start = DateTime.startOf(DateTime.nowUnsafe(), "day");
  return DateTime.formatIso(DateTime.subtract(start, { days: days - 1 }));
}

export function artifactLibraryDraftReference(
  environmentId: EnvironmentId,
  item: ArtifactLibraryItem,
  createSeparately = false,
  resolve: M = mSource,
) {
  const separate = createSeparately && item.kind !== "command";
  const label =
    item.kind === "command"
      ? resolve(msg("Command"))
      : separate
        ? [resolve(msg("Create separately")), item.title].join(" • ")
        : item.title;
  const record: ArtifactContextRecord = {
    kind: "artifact",
    version: 1,
    contextId: toKindScopedComposerContextId(
      "artifact",
      JSON.stringify([environmentId, item.projectId, item.id, item.version, separate]),
    ),
    environmentId,
    projectId: item.projectId,
    artifactId: item.id,
    artifactVersion: item.version,
    label: sanitizeComposerContextLabel(
      item.kind === "command" ? label : `v${item.version} ${label}`,
      "artifact",
    ),
    ...(separate ? { createSeparately: true } : {}),
  };
  return {
    text: formatComposerContextReference(record),
    context: { version: 1, records: [record] },
  } as const;
}

export function artifactLibrarySearchStatus(
  offline: boolean,
  result: AsyncResult.AsyncResult<
    { readonly indexing: boolean; readonly metadataOnly?: boolean },
    unknown
  >,
) {
  if (offline) return "offline";
  if (AsyncResult.isFailure(result)) return "failed";
  if (!AsyncResult.isSuccess(result)) return null;
  return result.value.indexing ? "indexing" : result.value.metadataOnly ? "metadata" : null;
}

export function showThreadSearchEmptyState(
  threadSearch: { readonly isPending: boolean; readonly failed: boolean },
  libraryRows: readonly unknown[],
) {
  return libraryRows.length === 0 || threadSearch.isPending || threadSearch.failed;
}

export function artifactLibrarySearchRows(results: {
  readonly artifacts: readonly ArtifactLibraryItem[];
  readonly commands: readonly ArtifactLibraryItem[];
}) {
  const rows: Array<{
    kind: "artifact" | "command";
    first: boolean;
    item: ArtifactLibraryItem | null;
  }> = [];
  for (const kind of ["artifact", "command"] as const) {
    const items = kind === "command" ? results.commands : results.artifacts;
    items.forEach((item, index) => rows.push({ kind, first: index === 0, item }));
    if (items.length > 0) rows.push({ kind, first: false, item: null });
  }
  return rows;
}

export function artifactLibraryTarget(
  enabled: readonly EnvironmentId[],
  active?: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly id?: ThreadId;
  } | null,
): ArtifactLibraryTarget | null {
  if (!active)
    return enabled[0]
      ? { environmentId: enabled[0], ...(enabled.length > 1 ? { pickEnvironment: true } : {}) }
      : null;
  if (!enabled.includes(active.environmentId)) return null;
  return {
    environmentId: active.environmentId,
    projectId: active.projectId,
    ...(active.id ? { threadId: active.id } : {}),
  };
}

export function artifactLibraryHomeSelection(
  enabled: readonly EnvironmentId[],
  selection: {
    readonly environmentId?: EnvironmentId | null;
    readonly activeEnvironmentId?: EnvironmentId | null | undefined;
    readonly projects?: readonly ScopedProjectRef[] | null | undefined;
  },
) {
  const { projects } = selection;
  const selected =
    selection.environmentId ??
    (projects?.length === 1 ? projects[0]?.environmentId : selection.activeEnvironmentId);
  const candidates = enabled.filter(
    (id) =>
      (!selected || id === selected) &&
      (!projects || projects.some((ref) => ref.environmentId === id)),
  );
  const target = artifactLibraryTarget(
    candidates,
    candidates.length === 1 ? projects?.find((ref) => ref.environmentId === candidates[0]) : null,
  );
  // Keep the selected server's identity while disconnected. Only an online
  // authorized target can open the Library or issue the search RPC.
  const searchEnvironmentId =
    selected && (!projects || projects.some((ref) => ref.environmentId === selected))
      ? selected
      : target && !target.pickEnvironment
        ? target.environmentId
        : null;
  return { target, searchEnvironmentId };
}

export function artifactLibraryListInput(options: {
  readonly scope: ArtifactLibraryScope;
  readonly projectId?: ProjectId | null | undefined;
  readonly threadId?: ThreadId | null | undefined;
  readonly query?: string | undefined;
  readonly cursor?: string | null | undefined;
  readonly kind?: ArtifactLibraryListInput["kind"] | null;
  readonly agent?: string | null | undefined;
  readonly from?: string | null | undefined;
  readonly to?: string | null | undefined;
}): ArtifactLibraryListInput | null {
  const { scope, projectId, threadId, cursor } = options;
  if ((scope === "project" && !projectId) || (scope === "thread" && !threadId)) return null;
  const query = options.query?.trim().slice(0, ARTIFACT_LIBRARY_QUERY_MAX_LENGTH).trimEnd();
  return {
    ...(options.kind ? { kind: options.kind } : {}),
    ...(options.agent?.trim() ? { agent: options.agent.trim().slice(0, 256).trimEnd() } : {}),
    ...(options.from ? { from: options.from } : {}),
    ...(options.to ? { to: options.to } : {}),
    ...(scope === "project" && projectId ? { projectId } : {}),
    ...(scope === "thread" && threadId ? { threadId } : {}),
    ...(query ? { query } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

type Target<I> = { readonly environmentId: EnvironmentId; readonly input: I };

const changed = Atom.family((_id: EnvironmentId) => Atom.make(0));
function libraryQuery<I, A, E>(
  enabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>,
  run: AtomCommand<Target<I>, A, E>["run"],
  refresh?: (input: I, value: A) => boolean,
) {
  const family = Atom.family((key: string) => {
    const target = JSON.parse(key) as Target<I>;
    // AsyncResult normally keeps the last success on failures. A denied or disabled
    // Library must drop that data, including while a new session is waiting for a reply.
    const query = Atom.make((get): Effect.Effect<Exit.Exit<A, E> | null> => {
      get(changed(target.environmentId));
      return get(enabledAtom(target.environmentId))
        ? Effect.exit(run(get.registry, target))
        : Effect.succeed(null);
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.map((result) =>
        AsyncResult.flatMap(result, (exit, current): AsyncResult.AsyncResult<A, E> => {
          if (exit === null) return AsyncResult.initial(current.waiting);
          return exit._tag === "Failure"
            ? AsyncResult.failure(exit.cause, { waiting: current.waiting })
            : AsyncResult.success(exit.value, current);
        }),
      ),
      Atom.setIdleTTL(0),
    );
    return refresh
      ? query.pipe(
          refreshEveryUntilFinal(
            10_000,
            (result: AsyncResult.AsyncResult<A, E>) =>
              result.waiting ||
              !AsyncResult.isSuccess(result) ||
              !refresh(target.input, result.value),
          ),
          Atom.setIdleTTL(0),
        )
      : query;
  });
  return ({ environmentId, input }: Target<I>) => family(JSON.stringify({ environmentId, input }));
}

export function createArtifactLibraryAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  configValueAtom: (environmentId: EnvironmentId | null) => Atom.Atom<ServerConfig | null>,
) {
  const sessions = createEnvironmentSessionAtoms(runtime);
  const settings = createCommandPermissions(runtime, WS_METHODS.serverUpdateSettings);
  const list = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:artifact-library:list",
    tag: WS_METHODS.artifactLibraryList,
  });
  const read = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:artifact-library:read",
    tag: WS_METHODS.artifactLibraryRead,
  });
  const invalidate = (
    { environmentId }: { environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.update(changed(environmentId), (value) => value + 1));
  const removal = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:artifact-library:removal",
    tag: WS_METHODS.artifactLibraryRemoval,
  });
  const supportedAtom = Atom.family((id: EnvironmentId | null) =>
    Atom.make((get) => get(configValueAtom(id))?.artifactLibrary === true),
  );
  const connectedAtom = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const connection = get(environmentConnectionAtom(runtime, id));
      return (
        connection._tag === "Success" &&
        connection.value?.[0].phase === "connected" &&
        Option.isSome(connection.value[1]) &&
        !get(sessions.sessionStateAtom(id)).waiting
      );
    }),
  );
  const offlineAtom = Atom.family((id: EnvironmentId | null) =>
    Atom.make((get) => {
      if (
        !id ||
        !get(supportedAtom(id)) ||
        !get(configValueAtom(id))?.settings.enableArtifactLibrary
      )
        return false;
      const connection = get(environmentConnectionAtom(runtime, id));
      return AsyncResult.isSuccess(connection) && connection.value?.[0].phase !== "connected";
    }),
  );
  const canConfigureAtom = Atom.family((id: EnvironmentId | null) =>
    Atom.make(
      (get) =>
        id !== null &&
        get(supportedAtom(id)) &&
        get(connectedAtom(id)) &&
        !isManagedSettingPath(get(configValueAtom(id))?.managedPolicy, "enableArtifactLibrary") &&
        get(settings.permissionAtom(id, { patch: { enableArtifactLibrary: true } })),
    ),
  );
  const enabledAtom = Atom.family((id: EnvironmentId | null) =>
    Atom.make(
      (get) =>
        id !== null &&
        get(supportedAtom(id)) &&
        get(configValueAtom(id))?.settings.enableArtifactLibrary === true &&
        get(connectedAtom(id)) &&
        get(list.permissionAtom(id)),
    ),
  );
  const enabledIds = Atom.family((key: string) => {
    const ids = JSON.parse(key) as EnvironmentId[];
    return Atom.make((get) => ids.filter((id) => get(enabledAtom(id))));
  });
  const search = libraryQuery(enabledAtom, (registry, { environmentId, input }: Target<string>) => {
    const group = (kind: "artifact" | "command") =>
      list.run(registry, { environmentId, input: { query: input, kind, limit: 5 } });
    return Effect.all(
      { artifacts: group("artifact"), commands: group("command") },
      { concurrency: 2 },
    ).pipe(
      Effect.map(({ artifacts, commands }) => ({
        artifacts: artifacts.items,
        commands: commands.items,
        indexing: artifacts.indexing || commands.indexing,
        metadataOnly: artifacts.metadataOnly === true || commands.metadataOnly === true,
      })),
    );
  });
  const emptySearch = Atom.make(AsyncResult.initial());
  return {
    supportedAtom,
    offlineAtom,
    save: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifact-library:save",
      tag: WS_METHODS.artifactLibrarySave,
      onSettled: invalidate,
    }),
    manage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifact-library:manage",
      tag: WS_METHODS.artifactLibraryManage,
      onSettled: invalidate,
    }),
    retry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifact-library:retry",
      tag: WS_METHODS.artifactLibraryRetry,
      onSuccess: invalidate,
    }),
    async removalSummary(
      registry: AtomRegistry.AtomRegistry,
      threads: readonly { environmentId: EnvironmentId; id: ThreadId }[],
    ) {
      const totals = { removed: 0, kept: 0, pending: 0 };
      for (const { environmentId, id } of threads) {
        if (!registry.get(supportedAtom(environmentId))) continue;
        const result = await runAtomCommand(registry, removal, {
          environmentId,
          input: { threadId: id },
        });
        if (!AsyncResult.isSuccess(result)) return null;
        totals.removed += result.value.removed;
        totals.kept += result.value.kept;
        totals.pending += result.value.pending;
      }
      return totals;
    },
    canConfigureAtom,
    enabledAtom,
    enabledEnvironmentIdsAtom: (ids: readonly EnvironmentId[]) => enabledIds(JSON.stringify(ids)),
    search: ({
      environmentId,
      query,
    }: {
      readonly environmentId: EnvironmentId | null;
      readonly query: string;
    }): ReturnType<typeof search> => {
      const input = query.trim().slice(0, ARTIFACT_LIBRARY_QUERY_MAX_LENGTH).trimEnd();
      return environmentId && input && !input.startsWith(">")
        ? search({ environmentId, input })
        : emptySearch;
    },
    list: libraryQuery(
      enabledAtom,
      (registry, target: Target<ArtifactLibraryListInput>) => {
        const { cursor, ...firstPage } = target.input;
        const request = list.run(registry, target);
        if (cursor === undefined) return request;
        return request.pipe(
          Effect.catchIf(
            (error) => isLibraryError(error) && error.code === "cursor_expired",
            () => list.run(registry, { environmentId: target.environmentId, input: firstPage }),
          ),
        );
      },
      (input) => input.cursor === undefined,
    ),
    read: libraryQuery(
      enabledAtom,
      (registry, target: Target<ArtifactLibraryReadInput>) => read.run(registry, target),
      (_input, result) =>
        result.item.indexStatus === "indexing" || result.item.saveState === "saving",
    ),
  };
}
