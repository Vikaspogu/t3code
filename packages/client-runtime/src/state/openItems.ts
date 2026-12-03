// @effect-diagnostics globalDate:off -- due dates and "done today" use the viewer's local calendar.
import type { OpenItem } from "@t3tools/contracts";

const OPEN_ITEM_DUE_SOON_MS = 24 * 60 * 60 * 1_000;

export type OpenItemDueState = "overdue" | "due_soon" | "later" | "none";

export interface OpenItemGroups {
  readonly needsMe: ReadonlyArray<OpenItem>;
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

// Overdue first, then nearest due date, then oldest.
function compareOpen(a: OpenItem, b: OpenItem): number {
  const aDue = a.dueAt === null ? Infinity : at(a.dueAt);
  const bDue = b.dueAt === null ? Infinity : at(b.dueAt);
  if (aDue !== bDue) return aDue - bDue;
  return at(a.createdAt) - at(b.createdAt);
}

export function groupOpenItems(items: ReadonlyArray<OpenItem>, now: Date): OpenItemGroups {
  const today = startOfLocalDay(now);
  const open = items.filter((item) => item.status === "open").sort(compareOpen);
  const awake = open.filter((item) => !isOpenItemSnoozed(item, now));
  return {
    needsMe: awake.filter((item) => item.direction === "needs_me"),
    waitingOnOther: awake.filter((item) => item.direction === "waiting_on_other"),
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
