// @effect-diagnostics globalDate:off -- Tests exercise local calendar boundaries.
import { OpenItemId, type OpenItem } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  agentsWaiting,
  groupOpenItems,
  nextOpenItemsBoundary,
  openItemDueAtFromLocalDate,
  openItemDueState,
  openItemsBadge,
  openItemsWeek,
  nextThreadWake,
} from "./openItems.ts";

const local = (...parts: [number, number, number, number?, number?]) =>
  new Date(parts[0], parts[1] - 1, parts[2], parts[3] ?? 0, parts[4] ?? 0);

const item = (id: string, overrides: Partial<OpenItem> = {}): OpenItem => ({
  id: OpenItemId.make(id),
  title: id,
  direction: "needs_me",
  status: "open",
  dueAt: null,
  snoozedUntil: null,
  threadId: null,
  createdAt: local(2026, 3, 1).toISOString(),
  updatedAt: local(2026, 3, 1).toISOString(),
  closedAt: null,
  ...overrides,
});

describe("open items", () => {
  const now = local(2026, 3, 10, 12);

  it("treats a date-only due date as the end of that local day", () => {
    const dueAt = openItemDueAtFromLocalDate("2026-03-10");
    expect(dueAt).toBe(new Date(2026, 2, 10, 23, 59, 59, 999).toISOString());
    expect(openItemDueState(item("a", { dueAt }), now)).toBe("due_soon");
    expect(openItemDueState(item("a", { dueAt }), local(2026, 3, 11))).toBe("overdue");
    expect(openItemDueAtFromLocalDate("2026-02-30")).toBeNull();
    expect(openItemDueAtFromLocalDate("tomorrow")).toBeNull();
    expect(new Date(openItemDueAtFromLocalDate("0099-06-15")!).getFullYear()).toBe(99);
  });

  it("rejects a due date that ends after year 9999 in UTC", () => {
    // West of UTC, the end of 9999-12-31 is already in year 10000.
    const toISOString = vi
      .spyOn(Date.prototype, "toISOString")
      .mockReturnValue("+010000-01-01T07:59:59.999Z");
    try {
      expect(openItemDueAtFromLocalDate("9999-12-31")).toBeNull();
    } finally {
      toISOString.mockRestore();
    }
  });

  it.each([
    // Samoa skipped 2011-12-30 entirely.
    ["Pacific/Apia", "2011-12-30", null],
    // Nuuk skipped 23:00-24:00 on 2024-03-30, so that day ends at 22:59:59.999 local.
    ["America/Nuuk", "2024-03-30", "2024-03-31T00:59:59.999Z"],
  ])("handles time zone changes in %s on %s", (timeZone, date, expected) => {
    const previous = process.env.TZ;
    process.env.TZ = timeZone;
    try {
      expect(openItemDueAtFromLocalDate(date)).toBe(expected);
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it("puts overdue first, hides snoozed, and keeps only today's closed items", () => {
    const groups = groupOpenItems(
      [
        item("later"),
        item("overdue", { dueAt: local(2026, 3, 9).toISOString() }),
        item("waiting", { direction: "waiting_on_other" }),
        item("snoozed", { snoozedUntil: local(2026, 3, 10, 18).toISOString() }),
        item("woke", { snoozedUntil: local(2026, 3, 10, 9).toISOString() }),
        item("closed-today", { status: "done", closedAt: local(2026, 3, 10, 1).toISOString() }),
        item("closed-yesterday", { status: "done", closedAt: local(2026, 3, 9, 23).toISOString() }),
      ],
      now,
    );
    expect(groups.needsMe.map((entry) => entry.id)).toEqual(["overdue", "later", "woke"]);
    expect(groups.waitingOnOther.map((entry) => entry.id)).toEqual(["waiting"]);
    expect(groups.snoozed.map((entry) => entry.id)).toEqual(["snoozed"]);
    expect(groups.doneToday.map((entry) => entry.id)).toEqual(["closed-today"]);
  });

  it("counts awake Needs you items and turns red only when one is overdue", () => {
    const calm = [item("a"), item("b", { direction: "waiting_on_other" })];
    expect(openItemsBadge(calm, now)).toEqual({ count: 1, overdue: false });
    const late = [...calm, item("c", { dueAt: local(2026, 3, 10, 11).toISOString() })];
    expect(openItemsBadge(late, now)).toEqual({ count: 2, overdue: true });
    const snoozedLate = [
      item("c", {
        dueAt: local(2026, 3, 10, 11).toISOString(),
        snoozedUntil: local(2026, 3, 11).toISOString(),
      }),
    ];
    expect(openItemsBadge(snoozedLate, now)).toEqual({ count: 0, overdue: false });
  });

  it("wakes at the nearest snooze, due, or due-soon change, else local midnight", () => {
    expect(nextOpenItemsBoundary([], now)).toEqual(local(2026, 3, 11));
    const items = [
      item("due", { dueAt: local(2026, 3, 11, 6).toISOString() }),
      item("snoozed", { snoozedUntil: local(2026, 3, 10, 15).toISOString() }),
    ];
    expect(nextOpenItemsBoundary(items, now)).toEqual(local(2026, 3, 10, 15));
    expect(nextOpenItemsBoundary([items[0]!], now)).toEqual(local(2026, 3, 11));
    expect(nextOpenItemsBoundary([items[0]!], local(2026, 3, 10, 5))).toEqual(
      local(2026, 3, 10, 6),
    );
  });

  it("lists threads waiting on an approval or an answer, longest wait first", () => {
    const now = local(2026, 3, 10, 12);
    const thread = (
      title: string,
      overrides: Partial<Parameters<typeof agentsWaiting>[0][number]>,
    ) => ({
      title,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      archivedAt: null,
      deletedAt: null,
      snoozedUntil: null,
      updatedAt: local(2026, 3, 10, 9).toISOString(),
      ...overrides,
    });
    const waiting = agentsWaiting(
      [
        thread("answer", { hasPendingUserInput: true }),
        thread("approval", {
          hasPendingApprovals: true,
          updatedAt: local(2026, 3, 10, 8).toISOString(),
        }),
        thread("subagent", {
          pendingSubagentRequest: "user_input",
          updatedAt: local(2026, 3, 10, 10).toISOString(),
        }),
        thread("idle", {}),
        thread("archived", { hasPendingApprovals: true, archivedAt: now.toISOString() }),
        thread("snoozed", {
          hasPendingUserInput: true,
          pendingUserInputAt: local(2026, 3, 10, 9).toISOString(),
          snoozedAt: local(2026, 3, 10, 10).toISOString(),
          snoozedUntil: local(2026, 3, 11).toISOString(),
        }),
        // A new question after the snooze wakes the thread early.
        thread("asked again", {
          hasPendingUserInput: true,
          pendingUserInputAt: local(2026, 3, 10, 11).toISOString(),
          snoozedAt: local(2026, 3, 10, 10).toISOString(),
          snoozedUntil: local(2026, 3, 11).toISOString(),
          updatedAt: local(2026, 3, 10, 11).toISOString(),
        }),
        thread("woke", {
          hasPendingUserInput: true,
          snoozedUntil: local(2026, 3, 10, 11).toISOString(),
        }),
      ],
      now,
    );

    expect(waiting.map(({ thread, reason }) => [thread.title, reason])).toEqual([
      ["approval", "approval"],
      ["answer", "input"],
      ["woke", "input"],
      ["subagent", "input"],
      ["asked again", "input"],
    ]);
    expect(
      agentsWaiting([thread("subagent approval", { pendingSubagentRequest: "approval" })], now).map(
        ({ reason }) => reason,
      ),
    ).toEqual(["approval"]);
    // A rename bumps `updatedAt`; the wait order still follows when the question was asked.
    expect(
      agentsWaiting(
        [
          thread("older", {
            hasPendingUserInput: true,
            pendingUserInputAt: local(2026, 3, 10, 8).toISOString(),
            updatedAt: local(2026, 3, 10, 11).toISOString(),
          }),
          thread("newer", {
            hasPendingUserInput: true,
            pendingUserInputAt: local(2026, 3, 10, 10).toISOString(),
            updatedAt: local(2026, 3, 10, 10).toISOString(),
          }),
        ],
        now,
      ).map(({ thread }) => thread.title),
    ).toEqual(["older", "newer"]);
    expect(
      agentsWaiting(
        [
          thread("old approval", {
            hasPendingApprovals: true,
            pendingApprovalAt: local(2026, 3, 10, 8).toISOString(),
            updatedAt: local(2026, 3, 10, 11).toISOString(),
          }),
          thread("new approval", {
            hasPendingApprovals: true,
            pendingApprovalAt: local(2026, 3, 10, 10).toISOString(),
            updatedAt: local(2026, 3, 10, 10).toISOString(),
          }),
        ],
        now,
      ).map(({ thread }) => thread.title),
    ).toEqual(["old approval", "new approval"]);
  });

  it("finds the next snoozed thread wake after now", () => {
    const now = local(2026, 3, 10, 12);
    const wakes = [local(2026, 3, 10, 11), local(2026, 3, 11), local(2026, 3, 10, 15)];
    expect(
      nextThreadWake(
        wakes.map((wake) => ({ snoozedUntil: wake.toISOString() })),
        now,
      ),
    ).toBe(local(2026, 3, 10, 15).getTime());
    expect(nextThreadWake([], now)).toBe(Infinity);
  });

  it("summarizes the last 7 local days and the items open the longest", () => {
    const week = openItemsWeek(
      [
        item("newest", { createdAt: local(2026, 3, 9).toISOString() }),
        item("oldest", { createdAt: local(2026, 2, 1).toISOString() }),
        item("waiting", {
          direction: "waiting_on_other",
          createdAt: local(2026, 2, 15).toISOString(),
        }),
        item("snoozed", { snoozedUntil: local(2026, 3, 12).toISOString() }),
        item("closed-6-days-ago", { status: "done", closedAt: local(2026, 3, 4).toISOString() }),
        item("closed-7-days-ago", {
          status: "done",
          closedAt: local(2026, 3, 3, 23).toISOString(),
        }),
        item("closed-today", { status: "done", closedAt: local(2026, 3, 10, 9).toISOString() }),
        item("reopened", {
          createdAt: local(2026, 3, 9, 1).toISOString(),
          closedAt: local(2026, 3, 9).toISOString(),
        }),
        item("closed-tomorrow", { status: "done", closedAt: local(2026, 3, 11, 1).toISOString() }),
      ],
      now,
    );
    expect(week.closed.map((entry) => entry.id)).toEqual(["closed-today", "closed-6-days-ago"]);
    expect(week.needsMe.map((entry) => entry.id)).toEqual([
      "newest",
      "oldest",
      "snoozed",
      "reopened",
    ]);
    expect(week.waitingOnOther.map((entry) => entry.id)).toEqual(["waiting"]);
    expect(week.openLongest.map((entry) => entry.id)).toEqual(["oldest", "waiting", "snoozed"]);
  });
});
