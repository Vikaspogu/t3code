import {
  compareOpen,
  groupOpenItems,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import type {
  EnvironmentId,
  OpenItem,
  OpenItemTransition,
  OpenItemsSourceKind,
  ScheduledTask,
  ServerSettings,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

export function openItemsEnvironmentIds(
  connectedIds: ReadonlyArray<EnvironmentId>,
  configs: ReadonlyMap<
    EnvironmentId,
    { readonly settings: Pick<ServerSettings, "openItemsEnabled"> }
  >,
) {
  return connectedIds.filter((id) => configs.get(id)?.settings.openItemsEnabled === true);
}

/** Merges each environment's live snapshot into one list that remembers where each item lives. */
export function mergeOpenItemsResults<E>(
  results: ReadonlyArray<
    readonly [
      EnvironmentId,
      AsyncResult.AsyncResult<
        {
          readonly items: ReadonlyArray<OpenItem>;
          readonly transitions?: ReadonlyArray<OpenItemTransition>;
        } | null,
        E
      >,
    ]
  >,
) {
  const items: OpenItem[] = [];
  const transitions: OpenItemTransition[] = [];
  const environmentIdByItem = new Map<OpenItem, EnvironmentId>();
  let isPending = false;
  let failure: Cause.Cause<E> | null = null;

  for (const [environmentId, result] of results) {
    if (result._tag === "Failure") failure ??= result.cause;
    if (result._tag === "Initial") isPending = true;
    const snapshot = AsyncResult.getOrElse(result, () => null);
    for (const item of snapshot?.items ?? []) {
      items.push(item);
      environmentIdByItem.set(item, environmentId);
    }
    transitions.push(...(snapshot?.transitions ?? []));
  }

  return { items, transitions, environmentIdByItem, isPending, failure };
}

export interface OpenItemsSourceTask {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}

/** Scheduled tasks that report Open items; each owns its cadence and health. */
export function openItemsSourceTasks(
  results: ReadonlyArray<
    readonly [
      EnvironmentId,
      AsyncResult.AsyncResult<{ readonly tasks: ReadonlyArray<ScheduledTask> } | null, unknown>,
    ]
  >,
): ReadonlyArray<OpenItemsSourceTask> {
  return results.flatMap(([environmentId, result]) =>
    (AsyncResult.getOrElse(result, () => null)?.tasks ?? []).flatMap((task) =>
      task.openItemsEnabled === true ? [{ environmentId, task }] : [],
    ),
  );
}

export type OpenItemSourceFilter = OpenItemsSourceKind | "t3";

export function openItemSourceKind(item: OpenItem): OpenItemSourceFilter {
  return item.source?.kind ?? "t3";
}

/** Only HTTPS links leave the app; the server validates each source's host. */
export function openItemSourceUrl(item: OpenItem): string | null {
  const url = item.source?.url;
  if (url === undefined) return null;
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Needs you, Waiting on others, and Later. Unrecognized directions need the user's review. */
export function openItemSections(
  items: ReadonlyArray<OpenItem>,
  now: Date,
  options?: { readonly workStatusOf?: (item: OpenItem) => OpenItemWorkStatus | null },
) {
  const groups = groupOpenItems(items, now, options);
  const later = new Set(groups.snoozed);
  const needsReview = items.filter(
    (item) =>
      item.status === "open" &&
      item.inProgressAt == null &&
      item.direction !== "needs_me" &&
      item.direction !== "waiting_on_other" &&
      !later.has(item),
  );
  return {
    needsMe: [...groups.needsMe, ...needsReview].sort(compareOpen),
    inProgress: groups.inProgress,
    needsReview: new Set(needsReview),
    waitingOnOther: groups.waitingOnOther,
    later: groups.snoozed,
    doneToday: groups.doneToday,
  };
}

/** The last 7 local days, today included, newest first. */
export function openItemsThisWeek(
  transitions: ReadonlyArray<OpenItemTransition>,
  now: Date,
): ReadonlyArray<OpenItemTransition> {
  const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
  return transitions
    .filter((transition) => Date.parse(transition.createdAt) >= since)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
