import { expect, it } from "@effect/vitest";
import {
  ARTIFACT_LIBRARY_QUERY_MAX_LENGTH,
  ArtifactLibraryListInput,
  type ArtifactLibrarySaveInput,
  type ArtifactLibraryItem,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestrationMessageContext,
  ProjectId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  projectComposerContextForProvider,
} from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import {
  awaitAtom,
  awaitAtomSettled,
  awaitAtomSuccess,
  dropSocketsSafe,
  makeAtomRuntime,
} from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import {
  artifactLibraryDraftReference,
  artifactLibraryManageActions,
  artifactLibraryPreviewInput,
  artifactLibraryPreviewTarget,
  artifactLibraryRevisionChoices,
  artifactLibraryRestore,
  artifactLibraryRestoreTarget,
  artifactLibraryHistory,
  artifactLibraryHomeSelection,
  artifactLibraryInitialScope,
  artifactLibraryListInput,
  artifactLibraryTarget,
  makeArtifactLibrarySave,
  recentThreadArtifacts,
  showThreadSearchEmptyState,
  threadArtifactLibraryTarget,
  threadArtifactsQuery,
  artifactLibraryThumbnail,
  initialArtifactLibraryVisibleCount,
  nextArtifactLibraryVisibleCount,
} from "./artifactLibrary.ts";
import { createServerEnvironmentAtoms, EnvironmentServers } from "./server.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

const projectId = ProjectId.make("project");
const threadId = ThreadId.make("thread");
const decodeListInput = Schema.decodeUnknownSync(ArtifactLibraryListInput);
const decodeContext = Schema.decodeSync(OrchestrationMessageContext);

