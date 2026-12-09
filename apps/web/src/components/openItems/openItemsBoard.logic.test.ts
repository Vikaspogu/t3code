import {
  type OpenItem,
  OpenItemId,
  type OpenItemSourceHealth,
  type OpenItemTransition,
  ScheduledTaskId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDoneItemsProjection,
  classifyOpenItemPriority,
  describeOpenItemSourceHealth,
  filterOpenItemsBySource,
  groupNeedsYouByPriority,
  groupOpenItemsBoard,
  isOpenItemUnseen,
  maxOpenItemCreatedAtMs,
  nextSourceHealthWake,
  openItemOrigins,
  openItemSelectionKey,
  openItemsBoardBadge,
  openItemsFilterOrigins,
  openItemsWeekHistory,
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

describe("openItemsBoardBadge", () => {
  const items = [
    item("mine"),
    item("review", { direction: "maybe" }),
    item("waiting", { direction: "waiting_on_other" }),
    item("snoozed", { snoozedUntil: iso(new Date(2026, 11, 4)) }),
  ];

  it("counts awake needs-you items, not Maybe, and is quiet without waiting agents", () => {
    expect(openItemsBoardBadge(items, 0, now)).toEqual({
      count: 1,
      unseenCount: 0,
      urgent: false,
    });
  });

  it("turns urgent while an agent waits", () => {
    expect(openItemsBoardBadge(items, 1, now)).toEqual({
      count: 2,
      unseenCount: 0,
      urgent: true,
    });
  });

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
    const all = [...items, newer, newerWaiting, newerSnoozed];

    expect(openItemsBoardBadge(all, 0, now, seenAt)).toEqual({
      count: 2,
      unseenCount: 1,
      urgent: false,
    });
    expect(isOpenItemUnseen(newer, seenAt, now)).toBe(true);
    expect(isOpenItemUnseen(items[0]!, seenAt, now)).toBe(false);
    expect(isOpenItemUnseen(newerWaiting, seenAt, now)).toBe(false);
    expect(isOpenItemUnseen(newerSnoozed, seenAt, now)).toBe(false);
    expect(isOpenItemUnseen(newer, null, now)).toBe(false);
    expect(maxOpenItemCreatedAtMs(all)).toBe(new Date(2026, 11, 2, 12, 10).getTime());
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
  const health = (patch: Partial<OpenItemSourceHealth> = {}): OpenItemSourceHealth => ({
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
  it("classifies overdue and due-soon items as now, later deadlines as low, and undated items as today", () => {
    const overdue = item("overdue", { dueAt: iso(new Date(2026, 11, 2, 12, 0)) });
    const dueSoon = item("soon", { dueAt: iso(new Date(2026, 11, 3, 23, 59)) });
    const later = item("later", { dueAt: iso(new Date(2026, 11, 10, 12, 0)) });
    const undated = item("undated", { dueAt: null });

    expect(classifyOpenItemPriority(overdue, now)).toBe("now");
    expect(classifyOpenItemPriority(dueSoon, now)).toBe("now");
    expect(classifyOpenItemPriority(later, now)).toBe("low");
    expect(classifyOpenItemPriority(undated, now)).toBe("today");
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
      priority: "today",
      isManual: false,
    });

    const groupedWithExpired = groupNeedsYouByPriority(
      [item("item-1")],
      now,
      { "env-a:item-1": expiredEntry },
      () => "env-a",
    );
    expect(groupedWithExpired.now).toEqual([]);
    expect(groupedWithExpired.today.map((entry) => entry.id)).toEqual(["item-1"]);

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
    ).toEqual({ priority: "today", isManual: false });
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
    expect(envAGrouped.today.map((entry) => entry.id)).toEqual(["shared-id", "other-id"]);

    const envBGrouped = groupNeedsYouByPriority([itemA, itemB], now, overrides, () => "env-b");
    expect(envBGrouped.now.map((entry) => entry.id)).toEqual(["shared-id"]);
    expect(envBGrouped.today.map((entry) => entry.id)).toEqual(["other-id"]);
  });
});

describe("buildDoneItemsProjection", () => {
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
    });

    expect(projection.entries).toHaveLength(1);
    expect(projection.entries[0]?.closedBy).toBe("agent");
    expect(projection.entries[0]?.evidence).toBe("Merged #8515 into main.");
    expect(projection.activity.map((entry) => entry.id)).toEqual(["t-dismiss"]);
  });

  it("does not attach stale agent evidence from an earlier close cycle after reopen and manual reclose", () => {
    const firstClose = new Date(2026, 11, 1, 9, 0);
    const reopenTime = new Date(2026, 11, 1, 12, 0);
    const secondClose = new Date(2026, 11, 2, 15, 0);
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
      today: list.slice(2, 12),
      low: list.slice(12, 14),
    };
    expect(pageForPriorityBand(grouped, "now", 10)).toBe(1);
    expect(pageForPriorityBand(grouped, "today", 10)).toBe(1);
    expect(pageForPriorityBand(grouped, "low", 10)).toBe(2);
  });
});
