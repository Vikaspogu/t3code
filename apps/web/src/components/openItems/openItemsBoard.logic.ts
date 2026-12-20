import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  openItemSourceKey as openItemOrigin,
  OPEN_ITEM_PRIORITY_ORDER,
  isFreshPriorityOverride,
  openItemRuleScope,
  resolveOpenItemPriority,
  compareInProgress,
  compareOpen,
  isOpenItemSnoozed,
  openItemCountsTowardBadge,
  openItemReminder,
  openItemLinkHost,
  openItemDueState,
  openItemWorkStatus,
  openItemWorkNeedsAttention,
  openItemCompletionHistory,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import {
  openItemSourceRefKey,
  type OpenItemSourceRef,
  type EnvironmentId,
  OPEN_ITEM_SOURCE_LABELS,
  OPEN_ITEM_REVIEW_LIMIT,
  OPEN_ITEM_PRIORITY_LIMIT,
  OPEN_ITEM_PRIORITY_TTL_MS,
  OpenItemPriorityRule as SharedPriorityRule,
  OpenItemsSourceKind,
  type OpenItem,
  type OpenItemSourceHealth,
  type OpenItemTransition,
  type ProjectId,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { Schema } from "effect";

export type OpenItemOrigin = ReturnType<typeof openItemOrigin>;
export type OpenItemsSourceFilter = OpenItemOrigin | "all";

export const OPEN_ITEM_SOURCE_NAMES = OPEN_ITEM_SOURCE_LABELS;

const OPEN_ITEM_ORIGIN_ORDER: ReadonlyArray<OpenItemOrigin> = [
  "t3",
  ...OpenItemsSourceKind.literals,
];

function orderedOrigins(present: Set<OpenItemOrigin>) {
  return [
    ...OPEN_ITEM_ORIGIN_ORDER.filter((origin) => present.has(origin)),
    ...[...present].filter((origin) => origin.startsWith("custom:")),
  ];
}

export function sourceLabels(
  items: ReadonlyArray<OpenItem>,
  health: ReadonlyArray<OpenItemSourceHealth>,
) {
  const labels: Record<string, string> = { ...OPEN_ITEM_SOURCE_LABELS };
  for (const item of items) {
    if (item.source?.kind === "custom") labels[openItemOrigin(item)] = item.source.label;
  }
  for (const entry of health) {
    if (entry.source === "custom") labels[openItemSourceRefKey(entry)] = entry.label;
  }
  return labels;
}

const normalizeRepoKey = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "");

const knownWebEndpoint = (value: string | undefined): string | null => {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:") return `https:${parsed.port || "443"}`;
    if (parsed.protocol === "http:") return `http:${parsed.port || "80"}`;
    return null;
  } catch {
    return null;
  }
};

const webEndpointMatches = (target: string, project: string | null): boolean =>
  target === "https:443" ? project === null || project === "https:443" : project === target;

