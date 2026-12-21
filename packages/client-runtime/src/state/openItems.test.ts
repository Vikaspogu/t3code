// oxlint-disable effecttsgo/global-date -- Assert against the runtime’s local calendar and time zone.
import {
  EnvironmentId,
  OpenItemId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  type OpenItem,
} from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it, vi } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2MessageRow, v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { openItemEvidenceUrl, openItemWorkEvidence, openItemWorkRef } from "./openItemEvidence.ts";
import { threadListStatusMessage } from "./threadStatus.ts";
import {
  agentsWaiting,
  getOpenItemRelationships,
  openItemDailyBriefing,
  openItemChecklistFromSteps,
  openItemChecklistProgress,
  openItemReminder,
  openItemSuggestedChecklists,
  openItemReviewRevision,
  openItemWatchSources,
  parseOpenItemCapture,
  groupOpenItems,
  isOpenItemInProgress,
  openItemWorkNeedsAttention,
  openItemWorkStatus,
  type OpenItemWorkThreadInput,
  nextOpenItemsBoundary,
  openItemDueAtFromLocalDate,
  openItemDueState,
  openItemsBadge,
  openItemsEnvironmentIds,
  openItemsWeek,
  nextThreadWake,
} from "./openItems.ts";

it("previews only a concrete scanner deadline and leaves uncertain source text intact", () => {
  const excerpt = "Check your bill. first_seen: 2026-12-10 | deadline: ";
  const read = (date: string) => openItemReminder({ kind: "custom", excerpt: excerpt + date });
  expect(read("none stated")).toEqual({ text: "Check your bill.", deadline: null });
  expect(read("2026-12-21")).toEqual({ text: "Check your bill.", deadline: "2026-12-21" });
  for (const date of ["2026-02-29", "maybe next Friday", "2026-12-21 at noon"]) {
    expect(read(date)).toEqual({ text: excerpt + date, deadline: null });
  }
  expect(openItemReminder({ kind: "jira", excerpt: excerpt + "none stated" }).text).toBe(
    excerpt + "none stated",
  );
});

it("suggests a checklist only for a matching word in the title", () => {
  for (const [title, id] of [
    ["Cancel a TRIAL", "subscription"],
    ["Prepare for a checkup", "appointment"],
    ["Check the invoice", "bill"],
  ] as const) {
    const suggestions = openItemSuggestedChecklists(title, mSource);
    expect(suggestions.map((entry) => entry.id)).toEqual([id]);
    expect(suggestions[0]?.steps).toHaveLength(3);
  }
  expect(openItemSuggestedChecklists("Review billboard artwork", mSource)).toEqual([]);
});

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

it("starts a fresh checklist from titles and resurfaces changed notes or progress", () => {
  const fresh = openItemChecklistFromSteps(["Compare routes", "Save shortlist"]);
  expect(fresh).toEqual({
    steps: [
      { title: "Compare routes", done: false },
      { title: "Save shortlist", done: false },
    ],
  });
  const changed = { steps: fresh.steps.map((step, i) => ({ ...step, done: i === 0 })) };
  expect(openItemChecklistProgress(changed)).toEqual({ completed: 1, total: 2 });
  const revision = openItemReviewRevision(item("trip", { checklist: fresh }));
  expect(openItemReviewRevision(item("trip", { checklist: changed }))).not.toBe(revision);
  expect(
    openItemReviewRevision(item("trip", { checklist: { ...fresh, notes: "Option A" } })),
  ).not.toBe(revision);
  expect(openItemReviewRevision(item("trip", { checklist: null }))).toBe(
    openItemReviewRevision(item("trip")),
  );
});

