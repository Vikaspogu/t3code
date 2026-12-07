import { compareOpen } from "@t3tools/client-runtime/state/open-items";
import type {
  OpenItem,
  OpenItemSourceHealth,
  OpenItemsSourceKind,
  OpenItemTransition,
} from "@t3tools/contracts";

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

/** Origins present in items or configured in source health, in a stable order. */
export function openItemsFilterOrigins(
  items: ReadonlyArray<OpenItem>,
  sourceHealth: ReadonlyArray<Pick<OpenItemSourceHealth, "source">>,
): ReadonlyArray<OpenItemOrigin> {
  const present = new Set<OpenItemOrigin>(items.map(openItemOrigin));
  for (const entry of sourceHealth) {
    present.add(entry.source);
  }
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

export type OpenItemSourceFailureKind = "auth_failed" | "rate_limited" | "failed";

export type OpenItemSourceHealthSummary =
  | { readonly state: "pending"; readonly canRetry: false }
  | { readonly state: "ready"; readonly canRetry: false }
  | { readonly state: "ok"; readonly lastSuccessAt: string; readonly canRetry: false }
  | {
      readonly state: "error";
      readonly failureKind: OpenItemSourceFailureKind;
      readonly consecutiveFailures: number;
      readonly lastSuccessAt: string | null;
      readonly retryInMs: number | null;
      readonly errorDetail: string | null;
      readonly canRetry: true;
    };

const AUTH_ERROR_PATTERN =
  /\b(auth[_ -]?failed|unauthori[sz]ed|token expired|invalid[_ ]token|not logged in|re-?auth(?:enticate)?|sign in)\b|\b(?:http|status(?:\s+code)?)\s*[:=]?\s*401\b/i;
const RATE_LIMIT_ERROR_PATTERN =
  /\b(rate[_ -]?limit(?:ed)?|too many requests|throttl(?:ed|ing))\b|\b(?:http|status(?:\s+code)?)\s*[:=]?\s*429\b/i;

export function describeOpenItemSourceHealth(
  health: OpenItemSourceHealth | undefined,
  now: Date,
): OpenItemSourceHealthSummary {
  if (health === undefined) return { state: "pending", canRetry: false };
  const nextAllowedMs = health.nextAllowedAt === null ? NaN : at(health.nextAllowedAt);
  const retryInMs = nextAllowedMs > now.getTime() ? nextAllowedMs - now.getTime() : null;
  const trimmedError = health.lastError?.trim() ?? "";
  const isFailing = health.consecutiveFailures > 0 || trimmedError.length > 0 || retryInMs !== null;
  if (isFailing) {
    let failureKind: OpenItemSourceFailureKind = "failed";
    let errorDetail: string | null = trimmedError.length > 0 ? trimmedError : null;
    if (
      trimmedError === "auth_failed" ||
      trimmedError === "rate_limited" ||
      trimmedError === "failed"
    ) {
      failureKind = trimmedError;
      errorDetail = null;
    } else if (AUTH_ERROR_PATTERN.test(trimmedError)) {
      failureKind = "auth_failed";
    } else if (RATE_LIMIT_ERROR_PATTERN.test(trimmedError)) {
      failureKind = "rate_limited";
    }
    return {
      state: "error",
      failureKind,
      consecutiveFailures: Math.max(1, health.consecutiveFailures),
      lastSuccessAt: health.lastSuccessAt,
      retryInMs,
      errorDetail,
      canRetry: true,
    };
  }
  if (health.lastSuccessAt !== null) {
    return { state: "ok", lastSuccessAt: health.lastSuccessAt, canRetry: false };
  }
  return { state: "ready", canRetry: false };
}

export function nextSourceHealthWake(
  sourceHealth: ReadonlyArray<Pick<OpenItemSourceHealth, "nextAllowedAt">>,
  nowMs: number,
): number {
  let nextMs = Number.POSITIVE_INFINITY;
  for (const entry of sourceHealth) {
    if (entry.nextAllowedAt === null) continue;
    const allowedMs = Date.parse(entry.nextAllowedAt);
    if (allowedMs > nowMs && allowedMs < nextMs) nextMs = allowedMs;
  }
  return nextMs;
}

export type RetryDurationParts =
  | { readonly kind: "minutes"; readonly minutes: number }
  | { readonly kind: "hours"; readonly hours: number }
  | { readonly kind: "hours_minutes"; readonly hours: number; readonly minutes: number };

export function retryDurationParts(retryInMs: number): RetryDurationParts {
  const totalMinutes = Math.max(1, Math.ceil(retryInMs / 60_000));
  if (totalMinutes < 60) return { kind: "minutes", minutes: totalMinutes };
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? { kind: "hours", hours } : { kind: "hours_minutes", hours, minutes };
}
