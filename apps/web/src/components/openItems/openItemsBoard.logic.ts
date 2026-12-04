import { compareOpen } from "@t3tools/client-runtime/state/open-items";
import type { OpenItem, OpenItemsSourceKind, OpenItemTransition } from "@t3tools/contracts";

export type OpenItemOrigin = OpenItemsSourceKind | "t3";
export type OpenItemsSourceFilter = OpenItemOrigin | "all";

export const OPEN_ITEM_SOURCE_NAMES: Record<OpenItemsSourceKind, string> = {
  slack: "Slack",
  jira: "Jira",
  outlook: "Outlook",
};

export interface OpenItemsBoardGroups {
  /** Needs you first, then items a source marked uncertain ("Needs review"). */
  readonly needsYou: ReadonlyArray<OpenItem>;
  readonly waiting: ReadonlyArray<OpenItem>;
  readonly later: ReadonlyArray<OpenItem>;
}

export interface OpenItemsBoardBadge {
  readonly count: number;
  readonly urgent: boolean;
}

const at = (iso: string) => Date.parse(iso);
const isSnoozed = (item: OpenItem, now: Date) =>
  item.snoozedUntil !== null && at(item.snoozedUntil) > now.getTime();

const openItemOrigin = (item: OpenItem): OpenItemOrigin => item.source?.kind ?? "t3";

export function groupOpenItemsBoard(
  items: ReadonlyArray<OpenItem>,
  now: Date,
): OpenItemsBoardGroups {
  const open = items.filter((item) => item.status === "open").sort(compareOpen);
  const awake = open.filter((item) => !isSnoozed(item, now));
  return {
    needsYou: awake.filter((item) => item.direction === "needs_me" || item.direction === "maybe"),
    waiting: awake.filter((item) => item.direction === "waiting_on_other"),
    later: open.filter((item) => isSnoozed(item, now)),
  };
}

/** Awake items that need you plus waiting agents. Red only while an agent waits. */
export function openItemsBoardBadge(
  items: ReadonlyArray<OpenItem>,
  agentsWaitingCount: number,
  now: Date,
): OpenItemsBoardBadge {
  return {
    count:
      groupOpenItemsBoard(items, now).needsYou.filter((item) => item.direction === "needs_me")
        .length + agentsWaitingCount,
    urgent: agentsWaitingCount > 0,
  };
}

export function filterOpenItemsBySource(
  items: ReadonlyArray<OpenItem>,
  filter: OpenItemsSourceFilter,
): ReadonlyArray<OpenItem> {
  return filter === "all" ? items : items.filter((item) => openItemOrigin(item) === filter);
}

/** Origins present in the list, in a stable order, so filters never show empty choices. */
export function openItemOrigins(items: ReadonlyArray<OpenItem>): ReadonlyArray<OpenItemOrigin> {
  const present = new Set(items.map(openItemOrigin));
  return (["t3", "slack", "jira", "outlook"] as const).filter((origin) => present.has(origin));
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
