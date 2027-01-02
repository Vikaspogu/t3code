import { openItemEvidenceUrl } from "@t3tools/client-runtime/state/open-item-evidence";
import {
  compareOpen,
  groupOpenItems,
  openItemCompletionHistory,
  openItemReviewState,
  openItemSelectionKey,
  openItemsClosedThisWeek,
  type OpenItemPriorityOverrideEntry,
  type OpenItemPriorityRule,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import {
  OPEN_ITEM_PRIORITY_TTL_MS,
  type EnvironmentId,
  type OpenItem,
  type OpenItemChecklistTemplate,
  type OpenItemSourceHealth,
  type OpenItemTransition,
  type OpenItemsPreferences,
  type ScheduledTask,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import type { OpenItemsInbox } from "../../persistence/mobile-preferences";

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
  return openItemEvidenceUrl(item.source?.url);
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

export function openItemsThisWeek(
  {
    items,
    transitions,
    environmentIdByItem,
    environmentIdByTransition,
  }: {
    readonly items: readonly OpenItem[];
    readonly transitions: readonly OpenItemTransition[];
    readonly environmentIdByItem: ReadonlyMap<OpenItem, EnvironmentId>;
    readonly environmentIdByTransition: ReadonlyMap<OpenItemTransition, EnvironmentId>;
  },
  now: Date,
) {
  const closed = openItemsClosedThisWeek(items, now);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const { activity } = openItemCompletionHistory(
    closed,
    transitions,
    now,
    (item) => JSON.stringify([environmentIdByItem.get(item), item.id]),
    (entry) => JSON.stringify([environmentIdByTransition.get(entry), entry.itemId]),
  );
  return { earlier: closed.filter((item) => Date.parse(item.closedAt!) < today), activity };
}

export interface MobileSyncedInboxState {
  readonly data:
    | {
        readonly rules: readonly OpenItemsPreferences["rules"][number][];
      }
    | null
    | undefined;
  readonly reviewed: ReadonlyMap<string, string>;
  readonly priorities: ReadonlyMap<string, OpenItemPriorityOverrideEntry>;
}

export function buildMobileInboxInputs(
  synced: ReadonlyMap<EnvironmentId, MobileSyncedInboxState>,
  localInbox: ReadonlyArray<OpenItemsInbox> | undefined,
  resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null,
  now: Date,
) {
  const overrides: Record<string, OpenItemPriorityOverrideEntry> = {};
  const rules: OpenItemPriorityRule[] = [];
  for (const [environmentId, state] of synced) {
    for (const [itemId, entry] of state.priorities) {
      overrides[openItemSelectionKey(environmentId, itemId)] = entry;
    }
    for (const rule of state.data?.rules ?? []) {
      rules.push({ ...rule, environmentId });
    }
  }
  const localReviews = new Map(
    localInbox?.map((entry) => [
      entry.environmentId,
      new Map(entry.reviewed.map(({ id, revision }) => [id, revision])),
    ]),
  );
  const changeOf = (item: OpenItem): "new" | "changed" | null => {
    const environmentId = resolveEnvironmentId(item);
    if (environmentId === null) return null;
    const host = synced.get(environmentId);
    if (host && !host.data) return null;
    return openItemReviewState(
      item,
      now,
      (host ? host.reviewed : localReviews.get(environmentId))?.get(item.id),
    );
  };
  return { overrides, rules, changeOf };
}

export function nextOpenItemsPriorityWake(
  synced: ReadonlyMap<EnvironmentId, Pick<MobileSyncedInboxState, "priorities">>,
  clock: Date,
) {
  let wake = Infinity;
  for (const state of synced.values()) {
    for (const value of state.priorities.values()) {
      const expiry = value.updatedAt + OPEN_ITEM_PRIORITY_TTL_MS;
      if (expiry > clock.getTime()) wake = Math.min(wake, expiry);
    }
  }
  return wake;
}