function openItemRepositoryKey(item: OpenItem): {
  readonly provider: "github" | "gitlab";
  readonly key: string;
  readonly endpoint: string;
} | null {
  const source = item.source;
  if (!source || (source.kind !== "github" && source.kind !== "gitlab")) return null;
  let parsed: URL;
  try {
    parsed = new URL(source.url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const parts = parsed.pathname.split("/").filter(Boolean);
  const repoPath =
    source.kind === "github"
      ? parts.length === 4 && parts[2] === "issues"
        ? `${parts[0]}/${parts[1]}`
        : null
      : // ponytail: root-only /groups/ exclusion matches OpenItemsService and source-control-gitlab; prefixed GitLab installs need per-host prefix config if ever supported.
        parts.length >= 5 &&
          parts[0]?.toLowerCase() !== "groups" &&
          parts[parts.length - 3] === "-" &&
          (parts[parts.length - 2] === "issues" || parts[parts.length - 2] === "work_items")
        ? parts.slice(0, -3).join("/")
        : null;
  return repoPath === null
    ? null
    : {
        provider: source.kind,
        key: `${parsed.hostname.toLowerCase()}/${normalizeRepoKey(repoPath)}`,
        endpoint: `https:${parsed.port || "443"}`,
      };
}

/**
 * Match a GitHub or GitLab Open item to a single unambiguous project by host + repository path.
 * Prefers direct repository matches and falls back to fork origin only when no direct match exists.
 */
export function matchOpenItemProject(
  item: OpenItem,
  projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  }>,
): ProjectId | null {
  const target = openItemRepositoryKey(item);
  if (target === null) return null;

  const matching = (
    matchOf: (
      identity: RepositoryIdentity,
    ) => { readonly key: string; readonly endpoint: string | null } | null,
  ) =>
    projects.filter(({ repositoryIdentity: id }) => {
      if (id == null) return false;
      if (
        id.provider !== undefined &&
        id.provider !== "unknown" &&
        id.provider !== target.provider
      ) {
        return false;
      }
      const match = matchOf(id);
      return (
        match !== null &&
        match.key === target.key &&
        webEndpointMatches(target.endpoint, match.endpoint)
      );
    });

  const direct = matching((id) => ({
    key: normalizeRepoKey(id.canonicalKey),
    endpoint: knownWebEndpoint(id.webUrl) ?? knownWebEndpoint(id.locator.remoteUrl),
  }));
  if (direct.length > 0) return direct.length === 1 ? (direct[0]?.id ?? null) : null;

  const origin = matching((id) =>
    id.origin == null
      ? null
      : {
          key: normalizeRepoKey(id.origin.canonicalKey),
          endpoint: knownWebEndpoint(id.origin.remoteUrl),
        },
  );
  return origin.length === 1 ? (origin[0]?.id ?? null) : null;
}

export interface OpenItemsBoardGroups {
  /** Needs you first, then items a source marked uncertain ("Needs review"). */
  readonly needsYou: ReadonlyArray<OpenItem>;
  readonly inProgress: ReadonlyArray<OpenItem>;
  readonly waiting: ReadonlyArray<OpenItem>;
  readonly later: ReadonlyArray<OpenItem>;
}

export const OPEN_ITEMS_LAST_SEEN_STORAGE_KEY = "t3code:open-items:last-seen:v1";

const at = (iso: string) => Date.parse(iso);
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
  threads: readonly EnvironmentThreadShell[],
  resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null,
) {
  const byThread = new Map(
    threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread] as const),
  );
  return (item: OpenItem) => {
    if (!item.workThreadId) return null;
    const owner = resolveEnvironmentId(item);
    return openItemWorkStatus(
      owner ? byThread.get(`${owner}:${item.workThreadId}`) : undefined,
      true,
    );
  };
}

