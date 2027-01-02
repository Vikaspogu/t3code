// oxlint-disable effecttsgo/global-date -- These synchronous view helpers use the device’s local calendar.
import {
  customOpenItemKey,
  type EnvironmentId,
  type OpenItem,
  type OpenItemTransition,
  type OpenItemsPreferences,
  OPEN_ITEM_PRIORITY_TTL_MS,
  type OpenItemChecklist,
  OPEN_ITEM_SOURCE_LABELS,
  scheduledTaskOpenItemsSources,
  type ScheduledTask,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Hash from "effect/Hash";
import { msg, type M } from "gt-i18n";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";
import {
  type AgentRequestInput,
  type AgentRequestStatus,
  resolveAgentRequestStatus,
  THREAD_WORK_MESSAGES,
  waitsOnAnotherThread,
} from "./threadStatus.ts";

// Only a loaded, unpinned preference (null) may include more than one environment.
export function openItemsEnvironmentIds(
  connectedIds: ReadonlyArray<EnvironmentId>,
  configs: ReadonlyMap<
    EnvironmentId,
    { readonly settings: Pick<ServerSettings, "openItemsEnabled"> }
  >,
  selection: EnvironmentId | null | undefined,
) {
  if (selection === undefined) return [];
  return connectedIds.filter(
    (id) =>
      (selection === null || id === selection) &&
      configs.get(id)?.settings.openItemsEnabled === true,
  );
}

const OPEN_ITEM_DUE_SOON_MS = 24 * 60 * 60 * 1_000;

export function openItemSourceKey(item: OpenItem) {
  const source = item.source;
  return source?.kind === "custom" ? customOpenItemKey(source.sourceId) : (source?.kind ?? "t3");
}

export function openItemWatchSources(
  item: OpenItem,
  tasks: ReadonlyArray<
    Pick<
      ScheduledTask,
      | "id"
      | "title"
      | "createdAt"
      | "enabled"
      | "openItemsEnabled"
      | "openItemsSources"
      | "openItemsCustomSources"
    >
  >,
) {
  const routes: Array<{ scheduledTaskId: ScheduledTask["id"]; sourceKey: string; label: string }> =
    [];
  for (const task of tasks) {
    if (!task.enabled || !task.openItemsEnabled) continue;
    if (
      item.source &&
      (item.source.scheduledTaskId !== task.id ||
        Date.parse(task.createdAt) > Date.parse(item.createdAt))
    )
      continue;
    const add = (sourceKey: string, label: string) => {
      if (item.source ? openItemSourceKey(item) !== sourceKey : sourceKey === "slack") return;
      routes.push({ scheduledTaskId: task.id, sourceKey, label: `${task.title} / ${label}` });
    };
    for (const key of scheduledTaskOpenItemsSources(task)) add(key, OPEN_ITEM_SOURCE_LABELS[key]);
    for (const reader of task.openItemsCustomSources ?? [])
      add(customOpenItemKey(reader.id), reader.label);
  }
  return routes;
}
export type OpenItemDueState = "overdue" | "due_soon" | "later" | "none";

export type OpenItemWorkStatus =
  | AgentRequestStatus
  | "needs_check"
  | "failed"
  | "working"
  | "waiting_on_other"
  | "finished";

const WORK_STATUS_MESSAGES = {
  ...THREAD_WORK_MESSAGES,
  needs_approval: msg("Needs approval"),
  needs_input: msg("Needs an answer"),
  needs_action: msg("Needs you"),
  needs_check: msg("Check progress"),
  failed: msg("Agent failed"),
  working: msg("Working"),
} satisfies Record<OpenItemWorkStatus, string>;

export function openItemWorkStatusLabel(status: OpenItemWorkStatus, m: M) {
  return m(WORK_STATUS_MESSAGES[status]);
}

export type OpenItemWorkThreadInput = AgentRequestInput &
  Pick<
    EnvironmentThreadShell,
    "archivedAt" | "deletedAt" | "latestRun" | "runtime" | "remoteWorking" | "blockedOnThreadWait"
  >;

export interface OpenItemGroups {
  readonly needsMe: ReadonlyArray<OpenItem>;
  readonly inProgress: ReadonlyArray<OpenItem>;
  readonly waitingOnOther: ReadonlyArray<OpenItem>;
  readonly snoozed: ReadonlyArray<OpenItem>;
  readonly doneToday: ReadonlyArray<OpenItem>;
}

export interface OpenItemsBadge {
  readonly count: number;
  readonly overdue: boolean;
}

const at = (iso: string) => Date.parse(iso);

export function openItemDueState(item: OpenItem, now: Date): OpenItemDueState {
  if (item.dueAt === null) return "none";
  const left = at(item.dueAt) - now.getTime();
  if (left <= 0) return "overdue";
  return left <= OPEN_ITEM_DUE_SOON_MS ? "due_soon" : "later";
}

export function isOpenItemSnoozed(item: OpenItem, now: Date): boolean {
  return item.snoozedUntil !== null && at(item.snoozedUntil) > now.getTime();
}

export function isOpenItemInProgress(item: OpenItem, now: Date): boolean {
  return item.status === "open" && item.inProgressAt != null && !isOpenItemSnoozed(item, now);
}

export function openItemWorkStatus(
  thread: OpenItemWorkThreadInput | null | undefined,
  linked = false,
): OpenItemWorkStatus | null {
  if (thread == null || thread.archivedAt !== null || thread.deletedAt !== null) {
    return linked ? "needs_check" : null;
  }
  const request = resolveAgentRequestStatus(thread);
  if (request !== null) return request;
  const active = threadRuntimeIsActive(thread.runtime);
  const holdingBackgroundWork =
    thread.runtime?.status === "idle" &&
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []);
  if (
    thread.latestRun?.status === "failed" ||
    (!active && !holdingBackgroundWork && thread.runtime?.lastError != null)
  ) {
    return "failed";
  }
  if (waitsOnAnotherThread(thread)) return "waiting_on_other";
  if (active || holdingBackgroundWork || thread.remoteWorking === true) {
    return "working";
  }
  if (thread.latestRun?.status === "completed") {
    return "finished";
  }
  return linked ? "needs_check" : null;
}

