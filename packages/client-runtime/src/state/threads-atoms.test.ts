import {
  EnvironmentId,
  EventId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadStreamItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import { THREAD_SNAPSHOT_IDLE_TTL_MS } from "./threadRetention.ts";
import {
  createEnvironmentThreadStateAtoms,
  type EnvironmentThreadState,
  type ThreadResumePrewarmCandidate,
} from "./threads.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const THREAD_ID = v2ThreadId;
const THREAD: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  thread: { ...v2Projection.thread, title: "Cached thread" },
};
const SNAPSHOT: OrchestrationV2ThreadDetailSnapshot = { snapshotSequence: 7, projection: THREAD };

const makeThreadSnapshot = (
  id: string,
  title: string,
  sequence: number,
): OrchestrationV2ThreadDetailSnapshot => {
  const threadId = ThreadId.make(id);
  return {
    snapshotSequence: sequence,
    projection: {
      ...v2Projection,
      thread: { ...v2Projection.thread, id: threadId, title },
    },
  };
};

const makeHarness = Effect.fn("TestThreadAtoms.makeHarness")(function* (options?: {
  readonly snapshot?: OrchestrationV2ThreadDetailSnapshot;
  readonly snapshotsByThread?: ReadonlyMap<ThreadId, OrchestrationV2ThreadDetailSnapshot>;
  readonly diskSnapshots?: ReadonlyMap<ThreadId, OrchestrationV2ThreadDetailSnapshot>;
  readonly loadThreadGate?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly socketSnapshot?: false;
  readonly maxRetainedThreads?: number;
}) {
  const subscriptions = yield* Queue.unbounded<{
    readonly threadId: ThreadId;
    readonly afterSequence: number | undefined;
    readonly events: Queue.Queue<OrchestrationV2ThreadStreamItem>;
    readonly closed: Deferred.Deferred<void>;
  }>();
  const olderLoads = yield* Queue.unbounded<{
    readonly cursor: string | null;
    readonly response: Deferred.Deferred<OrchestrationV2ThreadHistoryPage>;
    readonly closed: Deferred.Deferred<void>;
  }>();
  const snapshot = options?.snapshot ?? SNAPSHOT;
  let httpLoads = 0;
  let diskLoads = 0;
  let opened = 0;
  let active = 0;
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: {
      readonly threadId: ThreadId;
      readonly afterSequence?: number;
    }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const closed = yield* Deferred.make<void>();
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              opened += 1;
              active += 1;
            }),
            () =>
              Effect.sync(() => {
                active -= 1;
              }).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
          );
          yield* Queue.offer(subscriptions, {
            threadId: input.threadId,
            afterSequence: input.afterSequence,
            events,
            closed,
          });
          // Like a paging server, a fresh subscribe opens with the bounded snapshot.
          const resolvedSnapshot = options?.snapshotsByThread?.get(input.threadId) ?? snapshot;
          if (input.afterSequence === undefined && options?.socketSnapshot !== false) {
            yield* Queue.offer(events, { kind: "snapshot", ...resolvedSnapshot });
          }
          return Stream.fromQueue(events);
        }),
      ),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.succeed({
      threadResumeCompletionMarker: true,
      threadSnapshotPagination: true,
    } as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.some({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        httpBaseUrl: TARGET.httpBaseUrl,
        socketUrl: TARGET.wsBaseUrl,
        httpAuthorization: null,
        target: TARGET,
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map(),
    ),
    networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
    start: Effect.void,
    register: () => Effect.die("Unexpected environment registration"),
    relayGeneration: Effect.succeed(0),
    assertKnownAddress: () => Effect.die("Unexpected address check"),
    reconcilePlatform: () => Effect.die("Unexpected environment reconciliation"),
    remove: () => Effect.die("Unexpected environment removal"),
    removeRoute: () => Effect.die("Unexpected route removal"),
    reorderRoutes: () => Effect.die("Unexpected route reorder"),
    followServerLabel: () => Effect.succeedNone,
    removeRelayEnvironments: () => Effect.die("Unexpected environment removal"),
    retryNow: () => Effect.void,
    setEnabled: () => Effect.die("Unexpected environment toggle"),
    setPinned: () => Effect.die("Unexpected environment pin"),
    setCompatibility: () => Effect.die("Unexpected compatibility update"),
    state: () => SubscriptionRef.get(supervisor.state),
    stateChanges: () => SubscriptionRef.changes(supervisor.state),
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    runStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  });
  const historyController = yield* Effect.service(
    ThreadHistoryController.ThreadHistoryController,
  ).pipe(Effect.provide(ThreadHistoryController.layer));
  const historyHttpClient = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const response = yield* Deferred.make<OrchestrationV2ThreadHistoryPage>();
      const closed = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
      yield* Queue.offer(olderLoads, { cursor: url.searchParams.get("cursor"), response, closed });
      const page = yield* Deferred.await(response);
      return HttpClientResponse.fromWeb(request, Response.json(page));
    }).pipe(Effect.scoped),
  );
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(ThreadHistoryController.ThreadHistoryController, historyController),
      Layer.succeed(HttpClient.HttpClient, historyHttpClient),
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.succeed(
        Persistence.EnvironmentCacheStore,
        Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedNone,
          saveShell: () => Effect.void,
          loadThread: (_environmentId, threadId) =>
            Effect.gen(function* () {
              diskLoads += 1;
              if (options?.loadThreadGate !== undefined) {
                yield* options.loadThreadGate(threadId);
              }
              return Option.fromUndefinedOr(options?.diskSnapshots?.get(threadId));
            }),
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ThreadSnapshotLoader.ThreadSnapshotLoader,
        ThreadSnapshotLoader.ThreadSnapshotLoader.of({
          load: (_prepared, threadId) =>
            Effect.sync(() => {
              httpLoads += 1;
              if (options?.socketSnapshot === false) {
                return { _tag: "unavailable" as const };
              }
              const resolved =
                options?.snapshotsByThread !== undefined
                  ? options.snapshotsByThread.get(threadId)
                  : snapshot;
              if (resolved === undefined) {
                return { _tag: "unavailable" as const };
              }
              return {
                _tag: "present" as const,
                snapshot: resolved,
                ...(resolved.historyCursor === undefined
                  ? {}
                  : {
                      history: {
                        historyCursor: resolved.historyCursor,
                        hasMoreHistory: resolved.hasMoreHistory ?? false,
                        latestLocalTurnOrdinal: resolved.latestLocalTurnOrdinal ?? null,
                      },
                    }),
              };
            }),
        }),
      ),
    ),
  );
  const raw = createEnvironmentThreadStateAtoms(
    runtime,
    options?.maxRetainedThreads === undefined
      ? undefined
      : { maxRetainedThreads: options.maxRetainedThreads },
  );
  const details = createEnvironmentThreadDetailAtoms(raw.stateAtom);
  const ref = { environmentId: TARGET.environmentId, threadId: THREAD_ID };
  const stateAtom = details.stateAtom(ref);
  const stateAtomFor = (threadId: ThreadId) =>
    details.stateAtom({ environmentId: TARGET.environmentId, threadId });
  const makeRegistry = Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make({ defaultIdleTTL: 60_000, timeoutResolution: 1 })),
    (registry) => Effect.sync(() => registry.dispose()),
  );
  const registry = yield* makeRegistry;

  return {
    registry,
    makeRegistry,
    rawAtoms: raw,
    stateAtom,
    stateAtomFor,
    details,
    ref,
    subscriptions,
    olderLoads,
    replaceSession: SubscriptionRef.set(supervisor.session, Option.some({ ...session })),
    entries: environmentRegistry.entries,
    loadEarlier: () => historyController.loadEarlier(TARGET.environmentId, THREAD_ID),
    counts: () => ({ httpLoads, diskLoads, opened, active }),
  };
});