function needsWorkReview(status: OpenItemWorkStatus | null) {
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

export function filterOpenItemsBySource(
  items: ReadonlyArray<OpenItem>,
  filter: OpenItemsSourceFilter,
): ReadonlyArray<OpenItem> {
  return filter === "all" ? items : items.filter((item) => openItemOrigin(item) === filter);
}

/** Origins present in the list, in a stable order, so filters never show empty choices. */
export function openItemOrigins(items: ReadonlyArray<OpenItem>): ReadonlyArray<OpenItemOrigin> {
  const present = new Set(items.map(openItemOrigin));
  return orderedOrigins(present);
}

/** Origins present in items or configured in source health, in a stable order. */
export function openItemsFilterOrigins(
  items: ReadonlyArray<OpenItem>,
  sourceHealth: ReadonlyArray<OpenItemSourceRef>,
): ReadonlyArray<OpenItemOrigin> {
  const present = new Set<OpenItemOrigin>(items.map(openItemOrigin));
  for (const entry of sourceHealth) {
    present.add(openItemSourceRefKey(entry));
  }
  return orderedOrigins(present);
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

export type OpenItemPriority = "now" | "today" | "low";

export { openItemRuleScope, resolveOpenItemPriority };
export { classifyOpenItemPriority } from "@t3tools/client-runtime/state/open-items";
export type OpenItemBand = (typeof OPEN_ITEM_PRIORITY_ORDER)[number];

export interface OpenItemPriorityOverrideEntry {
  readonly priority: OpenItemPriority;
  readonly updatedAt: number;
}

export type OpenItemPriorityOverrides = Readonly<Record<string, OpenItemPriorityOverrideEntry>>;

export const OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY = "t3code:open-items:priority-overrides:v1";
export const OpenItemPriorityOverridesSchema = Schema.Record(
  Schema.String,
  Schema.Struct({
    priority: Schema.Literals(["now", "today", "low"]),
    updatedAt: Schema.Number,
  }),
);

export const OPEN_ITEM_PRIORITY_RULES_KEY = "t3code:open-items:priority-rules:v1";
export const OpenItemPriorityRules = Schema.Array(
  Schema.Struct({
    environmentId: Schema.String,
    ...SharedPriorityRule.fields,
  }),
).check(Schema.isMaxLength(100));
export type OpenItemPriorityRule = (typeof OpenItemPriorityRules.Type)[number];

export function openItemPrioritySuggestions(
  items: readonly OpenItem[],
  environmentId: string,
  now: Date,
  overrides: OpenItemPriorityOverrides,
) {
  const patterns = new Map<
    string,
    { rule: OpenItemPriorityRule; count: number; conflict: boolean }
  >();
  for (const item of items) {
    const entry = overrides[openItemSelectionKey(environmentId, item.id)];
    if (!isFreshPriorityOverride(entry, now.getTime())) continue;
    const scope = openItemRuleScope(item);
    const words = new Set(item.title.toLowerCase().match(/[\p{L}][\p{L}\p{N}-]{3,}/gu));
    for (const phrase of words) {
      if (phrase.length > 80) continue;
      const key = JSON.stringify([scope, phrase]);
      const previous = patterns.get(key);
      if (previous) {
        previous.count++;
        previous.conflict ||= previous.rule.priority !== entry.priority;
      } else
        patterns.set(key, {
          rule: { environmentId, scope, phrase, priority: entry.priority, enabled: true },
          count: 1,
          conflict: false,
        });
    }
  }
  return [...patterns.values()]
    .filter((p) => p.count >= 2 && !p.conflict)
    .sort((a, b) => b.count - a.count || b.rule.phrase.length - a.rule.phrase.length)
    .slice(0, 3)
    .map((p) => p.rule);
}

export function openItemSelectionKey(
  environmentId: string | null | undefined,
  itemId: OpenItem["id"],
): string {
  return `${environmentId ?? ""}:${itemId}`;
}

export function previewOpenItemRule(
  items: readonly OpenItem[],
  now: Date,
  overrides: OpenItemPriorityOverrides,
  rules: readonly OpenItemPriorityRule[],
  candidate: OpenItemPriorityRule,
  replacing?: OpenItemPriorityRule,
) {
  const next = [candidate, ...rules.filter((rule) => rule !== replacing)];
  const examples: { item: OpenItem; before: OpenItemBand; after: OpenItemBand }[] = [];
  let total = 0;
  for (const item of items) {
    if (
      item.direction === "waiting_on_other" ||
      item.inProgressAt ||
      (item.status === "open" && isOpenItemSnoozed(item, now))
    )
      continue;
    const host = candidate.environmentId;
    const manual = overrides[openItemSelectionKey(host, item.id)];
    const before = resolveOpenItemPriority(item, now, manual, rules, host).priority;
    const after = resolveOpenItemPriority(item, now, manual, next, host).priority;
    if (before === after) continue;
    total++;
    if (examples.length < OPEN_ITEM_REVIEW_LIMIT) examples.push({ item, before, after });
  }
  return { total, examples, next };
}

/** Updates a manual priority override, pruning expired entries and capping total size. */
export function setOpenItemPriorityOverride(
  current: OpenItemPriorityOverrides,
  key: string,
  priority: OpenItemPriority | null,
  nowMs: number,
  cap: number = OPEN_ITEM_PRIORITY_LIMIT,
): OpenItemPriorityOverrides {
  const next: Record<string, OpenItemPriorityOverrideEntry> = {};
  let changed = false;
  for (const [entryKey, entry] of Object.entries(current)) {
    if (isFreshPriorityOverride(entry, nowMs)) {
      next[entryKey] = entry;
    } else {
      changed = true;
    }
  }
  if (priority === null) {
    if (key in next) {
      delete next[key];
      changed = true;
    }
    return changed ? next : current;
  }
  if (cap <= 0) return {};
  next[key] = { priority, updatedAt: nowMs };
  const otherKeys = Object.keys(next).filter((entryKey) => entryKey !== key);
  const dropCount = otherKeys.length + 1 - cap;
  if (dropCount > 0) {
    otherKeys.sort((a, b) => (next[a]?.updatedAt ?? 0) - (next[b]?.updatedAt ?? 0));
    for (let index = 0; index < dropCount; index += 1) {
      const oldestKey = otherKeys[index];
      if (oldestKey !== undefined) {
        delete next[oldestKey];
      }
    }
  }
  return next;
}

export function nextPriorityOverrideExpiryMs(
  overrides: OpenItemPriorityOverrides,
  nowMs: number,
): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of Object.values(overrides)) {
    if (!isFreshPriorityOverride(entry, nowMs)) continue;
    const expiry = entry.updatedAt + OPEN_ITEM_PRIORITY_TTL_MS;
    if (expiry < earliest) {
      earliest = expiry;
    }
  }
  return earliest;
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

export function openItemDisplayTitle(item: OpenItem) {
  if (item.source?.kind === "jira" && !item.source.titleEdited) {
    const key = item.source.conversationKey;
    const title = item.title;
    if (title.startsWith(key)) {
      const subject = /^ (?:assigned to you|\(Ready For Review\)):\s*(\S.*)$/i.exec(
        title.slice(key.length),
      )?.[1];
      if (subject) return subject;
    }
  }
  if (!item.source) {
    const subject =
      /^can you add an open item to work on (?:tomorrow |today )?on (?:the )?(\S.+)$/i.exec(
        item.title,
      )?.[1];
    if (subject) return subject;
  }
  return item.title;
}

export type OpenItemRow = {
  readonly worker: string | null;
  readonly items: readonly [OpenItem, ...OpenItem[]];
  readonly band?: InboxBand;
};

export function openItemRows(
  items: readonly OpenItem[],
  now: Date,
  ownerOf: (item: OpenItem) => EnvironmentId | null,
  band?: InboxBand,
): OpenItemRow[] {
  const rows: OpenItemRow[] = [];
  const workers = new Map<string, [OpenItem, ...OpenItem[]]>();
  for (const item of items) {
    const source = item.source;
    if (
      source?.kind === "jira" &&
      !source.titleEdited &&
      item.direction === "needs_me" &&
      item.status === "open" &&
      !item.inProgressAt &&
      !isOpenItemSnoozed(item, now)
    ) {
      const worker = /^([\w-]+-worker-[\w-]+)\s+hgx (?:boot failed|worker node unhealthy)\b/i.exec(
        openItemDisplayTitle(item),
      )?.[1];
      const project = /^([A-Z][A-Z0-9_]*)-\d+$/i.exec(source.conversationKey)?.[1];
      const host = openItemLinkHost(item);
      const owner = ownerOf(item);
      if (worker && project && owner && host) {
        const key = JSON.stringify([
          owner,
          host,
          source.scheduledTaskId,
          project,
          worker.toLowerCase(),
        ]);
        const group = workers.get(key);
        if (group && Math.abs(at(group[0].createdAt) - at(item.createdAt)) < 86_400_000) {
          group.push(item);
          continue;
        }
        const members: [OpenItem, ...OpenItem[]] = [item];
        workers.set(key, members);
        rows.push({ worker, items: members, ...(band && { band }) });
        continue;
      }
    }
    rows.push({ worker: null, items: [item], ...(band && { band }) });
  }
  return rows;
}

const timestamp = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/g;

export function openItemDeadline(item: OpenItem, locale?: string) {
  if (!item.dueAt) return "";
  const due = Date.parse(item.dueAt);
  const hasTime = [item.source?.excerpt, item.attentionEvidence].some((text) =>
    text?.match(timestamp)?.some((value) => Date.parse(value) === due),
  );
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(hasTime ? { hour: "numeric", minute: "2-digit" } : {}),
  }).format(due);
}