export function openItemWorkNeedsAttention(status: OpenItemWorkStatus | null): boolean {
  return (
    status !== null &&
    status !== "working" &&
    status !== "waiting_on_other" &&
    status !== "finished"
  );
}

export function openItemChecklistFromSteps(titles: readonly string[]): OpenItemChecklist {
  return { steps: titles.map((title) => ({ title, done: false })) };
}

export function openItemChecklistProgress(checklist: OpenItemChecklist) {
  return {
    completed: checklist.steps.filter((step) => step.done).length,
    total: checklist.steps.length,
  };
}

function startOfLocalDay(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

export function openItemDailyBriefing(
  items: readonly OpenItem[],
  now: Date,
  options: {
    readonly historyOnly?: boolean;
    readonly workStatusOf?: (item: OpenItem) => OpenItemWorkStatus | null;
    readonly priorityOf?: (item: OpenItem) => string | null;
    readonly changeOf?: (item: OpenItem) => "new" | "changed" | null;
  } = {},
) {
  const today = startOfLocalDay(now);
  const day = (offset: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset).getTime();
  const yesterday = day(-1);
  const tomorrow = day(1);
  const horizon = day(7);
  const awake = items.filter((item) => item.status === "open" && !isOpenItemSnoozed(item, now));
  const rank = (item: OpenItem) => {
    const priority = options.priorityOf?.(item);
    const due = item.dueAt ? at(item.dueAt) : Infinity;
    if (priority === "now" || due <= now.getTime()) return 0;
    if (priority === "today" || due < tomorrow) return 1;
    return 2;
  };
  // Only let sections shown by the client claim an item before the history sections.
  const briefing = options.historyOnly ? [] : awake;
  const seen = new Set<OpenItem>();
  const take = (rows: readonly OpenItem[]) =>
    rows.filter((item) => {
      if (seen.has(item)) return false;
      seen.add(item);
      return true;
    });
  return {
    priorities: take(
      briefing
        .filter((item) => item.direction === "needs_me" && !item.inProgressAt && rank(item) < 2)
        .sort((a, b) => rank(a) - rank(b) || compareOpen(a, b)),
    ),
    agents: take(
      briefing.filter((item) => {
        const status = options.workStatusOf?.(item) ?? null;
        return status === "finished" || openItemWorkNeedsAttention(status);
      }),
    ),
    commitments: take(
      awake.filter((item) => item.dueAt !== null && at(item.dueAt) < horizon).sort(compareOpen),
    ),
    waiting: take(
      briefing
        .filter((item) => item.direction === "waiting_on_other" && !item.inProgressAt)
        .sort(compareOpen),
    ),
    changed: take(
      awake
        .filter((item) => at(item.updatedAt) >= yesterday || options.changeOf?.(item))
        .sort((a, b) => at(b.updatedAt) - at(a.updatedAt)),
    ),
    completed: items.filter(
      (item) =>
        item.status === "done" &&
        item.closedAt !== null &&
        at(item.closedAt) >= yesterday &&
        at(item.closedAt) < today,
    ),
  };
}

// Older custom scanners append these fields to the excerpt. Keep the stored evidence intact.
export function openItemReminder(
  source?: Pick<NonNullable<OpenItem["source"]>, "kind" | "excerpt"> | null,
) {
  const text = source?.excerpt ?? null;
  if (!text || source?.kind !== "custom") return { text, deadline: null };
  const match =
    /(?:^|\s)first_seen:\s*(\d{4}-\d{2}-\d{2})\s*\|\s*deadline:\s*(none stated|unknown|not stated|none|\d{4}-\d{2}-\d{2})\s*$/i.exec(
      text,
    );
  if (!match || !openItemDueAtFromLocalDate(match[1]!)) return { text, deadline: null };
  const deadline = /^\d/.test(match[2]!) ? match[2]! : null;
  if (deadline && !openItemDueAtFromLocalDate(deadline)) return { text, deadline: null };
  return { text: text.slice(0, match.index).trimEnd() || null, deadline };
}

export function openItemSuggestedChecklists(title: string, m: M) {
  if (/\b(?:trial|subscription|renewal)\b/i.test(title)) {
    return [
      {
        id: "subscription",
        title: m(msg("Subscription")),
        steps: [
          m(msg("Check the renewal date and price")),
          m(msg("Decide whether to keep or cancel")),
          m(msg("Verify the subscription status")),
        ],
      },
    ];
  }
  if (/\b(?:appointment|checkup)\b/i.test(title)) {
    return [
      {
        id: "appointment",
        title: m(msg("Appointment")),
        steps: [
          m(msg("Confirm the time and location")),
          m(msg("Complete any required forms")),
          m(msg("Check what to bring and when to arrive")),
        ],
      },
    ];
  }
  if (/\b(?:bill|invoice|payment)\b/i.test(title)) {
    return [
      {
        id: "bill",
        title: m(msg("Bill")),
        steps: [
          m(msg("Verify the biller, amount and due date")),
          m(msg("Check for autopay or an earlier payment")),
          m(msg("Confirm payment through the official account")),
        ],
      },
    ];
  }
  return [];
}

/** A date-only due date means the end of that day in the creator's time zone. */
export function openItemDueAtFromLocalDate(date: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) return null;
  const [, year, month, day] = match.map(Number) as [number, number, number, number];
  // setFullYear, because the Date constructor maps years 0-99 to 1900-1999.
  const end = new Date(0);
  end.setFullYear(year, month - 1, day);
  // Noon, because some zones skip midnight or the last hour of a day.
  end.setHours(12, 0, 0, 0);
  // A rolled-over day means the date does not exist here, such as Feb 30 or a skipped day.
  if (end.getMonth() !== month - 1 || end.getDate() !== day) return null;
  end.setHours(23, 59, 59, 999);
  if (end.getDate() !== day) {
    // The day's last hour was skipped: end just before the next local midnight instead.
    end.setHours(0, 0, 0, 0);
    end.setTime(end.getTime() - 1);
  }
  // West of UTC, 9999-12-31 ends in year 10000, which the server's date format rejects.
  const iso = end.toISOString();
  return /^\d{4}-/.test(iso) ? iso : null;
}

