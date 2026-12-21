import type {
  EnvironmentId as EnvironmentIdType,
  ScopedThreadRef,
  ThreadId as ThreadIdType,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import { THREAD_PREWARM_LIMIT, THREAD_RESUME_LRU_CAPACITY } from "./threadRetention.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./threadState.ts";

export interface ThreadResumePrewarmCandidate {
  readonly environmentId: EnvironmentIdType;
  readonly id: ThreadIdType;
  readonly archivedAt: string | null;
  readonly updatedAt: string;
}

export interface ThreadResumePrewarmInput {
  readonly threadsAtom: Atom.Atom<ReadonlyArray<ThreadResumePrewarmCandidate>>;
  readonly knownThreadRefsAtom?: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
  readonly limit?: number;
}

const EMPTY_PREWARM_KEYS: ReadonlyArray<string> = [];

function toSortableTimestamp(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function createEnvironmentThreadStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentThreads.EnvironmentThreads | R, E>,
) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return runtime
      .atom(
        Stream.unwrap(
          Effect.map(EnvironmentThreads.EnvironmentThreads, (threads) => threads.changes(ref)),
        ),
        { initialValue: EMPTY_ENVIRONMENT_THREAD_STATE },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state:${key}`));
  });

  const createPrewarmAtom = (input: ThreadResumePrewarmInput) => {
    const prewarmLimit = Math.max(
      0,
      Math.min(input.limit ?? THREAD_PREWARM_LIMIT, THREAD_RESUME_LRU_CAPACITY),
    );
    const doneAtom = Atom.make(false).pipe(Atom.withLabel("environment-thread-prewarm-done"));
    const attemptedKeys = new Set<string>();
    let prewarmedCount = 0;
    let previousKeys: ReadonlyArray<string> = EMPTY_PREWARM_KEYS;

    const targetKeysAtom = Atom.make((get): ReadonlyArray<string> => {
      if (prewarmLimit === 0 || get(doneAtom)) return EMPTY_PREWARM_KEYS;
      const remaining = prewarmLimit - attemptedKeys.size;
      if (remaining <= 0) return EMPTY_PREWARM_KEYS;
      let knownKeys: ReadonlySet<string> | undefined;
      if (input.knownThreadRefsAtom !== undefined) {
        const set = new Set<string>();
        for (const ref of get(input.knownThreadRefsAtom)) {
          set.add(threadKey(ref));
        }
        knownKeys = set;
      }
      const active = get(input.threadsAtom).filter(
        (thread) =>
          thread.archivedAt === null &&
          (knownKeys === undefined ||
            knownKeys.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id }))),
      );
      const next: string[] = [];
      if (active.length > 0) {
        const sorted = [...active].sort((left, right) => {
          const rightMillis = toSortableTimestamp(right.updatedAt) ?? Number.NEGATIVE_INFINITY;
          const leftMillis = toSortableTimestamp(left.updatedAt) ?? Number.NEGATIVE_INFINITY;
          if (leftMillis === rightMillis) return left.id.localeCompare(right.id);
          return rightMillis - leftMillis;
        });
        for (const thread of sorted) {
          const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
          if (attemptedKeys.has(key)) continue;
          next.push(key);
          if (next.length >= remaining) break;
        }
      }
      if (arrayElementsEqual(previousKeys, next)) return previousKeys;
      previousKeys = next;
      return next;
    }).pipe(Atom.withLabel("environment-thread-prewarm-targets"));

    return runtime
      .atom((get) => {
        const keys = get(targetKeysAtom);
        if (keys.length === 0) return Effect.succeed(prewarmedCount);
        const { registry } = get;
        return Effect.gen(function* () {
          const threads = yield* EnvironmentThreads.EnvironmentThreads;
          if (threads.prewarm === undefined) return prewarmedCount;
          for (const key of keys) {
            if (attemptedKeys.size >= prewarmLimit) break;
            if (attemptedKeys.has(key)) continue;
            yield* Effect.yieldNow;
            attemptedKeys.add(key);
            if (yield* threads.prewarm(parseThreadKey(key))) {
              prewarmedCount += 1;
            }
          }
          return prewarmedCount;
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (attemptedKeys.size >= prewarmLimit) {
                registry.set(doneAtom, true);
              }
            }),
          ),
          Effect.withSpan("EnvironmentThreadState.prewarm"),
        );
      })
      .pipe(Atom.withLabel("environment-thread-prewarm"));
  };

  return {
    stateAtom: (environmentId: EnvironmentIdType, threadId: ThreadIdType) =>
      family(threadKey({ environmentId, threadId })),
    createPrewarmAtom,
  };
}

export { threadErrorText } from "./environmentThreads.ts";
export * as EnvironmentThreads from "./environmentThreads.ts";
export * as ThreadCommandQueue from "./threadCommandQueue.ts";
export * as ThreadShellUpdates from "./threadShellUpdates.ts";
export * from "./archivedThreads.ts";
export * from "./checkpointDiff.ts";
export * as BoundedThreadSnapshotLoader from "./boundedThreadSnapshotHttp.ts";
export * as ThreadHistoryController from "./threadHistoryController.ts";
export type { ThreadHistoryLoadEarlierResult } from "./threadHistoryController.ts";
export * from "./threadHistoryAutoLoad.ts";
export * from "./threadHistoryMerge.ts";
export * from "./threadSnapshotHttp.ts";
export * from "./composerPathSearch.ts";
export * from "./threadCommands.ts";
export * from "./threadFeedback.ts";
export * from "./threadDetail.ts";
export * from "./threadFamilies.ts";
export * from "./olderSettledThreads.ts";
export * from "./threadShell.ts";
export * from "./threadState.ts";
export * from "./threadTagFilter.ts";
export * from "./idleThreadPages.ts";
