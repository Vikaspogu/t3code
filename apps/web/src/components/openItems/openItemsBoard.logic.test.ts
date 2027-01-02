import {
  openItemReviewRevision,
  openItemsWeekHistory,
} from "@t3tools/client-runtime/state/open-items";
import {
  EnvironmentId,
  ThreadId,
  type OpenItem,
  OpenItemId,
  type OpenItemSourceHealth,
  type OpenItemTransition,
  ScheduledTaskId,
  GitRefName,
  ProjectId,
  SourceControlProviderKind,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { nextOpenItemDelivery } from "./openItemNotificationHours";
import { openItemLastSeenLookup } from "../../state/openItemsSeen";
import {
  buildDoneItemsProjection,
  classifyOpenItemPriority,
  describeOpenItemSourceHealth,
  filterOpenItemsBySource,
  groupNeedsYouByPriority,
  groupOpenItemsBoard,
  inboxAttention,
  isOpenItemUnseen,
  openItemPreview,
  openItemRows,
  openItemDisplayTitle,
  matchOpenItemProject,
  OPEN_ITEM_SOURCE_NAMES,
  maxOpenItemArrivalMs,
  nextSourceHealthWake,
  openItemOrigins,
  openItemSelectionKey,
  openItemRuleScope,
  openItemPrioritySuggestions,
  previewOpenItemRule,
  openItemsFilterOrigins,
  pageForPriorityBand,
  paginateOpenItems,
  pickNextSelectionKey,
  nextPriorityOverrideExpiryMs,
  resolveOpenItemPriority,
  retryDurationParts,
  setOpenItemPriorityOverride,
  summarizeFailingSources,
} from "./openItemsBoard.logic";

const now = new Date(2026, 11, 3, 10, 0);
const iso = (date: Date) => date.toISOString();

describe("device notification hours", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["2027-03-14T07:50Z", "08:00", "18:00", "2027-03-14T15:00Z"],
    ["2027-03-14T09:59Z", "02:30", "05:00", "2027-03-14T10:00Z"],
    ["2027-03-14T09:59Z", "02:15", "02:45", "2027-03-15T09:15Z"],
    ["2026-11-01T08:50Z", "01:20", "01:40", "2026-11-01T09:20Z"],
    ["2026-11-01T09:10Z", "01:20", "01:40", "2026-11-01T09:20Z"],
    ["2026-11-01T09:20Z", "01:20", "01:40", "2026-11-01T09:20Z"],
    ["2026-11-01T14:00Z", "22:00", "06:00", "2026-11-02T06:00Z"],
  ])(
    "from %s delivers during %s to %s at the first valid local minute",
    (now, start, end, expected) => {
      vi.stubEnv("TZ", "America/Los_Angeles");
      expect(nextOpenItemDelivery({ start, end }, new Date(now))).toBe(Date.parse(expected));
    },
  );
});

const item = (id: string, patch: Partial<OpenItem> = {}): OpenItem => ({
  id: OpenItemId.make(id),
  title: id,
  direction: "needs_me",
  status: "open",
  dueAt: null,
  snoozedUntil: null,
  threadId: null,
  createdAt: iso(new Date(2026, 11, 1)),
  updatedAt: iso(new Date(2026, 11, 1)),
  closedAt: null,
  ...patch,
});

const slack = {
  kind: "slack",
  scheduledTaskId: ScheduledTaskId.make("task-slack"),
  conversationKey: "C1",
  messageId: "1.0",
  url: "https://slack.example.com/archives/C1/p1",
  excerpt: "Can you look?",
} as const;

const transition = (id: string, createdAt: Date): OpenItemTransition => ({
  id,
  itemId: OpenItemId.make(id),
  title: id,
  kind: "closed",
  createdAt: iso(createdAt),
});

it("previews a bounded host and source rule before it can affect prioritization", () => {
  const matches = Array.from({ length: 55 }, (_, n) => item("invoice " + n, { source: slack }));
  const first = matches[0]!;
  const other = item("invoice outside", {
    source: { ...slack, scheduledTaskId: ScheduledTaskId.make("other") },
  });
  const overdue = item("invoice due", { source: slack, dueAt: iso(now) });
  const rule = {
    environmentId: "home",
    scope: openItemRuleScope(first),
    phrase: "Invoice",
    priority: "low",
    enabled: true,
  } as const;
  const overrides = Object.fromEntries(
    matches
      .slice(0, 2)
      .map((i) => [
        openItemSelectionKey("home", i.id),
        { priority: "now" as const, updatedAt: now.getTime() },
      ]),
  );
  const group = (host: string, enabled: boolean) =>
    groupNeedsYouByPriority([...matches, other, overdue], now, overrides, () => host, [
      { ...rule, enabled },
    ]);
  const snoozed = item("invoice snoozed", {
    source: slack,
    snoozedUntil: iso(new Date(now.getTime() + 60_000)),
  });
  const completed = item("invoice paid", {
    source: slack,
    status: "done",
    closedAt: iso(now),
    snoozedUntil: snoozed.snoozedUntil,
  });
  const preview = previewOpenItemRule(
    [snoozed, completed, ...matches, other, overdue],
    now,
    overrides,
    [],
    rule,
  );
  expect(preview.total).toBe(54);
  expect(preview.examples[0]?.item).toBe(completed);
  expect(preview.examples).toHaveLength(50);
  expect(group("home", false).low).toHaveLength(0);
  expect(group("work", true).low).toHaveLength(0);
  expect(group("home", true).low).toEqual(matches.slice(2));
  expect(group("home", true).now).toEqual([first, matches[1], overdue]);
  expect(openItemPrioritySuggestions(matches, "home", now, overrides)).toEqual([
    { ...rule, phrase: "invoice", priority: "now" },
  ]);
  expect(openItemPrioritySuggestions(matches, "work", now, overrides)).toEqual([]);
  expect(openItemPrioritySuggestions(matches.slice(0, 1), "home", now, overrides)).toEqual([]);
});