/** The Jira host a source item links to, shown so users see where the link goes. */
export function openItemLinkHost(item: OpenItem): string | null {
  if (item.source?.kind !== "jira") return null;
  try {
    return new URL(item.source.url).host;
  } catch {
    return null;
  }
}

// Overdue first, then nearest due date, then oldest.
export function compareOpen(a: OpenItem, b: OpenItem): number {
  const aDue = a.dueAt === null ? Infinity : at(a.dueAt);
  const bDue = b.dueAt === null ? Infinity : at(b.dueAt);
  if (aDue !== bDue) return aDue - bDue;
  return at(a.createdAt) - at(b.createdAt);
}

function compareInProgress(
  a: OpenItem,
  b: OpenItem,
  workStatusOf?: (item: OpenItem) => OpenItemWorkStatus | null,
): number {
  const aAttention = workStatusOf ? (openItemWorkNeedsAttention(workStatusOf(a)) ? 0 : 1) : 1;
  const bAttention = workStatusOf ? (openItemWorkNeedsAttention(workStatusOf(b)) ? 0 : 1) : 1;
  if (aAttention !== bAttention) return aAttention - bAttention;
  const aStarted = a.inProgressAt != null ? at(a.inProgressAt) : at(a.createdAt);
  const bStarted = b.inProgressAt != null ? at(b.inProgressAt) : at(b.createdAt);
  if (aStarted !== bStarted) return aStarted - bStarted;
  return a.id.localeCompare(b.id);
}