export function openItemDisplayExcerpt(item: OpenItem, text: string | null, locale?: string) {
  if (!text) return text;
  const due = item.dueAt ? Date.parse(item.dueAt) : null;
  const local =
    due === null
      ? text
      : text.replace(timestamp, (value) =>
          Date.parse(value) === due ? openItemDeadline(item, locale) : value,
        );
  if (item.source?.kind !== "jira") return local;
  return local.replace(
    /^(?:Assigned to [^()\n]+ \([^()\n]+, created \d{4}-\d{2}-\d{2}T[\d:.+-]+Z?\):|Status: [^.\n]+\. Assigned to [^()\n]+ \(reported by [^()\n]+\)\.|To Do task assigned to [^:\n]+:)\s+(?=\S)/i,
    "",
  );
}

export function openItemPreview(item: OpenItem, locale?: string) {
  if (item.source?.kind === "custom" && item.source.pdfReceipt) return null;
  const text = openItemDisplayExcerpt(
    item,
    item.attentionEvidence?.trim() || openItemReminder(item.source).text,
    locale,
  )?.trim();
  return text && text !== item.title.trim() && text !== openItemDisplayTitle(item).trim()
    ? text
    : null;
}

export function inboxAttention(
  board: OpenItemsBoardGroups,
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
  const reviews = board.inProgress.filter((item) => needsWorkReview(workStatusOf(item)));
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

export interface DoneItemEntry {
  readonly item: OpenItem;
  readonly key: string;
  readonly closedAt: string;
  readonly closedBy: "agent" | undefined;
  readonly evidence: string | undefined;
}

export interface DoneItemsProjection {
  readonly entries: ReadonlyArray<DoneItemEntry>;
  readonly activity: ReadonlyArray<OpenItemTransition>;
  readonly filteredOutUnattributedActivityCount: number;
}

/**
 * Deduplicates live done items in the 7-day window against close transitions.
 * Current done items are canonical; transitions enrich their matching completion
 * without duplicating rows, and remaining transitions stay in Activity.
 */
export function buildDoneItemsProjection(input: {
  readonly items: ReadonlyArray<OpenItem>;
  readonly transitions: ReadonlyArray<OpenItemTransition>;
  readonly now: Date;
  readonly sourceFilter: OpenItemsSourceFilter;
  readonly resolveEnvironmentId: (item: OpenItem) => string | null | undefined;
  readonly resolveTransitionEnvironmentId: (
    transition: OpenItemTransition,
  ) => string | null | undefined;
}): DoneItemsProjection {
  const { items, transitions, now, sourceFilter, resolveEnvironmentId } = input;
  const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();

  const itemKey = (item: OpenItem) => openItemSelectionKey(resolveEnvironmentId(item), item.id);
  const transitionKey = (entry: OpenItemTransition) =>
    openItemSelectionKey(input.resolveTransitionEnvironmentId(entry), entry.itemId);
  const itemById = new Map<string, OpenItem>();
  for (const item of items) {
    itemById.set(itemKey(item), item);
  }

  const filteredItems = filterOpenItemsBySource(items, sourceFilter);
  const doneItems = filteredItems
    .filter(
      (item) => item.status === "done" && item.closedAt !== null && at(item.closedAt) >= since,
    )
    .sort((a, b) => at(b.closedAt ?? "") - at(a.closedAt ?? ""));

  const { matches, activity: unmatched } = openItemCompletionHistory(
    doneItems,
    transitions,
    now,
    itemKey,
    transitionKey,
  );
  const entries: DoneItemEntry[] = [];
  for (const item of doneItems) {
    const closedAt = item.closedAt!;
    const matched = matches.get(item);
    const evidence = matched?.evidence?.trim();
    entries.push({
      item,
      key: openItemSelectionKey(resolveEnvironmentId(item), item.id),
      closedAt,
      closedBy: matched?.closedBy,
      evidence: evidence && evidence.length > 0 ? evidence : undefined,
    });
  }

  const activity: OpenItemTransition[] = [];
  let filteredOutUnattributedActivityCount = 0;

  for (const transition of unmatched) {
    if (sourceFilter === "all") {
      activity.push(transition);
      continue;
    }
    const liveItem = itemById.get(transitionKey(transition));
    if (liveItem === undefined) {
      filteredOutUnattributedActivityCount += 1;
      continue;
    }
    if (openItemOrigin(liveItem) === sourceFilter) {
      activity.push(transition);
    }
  }

  return { entries, activity, filteredOutUnattributedActivityCount };
}

/** Picks the next surviving neighbor after a removed row, or previous if last. */
export function pickNextSelectionKey(
  previousOrder: ReadonlyArray<string>,
  removedKey: string,
  currentOrder: ReadonlyArray<string>,
): string | null {
  if (currentOrder.length === 0) return null;
  const surviving = new Set(currentOrder);
  const removedIndex = previousOrder.indexOf(removedKey);
  if (removedIndex === -1) return currentOrder[0] ?? null;
  for (let index = removedIndex + 1; index < previousOrder.length; index += 1) {
    const candidate = previousOrder[index];
    if (candidate !== undefined && surviving.has(candidate)) return candidate;
  }
  for (let index = removedIndex - 1; index >= 0; index -= 1) {
    const candidate = previousOrder[index];
    if (candidate !== undefined && surviving.has(candidate)) return candidate;
  }
  return currentOrder[0] ?? null;
}

export interface FailingSourceSummary {
  readonly source: ReturnType<typeof openItemSourceRefKey>;
  readonly failureKind: OpenItemSourceFailureKind;
  readonly consecutiveFailures: number;
  readonly lastSuccessAt: string | null;
  readonly retryInMs: number | null;
}

/** Summarizes failing sources via describeOpenItemSourceHealth for the top alert pill. */
export function summarizeFailingSources(
  sourceHealth: ReadonlyArray<OpenItemSourceHealth>,
  now: Date,
): ReadonlyArray<FailingSourceSummary> {
  const bySource = new Map<ReturnType<typeof openItemSourceRefKey>, FailingSourceSummary>();
  for (const entry of sourceHealth) {
    const summary = describeOpenItemSourceHealth(entry, now);
    if (summary.state !== "error") continue;
    const source = openItemSourceRefKey(entry);
    const existing = bySource.get(source);
    if (existing === undefined || summary.consecutiveFailures > existing.consecutiveFailures) {
      bySource.set(source, {
        source,
        failureKind: summary.failureKind,
        consecutiveFailures: summary.consecutiveFailures,
        lastSuccessAt: summary.lastSuccessAt,
        retryInMs: summary.retryInMs,
      });
    }
  }
  return [
    ...OpenItemsSourceKind.literals,
    ...[...bySource.keys()].filter((key) => key.startsWith("custom:")),
  ]
    .map((source) => bySource.get(source))
    .filter((entry): entry is FailingSourceSummary => entry !== undefined);
}

export const OPEN_ITEMS_PAGE_SIZE = 10;

export interface OpenItemsPageSlice<T> {
  readonly items: ReadonlyArray<T>;
  readonly page: number;
  readonly totalPages: number;
  readonly totalItems: number;
  readonly startIndex: number;
  readonly endIndex: number;
}

export function paginateOpenItems<T>(
  items: ReadonlyArray<T>,
  requestedPage: number,
  pageSize: number = OPEN_ITEMS_PAGE_SIZE,
): OpenItemsPageSlice<T> {
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  const page = Math.min(totalPages, Math.max(1, Math.floor(requestedPage)));
  const startIndex = totalItems === 0 ? 0 : (page - 1) * safePageSize;
  const endIndex = Math.min(totalItems, startIndex + safePageSize);
  return {
    items: items.slice(startIndex, endIndex),
    page,
    totalPages,
    totalItems,
    startIndex,
    endIndex,
  };
}

export function pageForPriorityBand(
  grouped: PriorityGroupedNeedsYou,
  targetBand: OpenItemBand,
  pageSize: number = OPEN_ITEMS_PAGE_SIZE,
): number {
  const safePageSize = Math.max(1, Math.floor(pageSize));
  let offset = 0;
  for (const band of OPEN_ITEM_PRIORITY_ORDER) {
    if (band === targetBand) {
      return Math.floor(offset / safePageSize) + 1;
    }
    offset += grouped[band].length;
  }
  return 1;
}