it("briefs by local day and keeps dormant items and unrelated closures out of today's decisions", () => {
  const now = local(2026, 3, 9, 10);
  const yesterday = local(2026, 3, 8).toISOString();
  const due = item("due", { dueAt: local(2026, 3, 9, 18).toISOString() });
  const later = item("later", { dueAt: local(2026, 3, 10).toISOString(), counterparty: "Alex" });
  const waiting = item("reply", { direction: "waiting_on_other", updatedAt: yesterday });
  const agent = item("help", { inProgressAt: yesterday });
  const closed = item("closed", { status: "done", closedAt: yesterday });
  const pinned = item("pinned");
  const all = [
    later,
    pinned,
    waiting,
    agent,
    closed,
    due,
    item("asleep", {
      snoozedUntil: local(2026, 3, 10).toISOString(),
      dueAt: yesterday,
      updatedAt: yesterday,
    }),
    item("old", { status: "done", closedAt: local(2026, 3, 7, 23, 59).toISOString() }),
    item("today", { status: "done", closedAt: local(2026, 3, 9).toISOString() }),
  ];
  const brief = openItemDailyBriefing(all, now, {
    workStatusOf: (entry) => (entry === agent ? "needs_input" : null),
    priorityOf: (entry) => (entry === pinned ? "now" : null),
  });
  expect(brief.priorities).toEqual([pinned, due]);
  expect(brief.waiting).toEqual([waiting]);
  expect(brief.agents).toEqual([agent]);
  expect(brief.completed).toEqual([closed]);
  expect(brief.changed).toEqual([]);
  expect(brief.commitments).not.toContain(due);
  expect(brief.commitments).toContain(later);
  expect(brief.commitments).not.toContain(waiting);
});

it("never broadens the Open items scope while loading or when a pinned server is unavailable", () => {
  const work = EnvironmentId.make("work");
  const personal = EnvironmentId.make("personal");
  const connected = [work, personal];
  const configs = new Map(connected.map((id) => [id, { settings: { openItemsEnabled: true } }]));

  expect(openItemsEnvironmentIds(connected, configs, undefined)).toEqual([]);
  expect(openItemsEnvironmentIds(connected, configs, null)).toEqual(connected);
  expect(openItemsEnvironmentIds(connected, configs, personal)).toEqual([personal]);
  expect(openItemsEnvironmentIds([work], configs, personal)).toEqual([]);
  configs.set(personal, { settings: { openItemsEnabled: false } });
  expect(openItemsEnvironmentIds(connected, configs, personal)).toEqual([]);
});