export function groupOpenItems(
  items: ReadonlyArray<OpenItem>,
  now: Date,
  options?: { readonly workStatusOf?: (item: OpenItem) => OpenItemWorkStatus | null },
): OpenItemGroups {
  const today = startOfLocalDay(now);
  const open = items.filter((item) => item.status === "open").sort(compareOpen);
  const awake = open.filter((item) => !isOpenItemSnoozed(item, now));
  return {
    needsMe: awake.filter((item) => item.inProgressAt == null && item.direction === "needs_me"),
    inProgress: awake
      .filter((item) => item.inProgressAt != null)
      .sort((a, b) => compareInProgress(a, b, options?.workStatusOf)),
    waitingOnOther: awake.filter(
      (item) => item.inProgressAt == null && item.direction === "waiting_on_other",
    ),
    snoozed: open.filter((item) => isOpenItemSnoozed(item, now)),
    doneToday: items
      .filter((item) => item.closedAt !== null && at(item.closedAt) >= today)
      .sort((a, b) => at(b.closedAt ?? "") - at(a.closedAt ?? "")),
  };
}

function openItemCountsTowardBadge(item: OpenItem, now: Date) {
  return (
    item.status === "open" &&
    item.direction === "needs_me" &&
    item.inProgressAt == null &&
    !isOpenItemSnoozed(item, now)
  );
}

/** Counts awake Needs you items. Red only when one is overdue. */
export function openItemsBadge(items: ReadonlyArray<OpenItem>, now: Date): OpenItemsBadge {
  const needsMe = items.filter((item) => openItemCountsTowardBadge(item, now));
  return {
    count: needsMe.length,
    overdue: needsMe.some((item) => openItemDueState(item, now) === "overdue"),
  };
}

/** The next instant any group, badge, or due state changes; clients re-render then. */
export function nextOpenItemsBoundary(items: ReadonlyArray<OpenItem>, now: Date): Date {
  const nowMs = now.getTime();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  let next = tomorrow;
  for (const item of items) {
    if (item.status !== "open") continue;
    const candidates = [
      item.snoozedUntil === null ? NaN : at(item.snoozedUntil),
      item.dueAt === null ? NaN : at(item.dueAt),
      item.dueAt === null ? NaN : at(item.dueAt) - OPEN_ITEM_DUE_SOON_MS,
    ];
    for (const candidate of candidates) {
      if (candidate > nowMs && candidate < next) next = candidate;
    }
  }
  return new Date(next);
}

type AgentWaitingInput = ThreadSnoozeShell &
  AgentRequestInput &
  Pick<
    EnvironmentThreadShell,
    "archivedAt" | "deletedAt" | "updatedAt" | "pendingUserInputAt" | "pendingApprovalAt"
  >;

interface WaitingAgent<T> {
  readonly thread: T;
  readonly status: AgentRequestStatus;
}

/** Outstanding agent requests, oldest first. Never stored. */
export function agentsWaiting<T extends AgentWaitingInput>(
  threads: ReadonlyArray<T>,
  now: Date,
): ReadonlyArray<WaitingAgent<T>> {
  const waiting: Array<WaitingAgent<T>> = [];
  const clock = { now: now.toISOString() };
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const status = resolveAgentRequestStatus(thread);
    if (status !== null && !effectiveSnoozed(thread, clock)) waiting.push({ thread, status });
  }
  // Sort by when the wait began, not the last update: a rename must not reorder the list.
  const waitingSince = (thread: AgentWaitingInput) =>
    at(thread.pendingUserInputAt ?? thread.pendingApprovalAt ?? thread.updatedAt);
  return waiting.sort((a, b) => waitingSince(a.thread) - waitingSince(b.thread));
}

/** When the next snoozed thread wakes, so its waiting agent shows again. Infinity if none. */
export function nextThreadWake(
  threads: ReadonlyArray<Pick<ThreadSnoozeShell, "snoozedUntil">>,
  now: Date,
): number {
  let next = Infinity;
  for (const thread of threads) {
    const wake = thread.snoozedUntil == null ? NaN : at(thread.snoozedUntil);
    if (wake > now.getTime() && wake < next) next = wake;
  }
  return next;
}