describe("groupOpenItemsBoard", () => {
  it("puts needs-review items under Needs you and snoozed items under Later", () => {
    const groups = groupOpenItemsBoard(
      [
        item("review", { direction: "maybe", createdAt: iso(new Date(2026, 10, 1)) }),
        item("mine"),
        item("waiting", { direction: "waiting_on_other" }),
        item("snoozed", { snoozedUntil: iso(new Date(2026, 11, 4)) }),
        item("woke", { snoozedUntil: iso(new Date(2026, 11, 2)) }),
        item("done", { status: "done", closedAt: iso(now) }),
      ],
      now,
    );

    expect(groups.needsYou.map((entry) => entry.id)).toEqual(["review", "mine", "woke"]);
    expect(groups.waiting.map((entry) => entry.id)).toEqual(["waiting"]);
    expect(groups.later.map((entry) => entry.id)).toEqual(["snoozed"]);
  });
});

describe("inbox attention", () => {
  const options = {
    overrides: {},
    rules: [],
    resolveEnvironmentId: () => null,
    workStatusOf: () => null,
    waiting: [],
    changeOf: () => null,
    lastSeen: () => null,
  };

  it("tracks unseen needs-you items created after lastSeenAtMs", () => {
    const seenAt = new Date(2026, 11, 2, 0, 0).getTime();
    const newer = item("fresh", { createdAt: iso(new Date(2026, 11, 2, 12, 0)) });
    const newerWaiting = item("fresh-wait", {
      direction: "waiting_on_other",
      createdAt: iso(new Date(2026, 11, 2, 12, 5)),
    });
    const newerSnoozed = item("fresh-snoozed", {
      createdAt: iso(new Date(2026, 11, 2, 12, 10)),
      snoozedUntil: iso(new Date(2026, 11, 4)),
    });
    const older = item("older");
    const all = [older, newer, newerWaiting, newerSnoozed];
    expect(
      inboxAttention(groupOpenItemsBoard(all, now), now, {
        ...options,
        lastSeen: () => seenAt,
      }),
    ).toMatchObject({
      count: 1,
      unseenCount: 1,
      urgent: false,
      requests: [newer],
    });
    expect(isOpenItemUnseen(newer, seenAt, now)).toBe(true);
    expect(isOpenItemUnseen(older, seenAt, now)).toBe(false);
    expect(isOpenItemUnseen(newerWaiting, seenAt, now)).toBe(false);
    expect(isOpenItemUnseen(newerSnoozed, seenAt, now)).toBe(false);
    expect(isOpenItemUnseen(newer, null, now)).toBe(false);
    expect(maxOpenItemArrivalMs(all)).toBe(new Date(2026, 11, 2, 12, 10).getTime());
    const checkBack = item("waiting", { attentionAt: iso(new Date(2026, 11, 2, 13)) });
    expect(maxOpenItemArrivalMs([...all, checkBack])).toBe(new Date(2026, 11, 2, 13).getTime());
    expect(isOpenItemUnseen(checkBack, seenAt, now)).toBe(true);
  });

  it("shows each request once, with fresh replies ahead of older decisions and unread work", () => {
    const reply = item("reply", { attentionAt: iso(now), dueAt: iso(now) });
    const incoming = item("incoming", { createdAt: iso(new Date(2026, 11, 3, 9)) });
    const decision = item("decision", { direction: "maybe" });
    const review = item("ready for review");
    const unread = item("unread");
    const older = item("older");
    const inbox = inboxAttention(
      {
        needsYou: [older, unread, decision, incoming, reply],
        inProgress: [review],
      },
      now,
      {
        ...options,
        workStatusOf: () => "finished",
        lastSeen: () => new Date(2026, 11, 3, 8).getTime(),
        changeOf: (entry) => (entry === older ? null : "new"),
      },
    );
    expect(inbox).toMatchObject({
      count: 5,
      ready: 1,
      unseenCount: 2,
      unread: 1,
      decisions: 1,
      overdue: 0,
      requests: [reply, incoming, review, decision, unread],
    });
    expect(inbox.sections).toEqual([
      { band: "recent", items: [reply, incoming] },
      { band: "decisions", items: [review, decision] },
      { band: "unread", items: [unread] },
      { band: "earlier", items: [older] },
    ]);
  });

  it("counts a linked approval once and respects identical thread ids on another host", () => {
    const work = EnvironmentId.make("work");
    const home = EnvironmentId.make("home");
    const id = ThreadId.make("shared");
    const linked = item("approval", { workThreadId: id, inProgressAt: iso(now) });
    const board = groupOpenItemsBoard([linked], now);
    const attention = (environmentId: EnvironmentId) =>
      inboxAttention(board, now, {
        ...options,
        waiting: [{ thread: { id, environmentId } }],
        resolveEnvironmentId: () => work,
        workStatusOf: () => "needs_approval",
      });
    expect(attention(work)).toMatchObject({ count: 1, urgent: true, decisions: 1, requests: [] });
    expect(attention(home)).toMatchObject({
      count: 2,
      urgent: true,
      decisions: 2,
      requests: [linked],
    });
  });

  it("keeps a reviewed backlog under Earlier when the last request is read", () => {
    const older = item("read");
    const inbox = inboxAttention(groupOpenItemsBoard([older], now), now, options);
    expect(inbox.count).toBe(0);
    expect(inbox.sections).toEqual([{ band: "earlier", items: [older] }]);
    expect(inbox.earlierInPriorityBands).toBe(0);
    const legacy = inboxAttention(groupOpenItemsBoard([older], now), now, {
      ...options,
      legacyPriorities: true,
    });
    expect(legacy).toMatchObject({
      count: 0,
      earlierInPriorityBands: 1,
      sections: [{ band: "undated", items: [older] }],
    });
  });

  it("shortens generated labels without rewriting edited titles or plain instructions", () => {
    const source = {
      kind: "jira",
      scheduledTaskId: slack.scheduledTaskId,
      conversationKey: "OPS-12",
      messageId: "issue",
      url: "https://example.atlassian.net/browse/OPS-12",
      excerpt: "To Do task assigned to Sam: Verify the latest heartbeat.",
    } as const;
    const title = "OPS-12 (Ready For Review): Check worker health";
    expect(openItemDisplayTitle(item(title, { source }))).toBe("Check worker health");
    expect(openItemPreview(item(title, { source }))).toBe("Verify the latest heartbeat.");
    expect(openItemDisplayTitle(item(title, { source: { ...source, titleEdited: true } }))).toBe(
      title,
    );
    const instruction = "Add a task to the CI pipeline";
    expect(openItemDisplayTitle(item(instruction))).toBe(instruction);
    expect(
      openItemDisplayTitle(item("Can you add an open item to work on tomorrow on the GPU report")),
    ).toBe("GPU report");
  });

  it("keeps worker alerts separate across Jira sites, machines, projects and incidents", () => {
    const source = {
      kind: "jira",
      scheduledTaskId: slack.scheduledTaskId,
      conversationKey: "OPS-1",
      messageId: "issue",
      url: "https://one.atlassian.net/browse/OPS-1",
      excerpt: "Boot failure",
    } as const;
    const first = item("OPS-1", { title: "vteam-worker-node-1 HGX boot failed", source });
    const second = item("OPS-2", {
      title: "vteam-worker-node-1 HGX worker node unhealthy",
      source: { ...source, conversationKey: "OPS-2" },
    });
    const otherHost = {
      ...second,
      source: { ...source, url: "https://two.atlassian.net/browse/OPS-2" },
    };
    const remote = { ...second };
    const rows = openItemRows(
      [
        first,
        otherHost,
        remote,
        { ...second, source: { ...source, conversationKey: "DEV-2" } },
        { ...second, source: { ...source, titleEdited: true } },
        { ...second, inProgressAt: iso(now) },
        { ...second, title: "vteam-worker-node-1 upgrade HGX drivers" },
        second,
        { ...second, createdAt: iso(new Date(Date.parse(first.createdAt) - 48 * 3_600_000)) },
      ],
      now,
      (entry) => EnvironmentId.make(entry === remote ? "home" : "work"),
    );
    expect(rows.map((row) => row.items.length)).toEqual([2, 1, 1, 1, 1, 1, 1, 1]);
    expect(rows[0]?.items).toEqual([first, second]);
  });

  it("shows a source deadline in local time without changing unrelated evidence", () => {
    const dueAt = "2026-12-27T00:00:00.000Z";
    const excerpt = "Expires 2026-12-27T00:00:00Z. Created 2026-12-01T00:00:00Z.";
    const task = item("Renew", { source: { ...slack, excerpt }, dueAt });
    const deadline = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(dueAt));
    expect(openItemPreview(task)).toBe("Expires " + deadline + ". Created 2026-12-01T00:00:00Z.");
    expect(openItemPreview({ ...task, attentionEvidence: excerpt })).toBe(openItemPreview(task));
    expect(openItemPreview({ ...task, dueAt: null })).toBe(excerpt);
  });

  it("prefers the latest request and omits repeated titles and PDF receipt metadata", () => {
    expect(openItemPreview(item("Review", { source: slack, attentionEvidence: " When? " }))).toBe(
      "When?",
    );
    expect(openItemPreview(item(slack.excerpt, { source: slack }))).toBeNull();
    const receipt = item("Review PDF", {
      source: {
        kind: "custom",
        scheduledTaskId: slack.scheduledTaskId,
        sourceId: "documents",
        label: "Documents",
        recordId: "42",
        excerpt: "Gmail PDF received",
        pdfReceipt: {
          received: iso(now),
          part: "1.2",
          signature: "A".repeat(86),
          verifiedBy: "A".repeat(43),
        },
      },
    });
    expect(openItemPreview(receipt)).toBeNull();
  });
});