function observeState(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<EnvironmentThreadState>,
  predicate: (state: EnvironmentThreadState) => boolean,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

function currentThread(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<EnvironmentThreadState>,
) {
  return Option.getOrThrow(registry.get(atom).data);
}

describe("createEnvironmentThreadStateAtoms", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.effect("keeps warm data and resumes a completed cursor without loading another snapshot", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const unmount = h.registry.mount(h.stateAtom);
      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(first.events, {
        kind: "event",
        sequence: 8,
        event: {
          id: EventId.make("metadata-1"),
          type: "thread.metadata-updated",
          threadId: THREAD_ID,
          occurredAt: THREAD.thread.updatedAt,
          payload: { ...THREAD.thread, title: "Retained title" },
        },
      });
      yield* Queue.offer(first.events, { kind: "synchronized" });
      yield* observeState(h.registry, h.stateAtom, (state) => state.status === "live");
      const before = currentThread(h.registry, h.stateAtom);
      unmount();
      yield* Deferred.await(first.closed);
      const remount = h.registry.mount(h.stateAtom);
      expect(currentThread(h.registry, h.stateAtom)).toBe(before);
      const next = yield* Queue.take(h.subscriptions);
      expect(next.afterSequence).toBe(8);
      expect(h.counts()).toEqual({ httpLoads: 1, diskLoads: 1, opened: 2, active: 1 });
      remount();
      yield* Deferred.await(next.closed);
    }),
  );

  it.effect("cancels older-page work on unmount and permits it again on a warm return", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        snapshot: {
          ...SNAPSHOT,
          historyCursor: "older-1",
          hasMoreHistory: true,
        },
      });
      const unmount = h.registry.mount(h.stateAtom);
      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(first.events, { kind: "synchronized" });
      yield* observeState(h.registry, h.stateAtom, (state) => state.status === "live");
      const loading = yield* h.loadEarlier().pipe(Effect.forkScoped);
      const older = yield* Queue.take(h.olderLoads);
      expect(h.registry.get(h.stateAtom).history.loading).toBe(true);
      unmount();
      yield* Deferred.await(first.closed);
      yield* Deferred.await(older.closed);
      yield* Fiber.await(loading);
      const remount = h.registry.mount(h.stateAtom);
      const next = yield* Queue.take(h.subscriptions);
      expect(h.registry.get(h.stateAtom).history.loading).toBe(false);
      const retrying = yield* h.loadEarlier().pipe(Effect.forkScoped);
      const retried = yield* Queue.take(h.olderLoads);
      expect(retried.cursor).toBe("older-1");
      expect(h.counts().httpLoads).toBe(1);
      remount();
      yield* Deferred.await(next.closed);
      yield* Deferred.await(retried.closed);
      yield* Fiber.await(retrying);
    }),
  );

  it.effect(
    "opens from the bounded socket snapshot when HTTP is unavailable and merges older history",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ socketSnapshot: false });
        const unmount = h.registry.mount(h.stateAtom);
        const subscription = yield* Queue.take(h.subscriptions);
        expect(subscription.afterSequence).toBeUndefined();

        yield* Queue.offer(subscription.events, {
          kind: "snapshot",
          snapshotSequence: 12,
          projection: THREAD,
          historyCursor: "socket-older-1",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 4,
        });
        yield* Queue.offer(subscription.events, { kind: "synchronized" });
        yield* observeState(
          h.registry,
          h.stateAtom,
          (state) => state.status === "live" && state.history.historyCursor === "socket-older-1",
        );

        const loading = yield* h.loadEarlier().pipe(Effect.forkScoped);
        const request = yield* Queue.take(h.olderLoads);
        expect(request.cursor).toBe("socket-older-1");
        const olderItem = {
          id: TurnItemId.make("socket-fallback-older-item"),
          type: "command_execution" as const,
          threadId: THREAD_ID,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed" as const,
          title: "Earlier command",
          input: "pwd",
          output: "/workspace",
          exitCode: 0,
          startedAt: THREAD.thread.createdAt,
          completedAt: THREAD.thread.createdAt,
          updatedAt: THREAD.thread.createdAt,
        };
        yield* Deferred.succeed(request.response, {
          snapshotSequence: 12,
          items: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: THREAD_ID,
              sourceItemId: olderItem.id,
              item: olderItem,
            },
          ],
          nextCursor: null,
          hasMoreHistory: false,
        });
        expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });

        const state = h.registry.get(h.stateAtom);
        expect(
          Option.getOrThrow(state.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([olderItem.id]);
        expect(state.history).toMatchObject({
          historyCursor: null,
          hasMoreHistory: false,
          loading: false,
          error: null,
          expanded: true,
          latestLocalTurnOrdinal: 4,
        });
        expect(h.counts().httpLoads).toBe(1);

        unmount();
        yield* Deferred.await(subscription.closed);
      }),
  );

  it.effect(
    "retains recent threads in the LRU past idle TTL and evicts displaced entries after TTL",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const t1 = makeThreadSnapshot("thread-lru-1", "Thread 1", 11);
        const t2 = makeThreadSnapshot("thread-lru-2", "Thread 2", 22);
        const t3 = makeThreadSnapshot("thread-lru-3", "Thread 3", 33);
        const h = yield* makeHarness({
          maxRetainedThreads: 2,
          snapshotsByThread: new Map([
            [t1.projection.thread.id, t1],
            [t2.projection.thread.id, t2],
            [t3.projection.thread.id, t3],
          ]),
        });

        const visit = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const atom = h.stateAtomFor(threadId);
            const unmount = h.registry.mount(atom);
            const sub = yield* Queue.take(h.subscriptions);
            yield* Queue.offer(sub.events, { kind: "synchronized" });
            yield* observeState(h.registry, atom, (state) => state.status === "live");
            unmount();
            yield* Deferred.await(sub.closed);
            return sub;
          });

        yield* visit(t1.projection.thread.id);
        yield* visit(t2.projection.thread.id);
        const loadsAfterInitial = h.counts().diskLoads;

        // Advance past the 5-minute idle TTL: both threads remain pinned by the 2-slot LRU.
        vi.advanceTimersByTime(THREAD_SNAPSHOT_IDLE_TTL_MS + 10_000);

        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        expect(Option.getOrThrow(h.registry.get(atom1).data).thread.title).toBe("Thread 1");
        const sub1 = yield* Queue.take(h.subscriptions);
        expect(sub1.afterSequence).toBe(11);
        yield* Queue.offer(sub1.events, { kind: "synchronized" });
        yield* observeState(h.registry, atom1, (state) => state.status === "live");
        unmount1();
        yield* Deferred.await(sub1.closed);
        expect(h.counts().diskLoads).toBe(loadsAfterInitial);

        // T1 was promoted to MRU above, so visiting T3 displaces T2 from the 2-slot LRU.
        yield* visit(t3.projection.thread.id);

        // Once displaced, T2 expires after its idle TTL while T1 and T3 stay retained.
        vi.advanceTimersByTime(THREAD_SNAPSHOT_IDLE_TTL_MS + 10_000);

        const unmount1Again = h.registry.mount(atom1);
        expect(Option.getOrThrow(h.registry.get(atom1).data).thread.title).toBe("Thread 1");
        const sub1Again = yield* Queue.take(h.subscriptions);
        expect(sub1Again.afterSequence).toBe(11);
        unmount1Again();
        yield* Deferred.await(sub1Again.closed);

        const atom3 = h.stateAtomFor(t3.projection.thread.id);
        const unmount3Again = h.registry.mount(atom3);
        expect(Option.getOrThrow(h.registry.get(atom3).data).thread.title).toBe("Thread 3");
        const sub3Again = yield* Queue.take(h.subscriptions);
        expect(sub3Again.afterSequence).toBe(33);
        unmount3Again();
        yield* Deferred.await(sub3Again.closed);

        const atom2 = h.stateAtomFor(t2.projection.thread.id);
        const unmount2Again = h.registry.mount(atom2);
        expect(Option.isNone(h.registry.get(atom2).data)).toBe(true);
        const sub2Again = yield* Queue.take(h.subscriptions);
        expect(sub2Again.afterSequence).toBe(t2.snapshotSequence);
        unmount2Again();
        yield* Deferred.await(sub2Again.closed);
      }),
  );

  it.effect(
    "prewarms top recent non-archived threads from disk cache without opening subscriptions",
    () =>
      Effect.gen(function* () {
        const t1 = makeThreadSnapshot("thread-prewarm-1", "Newest active", 101);
        const t2 = makeThreadSnapshot("thread-prewarm-2", "Second active", 102);
        const t3 = makeThreadSnapshot("thread-prewarm-3", "Archived newest", 103);
        const t4 = makeThreadSnapshot("thread-prewarm-4", "Older active", 104);
        const h = yield* makeHarness({
          diskSnapshots: new Map([
            [t1.projection.thread.id, t1],
            [t2.projection.thread.id, t2],
            [t3.projection.thread.id, t3],
            [t4.projection.thread.id, t4],
          ]),
        });

        const shellsAtom = Atom.make([
          {
            environmentId: TARGET.environmentId,
            id: t4.projection.thread.id,
            updatedAt: "2026-04-01T01:00:00.000Z",
            archivedAt: null,
          },
          {
            environmentId: TARGET.environmentId,
            id: t3.projection.thread.id,
            updatedAt: "2026-04-01T04:00:00.000Z",
            archivedAt: "2026-04-01T04:00:00.000Z",
          },
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T03:00:00.000Z",
            archivedAt: null,
          },
          {
            environmentId: TARGET.environmentId,
            id: t2.projection.thread.id,
            updatedAt: "2026-04-01T02:00:00.000Z",
            archivedAt: null,
          },
        ]);

        const prewarmAtom = h.rawAtoms.createPrewarmAtom({
          threadsAtom: shellsAtom,
          limit: 2,
        });
        const unmountPrewarm = h.registry.mount(prewarmAtom);
        const prewarmResult = yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
          Stream.filter(AsyncResult.isSuccess),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(prewarmResult.value).toBe(2);
        expect(h.counts()).toEqual({ httpLoads: 0, diskLoads: 2, opened: 0, active: 0 });

        // Shell updates that keep the same top-2 must not walk deeper into older threads.
        h.registry.set(shellsAtom, [...h.registry.get(shellsAtom)]);
        expect(h.counts().diskLoads).toBe(2);

        // Opening a prewarmed thread renders remembered messages synchronously with zero extra disk loads.
        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        const initial1 = h.registry.get(atom1);
        expect(initial1.status === "cached" || initial1.status === "synchronizing").toBe(true);
        expect(Option.getOrThrow(initial1.data).thread.title).toBe("Newest active");
        const sub1 = yield* Queue.take(h.subscriptions);
        expect(sub1.afterSequence).toBe(101);
        expect(h.counts().diskLoads).toBe(2);
        unmount1();
        yield* Deferred.await(sub1.closed);

        // Older non-top thread was not prewarmed.
        const loadsBefore4 = h.counts().diskLoads;
        const atom4 = h.stateAtomFor(t4.projection.thread.id);
        const unmount4 = h.registry.mount(atom4);
        expect(h.counts().diskLoads).toBe(loadsBefore4 + 1);
        const sub4 = yield* Queue.take(h.subscriptions);
        unmount4();
        yield* Deferred.await(sub4.closed);

        unmountPrewarm();
      }),
  );

  it.effect(
    "prewarming does not evict user-visited threads or overwrite a thread opened live",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const gate = yield* Deferred.make<void>();
        const prewarmStarted = yield* Deferred.make<void>();
        const t1 = makeThreadSnapshot("thread-race-1", "Stale disk title", 5);
        const live1 = makeThreadSnapshot("thread-race-1", "Live server title", 9);
        const t2 = makeThreadSnapshot("thread-race-2", "Visited 2", 6);
        const t3 = makeThreadSnapshot("thread-race-3", "Unvisited 3", 7);
        let firstLoadGated = false;
        const h = yield* makeHarness({
          maxRetainedThreads: 2,
          snapshotsByThread: new Map([
            [t1.projection.thread.id, live1],
            [t2.projection.thread.id, t2],
            [t3.projection.thread.id, t3],
          ]),
          diskSnapshots: new Map([
            [t1.projection.thread.id, t1],
            [t3.projection.thread.id, t3],
          ]),
          loadThreadGate: (threadId) => {
            if (threadId === t1.projection.thread.id && !firstLoadGated) {
              firstLoadGated = true;
              return Deferred.succeed(prewarmStarted, undefined).pipe(
                Effect.andThen(Deferred.await(gate)),
              );
            }
            return Effect.void;
          },
        });

        const shellsAtom = Atom.make([
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T03:00:00.000Z",
            archivedAt: null,
          },
        ]);
        const prewarmAtom = h.rawAtoms.createPrewarmAtom({ threadsAtom: shellsAtom, limit: 2 });
        const unmountPrewarm = h.registry.mount(prewarmAtom);
        yield* Deferred.await(prewarmStarted);

        // User opens T1 live while prewarm is still reading the stale disk entry.
        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        const sub1 = yield* Queue.take(h.subscriptions);
        yield* Queue.offer(sub1.events, { kind: "snapshot", ...live1 });
        yield* Queue.offer(sub1.events, { kind: "synchronized" });
        yield* observeState(h.registry, atom1, (state) => state.status === "live");
        expect(Option.getOrThrow(h.registry.get(atom1).data).thread.title).toBe(
          "Live server title",
        );

        // Release the stale disk read: it must not overwrite the live resume snapshot.
        yield* Deferred.succeed(gate, undefined);
        yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
          Stream.filter(AsyncResult.isSuccess),
          Stream.runHead,
        );
        unmount1();
        yield* Deferred.await(sub1.closed);

        const remount1 = h.registry.mount(atom1);
        expect(Option.getOrThrow(h.registry.get(atom1).data).thread.title).toBe(
          "Live server title",
        );
        const sub1Again = yield* Queue.take(h.subscriptions);
        expect(sub1Again.afterSequence).toBe(9);
        remount1();
        yield* Deferred.await(sub1Again.closed);

        // Fill the 2-slot LRU with T2 as well, then offer T3 to prewarm: T1 and T2 must not be evicted.
        const atom2 = h.stateAtomFor(t2.projection.thread.id);
        const unmount2 = h.registry.mount(atom2);
        const sub2 = yield* Queue.take(h.subscriptions);
        yield* Queue.offer(sub2.events, { kind: "synchronized" });
        yield* observeState(h.registry, atom2, (state) => state.status === "live");
        unmount2();
        yield* Deferred.await(sub2.closed);

        h.registry.set(shellsAtom, [
          {
            environmentId: TARGET.environmentId,
            id: t3.projection.thread.id,
            updatedAt: "2026-04-01T05:00:00.000Z",
            archivedAt: null,
          },
          ...h.registry.get(shellsAtom),
        ]);
        vi.advanceTimersByTime(THREAD_SNAPSHOT_IDLE_TTL_MS + 10_000);

        const check1 = h.registry.mount(atom1);
        expect(Option.getOrThrow(h.registry.get(atom1).data).thread.title).toBe(
          "Live server title",
        );
        const checkSub1 = yield* Queue.take(h.subscriptions);
        check1();
        yield* Deferred.await(checkSub1.closed);

        const loadsBefore3 = h.counts().diskLoads;
        const check3 = h.registry.mount(h.stateAtomFor(t3.projection.thread.id));
        expect(h.counts().diskLoads).toBe(loadsBefore3 + 1);
        const checkSub3 = yield* Queue.take(h.subscriptions);
        check3();
        yield* Deferred.await(checkSub3.closed);

        unmountPrewarm();
      }),
  );

  it.effect("releases LRU retention on thread deletion", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const t1 = makeThreadSnapshot("thread-del-1", "Will delete", 15);
      const h = yield* makeHarness({
        maxRetainedThreads: 1,
        snapshotsByThread: new Map([[t1.projection.thread.id, t1]]),
      });

      const atom1 = h.stateAtomFor(t1.projection.thread.id);
      const unmount1 = h.registry.mount(atom1);
      const sub1 = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(sub1.events, { kind: "synchronized" });
      yield* observeState(h.registry, atom1, (state) => state.status === "live");
      yield* Queue.offer(sub1.events, {
        kind: "event",
        sequence: 16,
        event: {
          id: EventId.make("del-1"),
          type: "thread.deleted",
          threadId: t1.projection.thread.id,
          occurredAt: t1.projection.thread.updatedAt,
          payload: {
            ...t1.projection.thread,
            updatedAt: t1.projection.thread.updatedAt,
            deletedAt: t1.projection.thread.updatedAt,
          },
        },
      });
      yield* observeState(h.registry, atom1, (state) => state.status === "deleted");
      unmount1();
      yield* Deferred.await(sub1.closed);

      // Deleted thread was released from LRU and expires after idle TTL.
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
      yield* Effect.promise(() =>
        vi.advanceTimersByTimeAsync(THREAD_SNAPSHOT_IDLE_TTL_MS + 10_000),
      );
      const remount1 = h.registry.mount(atom1);
      expect(h.registry.get(atom1).status).not.toBe("deleted");
      const sub1Again = yield* Queue.take(h.subscriptions);
      remount1();
      yield* Deferred.await(sub1Again.closed);
    }),
  );

  it.effect("enforces one boot prewarm budget across multiple shell updates", () =>
    Effect.gen(function* () {
      const t1 = makeThreadSnapshot("thread-budget-1", "Budget 1", 11);
      const t2 = makeThreadSnapshot("thread-budget-2", "Budget 2", 12);
      const t3 = makeThreadSnapshot("thread-budget-3", "Budget 3", 13);
      const t4 = makeThreadSnapshot("thread-budget-4", "Budget 4", 14);
      const h = yield* makeHarness({
        maxRetainedThreads: 4,
        diskSnapshots: new Map([
          [t1.projection.thread.id, t1],
          [t2.projection.thread.id, t2],
          [t3.projection.thread.id, t3],
          [t4.projection.thread.id, t4],
        ]),
      });

      const shellsAtom = Atom.make<
        ReadonlyArray<{
          readonly environmentId: EnvironmentId;
          readonly id: ThreadId;
          readonly updatedAt: string;
          readonly archivedAt: string | null;
        }>
      >([
        {
          environmentId: TARGET.environmentId,
          id: t1.projection.thread.id,
          updatedAt: "2026-04-01T01:00:00.000Z",
          archivedAt: null,
        },
        {
          environmentId: TARGET.environmentId,
          id: t2.projection.thread.id,
          updatedAt: "2026-04-01T02:00:00.000Z",
          archivedAt: null,
        },
      ]);

      const prewarmAtom = h.rawAtoms.createPrewarmAtom({ threadsAtom: shellsAtom, limit: 2 });
      const unmountPrewarm = h.registry.mount(prewarmAtom);
      yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
        Stream.filter((result) => AsyncResult.isSuccess(result) && result.value === 2),
        Stream.runHead,
      );
      expect(h.counts().diskLoads).toBe(2);

      // A second shell update with newer threads must not spend another boot prewarm budget.
      h.registry.set(shellsAtom, [
        {
          environmentId: TARGET.environmentId,
          id: t3.projection.thread.id,
          updatedAt: "2026-04-01T03:00:00.000Z",
          archivedAt: null,
        },
        {
          environmentId: TARGET.environmentId,
          id: t4.projection.thread.id,
          updatedAt: "2026-04-01T04:00:00.000Z",
          archivedAt: null,
        },
        ...h.registry.get(shellsAtom),
      ]);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(h.counts().diskLoads).toBe(2);

      const atom3 = h.stateAtomFor(t3.projection.thread.id);
      const unmount3 = h.registry.mount(atom3);
      expect(h.counts().diskLoads).toBe(3);
      const sub3 = yield* Queue.take(h.subscriptions);
      unmount3();
      yield* Deferred.await(sub3.closed);
      unmountPrewarm();
    }),
  );

  it.effect("forces a fresh snapshot when opening a prewarmed thread with an active subagent", () =>
    Effect.gen(function* () {
      const base = makeThreadSnapshot("thread-active-subagent", "Active subagent", 30);
      const waitingSubagent: OrchestrationV2Subagent = {
        id: NodeId.make("subagent-active"),
        threadId: base.projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent-node"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("opencode"),
        providerInstanceId: ProviderInstanceId.make("opencode"),
        providerThreadId: null,
        childThreadId: ThreadId.make("thread:child-active"),
        nativeTaskRef: null,
        prompt: "Check status",
        title: "Child check",
        model: null,
        status: "waiting",
        result: null,
        startedAt: base.projection.thread.updatedAt,
        completedAt: null,
        updatedAt: base.projection.thread.updatedAt,
      };
      const withSubagent: OrchestrationV2ThreadDetailSnapshot = {
        ...base,
        projection: {
          ...base.projection,
          subagents: [waitingSubagent],
        },
      };
      const h = yield* makeHarness({
        maxRetainedThreads: 4,
        diskSnapshots: new Map([[withSubagent.projection.thread.id, withSubagent]]),
      });

      const shellsAtom = Atom.make([
        {
          environmentId: TARGET.environmentId,
          id: withSubagent.projection.thread.id,
          updatedAt: "2026-04-01T02:00:00.000Z",
          archivedAt: null,
        },
      ]);
      const prewarmAtom = h.rawAtoms.createPrewarmAtom({ threadsAtom: shellsAtom, limit: 2 });
      const unmountPrewarm = h.registry.mount(prewarmAtom);
      yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
        Stream.filter((result) => AsyncResult.isSuccess(result) && result.value === 1),
        Stream.runHead,
      );

      const atom = h.stateAtomFor(withSubagent.projection.thread.id);
      const unmount = h.registry.mount(atom);
      expect(Option.getOrThrow(h.registry.get(atom).data).thread.title).toBe("Active subagent");
      const sub = yield* Queue.take(h.subscriptions);
      expect(sub.afterSequence).toBeUndefined();
      unmount();
      yield* Deferred.await(sub.closed);
      unmountPrewarm();
    }),
  );

  it.effect(
    "evicts idle retained threads and discards in-flight prewarm reads on environment removal",
    () =>
      Effect.gen(function* () {
        const t1 = makeThreadSnapshot("thread-env-rm-1", "Stale idle transcript", 11);
        const t2 = makeThreadSnapshot("thread-env-rm-2", "Stale inflight transcript", 12);
        const snapshots = new Map<ThreadId, OrchestrationV2ThreadDetailSnapshot>([
          [t1.projection.thread.id, t1],
          [t2.projection.thread.id, t2],
        ]);
        const inflightStarted = yield* Deferred.make<void>();
        const inflightGate = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          maxRetainedThreads: 4,
          diskSnapshots: snapshots,
          loadThreadGate: (threadId) =>
            threadId === t2.projection.thread.id
              ? Deferred.succeed(inflightStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(inflightGate)),
                )
              : Effect.void,
        });

        const catalogEntry: ConnectionCatalogEntry = {
          target: TARGET,
          profile: Option.none(),
          enabled: true,
        };
        yield* SubscriptionRef.set(h.entries, new Map([[TARGET.environmentId, catalogEntry]]));

        const shellsAtom = Atom.make([
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T02:00:00.000Z",
            archivedAt: null,
          },
          {
            environmentId: TARGET.environmentId,
            id: t2.projection.thread.id,
            updatedAt: "2026-04-01T01:00:00.000Z",
            archivedAt: null,
          },
        ]);
        const prewarmAtom = h.rawAtoms.createPrewarmAtom({ threadsAtom: shellsAtom, limit: 2 });
        const unmountPrewarm = h.registry.mount(prewarmAtom);

        // Wait until t1 is warmed and t2's disk load is in flight.
        yield* Deferred.await(inflightStarted);

        // Remove the environment, clear its disk cache, re-pair it, then let the stale read finish.
        yield* SubscriptionRef.set(h.entries, new Map());
        snapshots.clear();
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* SubscriptionRef.set(h.entries, new Map([[TARGET.environmentId, catalogEntry]]));
        yield* Deferred.succeed(inflightGate, undefined);
        yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
          Stream.filter(AsyncResult.isSuccess),
          Stream.runHead,
        );
        yield* Effect.yieldNow;

        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        expect(Option.isNone(h.registry.get(atom1).data)).toBe(true);
        const sub1 = yield* Queue.take(h.subscriptions);
        expect(sub1.afterSequence).toBe(SNAPSHOT.snapshotSequence);
        unmount1();
        yield* Deferred.await(sub1.closed);

        const atom2 = h.stateAtomFor(t2.projection.thread.id);
        const unmount2 = h.registry.mount(atom2);
        expect(Option.isNone(h.registry.get(atom2).data)).toBe(true);
        const sub2 = yield* Queue.take(h.subscriptions);
        expect(sub2.afterSequence).toBe(SNAPSHOT.snapshotSequence);
        unmount2();
        yield* Deferred.await(sub2.closed);

        unmountPrewarm();
      }),
  );

  it.effect(
    "counts an in-flight prewarm attempt before disk load finishes across shell updates",
    () =>
      Effect.gen(function* () {
        const t1 = makeThreadSnapshot("thread-inflight-budget-1", "Inflight 1", 11);
        const t2 = makeThreadSnapshot("thread-inflight-budget-2", "Inflight 2", 12);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          maxRetainedThreads: 4,
          diskSnapshots: new Map([
            [t1.projection.thread.id, t1],
            [t2.projection.thread.id, t2],
          ]),
          loadThreadGate: (threadId) =>
            threadId === t1.projection.thread.id
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        });

        const shellsAtom = Atom.make([
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T01:00:00.000Z",
            archivedAt: null,
          },
        ]);
        const prewarmAtom = h.rawAtoms.createPrewarmAtom({ threadsAtom: shellsAtom, limit: 1 });
        const unmountPrewarm = h.registry.mount(prewarmAtom);
        yield* Deferred.await(started);

        // A shell update while the sole boot-budget read is in flight must not start a second read.
        h.registry.set(shellsAtom, [
          {
            environmentId: TARGET.environmentId,
            id: t2.projection.thread.id,
            updatedAt: "2026-04-01T02:00:00.000Z",
            archivedAt: null,
          },
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T01:00:00.000Z",
            archivedAt: null,
          },
        ]);
        yield* Deferred.succeed(release, undefined);
        yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
          Stream.filter((result) => AsyncResult.isSuccess(result) && result.value === 1),
          Stream.runHead,
        );
        expect(h.counts().diskLoads).toBe(1);

        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        expect(currentThread(h.registry, atom1).thread.title).toBe("Inflight 1");
        const sub1 = yield* Queue.take(h.subscriptions);
        expect(sub1.afterSequence).toBe(11);
        unmount1();
        yield* Deferred.await(sub1.closed);

        unmountPrewarm();
      }),
  );

  it.effect(
    "invalidates an evicted idle-TTL snapshot on environment removal after the last LRU entry is deleted",
    () =>
      Effect.gen(function* () {
        const t1 = makeThreadSnapshot("thread-evicted-rm-1", "Evicted A", 11);
        const t2 = makeThreadSnapshot("thread-evicted-rm-2", "Deleted B", 12);
        const h = yield* makeHarness({
          maxRetainedThreads: 1,
          snapshotsByThread: new Map([
            [t1.projection.thread.id, t1],
            [t2.projection.thread.id, t2],
          ]),
        });

        const catalogEntry: ConnectionCatalogEntry = {
          target: TARGET,
          profile: Option.none(),
          enabled: true,
        };
        yield* SubscriptionRef.set(h.entries, new Map([[TARGET.environmentId, catalogEntry]]));

        // Visit A (enters LRU), then visit B (evicts A from LRU while A survives under idle TTL).
        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        const sub1 = yield* Queue.take(h.subscriptions);
        yield* Queue.offer(sub1.events, { kind: "synchronized" });
        yield* observeState(h.registry, atom1, (state) => state.status === "live");
        unmount1();
        yield* Deferred.await(sub1.closed);

        const atom2 = h.stateAtomFor(t2.projection.thread.id);
        const unmount2 = h.registry.mount(atom2);
        const sub2 = yield* Queue.take(h.subscriptions);
        yield* Queue.offer(sub2.events, { kind: "synchronized" });
        yield* observeState(h.registry, atom2, (state) => state.status === "live");
        yield* Queue.offer(sub2.events, {
          kind: "event",
          sequence: 13,
          event: {
            id: EventId.make("del-b"),
            type: "thread.deleted",
            threadId: t2.projection.thread.id,
            occurredAt: t2.projection.thread.updatedAt,
            payload: {
              ...t2.projection.thread,
              updatedAt: t2.projection.thread.updatedAt,
              deletedAt: t2.projection.thread.updatedAt,
            },
          },
        });
        yield* observeState(h.registry, atom2, (state) => state.status === "deleted");
        unmount2();
        yield* Deferred.await(sub2.closed);

        // Remove and re-add the environment while A is still within the idle TTL.
        yield* SubscriptionRef.set(h.entries, new Map());
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* SubscriptionRef.set(h.entries, new Map([[TARGET.environmentId, catalogEntry]]));
        yield* Effect.yieldNow;

        const unmount1Again = h.registry.mount(atom1);
        expect(Option.isNone(h.registry.get(atom1).data)).toBe(true);
        const sub1Again = yield* Queue.take(h.subscriptions);
        expect(sub1Again.afterSequence).toBe(t1.snapshotSequence);
        unmount1Again();
        yield* Deferred.await(sub1Again.closed);
      }),
  );

  it.effect(
    "keeps a budget-of-2 prewarm batch stable across an identical shell refresh while a read is pending",
    () =>
      Effect.gen(function* () {
        const t1 = makeThreadSnapshot("thread-stable-batch-1", "Stable 1", 11);
        const t2 = makeThreadSnapshot("thread-stable-batch-2", "Stable 2", 12);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let interruptions = 0;
        const h = yield* makeHarness({
          maxRetainedThreads: 4,
          diskSnapshots: new Map([
            [t1.projection.thread.id, t1],
            [t2.projection.thread.id, t2],
          ]),
          loadThreadGate: (threadId) =>
            threadId === t1.projection.thread.id
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      interruptions += 1;
                    }),
                  ),
                )
              : Effect.void,
        });

        const initialShells = [
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T02:00:00.000Z",
            archivedAt: null,
          },
          {
            environmentId: TARGET.environmentId,
            id: t2.projection.thread.id,
            updatedAt: "2026-04-01T01:00:00.000Z",
            archivedAt: null,
          },
        ];
        const shellsAtom = Atom.make(initialShells);
        const prewarmAtom = h.rawAtoms.createPrewarmAtom({ threadsAtom: shellsAtom, limit: 2 });
        const unmountPrewarm = h.registry.mount(prewarmAtom);
        yield* Deferred.await(started);

        // An identical shell refresh while T1 is pending must not restart or cancel T1.
        h.registry.set(
          shellsAtom,
          initialShells.map((entry) => ({ ...entry })),
        );
        yield* Effect.yieldNow;
        expect(interruptions).toBe(0);

        yield* Deferred.succeed(release, undefined);
        yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
          Stream.filter((result) => AsyncResult.isSuccess(result) && result.value === 2),
          Stream.runHead,
        );
        expect(interruptions).toBe(0);
        expect(h.counts().diskLoads).toBe(2);

        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        expect(currentThread(h.registry, atom1).thread.title).toBe("Stable 1");
        const sub1 = yield* Queue.take(h.subscriptions);
        expect(sub1.afterSequence).toBe(11);
        unmount1();
        yield* Deferred.await(sub1.closed);

        const atom2 = h.stateAtomFor(t2.projection.thread.id);
        const unmount2 = h.registry.mount(atom2);
        expect(currentThread(h.registry, atom2).thread.title).toBe("Stable 2");
        const sub2 = yield* Queue.take(h.subscriptions);
        expect(sub2.afterSequence).toBe(12);
        unmount2();
        yield* Deferred.await(sub2.closed);

        unmountPrewarm();
      }),
  );

  it.effect(
    "skips a queued thread archived during a pending read and warms the next eligible thread",
    () =>
      Effect.gen(function* () {
        const t1 = makeThreadSnapshot("thread-arch-race-1", "First", 11);
        const t2 = makeThreadSnapshot("thread-arch-race-2", "Archived mid-batch", 12);
        const t3 = makeThreadSnapshot("thread-arch-race-3", "Replacement", 13);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          maxRetainedThreads: 4,
          diskSnapshots: new Map([
            [t1.projection.thread.id, t1],
            [t2.projection.thread.id, t2],
            [t3.projection.thread.id, t3],
          ]),
          loadThreadGate: (threadId) =>
            threadId === t1.projection.thread.id
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        });

        const shellsAtom = Atom.make<
          ReadonlyArray<{
            readonly environmentId: EnvironmentId;
            readonly id: ThreadId;
            readonly updatedAt: string;
            readonly archivedAt: string | null;
          }>
        >([
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T03:00:00.000Z",
            archivedAt: null,
          },
          {
            environmentId: TARGET.environmentId,
            id: t2.projection.thread.id,
            updatedAt: "2026-04-01T02:00:00.000Z",
            archivedAt: null,
          },
          {
            environmentId: TARGET.environmentId,
            id: t3.projection.thread.id,
            updatedAt: "2026-04-01T01:00:00.000Z",
            archivedAt: null,
          },
        ]);
        const prewarmAtom = h.rawAtoms.createPrewarmAtom({ threadsAtom: shellsAtom, limit: 2 });
        const unmountPrewarm = h.registry.mount(prewarmAtom);
        yield* Deferred.await(started);

        // Archive T2 while T1 is pending; T1 stays stable, T2 is skipped, and T3 takes the second slot.
        h.registry.set(shellsAtom, [
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T03:00:00.000Z",
            archivedAt: null,
          },
          {
            environmentId: TARGET.environmentId,
            id: t2.projection.thread.id,
            updatedAt: "2026-04-01T02:00:00.000Z",
            archivedAt: "2026-04-01T03:01:00.000Z",
          },
          {
            environmentId: TARGET.environmentId,
            id: t3.projection.thread.id,
            updatedAt: "2026-04-01T01:00:00.000Z",
            archivedAt: null,
          },
        ]);
        yield* Deferred.succeed(release, undefined);
        yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
          Stream.filter((result) => AsyncResult.isSuccess(result) && result.value === 2),
          Stream.runHead,
        );
        expect(h.counts().diskLoads).toBe(2);

        const atom3 = h.stateAtomFor(t3.projection.thread.id);
        const unmount3 = h.registry.mount(atom3);
        expect(currentThread(h.registry, atom3).thread.title).toBe("Replacement");
        const sub3 = yield* Queue.take(h.subscriptions);
        expect(sub3.afterSequence).toBe(13);
        unmount3();
        yield* Deferred.await(sub3.closed);

        unmountPrewarm();
      }),
  );

  it.effect(
    "evicts an unmounted thread from LRU and clears its snapshot when deleted from known thread refs",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const t1 = makeThreadSnapshot("thread-deleted-elsewhere-1", "Deleted elsewhere", 10);
        const snapshotsByThread = new Map([[t1.projection.thread.id, t1]]);
        const h = yield* makeHarness({
          maxRetainedThreads: 2,
          snapshotsByThread,
        });

        const shellsAtom = Atom.make([
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T01:00:00.000Z",
            archivedAt: null,
          },
        ]);
        const knownRefsAtom = Atom.make<
          ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }>
        >([{ environmentId: TARGET.environmentId, threadId: t1.projection.thread.id }]);
        const prewarmAtom = h.rawAtoms.createPrewarmAtom({
          threadsAtom: shellsAtom,
          knownThreadRefsAtom: knownRefsAtom,
          limit: 0,
        });
        const unmountPrewarm = h.registry.mount(prewarmAtom);

        // Open and close T1 so it is retained in the LRU.
        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        const sub1 = yield* Queue.take(h.subscriptions);
        yield* Queue.offer(sub1.events, { kind: "synchronized" });
        yield* AtomRegistry.toStream(h.registry, atom1).pipe(
          Stream.filter((state) => state.status === "live"),
          Stream.runHead,
        );
        expect(currentThread(h.registry, atom1).thread.title).toBe("Deleted elsewhere");
        unmount1();
        yield* Deferred.await(sub1.closed);

        // Thread is deleted elsewhere while unmounted.
        expect(AsyncResult.isSuccess(h.registry.get(prewarmAtom))).toBe(true);
        const loadsBeforeDelete = h.counts().diskLoads;
        snapshotsByThread.delete(t1.projection.thread.id);
        h.registry.set(knownRefsAtom, []);
        vi.advanceTimersByTime(THREAD_SNAPSHOT_IDLE_TTL_MS + 10_000);

        // Reopening must not show the deleted transcript or send its stale cursor.
        const remount1 = h.registry.mount(atom1);
        expect(Option.map(h.registry.get(atom1).data, (d) => d.thread.title)).toEqual(
          Option.none(),
        );
        const sub2 = yield* Queue.take(h.subscriptions);
        expect(h.counts().diskLoads).toBe(loadsBeforeDelete + 1);
        expect(sub2.afterSequence).toBeUndefined();
        remount1();
        yield* Deferred.await(sub2.closed);

        unmountPrewarm();
      }),
  );

  it.effect(
    "preserves live ownership when a mounted thread leaves known thread refs and evicts it on unmount",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const t1 = makeThreadSnapshot("thread-mounted-del-1", "Mounted before delete", 10);
        const snapshotsByThread = new Map([[t1.projection.thread.id, t1]]);
        const h = yield* makeHarness({
          maxRetainedThreads: 2,
          snapshotsByThread,
        });
        const shellsAtom = Atom.make<ReadonlyArray<ThreadResumePrewarmCandidate>>([]);
        const knownRefsAtom = Atom.make<ReadonlyArray<ScopedThreadRef>>([
          { environmentId: TARGET.environmentId, threadId: t1.projection.thread.id },
        ]);
        const prewarmAtom = h.rawAtoms.createPrewarmAtom({
          threadsAtom: shellsAtom,
          knownThreadRefsAtom: knownRefsAtom,
          limit: 0,
        });
        const unmountPrewarm = h.registry.mount(prewarmAtom);

        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        const sub1 = yield* Queue.take(h.subscriptions);
        yield* Queue.offer(sub1.events, { kind: "synchronized" });
        yield* AtomRegistry.toStream(h.registry, atom1).pipe(
          Stream.filter((state) => state.status === "live"),
          Stream.runHead,
        );

        // Known thread refs drop T1 while it is still mounted; live stream must keep ownership.
        h.registry.set(knownRefsAtom, []);
        const updated = makeThreadSnapshot("thread-mounted-del-1", "Updated while mounted", 11);
        yield* Queue.offer(sub1.events, {
          kind: "snapshot",
          ...updated,
        });
        yield* AtomRegistry.toStream(h.registry, atom1).pipe(
          Stream.filter(
            (state) =>
              Option.isSome(state.data) &&
              state.data.value.thread.title === "Updated while mounted",
          ),
          Stream.runHead,
        );

        // Once the user leaves, the deferred eviction clears the snapshot and LRU entry.
        snapshotsByThread.delete(t1.projection.thread.id);
        unmount1();
        yield* Deferred.await(sub1.closed);
        vi.advanceTimersByTime(THREAD_SNAPSHOT_IDLE_TTL_MS + 10_000);

        const remount1 = h.registry.mount(atom1);
        expect(Option.map(h.registry.get(atom1).data, (d) => d.thread.title)).toEqual(
          Option.none(),
        );
        const sub2 = yield* Queue.take(h.subscriptions);
        expect(sub2.afterSequence).toBeUndefined();
        remount1();
        yield* Deferred.await(sub2.closed);

        unmountPrewarm();
      }),
  );

  it.effect(
    "discards an in-flight prewarm read when the thread leaves known thread refs during disk load",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const t1 = makeThreadSnapshot("thread-prewarm-del-1", "Deleted mid-load", 7);
        const loadStarted = yield* Deferred.make<void>();
        const releaseLoad = yield* Deferred.make<void>();
        const diskSnapshots = new Map([[t1.projection.thread.id, t1]]);
        const h = yield* makeHarness({
          maxRetainedThreads: 2,
          diskSnapshots,
          loadThreadGate: (threadId) => {
            if (threadId !== t1.projection.thread.id) return Effect.void;
            return Deferred.succeed(loadStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseLoad)),
            );
          },
        });
        const shellsAtom = Atom.make<ReadonlyArray<ThreadResumePrewarmCandidate>>([
          {
            environmentId: TARGET.environmentId,
            id: t1.projection.thread.id,
            updatedAt: "2026-04-01T03:00:00.000Z",
            archivedAt: null,
          },
        ]);
        const knownRefsAtom = Atom.make<ReadonlyArray<ScopedThreadRef>>([
          { environmentId: TARGET.environmentId, threadId: t1.projection.thread.id },
        ]);
        const prewarmAtom = h.rawAtoms.createPrewarmAtom({
          threadsAtom: shellsAtom,
          knownThreadRefsAtom: knownRefsAtom,
          limit: 2,
        });
        const unmountPrewarm = h.registry.mount(prewarmAtom);

        yield* Deferred.await(loadStarted);
        // Thread is deleted from known refs while the navigation list still holds a stale row.
        h.registry.set(knownRefsAtom, []);
        yield* Deferred.succeed(releaseLoad, undefined);
        yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
          Stream.filter((result) => AsyncResult.isSuccess(result)),
          Stream.runHead,
        );
        // Prewarm must settle without re-scheduling the stale shellsAtom row.
        for (let i = 0; i < 5; i += 1) {
          yield* Effect.yieldNow;
        }
        expect(AsyncResult.isSuccess(h.registry.get(prewarmAtom))).toBe(true);
        expect(h.counts().diskLoads).toBe(1);

        diskSnapshots.delete(t1.projection.thread.id);
        const loadsBeforeMount = h.counts().diskLoads;
        const atom1 = h.stateAtomFor(t1.projection.thread.id);
        const unmount1 = h.registry.mount(atom1);
        expect(Option.map(h.registry.get(atom1).data, (d) => d.thread.title)).toEqual(
          Option.none(),
        );
        const sub = yield* Queue.take(h.subscriptions);
        expect(h.counts().diskLoads).toBe(loadsBeforeMount + 1);
        expect(sub.afterSequence).toBe(SNAPSHOT.snapshotSequence);
        unmount1();
        yield* Deferred.await(sub.closed);
        unmountPrewarm();
      }),
  );

  it.effect("evicts deleted threads before their first snapshot or after LRU displacement", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const t1 = makeThreadSnapshot("thread-evict-early-1", "Early delete", 7);
      const t2 = makeThreadSnapshot("thread-evict-displaced-2", "Displaced delete", 8);
      const t3 = makeThreadSnapshot("thread-evict-displaced-3", "Displacer", 9);
      const h = yield* makeHarness({
        maxRetainedThreads: 1,
        diskSnapshots: new Map(),
        socketSnapshot: false,
      });
      const shellsAtom = Atom.make<ReadonlyArray<ThreadResumePrewarmCandidate>>([]);
      const knownRefsAtom = Atom.make<ReadonlyArray<ScopedThreadRef>>([
        { environmentId: TARGET.environmentId, threadId: t1.projection.thread.id },
        { environmentId: TARGET.environmentId, threadId: t2.projection.thread.id },
        { environmentId: TARGET.environmentId, threadId: t3.projection.thread.id },
      ]);
      const prewarmAtom = h.rawAtoms.createPrewarmAtom({
        threadsAtom: shellsAtom,
        knownThreadRefsAtom: knownRefsAtom,
        limit: 2,
      });
      const unmountPrewarm = h.registry.mount(prewarmAtom);

      // Case 1: mounted thread leaves known refs before its first snapshot arrives.
      const atom1 = h.stateAtomFor(t1.projection.thread.id);
      const unmount1 = h.registry.mount(atom1);
      const sub1 = yield* Queue.take(h.subscriptions);
      h.registry.set(knownRefsAtom, [
        { environmentId: TARGET.environmentId, threadId: t2.projection.thread.id },
        { environmentId: TARGET.environmentId, threadId: t3.projection.thread.id },
      ]);
      yield* Queue.offer(sub1.events, {
        kind: "snapshot",
        snapshotSequence: t1.snapshotSequence,
        projection: t1.projection,
      });
      yield* Queue.offer(sub1.events, { kind: "synchronized" });
      yield* observeState(h.registry, atom1, (state) => state.status === "live");
      unmount1();
      yield* Deferred.await(sub1.closed);

      const remount1 = h.registry.mount(atom1);
      expect(Option.map(h.registry.get(atom1).data, (d) => d.thread.title)).toEqual(Option.none());
      const sub1After = yield* Queue.take(h.subscriptions);
      expect(sub1After.afterSequence).toBeUndefined();
      remount1();
      yield* Deferred.await(sub1After.closed);

      // Case 2: cached thread is displaced from the 1-slot LRU, then leaves known refs before TTL.
      const atom2 = h.stateAtomFor(t2.projection.thread.id);
      const unmount2 = h.registry.mount(atom2);
      const sub2 = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(sub2.events, {
        kind: "snapshot",
        snapshotSequence: t2.snapshotSequence,
        projection: t2.projection,
      });
      yield* Queue.offer(sub2.events, { kind: "synchronized" });
      yield* observeState(h.registry, atom2, (state) => state.status === "live");
      unmount2();
      yield* Deferred.await(sub2.closed);

      const atom3 = h.stateAtomFor(t3.projection.thread.id);
      const unmount3 = h.registry.mount(atom3);
      const sub3 = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(sub3.events, {
        kind: "snapshot",
        snapshotSequence: t3.snapshotSequence,
        projection: t3.projection,
      });
      yield* Queue.offer(sub3.events, { kind: "synchronized" });
      yield* observeState(h.registry, atom3, (state) => state.status === "live");
      unmount3();
      yield* Deferred.await(sub3.closed);

      // T2 is now displaced from LRU but still inside the 5-minute idle TTL.
      h.registry.set(knownRefsAtom, [
        { environmentId: TARGET.environmentId, threadId: t3.projection.thread.id },
      ]);

      const remount2 = h.registry.mount(atom2);
      expect(Option.map(h.registry.get(atom2).data, (d) => d.thread.title)).toEqual(Option.none());
      const sub2After = yield* Queue.take(h.subscriptions);
      expect(sub2After.afterSequence).toBeUndefined();
      remount2();
      yield* Deferred.await(sub2After.closed);

      unmountPrewarm();
    }),
  );

  it.effect("evicts prewarmed entries before older user-visited threads when capacity fills", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const tVisited1 = makeThreadSnapshot("thread-prio-v1", "Visited 1", 11);
      const tPrewarmed = makeThreadSnapshot("thread-prio-p1", "Prewarmed 1", 12);
      const tVisited2 = makeThreadSnapshot("thread-prio-v2", "Visited 2", 13);
      const diskSnapshots = new Map([
        [tVisited1.projection.thread.id, tVisited1],
        [tPrewarmed.projection.thread.id, tPrewarmed],
        [tVisited2.projection.thread.id, tVisited2],
      ]);
      const h = yield* makeHarness({
        maxRetainedThreads: 2,
        diskSnapshots,
      });

      // Visit V1 first so it sits at the oldest slot in the 2-slot LRU.
      const atomV1 = h.stateAtomFor(tVisited1.projection.thread.id);
      const unmountV1 = h.registry.mount(atomV1);
      const subV1 = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(subV1.events, { kind: "synchronized" });
      yield* observeState(h.registry, atomV1, (state) => state.status === "live");
      unmountV1();
      yield* Deferred.await(subV1.closed);

      // Prewarm P1 afterwards; P1 occupies the second slot as a prewarmed entry.
      const shellsAtom = Atom.make<ReadonlyArray<ThreadResumePrewarmCandidate>>([
        {
          environmentId: TARGET.environmentId,
          id: tPrewarmed.projection.thread.id,
          updatedAt: "2026-04-01T02:00:00.000Z",
          archivedAt: null,
        },
      ]);
      const prewarmAtom = h.rawAtoms.createPrewarmAtom({ threadsAtom: shellsAtom, limit: 1 });
      const unmountPrewarm = h.registry.mount(prewarmAtom);
      yield* AtomRegistry.toStream(h.registry, prewarmAtom).pipe(
        Stream.filter((result) => AsyncResult.isSuccess(result) && result.value === 1),
        Stream.runHead,
      );

      // Visiting V2 must evict prewarmed P1 rather than the older user-visited V1.
      const atomV2 = h.stateAtomFor(tVisited2.projection.thread.id);
      const unmountV2 = h.registry.mount(atomV2);
      const subV2 = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(subV2.events, { kind: "synchronized" });
      yield* observeState(h.registry, atomV2, (state) => state.status === "live");
      unmountV2();
      yield* Deferred.await(subV2.closed);

      vi.advanceTimersByTime(THREAD_SNAPSHOT_IDLE_TTL_MS + 10_000);

      // V1 stays warm in memory (0 disk loads); P1 expired after being evicted from the LRU.
      const loadsBeforeV1 = h.counts().diskLoads;
      const remountV1 = h.registry.mount(atomV1);
      expect(Option.map(h.registry.get(atomV1).data, (d) => d.thread.title)).toEqual(
        Option.some("Visited 1"),
      );
      expect(h.counts().diskLoads).toBe(loadsBeforeV1);
      const subV1Again = yield* Queue.take(h.subscriptions);
      expect(subV1Again.afterSequence).toBe(11);
      remountV1();
      yield* Deferred.await(subV1Again.closed);

      diskSnapshots.delete(tPrewarmed.projection.thread.id);
      const loadsBeforeP1 = h.counts().diskLoads;
      const atomP1 = h.stateAtomFor(tPrewarmed.projection.thread.id);
      const remountP1 = h.registry.mount(atomP1);
      expect(Option.map(h.registry.get(atomP1).data, (d) => d.thread.title)).toEqual(Option.none());
      expect(h.counts().diskLoads).toBe(loadsBeforeP1 + 1);
      const subP1Again = yield* Queue.take(h.subscriptions);
      expect(subP1Again.afterSequence).toBe(SNAPSHOT.snapshotSequence);
      remountP1();
      yield* Deferred.await(subP1Again.closed);

      unmountPrewarm();
    }),
  );
});