export interface OpenItemsWeek {
  readonly closed: ReadonlyArray<OpenItem>;
  readonly needsMe: ReadonlyArray<OpenItem>;
  readonly waitingOnOther: ReadonlyArray<OpenItem>;
  readonly openLongest: ReadonlyArray<OpenItem>;
}

export function openItemsClosedThisWeek(items: readonly OpenItem[], now: Date) {
  const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  return items
    .filter((item) => {
      if (item.status === "open" || item.closedAt === null) return false;
      const closedAt = at(item.closedAt);
      return closedAt >= since && closedAt < tomorrow;
    })
    .sort((a, b) => at(b.closedAt ?? "") - at(a.closedAt ?? ""));
}

/** Transitions from the last 7 local days, today included, newest first. */
export function openItemsWeekHistory(
  transitions: ReadonlyArray<OpenItemTransition>,
  now: Date,
): ReadonlyArray<OpenItemTransition> {
  const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
  return transitions
    .filter((transition) => at(transition.createdAt) >= since)
    .sort((a, b) => at(b.createdAt) - at(a.createdAt));
}

const COMPLETION_MATCH_WINDOW_MS = 60_000;

export function openItemCompletionHistory(
  closed: readonly OpenItem[],
  transitions: readonly OpenItemTransition[],
  now: Date,
  itemKey: (item: OpenItem) => string,
  transitionKey: (entry: OpenItemTransition) => string,
) {
  const pending = new Map(closed.map((item) => [itemKey(item), item]));
  const matches = new Map<OpenItem, OpenItemTransition>();
  const activity = openItemsWeekHistory(transitions, now).filter((entry) => {
    const key = transitionKey(entry);
    // Walk backwards and stop at a reopen so an earlier close stays in Activity.
    if (entry.kind === "reopened") pending.delete(key);
    if (entry.kind !== "closed") return true;
    const item = pending.get(key);
    if (
      item?.closedAt != null &&
      Math.abs(at(entry.createdAt) - at(item.closedAt)) <= COMPLETION_MATCH_WINDOW_MS
    ) {
      pending.delete(key);
      matches.set(item, entry);
      return false;
    }
    return true;
  });
  return { matches, activity };
}

/** The last 7 local days, today included. Reopened items no longer count as closed. */
export function openItemsWeek(items: ReadonlyArray<OpenItem>, now: Date): OpenItemsWeek {
  const open = items.filter((item) => item.status === "open");
  return {
    closed: openItemsClosedThisWeek(items, now),
    needsMe: open.filter(
      (item) => item.direction === "needs_me" && !isOpenItemInProgress(item, now),
    ),
    waitingOnOther: open.filter(
      (item) => item.direction === "waiting_on_other" && !isOpenItemInProgress(item, now),
    ),
    openLongest: [...open].sort((a, b) => at(a.createdAt) - at(b.createdAt)).slice(0, 3),
  };
}

export const OPEN_ITEM_PRIORITY_ORDER = ["now", "today", "upcoming", "undated", "low"] as const;
type PriorityBand = (typeof OPEN_ITEM_PRIORITY_ORDER)[number];
type ManualPriority = Pick<OpenItemsPreferences["priorities"][number], "priority" | "updatedAt">;
export function openItemRuleScope(item: OpenItem) {
  return JSON.stringify([item.source?.scheduledTaskId ?? null, openItemSourceKey(item)]);
}

export function classifyOpenItemPriority(item: OpenItem, now: Date): Exclude<PriorityBand, "low"> {
  if (item.dueAt === null) return "undated";
  const due = at(item.dueAt);
  if (due <= now.getTime()) return "now";
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return due < tomorrow.getTime() ? "today" : "upcoming";
}

export function isFreshPriorityOverride(
  entry: ManualPriority | undefined,
  nowMs: number,
): entry is ManualPriority {
  return entry !== undefined && nowMs - entry.updatedAt < OPEN_ITEM_PRIORITY_TTL_MS;
}