it("binds a selected revision to its environment and sends only the referenced record", () => {
  const item: ArtifactLibraryItem = {
    id: "library-id",
    projectId,
    threadId,
    turnItemId: "source",
    kind: "plan",
    title: "Cache [draft]",
    version: 7,
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const environmentId = EnvironmentId.make("one");
  const draft = artifactLibraryDraftReference(environmentId, item, true);
  const { records } = decodeContext(draft.context);
  expect(records).toMatchObject([
    {
      kind: "artifact",
      environmentId,
      projectId,
      artifactId: item.id,
      artifactVersion: 7,
      createSeparately: true,
    },
  ]);
  expect(collectComposerContextReferences(draft.text)).toMatchObject([
    {
      kind: "artifact",
      contextId: records[0]!.contextId,
    },
  ]);
  expect(projectComposerContextForProvider({ text: draft.text, records })).toContain("library-id");
  expect(projectComposerContextForProvider({ text: "@Cache", records })).toBe("@Cache");
  expect(artifactLibraryDraftReference(EnvironmentId.make("two"), item).text).not.toBe(draft.text);
  expect(artifactLibraryDraftReference(environmentId, { ...item, version: 8 }).text).not.toBe(
    draft.text,
  );
});

it("reuses an unanswered file save after a disconnect, then gives the next save its own ID", async () => {
  const environmentId = EnvironmentId.make("server");
  const calls: string[] = [];
  const save = makeArtifactLibrarySave(() => `op-${calls.length}`);
  const item: ArtifactLibraryItem = {
    id: "file",
    projectId,
    threadId,
    turnItemId: "source",
    title: "Report",
    kind: "file",
    version: 1,
    updatedAt: "2026-01-01T00:00:00Z",
  };
  let online = true;
  const run = () =>
    save({
      environmentId,
      threadId,
      source: { kind: "workspace", path: "report.pdf" },
      enabled: () => online,
      submit: async ({ operationId }: ArtifactLibrarySaveInput) => {
        calls.push(operationId);
        if (calls.length > 1) return AsyncResult.success(item);
        online = false;
        return AsyncResult.failure(
          Cause.fail(
            new EnvironmentRpcUnavailableError({
              environmentId,
              outcomeUnknown: true,
              message: "Connection lost",
            }),
          ),
        );
      },
      retry: async () => {
        throw new Error("Must not prompt while offline");
      },
    });
  expect(await run()).toBeNull();
  online = true;
  expect(await run()).toBe(item);
  expect(await run()).toBe(item);
  expect(calls).toEqual(["op-0", "op-0", "op-2"]);
});

it("selects the latest or a matching revision without applying latest actions to older versions", () => {
  const item = {
    id: "plan",
    version: 10,
    matchedVersions: [10, 7],
    projectId,
    threadId,
    turnItemId: "item",
    kind: "plan",
    title: "Plan",
    updatedAt: "2026-01-01T00:00:00Z",
  } as const;
  expect(artifactLibraryRevisionChoices(item)).toEqual([10, 7]);
  const older = { ...item, version: 7 };
  const preview = { item: older, versions: [3, 7, 8, 10], approvedVersions: [8], markdown: "" };
  const saved = { ...older, saveState: "saved" as const };
  expect(artifactLibraryManageActions({ ...preview, item: saved }, 10)).toEqual([
    { action: "approve", id: item.id, version: 7, versions: preview.versions },
  ]);
  expect(
    artifactLibraryManageActions(
      { ...preview, item: { ...saved, version: 8, approved: true } },
      10,
    ),
  ).toEqual([{ action: "unapprove", id: item.id, version: 8, versions: preview.versions }]);
  expect(
    artifactLibraryManageActions({ ...preview, item: { ...saved, savePending: true } }, 10),
  ).toEqual([]);
  expect(
    artifactLibraryManageActions({ item: saved, versions: [7, 10], markdown: "" }, 10),
  ).toEqual([]);
  expect(artifactLibraryRestore({ item: saved, versions: [7, 10], markdown: "" })).toBeNull();
  expect(artifactLibraryHistory(preview, item.version)).toMatchObject({
    latest: 10,
    previous: 3,
    next: 8,
    compare: 10,
  });
  expect(
    artifactLibraryHistory({
      ...preview,
      item: { ...item, version: 12 },
      versions: [7, 8, 10, 11, 12],
    }).latestApproved,
  ).toBe(8);
  const detached = { ...preview, item: { ...saved, detached: true } };
  const environmentId = EnvironmentId.make("one");
  const destination = {
    environmentId,
    projectId,
    id: ThreadId.make("destination"),
    title: "Destination",
    archivedAt: null,
  };
  expect(
    artifactLibraryRestoreTarget(detached, environmentId, [
      { ...destination, environmentId: EnvironmentId.make("two") },
      { ...destination, projectId: ProjectId.make("elsewhere") },
      { ...destination, archivedAt: "2026-01-01T00:00:00Z" },
    ]),
  ).toBeNull();
  expect(artifactLibraryRestoreTarget(detached, environmentId, [destination])?.threadId).toBe(
    destination.id,
  );
  expect(artifactLibraryRestore(preview)).toEqual({
    kind: "restore",
    id: item.id,
    version: 7,
    baseVersion: 10,
  });
  expect(artifactLibraryRestore({ ...preview, item })).toBeNull();
  expect(artifactLibraryRestore({ ...preview, item: { ...older, detached: true } })).toBeNull();
  expect(artifactLibraryRestore({ item: older, markdown: "" })).toBeNull();
  const target = artifactLibraryPreviewTarget(EnvironmentId.make("one"), item, "  cache ");
  expect(artifactLibraryPreviewInput(target, 7)).toEqual({
    id: "plan",
    version: 7,
    query: "cache",
  });
  expect(artifactLibraryPreviewInput(target, 3)).toEqual({ id: "plan", version: 3 });
  expect(artifactLibraryManageActions({ item: { ...item, version: 7 }, markdown: "" }, 10)).toEqual(
    [],
  );
  expect(
    artifactLibraryManageActions({
      item: { ...item, version: 7 },
      versions: [7, 10],
      markdown: "",
    }),
  ).toEqual([]);
});

it("opens the complete thread artifact list on page one without carrying its scope to another server", () => {
  const environmentId = EnvironmentId.make("one");
  const target = threadArtifactLibraryTarget({ environmentId, threadId }, projectId);
  expect(target.environmentId).toBe(environmentId);
  expect(artifactLibraryListInput(target)).toEqual({ threadId, kind: "artifact" });
  expect(artifactLibraryInitialScope(target, false)).toBe("thread");
  expect(artifactLibraryInitialScope(target, false, EnvironmentId.make("two"))).toBe("project");
  expect(artifactLibraryInitialScope({ environmentId, projectId, threadId }, false)).toBe(
    "project",
  );
  expect(artifactLibraryInitialScope({ environmentId, query: "report" }, false)).toBe("all");
});

it("offers Show more when the compact panel hides a second artifact or the server has another page", () => {
  const items = ["report", "image"].map((id) => ({
    id,
    projectId,
    threadId,
    turnItemId: id,
    kind: "file" as const,
    title: id,
    version: 1,
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  const page = (count: number, nextCursor: string | null = null) =>
    AsyncResult.success({
      items: items.slice(0, count),
      nextCursor,
      indexing: false,
      failedCount: 0,
    });
  expect(recentThreadArtifacts(page(0), false)).toBeNull();
  expect(recentThreadArtifacts(page(1), true)).toEqual({ items: [items[0]], hasMore: false });
  expect(recentThreadArtifacts(page(2), false)).toEqual({ items, hasMore: false });
  expect(recentThreadArtifacts(page(2, "next"), false)).toEqual({ items, hasMore: true });
  expect(recentThreadArtifacts(page(2), true)).toEqual({ items: [items[0]], hasMore: true });
});

it("never widens a missing scope or sends an active thread's query to another server", () => {
  const enabled = EnvironmentId.make("enabled");
  const active = { environmentId: EnvironmentId.make("disabled"), projectId, id: threadId };
  expect(artifactLibraryTarget([enabled], active)).toBeNull();
  expect(artifactLibraryListInput({ scope: "project", threadId })).toBeNull();
  expect(artifactLibraryListInput({ scope: "thread", projectId })).toBeNull();
  const query = "a".repeat(ARTIFACT_LIBRARY_QUERY_MAX_LENGTH);
  expect(
    artifactLibraryListInput({ scope: "project", projectId, threadId, query: ` ${query}b` }),
  ).toEqual({ projectId, query });
  expect(artifactLibraryListInput({ scope: "all", projectId, threadId, query: " " })).toEqual({});
  const filters = { kind: "command", agent: "codex", from: "2026-02-01T00:00:00.000Z" } as const;
  expect(artifactLibraryListInput({ scope: "project", projectId, ...filters })).toEqual({
    projectId,
    ...filters,
  });
});

it("hides the empty thread list for Library hits without hiding search errors or progress", () => {
  const complete = { isPending: false, failed: false };
  expect(showThreadSearchEmptyState(complete, [])).toBe(true);
  expect(showThreadSearchEmptyState(complete, ["plan"])).toBe(false);
  expect(showThreadSearchEmptyState({ ...complete, failed: true }, ["plan"])).toBe(true);
  expect(showThreadSearchEmptyState({ ...complete, isPending: true }, ["plan"])).toBe(true);
});

it("keeps mobile Library search on the selected server or asks the user to choose", () => {
  const a = EnvironmentId.make("a");
  const b = EnvironmentId.make("b");
  const projects = [a, b].map((environmentId) => ({ environmentId, projectId }));
  expect(artifactLibraryHomeSelection([a, b], {})).toEqual({
    target: { environmentId: a, pickEnvironment: true },
    searchEnvironmentId: null,
  });
  expect(artifactLibraryHomeSelection([b], {})).toEqual({
    target: { environmentId: b },
    searchEnvironmentId: b,
  });
  expect(artifactLibraryHomeSelection([b], { activeEnvironmentId: a })).toEqual({
    target: null,
    searchEnvironmentId: a,
  });
  expect(artifactLibraryHomeSelection([b], { environmentId: a, projects })).toEqual({
    target: null,
    searchEnvironmentId: a,
  });
  expect(artifactLibraryHomeSelection([a, b], { activeEnvironmentId: b, projects }).target).toEqual(
    projects[1],
  );
  expect(
    artifactLibraryHomeSelection([a, b], { activeEnvironmentId: b, environmentId: a, projects })
      .target,
  ).toEqual(projects[0]);
  expect(
    artifactLibraryHomeSelection([a, b], { activeEnvironmentId: a, projects: projects.slice(1) }),
  ).toEqual({ target: projects[1], searchEnvironmentId: b });
  expect(artifactLibraryHomeSelection([a, b], { activeEnvironmentId: a, projects: [] })).toEqual({
    target: null,
    searchEnvironmentId: null,
  });
});

it.effect(
  "isolates identical IDs, restarts stale pages and clears a preview mid-read on disable",
  () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, enableArtifactLibrary: true };
    const serverConfig = { artifactLibrary: true, settings };
    const first = Story.Host.define("one", {
      httpBaseUrl: "https://one.example.test",
      serverConfig,
      defaultScopes: [AuthOrchestrationReadScope],
    });
    const second = Story.Host.define("two", {
      httpBaseUrl: "https://two.example.test",
      serverConfig,
    });
    const hosts = [first, second];
    const item = {
      id: "same",
      projectId,
      threadId,
      turnItemId: "item",
      version: 1,
      kind: "plan",
      title: "A plan",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    return Story.make({ name: "artifact-library", hosts })(
      ...hosts.flatMap((host) => [
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host),
      ]),
      Story.do("read, refresh and revoke access", (state) =>
        Effect.gen(function* () {
          const runtime = yield* makeAtomRuntime(state, EnvironmentServers.layer());
          const sessions = createEnvironmentSessionAtoms(runtime);
          const { artifactLibrary: library } = createServerEnvironmentAtoms(runtime, {
            initialConfigValueAtom: sessions.initialConfigValueAtom,
          });
          const registry = state.atomRegistry;
          const firstHost = state.host(first);
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let reads = 0;
          const mountPreview = (host: typeof first) => {
            state.host(host).setRpcHandler(WS_METHODS.artifactLibraryRead, ({ socket, request }) =>
              Effect.gen(function* () {
                const revision = host === first ? ++reads : 1;
                if (revision === 2) {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                socket.sendExitSuccess(request.id, {
                  item,
                  markdown: `${host.environmentId}-${revision}`,
                });
              }),
            );
            const atom = library.read({
              environmentId: host.environmentId,
              input: { id: item.id },
            });
            registry.mount(atom);
            return atom;
          };
          const one = mountPreview(first);
          const two = mountPreview(second);
          expect((yield* awaitAtomSuccess(registry, one)).markdown).toBe("one-1");
          expect((yield* awaitAtomSuccess(registry, two)).markdown).toBe("two-1");
          expect(registry.get(library.canConfigureAtom(first.environmentId))).toBe(false);
          expect(registry.get(library.canConfigureAtom(second.environmentId))).toBe(true);
          const enabled = library.enabledEnvironmentIdsAtom(
            hosts.map((host) => host.environmentId),
          );
          registry.mount(enabled);
          expect(registry.get(enabled)).toEqual([first.environmentId, second.environmentId]);

          const requests: ArtifactLibraryListInput[] = [];
          firstHost.setRpcHandler(WS_METHODS.artifactLibraryList, ({ socket, request }) =>
            Effect.sync(() => {
              const page = decodeListInput(request.payload);
              requests.push(page);
              if (page.cursor) {
                socket.sendExitFail(request.id, {
                  _tag: "ArtifactLibraryError",
                  code: "cursor_expired",
                  message: "Refresh",
                });
              } else {
                socket.sendExitSuccess(request.id, {
                  items: [item],
                  nextCursor: null,
                  indexing: false,
                  failedCount: 0,
                });
              }
            }),
          );
          const input = { projectId, query: "resize" };
          const page = library.list({
            environmentId: first.environmentId,
            input: { ...input, cursor: "expired" },
          });
          registry.mount(page);
          expect((yield* awaitAtomSettled(registry, page))._tag).toBe("Success");
          expect(requests).toEqual([{ ...input, cursor: "expired" }, input]);

          const global = library.search({ environmentId: first.environmentId, query: " resize " });
          expect(registry.get(library.search({ environmentId: null, query: "resize" }))._tag).toBe(
            "Initial",
          );
          expect(
            registry.get(library.search({ environmentId: first.environmentId, query: "> resize" }))
              ._tag,
          ).toBe("Initial");
          registry.mount(global);
          const groups = yield* awaitAtomSuccess(registry, global);
          expect(requests.slice(2)).toEqual([
            { query: "resize", kind: "artifact", limit: 5 },
            { query: "resize", kind: "command", limit: 5 },
          ]);
          expect(groups.artifacts[0]?.title).toBe("A plan");
          const recent = library.list(
            threadArtifactsQuery({ environmentId: first.environmentId, threadId }),
          );
          registry.mount(recent);
          expect((yield* awaitAtomSuccess(registry, recent)).items).toEqual([item]);
          expect(requests.at(-1)).toEqual({ threadId, kind: "artifact", limit: 2 });
          const ref = artifactLibraryDraftReference(first.environmentId, {
            ...item,
            kind: "command",
            title: "gcloud container clusters resize",
          });
          expect(ref.context.records[0]).toMatchObject({
            artifactId: item.id,
            environmentId: first.environmentId,
            artifactVersion: 1,
          });
          expect(ref.text).not.toContain("gcloud");

          registry.refresh(one);
          yield* Deferred.await(started);
          const setEnabled = (enableArtifactLibrary: boolean) =>
            firstHost.pushServerConfig({
              version: 1,
              type: "settingsUpdated",
              payload: { settings: { ...settings, enableArtifactLibrary } },
            });
          const removalTargets = ["archived", "side-chat"].map((id) => ({
            environmentId: first.environmentId,
            id: ThreadId.make(id),
          }));
          firstHost.setRpcHandler(WS_METHODS.artifactLibraryRemoval, ({ socket, request }) =>
            Effect.sync(() =>
              socket.sendExitSuccess(request.id, { removed: 1, kept: 0, pending: 0 }),
            ),
          );
          const preview = () =>
            Effect.promise(() => library.removalSummary(registry, removalTargets));
          expect(yield* preview()).toEqual({ removed: 2, kept: 0, pending: 0 });
          setEnabled(false);
          yield* awaitAtom(registry, one, AsyncResult.isInitial);
          expect(yield* preview()).toEqual({ removed: 2, kept: 0, pending: 0 });
          expect(registry.get(page)._tag).toBe("Initial");
          expect(recentThreadArtifacts(registry.get(recent), false)).toBeNull();
          expect(registry.get(global)._tag).toBe("Initial");
          expect(registry.get(enabled)).toEqual([second.environmentId]);
          yield* Deferred.succeed(release, undefined);
          setEnabled(true);
          expect((yield* awaitAtomSuccess(registry, one)).markdown).toBe("one-3");

          firstHost.setGrantedScopes([AuthSettingsWriteScope]);
          const session = sessions.sessionStateAtom(first.environmentId);
          registry.refresh(session);
          yield* awaitAtomSuccess(
            registry,
            session,
            (value) => value.scopes?.includes(AuthSettingsWriteScope) === true,
          );
          expect(registry.get(one)._tag).toBe("Initial");
          expect(recentThreadArtifacts(registry.get(recent), false)).toBeNull();
          expect(registry.get(enabled)).toEqual([second.environmentId]);
          expect(AsyncResult.getOrThrow(registry.get(two)).markdown).toBe("two-1");

          const olderServer = state.host(second);
          const { artifactLibrary: _capability, ...legacy } = olderServer.serverConfig;
          olderServer.pushServerConfig({ version: 1, type: "snapshot", config: legacy });
          yield* awaitAtom(registry, two, AsyncResult.isInitial);
          expect(registry.get(library.supportedAtom(second.environmentId))).toBe(false);
          expect(registry.get(enabled)).toEqual([]);

          const offline = library.offlineAtom(second.environmentId);
          registry.mount(offline);
          expect(registry.get(offline)).toBe(false);
          olderServer.pushServerConfig({
            version: 1,
            type: "snapshot",
            config: { ...legacy, artifactLibrary: true },
          });
          yield* awaitAtomSuccess(registry, two);
          yield* dropSocketsSafe(olderServer, { code: 1012 });
          yield* state.awaitState(second.environmentId, (s) => s.phase === "backoff", "backoff");
          yield* awaitAtom(registry, two, AsyncResult.isInitial);
          expect(registry.get(enabled)).toEqual([]);
          expect(registry.get(offline)).toBe(true);
        }),
      ),
    );
  },
);

it("returns thumbnail resources only for previewable image files within the size cap", () => {
  const base: ArtifactLibraryItem = {
    id: "img-1",
    projectId,
    threadId,
    turnItemId: "source",
    kind: "file",
    title: "render.png",
    fileName: "render.png",
    mimeType: "image/png",
    sizeBytes: 2_048,
    version: 3,
    updatedAt: "2026-01-01T00:00:00Z",
  };

  expect(artifactLibraryThumbnail(base)).toEqual({
    resource: {
      _tag: "artifact-version",
      id: "img-1",
      version: 3,
      disposition: "inline",
    },
    name: "render.png",
    mimeType: "image/png",
    preview: "image",
  });
  expect(artifactLibraryThumbnail({ ...base, sizeBytes: 11 * 1024 * 1024 })).toBeNull();
  expect(artifactLibraryThumbnail({ ...base, mimeType: "application/pdf" })).toBeNull();
  expect(artifactLibraryThumbnail({ ...base, kind: "plan" })).toBeNull();
  expect(artifactLibraryThumbnail({ ...base, saveState: "missing" })).toBeNull();
});

it("caps the initial visible Library rows and expands for deep selections", () => {
  const items = Array.from({ length: 25 }, (_, index) => ({
    id: `item-${index}`,
  }));

  expect(initialArtifactLibraryVisibleCount(items)).toBe(10);
  expect(initialArtifactLibraryVisibleCount(items, "item-4")).toBe(10);
  expect(initialArtifactLibraryVisibleCount(items, "item-14")).toBe(15);
  expect(initialArtifactLibraryVisibleCount(items.slice(0, 6))).toBe(6);
  expect(nextArtifactLibraryVisibleCount(10, 25)).toBe(20);
  expect(nextArtifactLibraryVisibleCount(20, 25)).toBe(25);
});