describe("source filters", () => {
  const items = [item("local"), item("slack", { source: slack }), item("legacy", { source: null })];

  it("treats items without a source as T3 agent items", () => {
    expect(filterOpenItemsBySource(items, "t3").map((entry) => entry.id)).toEqual([
      "local",
      "legacy",
    ]);
    expect(filterOpenItemsBySource(items, "slack").map((entry) => entry.id)).toEqual(["slack"]);
    expect(filterOpenItemsBySource(items, "all")).toHaveLength(3);
  });

  it("keeps custom sources separate even when they return the same local record ID", () => {
    const custom = (id: string) =>
      item(id, {
        source: {
          kind: "custom",
          scheduledTaskId: ScheduledTaskId.make("task"),
          sourceId: id,
          label: "Inbox",
          recordId: "42",
          excerpt: "Review",
        },
      });
    const first = custom("one");
    const second = custom("two");
    expect(openItemOrigins([first, second])).toEqual(["custom:one", "custom:two"]);
    expect(filterOpenItemsBySource([first, second], "custom:two")).toEqual([second]);
  });
  it("offers only the sources that have items", () => {
    expect(openItemOrigins(items)).toEqual(["t3", "slack"]);
  });

  it("merges item origins with configured source health in canonical order", () => {
    expect(
      openItemsFilterOrigins(
        [item("outlook", { source: { ...slack, kind: "outlook" } })],
        [{ source: "jira" }, { source: "slack" }],
      ),
    ).toEqual(["slack", "jira", "outlook"]);
  });
});

describe("openItemsWeekHistory", () => {
  it("keeps the last 7 local days, newest first", () => {
    const history = openItemsWeekHistory(
      [
        transition("start-of-window", new Date(2026, 10, 27, 0, 0)),
        transition("too-old", new Date(2026, 10, 26, 23, 59)),
        transition("today", new Date(2026, 11, 3, 9, 0)),
      ],
      now,
    );

    expect(history.map((entry) => entry.id)).toEqual(["today", "start-of-window"]);
  });
});