export function resolveOpenItemPriority(
  item: OpenItem,
  now: Date,
  override: ManualPriority | undefined,
  rules: readonly OpenItemPriorityRule[] = [],
  host?: string | null,
): { readonly priority: PriorityBand; readonly isManual: boolean } {
  if (isFreshPriorityOverride(override, now.getTime())) {
    return { priority: override.priority, isManual: true };
  }
  const deadline = classifyOpenItemPriority(item, now);
  if (rules.length && deadline !== "now" && deadline !== "today") {
    const scope = openItemRuleScope(item);
    const title = item.title.toLowerCase();
    const rule = rules.find(
      (r) =>
        r.enabled &&
        r.environmentId === host &&
        r.scope === scope &&
        title.includes(r.phrase.toLowerCase()),
    );
    if (rule) return { priority: rule.priority, isManual: false };
  }
  return { priority: deadline, isManual: false };
}

export function openItemReviewState(item: OpenItem, now: Date, previous: string | undefined) {
  if (item.status !== "open" || isOpenItemSnoozed(item, now)) return null;
  if (previous === undefined) return "new";
  return previous === openItemReviewRevision(item) ? null : "changed";
}

export function openItemReviewRevision(item: OpenItem) {
  const source = item.source;
  return Hash.string(
    JSON.stringify([
      item.title,
      item.dueAt,
      item.counterparty,
      item.repeat?.frequency,
      item.repeat?.timeZone,
      source?.excerpt,
      source?.url,
      source?.kind === "custom" ? source.recordId : source?.messageId,
      source?.actionIds,
      source?.kind === "custom" ? source.pdfReceipt?.signature : null,
      ...(item.attentionAt ? [item.attentionAt, item.attentionEvidence] : []),
      ...(item.checklist ? [item.checklist.steps, item.checklist.notes] : []),
    ]),
  ).toString(36);
}