it.effect("keeps snapshot boundaries and completion markers ordered inside a replay batch", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    const unmount = h.registry.mount(h.stateAtom);
    const first = yield* Queue.take(h.subscriptions);
    const title = (sequence: number, value: string): OrchestrationV2ThreadStreamItem => ({
      kind: "event",
      sequence,
      event: {
        id: EventId.make(`batch-title-${sequence}`),
        type: "thread.metadata-updated",
        threadId: THREAD_ID,
        occurredAt: THREAD.thread.updatedAt,
        payload: { ...THREAD.thread, title: value },
      },
    });
    yield* Queue.offerAll(first.events, [
      title(8, "Before snapshot"),
      {
        kind: "snapshot",
        snapshotSequence: 20,
        projection: THREAD,
        historyCursor: "older-batch",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 10,
      },
      title(21, "After snapshot"),
      title(19, "Stale replay"),
      { kind: "synchronized" },
    ]);
    const state = yield* observeState(h.registry, h.stateAtom, (value) => value.status === "live");
    expect(Option.getOrThrow(state.data).thread.title).toBe("After snapshot");
    expect(state.history.historyCursor).toBe("older-batch");
    expect(state.history.latestLocalTurnOrdinal).toBe(10);
    unmount();
    yield* Deferred.await(first.closed);
    const remount = h.registry.mount(h.stateAtom);
    const next = yield* Queue.take(h.subscriptions);
    expect(next.afterSequence).toBe(21);
    remount();
    yield* Deferred.await(next.closed);
  }),
);
