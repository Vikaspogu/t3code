import {
  compareOpen,
  groupOpenItems,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import type {
  EnvironmentId,
  OpenItem,
  OpenItemChecklistTemplate,
  OpenItemSourceHealth,
  OpenItemTransition,
  ScheduledTask,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

/** Merges each environment's live snapshot into one list that remembers where each item lives. */
export function mergeOpenItemsResults<E>(
  results: ReadonlyArray<
    readonly [
      EnvironmentId,
      AsyncResult.AsyncResult<
        {
          readonly items: ReadonlyArray<OpenItem>;
          readonly transitions?: ReadonlyArray<OpenItemTransition>;
          readonly preferenceSync?: boolean;
          readonly inboxFeatures?: boolean;
          readonly monitoringFeatures?: boolean;
          readonly checklistTemplates?: readonly OpenItemChecklistTemplate[];
          readonly sourceHealth?: readonly OpenItemSourceHealth[];
        } | null,
        E
      >,
    ]
  >,
) {
  const items: OpenItem[] = [];
  const transitions: OpenItemTransition[] = [];
  const environmentIdByItem = new Map<OpenItem, EnvironmentId>();
  const environmentIdByTransition = new Map<OpenItemTransition, EnvironmentId>();
  const preferenceEnvironments: EnvironmentId[] = [];
  const inboxEnvironments = new Set<EnvironmentId>();
  const monitoringEnvironments = new Set<EnvironmentId>();
  const checklistTemplates = new Map<EnvironmentId, readonly OpenItemChecklistTemplate[]>();
  const sourceHealthByEnvironment = new Map<EnvironmentId, readonly OpenItemSourceHealth[]>();
  let isPending = false;
  let failure: Cause.Cause<E> | null = null;

  for (const [environmentId, result] of results) {
    if (result._tag === "Failure") failure ??= result.cause;
    if (result._tag === "Initial") isPending = true;
    const snapshot = AsyncResult.getOrElse(result, () => null);
    // Live streams keep waiting for the next event after every successful snapshot.
    if (result._tag === "Success") {
      if (snapshot?.preferenceSync) preferenceEnvironments.push(environmentId);
      if (snapshot?.inboxFeatures) inboxEnvironments.add(environmentId);
      if (snapshot?.monitoringFeatures) monitoringEnvironments.add(environmentId);
      if (snapshot?.checklistTemplates) {
        checklistTemplates.set(environmentId, snapshot.checklistTemplates);
      }
      if (snapshot?.sourceHealth)
        sourceHealthByEnvironment.set(environmentId, snapshot.sourceHealth);
    }
    for (const item of snapshot?.items ?? []) {
      items.push(item);
      environmentIdByItem.set(item, environmentId);
    }
    for (const transition of snapshot?.transitions ?? []) {
      transitions.push(transition);
      environmentIdByTransition.set(transition, environmentId);
    }
  }

  return {
    items,
    transitions,
    environmentIdByItem,
    environmentIdByTransition,
    preferenceEnvironments: preferenceEnvironments.sort(),
    inboxEnvironments,
    monitoringEnvironments,
    checklistTemplates,
    sourceHealthByEnvironment,
    isPending,
    failure,
  };
}

export interface OpenItemsSourceTask {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly stale: boolean;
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
      task.openItemsEnabled === true
        ? [{ environmentId, task, stale: result._tag !== "Success" }]
        : [],
    ),
  );
}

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