function itemReferences(item: OpenItem) {
  const source = item.source;
  const keys = new Set<string>();
  let text = item.title;
  if (source) {
    text += " " + source.excerpt;
    if (source.kind !== "custom") {
      keys.add(JSON.stringify([source.scheduledTaskId, source.kind, source.conversationKey]));
      if (source.kind !== "slack" && source.kind !== "outlook")
        text += " " + source.conversationKey;
    }
  }
  for (const [key] of text.matchAll(/(?<![\w-])[A-Z][A-Z0-9_]{1,20}-\d{1,12}(?![\w-])/gu))
    keys.add("issue:" + key);
  for (const [key] of text.matchAll(/(?<![\w./-])[\w.-]{1,80}\/[\w.-]{1,100}#\d{1,12}(?![\w-])/gu))
    keys.add("repo:" + key.toLowerCase());
  for (const [, code] of text.matchAll(
    /\b(?:booking|reservation|confirmation|pnr|order)\s*(?:number|code|ref)?[\s:#-]+([a-z0-9]{6,24})(?![\w-])/giu,
  )) {
    if (code && /\d/u.test(code)) keys.add("reference:" + code.toUpperCase());
  }
  return keys;
}

// The caller supplies the owning server's items. Suggestions never change either item.
export function getOpenItemRelationships(item: OpenItem, items: readonly OpenItem[]) {
  const references = itemReferences(item);
  const related: { item: OpenItem; suggested: boolean }[] = [];
  for (const other of items) {
    if (
      other.id === item.id ||
      item.excludedItemIds?.includes(other.id) ||
      other.excludedItemIds?.includes(item.id)
    )
      continue;
    if (item.relatedItemIds?.includes(other.id) || other.relatedItemIds?.includes(item.id))
      related.push({ item: other, suggested: false });
    else if (references.size > 0 && [...itemReferences(other)].some((key) => references.has(key)))
      related.push({ item: other, suggested: true });
  }
  return related;
}

const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const frequencies = { day: "daily", week: "weekly", month: "monthly", year: "yearly" } as const;

export function parseOpenItemCapture(text: string, now: Date) {
  let title = text.trim();
  const parsed: {
    title: string;
    dueDate?: string;
    frequency?: (typeof frequencies)[keyof typeof frequencies];
    direction?: "needs_me" | "waiting_on_other";
    counterparty?: string;
  } = { title };
  const commitment = /^(waiting (?:on|for)|i owe)\s+([^:\n]{1,120}):\s*(.+)$/iu.exec(title);
  if (commitment?.[2]?.trim() && commitment[3]) {
    parsed.direction = commitment[1]?.toLowerCase() === "i owe" ? "needs_me" : "waiting_on_other";
    parsed.counterparty = commitment[2].trim();
    title = commitment[3].trim();
  }
  const repeat = /\s+every (day|week|month|year)$/iu.exec(title);
  if (repeat?.[1]) {
    parsed.frequency = frequencies[repeat[1].toLowerCase() as keyof typeof frequencies];
    title = title.slice(0, repeat.index).trim();
  }
  const date =
    /\s+(?:(?:due|on|by)\s+)?(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{4}-\d{2}-\d{2})$/iu.exec(
      title,
    );
  if (date?.[1]) {
    const token = date[1].toLowerCase();
    let dueDate = token;
    if (!token.includes("-")) {
      const days =
        token === "today"
          ? 0
          : token === "tomorrow"
            ? 1
            : (weekdays.indexOf(token) - now.getDay() + 7) % 7;
      const due = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 12);
      dueDate = [
        due.getFullYear(),
        String(due.getMonth() + 1).padStart(2, "0"),
        String(due.getDate()).padStart(2, "0"),
      ].join("-");
    }
    if (!openItemDueAtFromLocalDate(dueDate)) return null;
    parsed.dueDate = dueDate;
    title = title.slice(0, date.index).trim();
  }
  return title && title !== parsed.title ? { ...parsed, title } : null;
}

export type OpenItemPriority = ManualPriority["priority"];
export type OpenItemBand = PriorityBand;
export type OpenItemPriorityOverrideEntry = ManualPriority;
export type OpenItemPriorityOverrides = Readonly<Record<string, OpenItemPriorityOverrideEntry>>;
export type OpenItemPriorityRule = OpenItemsPreferences["rules"][number] & {
  readonly environmentId?: string;
};

export interface OpenItemsBoardGroups {
  /** Needs you first, then items a source marked uncertain ("Needs review"). */
  readonly needsYou: ReadonlyArray<OpenItem>;
  readonly inProgress: ReadonlyArray<OpenItem>;
  readonly waiting: ReadonlyArray<OpenItem>;
  readonly later: ReadonlyArray<OpenItem>;
}

export const openItemArrivalMs = (item: Pick<OpenItem, "createdAt" | "attentionAt">) =>
  at(item.attentionAt ?? item.createdAt);

export function isOpenItemUnseen(item: OpenItem, lastSeenAtMs: number | null, now: Date): boolean {
  if (lastSeenAtMs === null) return false;
  if (!openItemCountsTowardBadge(item, now)) return false;
  return openItemArrivalMs(item) > lastSeenAtMs;
}

export function maxOpenItemArrivalMs(items: ReadonlyArray<OpenItem>): number | null {
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const arrival = openItemArrivalMs(item);
    if (arrival > maxMs) maxMs = arrival;
  }
  return Number.isFinite(maxMs) ? maxMs : null;
}

export function openItemWorkStatusLookup(
  threads: readonly (Pick<EnvironmentThreadShell, "environmentId" | "id"> &
    OpenItemWorkThreadInput)[],
  resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null,
) {
  const byThread = new Map(
    threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread] as const),
  );
  return (item: OpenItem) => {
    if (!item.workThreadId && item.workRevision == null) return null;
    const owner = item.workThreadId ? resolveEnvironmentId(item) : null;
    return openItemWorkStatus(
      owner && item.workThreadId ? byThread.get(`${owner}:${item.workThreadId}`) : undefined,
      true,
    );
  };
}

export function openItemNeedsWorkReview(status: OpenItemWorkStatus | null) {
  return status === "finished" || openItemWorkNeedsAttention(status);
}

export function groupOpenItemsBoard(
  items: ReadonlyArray<OpenItem>,
  now: Date,
  options?: { readonly workStatusOf?: (item: OpenItem) => OpenItemWorkStatus | null },
): OpenItemsBoardGroups {
  const open = items.filter((item) => item.status === "open").sort(compareOpen);
  const awake = open.filter((item) => !isOpenItemSnoozed(item, now));
  return {
    needsYou: awake.filter(
      (item) =>
        item.inProgressAt == null && (item.direction === "needs_me" || item.direction === "maybe"),
    ),
    inProgress: awake
      .filter((item) => item.inProgressAt != null)
      .sort((a, b) => compareInProgress(a, b, options?.workStatusOf)),
    waiting: awake.filter(
      (item) => item.inProgressAt == null && item.direction === "waiting_on_other",
    ),
    later: open.filter((item) => isOpenItemSnoozed(item, now)),
  };
}

export function openItemSelectionKey(
  environmentId: string | null | undefined,
  itemId: string,
): string {
  return `${environmentId ?? ""}:${itemId}`;
}

export type PriorityGroupedNeedsYou = Readonly<Record<OpenItemBand, ReadonlyArray<OpenItem>>>;