describe("open items", () => {
  const now = local(2026, 3, 10, 12);

  it("distinguishes meaningful edits from a check or a snooze without storing text", () => {
    const original = item("Call the clinic");
    const revision = openItemReviewRevision(original);
    expect(revision).not.toContain(original.title);
    expect(
      openItemReviewRevision({
        ...original,
        updatedAt: now.toISOString(),
        snoozedUntil: now.toISOString(),
      }),
    ).toBe(revision);
    expect(openItemReviewRevision({ ...original, dueAt: now.toISOString() })).not.toBe(revision);
    expect(openItemReviewRevision({ ...original, attentionAt: now.toISOString() })).not.toBe(
      revision,
    );
    expect(openItemReviewRevision({ ...original, attentionAt: null })).toBe(revision);
  });

  it("offers only active watch routes and keeps sourced records on their own schedule", () => {
    const id = ScheduledTaskId.make("inbox");
    const sourceId = "53221549-8178-41cc-bb88-525d3118ae77";
    const task = {
      id,
      title: "Inbox",
      createdAt: local(2026, 2, 1).toISOString(),
      enabled: true,
      openItemsEnabled: true,
      openItemsCustomSources: [
        { id: sourceId, label: "Mail", tool: "reader", instructions: "Read only" },
      ],
    };
    const tasks = [
      task,
      { ...task, id: ScheduledTaskId.make("off"), enabled: false },
      { ...task, id: ScheduledTaskId.make("normal"), openItemsEnabled: false },
    ];
    expect(
      openItemWatchSources(item("Find flights"), tasks).map((route) => route.sourceKey),
    ).toEqual(["jira", "outlook", `custom:${sourceId}`]);
    const mail = item("Flight", {
      source: {
        kind: "custom",
        scheduledTaskId: id,
        sourceId,
        label: "Mail",
        recordId: "a",
        excerpt: "abc",
      },
    });
    expect(
      openItemWatchSources(mail, [...tasks, { ...task, id: ScheduledTaskId.make("another") }]),
    ).toEqual([{ scheduledTaskId: id, sourceKey: `custom:${sourceId}`, label: "Inbox / Mail" }]);
    expect(openItemWatchSources(mail, [{ ...task, openItemsCustomSources: [] }])).toEqual([]);
    expect(openItemWatchSources(mail, [{ ...task, createdAt: now.toISOString() }])).toEqual([]);
  });

  it("relates strong references, honours a rejection and never groups by words alone", () => {
    const original = item("Review OPS-728 or booking #XJ8F9Z", {
      relatedItemIds: [OpenItemId.make("Manually linked")],
      excludedItemIds: [OpenItemId.make("Cancel booking #XJ8F9Z")],
    });
    const others = [
      "Manually linked",
      "See OPS-728",
      "Confirmation XJ8F9Z",
      "Review OPS-7289",
      "Cancel booking #XJ8F9Z",
      "Review booking",
      "Read OPS-728-FORK",
    ].map((title) => item(title));
    expect(
      getOpenItemRelationships(original, [original, ...others]).map((entry) => [
        entry.item.title,
        entry.suggested,
      ]),
    ).toEqual([
      ["Manually linked", false],
      ["See OPS-728", true],
      ["Confirmation XJ8F9Z", true],
    ]);
    expect(
      getOpenItemRelationships(item("Check org/api#25"), [
        item("See org/ui#25"),
        item("Review org/api#25"),
      ]),
    ).toHaveLength(1);
  });

  it("offers an editable capture preview without guessing dates or people", () => {
    expect(parseOpenItemCapture("Pay rent tomorrow every month", now)).toEqual({
      title: "Pay rent",
      dueDate: "2026-03-11",
      frequency: "monthly",
    });
    expect(parseOpenItemCapture("Waiting on Lee: travel dates by Friday", now)).toEqual({
      title: "travel dates",
      direction: "waiting_on_other",
      counterparty: "Lee",
      dueDate: "2026-03-13",
    });
    expect(parseOpenItemCapture("Check ticket 2026-02-30", now)).toBeNull();
    expect(parseOpenItemCapture("Find tomorrow's tickets", now)).toBeNull();
    expect(parseOpenItemCapture("Call dentist on 2027-03-05", now)?.dueDate).toBe("2027-03-05");
  });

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

  it("labels completed Open Items work for review without relabeling ordinary completions", () => {
    const work = presentThreadShell(EnvironmentId.make("work"), {
      ...v2ThreadShell,
      id: ThreadId.make("open-item-work:agent"),
      status: "completed",
      latestRunId: RunId.make("review"),
    });
    expect(threadListStatusMessage("ready", work)).toBe("Ready for review");
    expect(threadListStatusMessage("ready", { ...work, id: v2ThreadShell.id })).toBeUndefined();
    expect(threadListStatusMessage("ready", { ...work, latestRun: null })).toBeUndefined();
  });

  it("keeps a local final result and matching check snapshot while excluding unsafe links", () => {
    for (const url of [
      "http://example.org",
      "https://u:p@example.org",
      "https://example.org/\n",
      "https://example.org\\@host",
    ]) {
      expect(openItemEvidenceUrl(url)).toBeNull();
    }
    const runId = RunId.make("result");
    const environmentId = EnvironmentId.make("work");
    const url = "https://github.com/acme/worker/pull/42";
    const stamp = now.toISOString();
    const thread = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      status: "completed",
      latestRunId: runId,
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/worker",
          number: 42,
          url,
          linkedAt: stamp,
          source: "manual",
          stack: null,
          snapshot: {
            state: "open",
            title: "Fix",
            headBranch: "fix",
            baseBranch: "main",
            isDraft: false,
            updatedAt: stamp,
            syncedAt: stamp,
            checksState: "passing",
            reviewDecision: "approved",
          },
        },
      ],
    });
    const task = item("check", { workThreadId: thread.id });
    const ref = openItemWorkRef(task, environmentId);
    const row = v2MessageRow("Report", 1);
    if (row.item.type !== "user_message") throw new Error("Expected a message");
    const answer = {
      ...row.item,
      type: "assistant_message" as const,
      runId,
      streaming: false,
      phase: "final_answer" as const,
      text: "Recovered.\n\nClose the incident?",
    };
    const turns = [
      { ...row, item: answer },
      { ...row, item: { ...answer, text: "Old", runId: RunId.make("prior") } },
      { ...row, item: { ...answer, text: "Transient", phase: "commentary" as const } },
    ];
    expect(openItemWorkEvidence(task, ref, thread, turns, mSource)).toMatchObject({
      headline: "Recovered.",
      action: "Close the incident?",
      findings: answer.text,
      links: [{ url, status: "Open / Checks passing / Approved" }],
    });
    const repeated = { ...answer, text: "Proceed?\nChecks passed.\nProceed?" };
    expect(
      openItemWorkEvidence(task, ref, thread, [{ ...row, item: repeated }], mSource),
    ).toMatchObject({ headline: "Proceed?", action: "", findings: repeated.text });
    expect(
      openItemWorkEvidence(
        task,
        ref,
        { ...thread, environmentId: EnvironmentId.make("another") },
        turns,
        mSource,
      ),
    ).toMatchObject({
      findings: "",
      links: [],
    });
  });

  it("distinguishes blocked questions, async replies and waits on other agents", () => {
    const environment = EnvironmentId.make("questions");
    const run = RunId.make("active");
    const running = {
      ...v2ThreadShell,
      status: "running" as const,
      latestRunId: run,
      activeRunId: run,
    };
    const waiting = openItemWorkStatus(
      presentThreadShell(environment, {
        ...running,
        blockedOnThreadWait: true,
      }),
    );
    expect(waiting).toBe("waiting_on_other");
    expect(openItemWorkNeedsAttention(waiting)).toBe(false);

    for (const [blocking, expected] of [
      [true, "blocked"],
      [false, "reply_requested"],
      [undefined, "needs_input"],
    ] as const) {
      const thread = presentThreadShell(environment, {
        ...running,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("question"),
          kind: "user_input",
          createdAt: v2Now,
          blocking,
          userOnly: true,
        },
      });
      const requests = agentsWaiting([thread], now);
      expect(requests.map((request) => request.status)).toEqual([expected]);
      expect(openItemWorkStatus(thread, true)).toBe(expected);
      expect(openItemWorkNeedsAttention(expected)).toBe(true);
      expect(openItemWorkStatus({ ...thread, pendingSubagentRequest: "approval" })).toBe(
        "needs_approval",
      );
    }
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

    expect(waiting.map(({ thread, status }) => [thread.title, status])).toEqual([
      ["approval", "needs_approval"],
      ["answer", "needs_input"],
      ["woke", "needs_input"],
      ["subagent", "needs_input"],
      ["asked again", "needs_input"],
    ]);
    expect(
      agentsWaiting([thread("subagent approval", { pendingSubagentRequest: "approval" })], now).map(
        ({ status }) => status,
      ),
    ).toEqual(["needs_approval"]);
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

  it("excludes in-progress items from weekly needsMe and waitingOnOther counts", () => {
    const week = openItemsWeek(
      [
        item("needs-open", { createdAt: local(2026, 3, 9).toISOString() }),
        item("needs-in-progress", {
          createdAt: local(2026, 2, 1).toISOString(),
          inProgressAt: local(2026, 3, 10, 8).toISOString(),
        }),
        item("waiting-in-progress", {
          direction: "waiting_on_other",
          createdAt: local(2026, 2, 10).toISOString(),
          inProgressAt: local(2026, 3, 10, 9).toISOString(),
        }),
      ],
      now,
    );
    expect(week.needsMe.map((entry) => entry.id)).toEqual(["needs-open"]);
    expect(week.waitingOnOther).toEqual([]);
    expect(week.openLongest.map((entry) => entry.id)).toEqual([
      "needs-in-progress",
      "waiting-in-progress",
      "needs-open",
    ]);
  });

  it("groups in-progress items separately, sorts attention first, and excludes them from badge", () => {
    const t = (overrides: Partial<OpenItemWorkThreadInput>): OpenItemWorkThreadInput => ({
      archivedAt: null,
      deletedAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      latestRun: null,
      runtime: null,
      remoteWorking: false,
      ...overrides,
    });
    expect(openItemWorkStatus(undefined)).toBeNull();
    expect(openItemWorkStatus(undefined, true)).toBe("needs_check");
    expect(openItemWorkStatus(t({ archivedAt: now.toISOString() }), true)).toBe("needs_check");
    expect(openItemWorkStatus(t({ latestRun: null }), true)).toBe("needs_check");
    expect(openItemWorkNeedsAttention("needs_check")).toBe(true);
    expect(
      openItemWorkStatus(t({ archivedAt: now.toISOString(), hasPendingApprovals: true })),
    ).toBeNull();
    expect(
      openItemWorkStatus(t({ deletedAt: now.toISOString(), hasPendingUserInput: true })),
    ).toBeNull();
    expect(openItemWorkStatus(t({ hasPendingApprovals: true }))).toBe("needs_approval");
    expect(openItemWorkStatus(t({ pendingSubagentRequest: "user_input" }))).toBe("needs_input");
    expect(
      openItemWorkStatus(
        t({
          latestRun: {
            runId: "r1" as never,
            status: "failed",
            requestedAt: now.toISOString(),
            startedAt: now.toISOString(),
            completedAt: now.toISOString(),
            assistantMessageId: null,
          },
        }),
      ),
    ).toBe("failed");
    expect(
      openItemWorkStatus(
        t({
          runtime: {
            status: "running",
            activeRunId: "r2" as never,
            providerInstanceId: "pi" as never,
            providerName: "Pi",
            lastError: null,
            updatedAt: now.toISOString(),
          },
        }),
      ),
    ).toBe("working");
    expect(openItemWorkStatus(t({ remoteWorking: true }))).toBe("working");
    expect(
      openItemWorkStatus(
        t({
          latestRun: {
            runId: "r3" as never,
            status: "completed",
            requestedAt: now.toISOString(),
            startedAt: now.toISOString(),
            completedAt: now.toISOString(),
            assistantMessageId: null,
          },
        }),
      ),
    ).toBe("finished");
    expect(
      openItemWorkStatus(
        t({
          runtime: {
            status: "idle",
            activeRunId: null,
            providerInstanceId: "pi" as never,
            providerName: "Pi",
            lastError: null,
            updatedAt: now.toISOString(),
          },
          latestRun: {
            runId: "r4" as never,
            status: "completed",
            requestedAt: now.toISOString(),
            startedAt: now.toISOString(),
            completedAt: now.toISOString(),
            assistantMessageId: null,
          },
          pendingBackgroundTasks: [
            {
              id: "subagent:1",
              kind: "subagent",
              title: "Review PR",
              status: "running",
              startedAt: now.toISOString(),
              updatedAt: now.toISOString(),
              awaited: false,
            } as never,
          ],
        }),
      ),
    ).toBe("working");
    expect(
      openItemWorkStatus(
        t({
          runtime: {
            status: "idle",
            activeRunId: null,
            providerInstanceId: "pi" as never,
            providerName: "Pi",
            lastError: null,
            updatedAt: now.toISOString(),
          },
          latestRun: {
            runId: "r5" as never,
            status: "completed",
            requestedAt: now.toISOString(),
            startedAt: now.toISOString(),
            completedAt: now.toISOString(),
            assistantMessageId: null,
          },
          pendingBackgroundTasks: [
            {
              id: "cmd:1",
              kind: "command",
              title: "Dev server",
              status: "running",
              startedAt: now.toISOString(),
              updatedAt: now.toISOString(),
              awaited: false,
            } as never,
          ],
        }),
      ),
    ).toBe("finished");
    expect(openItemWorkNeedsAttention("needs_approval")).toBe(true);
    expect(openItemWorkNeedsAttention("failed")).toBe(true);
    expect(openItemWorkNeedsAttention("working")).toBe(false);
    expect(openItemWorkNeedsAttention("finished")).toBe(false);

    const overdueInProgress = item("ip-older", {
      direction: "needs_me",
      dueAt: local(2026, 3, 9).toISOString(),
      inProgressAt: local(2026, 3, 10, 8).toISOString(),
    });
    const attentionNewer = item("ip-attention", {
      direction: "waiting_on_other",
      inProgressAt: local(2026, 3, 10, 11).toISOString(),
    });
    const workingOldest = item("ip-working", {
      direction: "needs_me",
      inProgressAt: local(2026, 3, 10, 7).toISOString(),
    });
    const snoozedInProgress = item("ip-snoozed", {
      inProgressAt: local(2026, 3, 10, 6).toISOString(),
      snoozedUntil: local(2026, 3, 10, 18).toISOString(),
    });
    const plainNeedsMe = item("plain");

    expect(isOpenItemInProgress(overdueInProgress, now)).toBe(true);
    expect(isOpenItemInProgress(snoozedInProgress, now)).toBe(false);

    const statusById = new Map<string, ReturnType<typeof openItemWorkStatus>>([
      ["ip-attention", "needs_approval"],
      ["ip-working", "working"],
      ["ip-older", "finished"],
    ]);
    const items = [
      overdueInProgress,
      attentionNewer,
      workingOldest,
      snoozedInProgress,
      plainNeedsMe,
    ];
    const groups = groupOpenItems(items, now, {
      workStatusOf: (entry) => statusById.get(entry.id) ?? null,
    });
    expect(groups.inProgress.map((entry) => entry.id)).toEqual([
      "ip-attention",
      "ip-working",
      "ip-older",
    ]);
    expect(groups.needsMe.map((entry) => entry.id)).toEqual(["plain"]);
    expect(groups.waitingOnOther).toEqual([]);
    expect(groups.snoozed.map((entry) => entry.id)).toEqual(["ip-snoozed"]);
    expect(openItemsBadge(items, now)).toEqual({ count: 1, overdue: false });
  });
});