describe("describeOpenItemSourceHealth", () => {
  const health = (
    patch: Partial<Exclude<OpenItemSourceHealth, { source: "custom" }>> = {},
  ): OpenItemSourceHealth => ({
    scheduledTaskId: ScheduledTaskId.make("task-1"),
    source: "outlook",
    lastSuccessAt: null,
    consecutiveFailures: 0,
    nextAllowedAt: null,
    lastError: null,
    ...patch,
  });

  it("reports pending when a source has no health row yet", () => {
    expect(describeOpenItemSourceHealth(undefined, now)).toEqual({
      state: "pending",
      canRetry: false,
    });
  });

  it("reports ok when healthy with a last success timestamp", () => {
    const lastSuccessAt = iso(new Date(now.getTime() - 12 * 60_000));
    expect(describeOpenItemSourceHealth(health({ lastSuccessAt }), now)).toEqual({
      state: "ok",
      lastSuccessAt,
      canRetry: false,
    });
  });

  it("reports ready when a cleared source has never succeeded yet", () => {
    expect(describeOpenItemSourceHealth(health(), now)).toEqual({
      state: "ready",
      canRetry: false,
    });
  });

  it("reports failing sources with retry countdown and separates status keywords from error detail", () => {
    expect(
      describeOpenItemSourceHealth(
        health({
          lastSuccessAt: iso(new Date(now.getTime() - 6 * 60 * 60_000)),
          consecutiveFailures: 3,
          nextAllowedAt: iso(new Date(now.getTime() + 2 * 60 * 60_000)),
          lastError: "outlook-cli: token expired",
        }),
        now,
      ),
    ).toEqual({
      state: "error",
      failureKind: "auth_failed",
      consecutiveFailures: 3,
      lastSuccessAt: iso(new Date(now.getTime() - 6 * 60 * 60_000)),
      retryInMs: 2 * 60 * 60_000,
      errorDetail: "outlook-cli: token expired",
      canRetry: true,
    });

    expect(
      describeOpenItemSourceHealth(
        health({
          consecutiveFailures: 2,
          nextAllowedAt: iso(new Date(now.getTime() - 60_000)),
          lastError: "auth_failed",
        }),
        now,
      ),
    ).toEqual({
      state: "error",
      failureKind: "auth_failed",
      consecutiveFailures: 2,
      lastSuccessAt: null,
      retryInMs: null,
      errorDetail: null,
      canRetry: true,
    });
  });

  it("classifies HTTP 401/429 and rate-limit errors without misclassifying Jira issue keys", () => {
    expect(
      describeOpenItemSourceHealth(
        health({
          consecutiveFailures: 1,
          lastError: "slack-cli: HTTP 429 too many requests",
        }),
        now,
      ),
    ).toMatchObject({ state: "error", failureKind: "rate_limited" });

    expect(
      describeOpenItemSourceHealth(
        health({
          consecutiveFailures: 1,
          lastError: "jira-cli: status 429",
        }),
        now,
      ),
    ).toMatchObject({ state: "error", failureKind: "rate_limited" });

    expect(
      describeOpenItemSourceHealth(
        health({
          consecutiveFailures: 1,
          lastError: "outlook-cli: HTTP 401",
        }),
        now,
      ),
    ).toMatchObject({ state: "error", failureKind: "auth_failed" });

    expect(
      describeOpenItemSourceHealth(
        health({
          consecutiveFailures: 1,
          lastError: "jira-cli: issue PLAT-429 not found",
        }),
        now,
      ),
    ).toMatchObject({ state: "error", failureKind: "failed" });
  });
});

describe("retryDurationParts", () => {
  it("formats minutes, whole hours, and hours with minutes", () => {
    expect(retryDurationParts(20_000)).toEqual({ kind: "minutes", minutes: 1 });
    expect(retryDurationParts(30 * 60_000)).toEqual({ kind: "minutes", minutes: 30 });
    expect(retryDurationParts(2 * 60 * 60_000)).toEqual({ kind: "hours", hours: 2 });
    expect(retryDurationParts(90 * 60_000)).toEqual({
      kind: "hours_minutes",
      hours: 1,
      minutes: 30,
    });
  });
});