export function groupNeedsYouByPriority(
  items: ReadonlyArray<OpenItem>,
  now: Date,
  overrides: OpenItemPriorityOverrides,
  resolveEnvironmentId: (item: OpenItem) => string | null | undefined,
  rules: readonly OpenItemPriorityRule[] = [],
): PriorityGroupedNeedsYou {
  const grouped: Record<OpenItemBand, OpenItem[]> = {
    now: [],
    today: [],
    upcoming: [],
    undated: [],
    low: [],
  };
  for (const item of items) {
    const host = resolveEnvironmentId(item);
    const key = openItemSelectionKey(host, item.id);
    const { priority } = resolveOpenItemPriority(item, now, overrides[key], rules, host);
    grouped[priority].push(item);
  }
  return grouped;
}

export type InboxBand = OpenItemBand | "recent" | "decisions" | "unread" | "earlier";
export type InboxSection = {
  readonly band: InboxBand;
  readonly items: readonly OpenItem[];
};

export function newestRequestFirst(a: OpenItem, b: OpenItem) {
  return openItemArrivalMs(b) - openItemArrivalMs(a);
}

export function inboxAttention(
  board: Pick<OpenItemsBoardGroups, "needsYou" | "inProgress">,
  now: Date,
  options: {
    readonly legacyPriorities?: boolean;
    readonly overrides: OpenItemPriorityOverrides;
    readonly rules: readonly OpenItemPriorityRule[];
    readonly resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null;
    readonly workStatusOf: (item: OpenItem) => OpenItemWorkStatus | null;
    readonly waiting: readonly {
      readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "id">;
    }[];
    readonly lastSeen: (item: OpenItem) => number | null;
    readonly changeOf: (item: OpenItem) => "new" | "changed" | null;
  },
) {
  const { overrides, rules, resolveEnvironmentId, workStatusOf, waiting, lastSeen, changeOf } =
    options;
  const groups = groupNeedsYouByPriority(
    board.needsYou,
    now,
    overrides,
    resolveEnvironmentId,
    rules,
  );
  const reviews = board.inProgress.filter((item) => openItemNeedsWorkReview(workStatusOf(item)));
  const waitingKeys = new Set(
    waiting.map(({ thread }) => JSON.stringify([thread.environmentId, thread.id])),
  );
  const linked = (item: OpenItem) =>
    item.inProgressAt &&
    item.workThreadId &&
    waitingKeys.has(JSON.stringify([resolveEnvironmentId(item), item.workThreadId]));
  const recent: OpenItem[] = [];
  const decisions = [...reviews];
  const stillUnread: OpenItem[] = [];
  const earlier: OpenItem[] = [];
  for (const band of OPEN_ITEM_PRIORITY_ORDER) {
    for (const item of groups[band]) {
      if (isOpenItemUnseen(item, lastSeen(item), now)) recent.push(item);
      else if (band === "now" || band === "today" || item.direction === "maybe")
        decisions.push(item);
      else if (changeOf(item)) stillUnread.push(item);
      else earlier.push(item);
    }
  }
  recent.sort(newestRequestFirst);
  stillUnread.sort(newestRequestFirst);
  const showPriorityBands =
    options.legacyPriorities &&
    recent.length === 0 &&
    stillUnread.length === 0 &&
    reviews.length === 0;
  const sections: InboxSection[] = showPriorityBands
    ? OPEN_ITEM_PRIORITY_ORDER.map((band) => ({
        band,
        items: band === "undated" ? [...groups[band]].sort(newestRequestFirst) : groups[band],
      }))
    : [
        { band: "recent", items: recent },
        { band: "decisions", items: decisions },
        { band: "unread", items: stillUnread },
        { band: "earlier", items: earlier.sort(newestRequestFirst) },
      ];
  const ready = reviews.filter((item) => workStatusOf(item) === "finished").length;
  const overdue = decisions.filter(
    (item) => !item.inProgressAt && openItemDueState(item, now) === "overdue",
  ).length;
  const requests = [...recent, ...decisions.filter((item) => !linked(item)), ...stillUnread];
  const count = requests.length + waiting.length;
  return {
    sections: sections.filter(({ items }) => items.length),
    requests,
    count,
    urgent: waiting.length > 0,
    newest: recent[0],
    unseenCount: recent.length,
    ready,
    overdue,
    decisions: count - recent.length - stillUnread.length - ready - overdue,
    unread: stillUnread.length,
    earlier,
    earlierInPriorityBands: showPriorityBands ? earlier.length : 0,
  };
}
