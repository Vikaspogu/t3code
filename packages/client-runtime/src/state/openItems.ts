// oxlint-disable effecttsgo/global-date -- These synchronous view helpers use the device’s local calendar.
import {
  customOpenItemKey,
  type EnvironmentId,
  type OpenItem,
  type ServerSettings,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";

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
export type OpenItemDueState = "overdue" | "due_soon" | "later" | "none";

export type OpenItemWorkStatus =
  | "needs_approval"
  | "needs_input"
  | "failed"
  | "working"
  | "finished";

export type OpenItemWorkThreadInput = Pick<
  EnvironmentThreadShell,
  | "archivedAt"
  | "deletedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
};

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

function isOpenItemSnoozed(item: OpenItem, now: Date): boolean {
  return item.snoozedUntil !== null && at(item.snoozedUntil) > now.getTime();
}

export function isOpenItemInProgress(item: OpenItem, now: Date): boolean {
  return item.status === "open" && item.inProgressAt != null && !isOpenItemSnoozed(item, now);
}

export function openItemWorkStatus(
  thread: OpenItemWorkThreadInput | null | undefined,
): OpenItemWorkStatus | null {
  if (thread == null || thread.archivedAt !== null || thread.deletedAt !== null) return null;
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "needs_approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "needs_input";
  }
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
  if (active || holdingBackgroundWork || thread.remoteWorking === true) {
    return "working";
  }
  if (thread.latestRun?.status === "completed") {
    return "finished";
  }
  return null;
}

export function openItemWorkNeedsAttention(status: OpenItemWorkStatus | null): boolean {
  return status === "needs_approval" || status === "needs_input" || status === "failed";
}

function startOfLocalDay(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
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

export function compareInProgress(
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

/** Counts awake Needs you items. Red only when one is overdue. */
export function openItemsBadge(items: ReadonlyArray<OpenItem>, now: Date): OpenItemsBadge {
  const needsMe = groupOpenItems(items, now).needsMe;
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

export type AgentWaitingReason = "approval" | "input";

type AgentWaitingInput = ThreadSnoozeShell &
  Pick<
    EnvironmentThreadShell,
    "archivedAt" | "deletedAt" | "updatedAt" | "pendingUserInputAt" | "pendingApprovalAt"
  >;

/** Threads whose agent waits on an approval or an answer, longest wait first. Never stored. */
export function agentsWaiting<T extends AgentWaitingInput>(
  threads: ReadonlyArray<T>,
  now: Date,
): ReadonlyArray<{ readonly thread: T; readonly reason: AgentWaitingReason }> {
  const waiting: Array<{ readonly thread: T; readonly reason: AgentWaitingReason }> = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    if (effectiveSnoozed(thread, { now: now.toISOString() })) continue;
    if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
      waiting.push({ thread, reason: "approval" });
    } else if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
      waiting.push({ thread, reason: "input" });
    }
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

/** The last 7 local days, today included. Reopened items no longer count as closed. */
export function openItemsWeek(items: ReadonlyArray<OpenItem>, now: Date): OpenItemsWeek {
  const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const open = items.filter((item) => item.status === "open");
  return {
    closed: items
      .filter((item) => {
        if (item.status === "open" || item.closedAt === null) return false;
        const closedAt = at(item.closedAt);
        return closedAt >= since && closedAt < tomorrow;
      })
      .sort((a, b) => at(b.closedAt ?? "") - at(a.closedAt ?? "")),
    needsMe: open.filter(
      (item) => item.direction === "needs_me" && !isOpenItemInProgress(item, now),
    ),
    waitingOnOther: open.filter(
      (item) => item.direction === "waiting_on_other" && !isOpenItemInProgress(item, now),
    ),
    openLongest: [...open].sort((a, b) => at(a.createdAt) - at(b.createdAt)).slice(0, 3),
  };
}