describe("nextSourceHealthWake", () => {
  it("picks the earliest future retry deadline and ignores null, past, or invalid timestamps", () => {
    const soon = new Date(now.getTime() + 10 * 60_000);
    const later = new Date(now.getTime() + 60 * 60_000);
    expect(
      nextSourceHealthWake(
        [
          { nextAllowedAt: null },
          { nextAllowedAt: iso(new Date(now.getTime() - 60_000)) },
          { nextAllowedAt: "not-a-date" },
          { nextAllowedAt: iso(later) },
          { nextAllowedAt: iso(soon) },
        ],
        now.getTime(),
      ),
    ).toBe(soon.getTime());
    expect(nextSourceHealthWake([{ nextAllowedAt: null }], now.getTime())).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});

describe("priority classification and overrides", () => {
  it("separates overdue, local today, upcoming and undated items at midnight", () => {
    const overdue = item("overdue", { dueAt: iso(new Date(2026, 11, 2, 12, 0)) });
    const dueSoon = item("soon", { dueAt: iso(new Date(2026, 11, 3, 23, 59)) });
    const later = item("later", { dueAt: iso(new Date(2026, 11, 10, 12, 0)) });
    const undated = item("undated", { dueAt: null });

    expect(classifyOpenItemPriority(overdue, now)).toBe("now");
    expect(classifyOpenItemPriority(dueSoon, now)).toBe("today");
    const midnight = item("midnight", { dueAt: iso(new Date(2026, 11, 4, 0, 0)) });
    expect(classifyOpenItemPriority(midnight, now)).toBe("upcoming");
    expect(classifyOpenItemPriority(later, now)).toBe("upcoming");
    expect(classifyOpenItemPriority(undated, now)).toBe("undated");
  });

  it("applies manual overrides per environment + item id, prunes expired entries, and enforces cap even on backward clock skew", () => {
    const baseMs = now.getTime();
    let overrides = {};
    overrides = setOpenItemPriorityOverride(overrides, "env-a:item-1", "now", baseMs - 1000, 2);
    overrides = setOpenItemPriorityOverride(overrides, "env-b:item-1", "low", baseMs - 500, 2);
    overrides = setOpenItemPriorityOverride(overrides, "env-a:item-2", "today", baseMs, 2);

    expect(overrides).toEqual({
      "env-b:item-1": { priority: "low", updatedAt: baseMs - 500 },
      "env-a:item-2": { priority: "today", updatedAt: baseMs },
    });

    // Backward clock skew: inserting with a timestamp older than existing entries still enforces cap.
    const skewed = setOpenItemPriorityOverride(overrides, "env-c:item-3", "now", baseMs - 2000, 2);
    expect(Object.keys(skewed)).toHaveLength(2);
    expect(skewed["env-c:item-3"]).toEqual({ priority: "now", updatedAt: baseMs - 2000 });
    expect(skewed["env-a:item-2"]).toEqual({ priority: "today", updatedAt: baseMs });

    const cleared = setOpenItemPriorityOverride(overrides, "env-b:item-1", null, baseMs + 100, 2);
    expect(cleared).toEqual({
      "env-a:item-2": { priority: "today", updatedAt: baseMs },
    });

    const fresh = resolveOpenItemPriority(item("item-1"), now, {
      priority: "now",
      updatedAt: baseMs - 1000,
    });
    expect(fresh).toEqual({ priority: "now", isManual: true });

    const sixteenDaysMs = 16 * 24 * 60 * 60 * 1000;
    const expiredEntry = { priority: "now" as const, updatedAt: baseMs - sixteenDaysMs };
    expect(resolveOpenItemPriority(item("item-1"), now, expiredEntry)).toEqual({
      priority: "undated",
      isManual: false,
    });

    const groupedWithExpired = groupNeedsYouByPriority(
      [item("item-1")],
      now,
      { "env-a:item-1": expiredEntry },
      () => "env-a",
    );
    expect(groupedWithExpired.now).toEqual([]);
    expect(groupedWithExpired.undated.map((entry) => entry.id)).toEqual(["item-1"]);

    const pruned = setOpenItemPriorityOverride(
      { "env-a:stale": expiredEntry, "env-a:fresh": { priority: "low", updatedAt: baseMs } },
      "env-a:other",
      null,
      baseMs,
    );
    expect(pruned).toEqual({ "env-a:fresh": { priority: "low", updatedAt: baseMs } });
  });

  it("computes the earliest fresh override expiry boundary for the page clock", () => {
    const baseMs = now.getTime();
    const overrides = {
      "env-a:expired": { priority: "now" as const, updatedAt: baseMs - 15 * 24 * 60 * 60 * 1000 },
      "env-a:later": { priority: "low" as const, updatedAt: baseMs - 1_000 },
      "env-a:sooner": { priority: "now" as const, updatedAt: baseMs - 10_000 },
    };
    expect(nextPriorityOverrideExpiryMs(overrides, baseMs)).toBe(
      baseMs - 10_000 + 14 * 24 * 60 * 60 * 1000,
    );
    expect(
      nextPriorityOverrideExpiryMs(
        { "env-a:expired": { priority: "now", updatedAt: baseMs - 15 * 24 * 60 * 60 * 1000 } },
        baseMs,
      ),
    ).toBe(Number.POSITIVE_INFINITY);
    const exactBoundaryMs = baseMs - 10_000 + 14 * 24 * 60 * 60 * 1000;
    expect(
      resolveOpenItemPriority(item("item-1"), new Date(exactBoundaryMs), overrides["env-a:sooner"]),
    ).toEqual({ priority: "undated", isManual: false });
    expect(
      nextPriorityOverrideExpiryMs({ "env-a:sooner": overrides["env-a:sooner"] }, exactBoundaryMs),
    ).toBe(Number.POSITIVE_INFINITY);
  });

  it("groups Needs you items by priority while respecting cross-environment keys", () => {
    const itemA = item("shared-id");
    const itemB = item("other-id");
    const overrides = setOpenItemPriorityOverride(
      {},
      openItemSelectionKey("env-b", itemA.id),
      "now",
      now.getTime(),
    );

    const envAGrouped = groupNeedsYouByPriority([itemA, itemB], now, overrides, () => "env-a");
    expect(envAGrouped.now).toEqual([]);
    expect(envAGrouped.undated.map((entry) => entry.id)).toEqual(["shared-id", "other-id"]);

    const envBGrouped = groupNeedsYouByPriority([itemA, itemB], now, overrides, () => "env-b");
    expect(envBGrouped.now.map((entry) => entry.id)).toEqual(["shared-id"]);
    expect(envBGrouped.undated.map((entry) => entry.id)).toEqual(["other-id"]);
  });
});

describe("buildDoneItemsProjection", () => {
  it("never borrows evidence from a different environment with the same item id", () => {
    const closed = item("shared", { status: "done", closedAt: iso(now) });
    const other = {
      ...transition("shared", now),
      closedBy: "agent" as const,
      evidence: "Other host",
    };
    const result = buildDoneItemsProjection({
      items: [closed],
      transitions: [other],
      now,
      sourceFilter: "all",
      resolveEnvironmentId: () => "work",
      resolveTransitionEnvironmentId: () => "personal",
    });
    expect(result.entries[0]?.evidence).toBeUndefined();
    expect(result.activity).toEqual([other]);
  });

  it("deduplicates live done items against matching close transitions without duplicating in activity", () => {
    const closedTime = new Date(2026, 11, 2, 11, 0);
    const doneItem = item("pr-1", {
      status: "done",
      closedAt: iso(closedTime),
      source: slack,
    });
    const closeTransition: OpenItemTransition = {
      id: "t-close",
      itemId: doneItem.id,
      title: doneItem.title,
      kind: "closed",
      createdAt: iso(closedTime),
      closedBy: "agent",
      evidence: "Merged #8515 into main.",
    };
    const dismissedTransition: OpenItemTransition = {
      id: "t-dismiss",
      itemId: OpenItemId.make("gone"),
      title: "Dismissed item",
      kind: "dismissed",
      createdAt: iso(new Date(2026, 11, 2, 9, 0)),
    };

    const projection = buildDoneItemsProjection({
      items: [doneItem],
      transitions: [closeTransition, dismissedTransition],
      now,
      sourceFilter: "all",
      resolveEnvironmentId: () => "env-1",
      resolveTransitionEnvironmentId: () => "env-1",
    });

    expect(projection.entries).toHaveLength(1);
    expect(projection.entries[0]?.closedBy).toBe("agent");
    expect(projection.entries[0]?.evidence).toBe("Merged #8515 into main.");
    expect(projection.activity.map((entry) => entry.id)).toEqual(["t-dismiss"]);
  });

  it("does not attach stale agent evidence from an earlier close cycle after reopen and manual reclose", () => {
    const firstClose = new Date(2026, 11, 1, 9, 0);
    const reopenTime = new Date(2026, 11, 1, 9, 0, 10);
    const secondClose = new Date(2026, 11, 1, 9, 0, 20);
    const doneItem = item("cycle-1", { status: "done", closedAt: iso(secondClose) });
    const transitions: ReadonlyArray<OpenItemTransition> = [
      {
        id: "t-old-close",
        itemId: doneItem.id,
        title: doneItem.title,
        kind: "closed",
        createdAt: iso(firstClose),
        closedBy: "agent",
        evidence: "Old agent evidence",
      },
      {
        id: "t-reopen",
        itemId: doneItem.id,
        title: doneItem.title,
        kind: "reopened",
        createdAt: iso(reopenTime),
      },
    ];

    const projection = buildDoneItemsProjection({
      items: [doneItem],
      transitions,
      now,
      sourceFilter: "all",
      resolveEnvironmentId: () => "env-1",
      resolveTransitionEnvironmentId: () => "env-1",
    });

    expect(projection.entries).toHaveLength(1);
    expect(projection.entries[0]?.closedBy).toBeUndefined();
    expect(projection.entries[0]?.evidence).toBeUndefined();
    expect(projection.activity.map((entry) => entry.id)).toEqual(["t-reopen", "t-old-close"]);
  });

  it("tracks unattributed activity entries when a source filter is active", () => {
    const orphan: OpenItemTransition = {
      id: "t-orphan",
      itemId: OpenItemId.make("deleted-item"),
      title: "Old item",
      kind: "closed",
      createdAt: iso(new Date(2026, 11, 2, 9, 0)),
    };
    const projection = buildDoneItemsProjection({
      items: [],
      transitions: [orphan],
      now,
      sourceFilter: "slack",
      resolveEnvironmentId: () => "env-1",
      resolveTransitionEnvironmentId: () => "env-1",
    });

    expect(projection.entries).toEqual([]);
    expect(projection.activity).toEqual([]);
    expect(projection.filteredOutUnattributedActivityCount).toBe(1);
  });
});

describe("pickNextSelectionKey", () => {
  it("picks the next surviving neighbor, or previous if last, or null when empty", () => {
    expect(pickNextSelectionKey(["a", "b", "c"], "b", ["a", "c"])).toBe("c");
    expect(pickNextSelectionKey(["a", "b", "c"], "c", ["a", "b"])).toBe("b");
    expect(pickNextSelectionKey(["a"], "a", [])).toBeNull();
  });
});

describe("summarizeFailingSources", () => {
  it("returns failing sources in canonical order using describeOpenItemSourceHealth", () => {
    const health: ReadonlyArray<OpenItemSourceHealth> = [
      {
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        source: "outlook",
        lastSuccessAt: iso(now),
        consecutiveFailures: 0,
        nextAllowedAt: null,
        lastError: null,
      },
      {
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        source: "slack",
        lastSuccessAt: iso(new Date(now.getTime() - 3_600_000)),
        consecutiveFailures: 3,
        nextAllowedAt: iso(new Date(now.getTime() + 1_800_000)),
        lastError: "rate_limited: HTTP 429",
      },
    ];

    const failing = summarizeFailingSources(health, now);
    expect(failing).toHaveLength(1);
    expect(failing[0]).toMatchObject({
      source: "slack",
      failureKind: "rate_limited",
      consecutiveFailures: 3,
    });
  });
});

describe("paginateOpenItems", () => {
  it("slices items by page size, clamps out-of-range pages, and locates priority bands", () => {
    const list = Array.from({ length: 14 }, (_, index) => item(`item-${index + 1}`));
    const page1 = paginateOpenItems(list, 1, 10);
    expect(page1).toMatchObject({
      page: 1,
      totalPages: 2,
      totalItems: 14,
      startIndex: 0,
      endIndex: 10,
    });
    expect(page1.items).toHaveLength(10);

    const clamped = paginateOpenItems(list, 9, 10);
    expect(clamped).toMatchObject({
      page: 2,
      totalPages: 2,
      startIndex: 10,
      endIndex: 14,
    });
    expect(clamped.items).toHaveLength(4);

    const empty = paginateOpenItems([], 3, 10);
    expect(empty).toMatchObject({
      page: 1,
      totalPages: 1,
      totalItems: 0,
      startIndex: 0,
      endIndex: 0,
    });

    const grouped = {
      now: list.slice(0, 2),
      today: list.slice(2, 9),
      upcoming: list.slice(9, 11),
      undated: list.slice(11, 12),
      low: list.slice(12, 14),
    };
    expect(pageForPriorityBand(grouped, "now", 10)).toBe(1);
    expect(pageForPriorityBand(grouped, "today", 10)).toBe(1);
    expect(pageForPriorityBand(grouped, "upcoming", 10)).toBe(1);
    expect(pageForPriorityBand(grouped, "undated", 10)).toBe(2);
    expect(pageForPriorityBand(grouped, "low", 10)).toBe(2);
  });
});

describe("GitHub and GitLab Open items helpers", () => {
  const repoIdentity = (
    canonicalKey: string,
    provider: "github" | "gitlab",
    originKey?: string,
  ): RepositoryIdentity => ({
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: GitRefName.make("origin"),
      remoteUrl: `https://${canonicalKey}.git`,
    },
    provider: SourceControlProviderKind.make(provider),
    ...(originKey ? { origin: { canonicalKey: originKey } } : {}),
  });

  it("exposes GitHub and GitLab names and includes them in filter origins only when present", () => {
    expect(OPEN_ITEM_SOURCE_NAMES.github).toBe("GitHub");
    expect(OPEN_ITEM_SOURCE_NAMES.gitlab).toBe("GitLab");
    const ghItem = item("gh-1", {
      source: {
        kind: "github",
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        conversationKey: "NVIDIA/horde#42",
        messageId: "issue",
        url: "https://github.com/NVIDIA/horde/issues/42",
        excerpt: "Investigate scheduler race",
      },
    });
    expect(openItemOrigins([ghItem])).toEqual(["github"]);
    expect(openItemsFilterOrigins([ghItem], [{ source: "gitlab" }])).toEqual(["github", "gitlab"]);
  });

  it("auto-matches an unambiguous GitHub or GitLab project and stays null when ambiguous", () => {
    const githubItem = item("gh-match", {
      source: {
        kind: "github",
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        conversationKey: "NVIDIA/horde#42",
        messageId: "issue",
        url: "https://github.com/NVIDIA/horde/issues/42#issuecomment-77",
        excerpt: "Please check",
      },
    });
    const gitlabItem = item("gl-match", {
      source: {
        kind: "gitlab",
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        conversationKey: "omniverse/devinfra/runbooks#19",
        messageId: "issue",
        url: "https://gitlab-master.nvidia.com/omniverse/devinfra/runbooks/-/issues/19",
        excerpt: "Waiting on review",
      },
    });
    const horde = {
      id: ProjectId.make("proj-horde"),
      repositoryIdentity: repoIdentity("github.com/nvidia/horde", "github"),
    };
    const runbooks = {
      id: ProjectId.make("proj-runbooks"),
      repositoryIdentity: repoIdentity(
        "gitlab-master.nvidia.com/omniverse/devinfra/runbooks",
        "gitlab",
      ),
    };
    const fork = {
      id: ProjectId.make("proj-fork"),
      repositoryIdentity: repoIdentity(
        "github.com/vpogu/horde",
        "github",
        "github.com/nvidia/horde",
      ),
    };

    expect(matchOpenItemProject(githubItem, [horde, runbooks])).toBe(horde.id);
    expect(matchOpenItemProject(gitlabItem, [horde, runbooks])).toBe(runbooks.id);
    // Direct match beats fork origin; fork origin matches when no direct project exists.
    expect(matchOpenItemProject(githubItem, [horde, fork])).toBe(horde.id);
    expect(matchOpenItemProject(githubItem, [fork, runbooks])).toBe(fork.id);
    // Two checkouts for the same repo are ambiguous -> no preselection.
    expect(
      matchOpenItemProject(githubItem, [
        horde,
        { id: ProjectId.make("proj-horde-2"), repositoryIdentity: horde.repositoryIdentity },
      ]),
    ).toBeNull();
    // Provider mismatch or non-issue item never matches.
    expect(
      matchOpenItemProject(githubItem, [
        {
          id: ProjectId.make("proj-wrong-provider"),
          repositoryIdentity: repoIdentity("github.com/nvidia/horde", "gitlab"),
        },
      ]),
    ).toBeNull();
    expect(matchOpenItemProject(item("manual"), [horde])).toBeNull();
    // GitLab MCP work_items route matches the same project.
    expect(
      matchOpenItemProject(
        item("gl-work-item", {
          source: {
            kind: "gitlab",
            scheduledTaskId: ScheduledTaskId.make("task-1"),
            conversationKey: "omniverse/devinfra/runbooks#19",
            messageId: "issue",
            url: "https://gitlab-master.nvidia.com/omniverse/devinfra/runbooks/-/work_items/19",
            excerpt: "Opened via GitLab MCP",
          },
        }),
        [horde, runbooks],
      ),
    ).toBe(runbooks.id);
    // Self-hosted checkouts with unknown provider still match uniquely by host + path.
    expect(
      matchOpenItemProject(gitlabItem, [
        {
          id: ProjectId.make("proj-self-hosted"),
          repositoryIdentity: {
            ...runbooks.repositoryIdentity,
            provider: SourceControlProviderKind.make("unknown"),
          },
        },
      ]),
    ).toBe(ProjectId.make("proj-self-hosted"));
    // Non-default forge ports must match explicitly; wrong or unverifiable ports stay unselected.
    const port9443Issue = item("gl-port-9443", {
      source: {
        kind: "gitlab",
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        conversationKey: "team/repo#4",
        messageId: "issue",
        url: "https://git.corp.local:9443/team/repo/-/issues/4",
        excerpt: "Ported forge",
      },
    });
    const makePortedProject = (id: string, webUrl: string | undefined, remoteUrl: string) => ({
      id: ProjectId.make(id),
      repositoryIdentity: {
        canonicalKey: "git.corp.local/team/repo",
        locator: {
          source: "git-remote" as const,
          remoteName: GitRefName.make("origin"),
          remoteUrl,
        },
        ...(webUrl ? { webUrl } : {}),
        provider: SourceControlProviderKind.make("gitlab"),
      },
    });
    expect(
      matchOpenItemProject(port9443Issue, [
        makePortedProject(
          "proj-8443",
          "https://git.corp.local:8443/team/repo",
          "https://git.corp.local:8443/team/repo.git",
        ),
      ]),
    ).toBeNull();
    expect(
      matchOpenItemProject(port9443Issue, [
        makePortedProject("proj-ssh-unknown-port", undefined, "git@git.corp.local:team/repo.git"),
      ]),
    ).toBeNull();
    expect(
      matchOpenItemProject(port9443Issue, [
        makePortedProject(
          "proj-9443",
          "https://git.corp.local:9443/team/repo",
          "git@git.corp.local:team/repo.git",
        ),
      ]),
    ).toBe(ProjectId.make("proj-9443"));
    // Default-port HTTPS issue must not preselect an explicit HTTP remote on a different port,
    // and GitLab group work items (/groups/...) must not match project repositories.
    const defaultHttpsGitlabIssue = item("gl-default-https", {
      source: {
        kind: "gitlab",
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        conversationKey: "team/repo#5",
        messageId: "issue",
        url: "https://git.corp.local/team/repo/-/issues/5",
        excerpt: "Standard HTTPS issue",
      },
    });
    expect(
      matchOpenItemProject(defaultHttpsGitlabIssue, [
        makePortedProject("proj-http-8080", undefined, "http://git.corp.local:8080/team/repo.git"),
      ]),
    ).toBeNull();
    expect(
      matchOpenItemProject(
        item("gl-group-work-item", {
          source: {
            kind: "gitlab",
            scheduledTaskId: ScheduledTaskId.make("task-1"),
            conversationKey: "groups/acme#17",
            messageId: "issue",
            url: "https://git.corp.local/groups/acme/-/work_items/17",
            excerpt: "Group epic",
          },
        }),
        [
          {
            id: ProjectId.make("proj-groups"),
            repositoryIdentity: repoIdentity("git.corp.local/groups/acme", "gitlab"),
          },
        ],
      ),
    ).toBeNull();
  });
});

describe("In progress grouping, badge, and unseen rules", () => {
  const now = new Date(2026, 11, 3, 12, 0);

  it("counts completed and blocked work separately from new requests and omits running work", () => {
    const seenAt = new Date(2026, 11, 3, 10, 0).getTime();
    const needsMe = item("needs-1", {
      direction: "needs_me",
      createdAt: iso(new Date(2026, 11, 3, 11, 0)),
    });
    const inProgressWorking = item("ip-working", {
      direction: "needs_me",
      dueAt: iso(new Date(2026, 11, 2, 12, 0)),
      inProgressAt: iso(new Date(2026, 11, 3, 9, 0)),
      createdAt: iso(new Date(2026, 11, 3, 11, 10)),
    });
    const inProgressAttention = item("ip-approval", {
      direction: "waiting_on_other",
      inProgressAt: iso(new Date(2026, 11, 3, 10, 30)),
      createdAt: iso(new Date(2026, 11, 3, 11, 20)),
    });
    const inProgressFinished = item("ip-finished", {
      direction: "needs_me",
      inProgressAt: iso(new Date(2026, 11, 3, 9, 30)),
    });
    const waiting = item("waiting-1", { direction: "waiting_on_other" });
    const all = [needsMe, inProgressFinished, inProgressAttention, inProgressWorking, waiting];

    const statusById = new Map<string, "needs_approval" | "working" | "finished">([
      ["ip-approval", "needs_approval"],
      ["ip-working", "working"],
      ["ip-finished", "finished"],
    ]);
    const groups = groupOpenItemsBoard(all, now, {
      workStatusOf: (entry) => statusById.get(entry.id) ?? null,
    });
    expect(groups.needsYou.map((entry) => entry.id)).toEqual(["needs-1"]);
    expect(groups.waiting.map((entry) => entry.id)).toEqual(["waiting-1"]);
    expect(groups.inProgress.map((entry) => entry.id)).toEqual([
      "ip-approval",
      "ip-working",
      "ip-finished",
    ]);

    expect(isOpenItemUnseen(needsMe, seenAt, now)).toBe(true);
    expect(isOpenItemUnseen(inProgressWorking, seenAt, now)).toBe(false);
    expect(
      inboxAttention(groups, now, {
        overrides: {},
        rules: [],
        resolveEnvironmentId: () => null,
        waiting: [],
        workStatusOf: (entry) => statusById.get(entry.id) ?? null,
        changeOf: () => null,
        lastSeen: () => seenAt,
      }),
    ).toMatchObject({ count: 3, ready: 1, decisions: 1, unseenCount: 1 });
  });

  it("drops an item from desktop recent and badge when another device synced its current review revision", () => {
    const home = EnvironmentId.make("home");
    const seenAt = new Date(2026, 11, 2, 0, 0).getTime();
    const fresh = item("fresh-gmail", { createdAt: iso(new Date(2026, 11, 2, 12, 0)) });
    const reviewedRevision = openItemReviewRevision(fresh);
    const makeSynced = (reviewed: Map<string, string>) => ({
      synced: new Map([
        [
          home,
          {
            data: { reviewed: [], priorities: [], rules: [], views: [] },
            reviewed,
            priorities: new Map(),
            failed: false,
            writable: true,
          },
        ],
      ]),
    });
    const watermarks = { [home]: seenAt };
    const resolve = () => home;

    const syncedReviewed = openItemLastSeenLookup(
      makeSynced(new Map([[fresh.id, reviewedRevision]])),
      watermarks,
      resolve,
    );
    expect(syncedReviewed(fresh)).toBeNull();
    expect(
      inboxAttention(groupOpenItemsBoard([fresh], now), now, {
        overrides: {},
        rules: [],
        waiting: [],
        workStatusOf: () => null,
        resolveEnvironmentId: resolve,
        lastSeen: syncedReviewed,
        changeOf: () => null,
      }),
    ).toMatchObject({ count: 0, unseenCount: 0, earlier: [fresh] });

    const staleReview = openItemLastSeenLookup(
      makeSynced(new Map([[fresh.id, "older-revision"]])),
      watermarks,
      resolve,
    );
    expect(staleReview(fresh)).toBe(seenAt);

    const localOnly = openItemLastSeenLookup({ synced: new Map() }, watermarks, resolve);
    expect(localOnly(fresh)).toBe(seenAt);
  });
});
