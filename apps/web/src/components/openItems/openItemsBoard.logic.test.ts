import {
  type OpenItem,
  OpenItemId,
  type OpenItemSourceHealth,
  type OpenItemTransition,
  ScheduledTaskId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeOpenItemSourceHealth,
  filterOpenItemsBySource,
  groupOpenItemsBoard,
  nextSourceHealthWake,
  openItemOrigins,
  openItemsFilterOrigins,
  openItemsBoardBadge,
  openItemsWeekHistory,
  retryDurationParts,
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
    expect(openItemsBoardBadge(items, 0, now)).toEqual({ count: 1, urgent: false });
  });

  it("turns urgent while an agent waits", () => {
    expect(openItemsBoardBadge(items, 1, now)).toEqual({ count: 2, urgent: true });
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
