import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  LEGACY_OPEN_ITEMS_SOURCES,
  OPEN_ITEM_REPORT_MAX_CHECKS,
  OpenItemReportInput,
  OpenItemReportSourceStatus,
  OpenItemsPreviewRequest,
  OpenItemUpdateInput,
  OpenItemSourceActions,
  OpenItem,
  openItemActionUrl,
  openItemPdfReceipt,
} from "./openItems.ts";
import {
  ScheduledTaskSchedule,
  ScheduledTaskUpsertInput,
  ScheduledTaskUpsertSchedule,
  scheduledTaskOpenItemsSources,
  scheduledTaskPrompt,
} from "./scheduledTask.ts";
import { ScheduledTaskId } from "./baseSchemas.ts";
const decodeOpenItem = Schema.decodeSync(OpenItem);
const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

it("limits prompt comparisons to an explicit preview and strips unrelated record data", () => {
  const decode = Schema.decodeUnknownSync(OpenItemsPreviewRequest);
  const example = { title: "Check the invoice", direction: "needs_me", excerpt: "Due today" };
  const compare = (count: number, confirmed = true) =>
    decode({
      modelSelection: { instanceId: "test", model: "test" },
      runtimeMode: "approval-required",
      confirmed,
      history: {
        prompt: "Only urgent requests",
        examples: Array.from({ length: count }, () => ({
          ...example,
          checklist: { notes: "private" },
          url: "https://example.test",
        })),
      },
    });
  const result = compare(50);
  expect("history" in result && result.history?.examples[0]).toEqual(example);
  expect(() => compare(51)).toThrow();
  expect(() => compare(0)).toThrow();
  expect(() => compare(1, false)).toThrow();
});

it("keeps optional scan summaries bounded and rejects contact details and invalid counts", () => {
  const parse = Schema.decodeUnknownSync(OpenItemReportSourceStatus);
  const legacy = { source: "slack", status: "ok" };
  expect(parse(legacy)).toEqual(legacy);
  const sample = { title: "A status update", reason: "informational" };
  const scan = {
    examined: 100,
    excluded: 92,
    uncertain: 1,
    partial: true,
    samples: Array.from({ length: 50 }, () => sample),
  };
  expect(parse({ ...legacy, scan }).scan).toEqual(scan);
  for (const bad of [
    { excluded: 101 },
    { examined: -1 },
    { uncertain: 101 },
    { excluded: 49 },
    { samples: [...scan.samples, sample] },
    { samples: [{ ...sample, title: "mail@example.test" }] },
    { samples: [{ ...sample, title: "https://example.test" }] },
  ])
    expect(() => parse({ ...legacy, scan: { ...scan, ...bad } })).toThrow();
});

it("bounds saved checklist edits and keeps erasure explicit", () => {
  const decode = Schema.decodeUnknownSync(OpenItemUpdateInput);
  const step = { title: "Compare routes", done: false };
  const edit = (checklist: unknown) => decode({ id: "trip", checklist });
  expect(edit(null).checklist).toBeNull();
  const full = {
    steps: Array.from({ length: 24 }, () => step),
    notes: "Limit\nTwo nights",
    reusable: true,
  };
  expect(edit(full).checklist).toEqual(full);
  for (const invalid of [
    { steps: [] },
    { steps: [...full.steps, step] },
    { steps: [{ ...step, title: "a\nb" }] },
    { steps: [{ ...step, title: "x".repeat(161) }] },
    { ...full, notes: "x".repeat(2001) },
    { ...full, notes: "a\0b" },
  ])
    expect(() => edit(invalid)).toThrow();
});

describe("ScheduledTaskSchedule", () => {
  it("preserves interval quiet hours and rejects invalid boundaries", () => {
    const quietHours = { start: "20:00", end: "07:00", timeZone: "America/New_York" };
    const schedule = { type: "interval", everyMs: 900_000, quietHours };
    expect(decodeUpsertSchedule(schedule)).toEqual(schedule);
    expect(decodeUpsertSchedule({ ...schedule, quietHours: null })).toEqual({
      ...schedule,
      quietHours: null,
    });
    for (const invalid of [{ start: "24:00" }, { end: "20:00" }, { timeZone: "Not/AZone" }]) {
      expect(() =>
        decodeUpsertSchedule({ ...schedule, quietHours: { ...quietHours, ...invalid } }),
      ).toThrow();
    }
  });
  it("accepts a one-time run only with an offset", () => {
    for (const runAt of ["2026-11-03T09:00Z", "2026-11-03T09:00:00.000-08:00"]) {
      expect(decodeUpsertSchedule({ type: "once", runAt })).toEqual({ type: "once", runAt });
    }
    for (const runAt of [
      "2026-11-03T09:00",
      "2026-13-03T09:00Z",
      "2026-02-30T09:00Z",
      "9999-12-31T23:30-01:00",
      "0000-01-01T00:00+00:01",
      "tomorrow",
    ]) {
      expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
    }
  });
});

describe("scheduledTaskPrompt", () => {
  it("adds the grounded, read-only report contract only to Open items tasks", () => {
    const task = {
      id: ScheduledTaskId.make("scheduled-task:open-items"),
      prompt: "Check my follow-ups.",
      openItemsEnabled: true,
    };
    const prompt = scheduledTaskPrompt(task);
    expect(prompt).toContain(task.prompt);
    expect(prompt).toContain("t3_open_items_report");
    expect(prompt).toContain('scheduledTaskId "scheduled-task:open-items"');
    expect(prompt).toContain("never invent records");
    expect(prompt).toContain("buffered live events");
    expect(prompt).toContain("Never send, reply, comment, edit");
    for (const id of [
      "for slack",
      "for jira",
      "for outlook",
      "focusedCommentId",
      '"issue" as messageId with the issue URL (https://<host>/browse/<issue key>)',
      "check Jira first and skip automated Jira notification emails from that checked Jira site only when Jira succeeded",
      "for github",
      "for gitlab",
      "/-/issues/",
    ]) {
      expect(prompt).toContain(id);
    }
    expect(
      scheduledTaskPrompt({ ...task, openItemsSources: ["outlook", "github", "gitlab"] }),
    ).not.toContain("skip automated Jira notification emails");
    expect(scheduledTaskPrompt({ ...task, openItemsEnabled: false })).toBe(task.prompt);
    expect(scheduledTaskPrompt({ id: task.id, prompt: task.prompt })).toBe(task.prompt);
  });
});

describe("scheduledTaskOpenItemsSources", () => {
  it("keeps omitted sources on the legacy three so upgraded tasks do not claim GitHub or GitLab", () => {
    expect(scheduledTaskOpenItemsSources({})).toEqual(LEGACY_OPEN_ITEMS_SOURCES);
    expect(scheduledTaskOpenItemsSources({})).toEqual(["slack", "jira", "outlook"]);
    expect(
      scheduledTaskOpenItemsSources({
        openItemsSources: ["slack", "jira", "outlook", "github", "gitlab"],
      }),
    ).toEqual(["slack", "jira", "outlook", "github", "gitlab"]);
  });

  it("allows up to five sources on upsert and rejects more", () => {
    const decodeSources = Schema.decodeUnknownSync(
      ScheduledTaskUpsertInput.fields.openItemsSources,
    );
    expect(decodeSources(["slack", "jira", "outlook", "github", "gitlab"])).toEqual([
      "slack",
      "jira",
      "outlook",
      "github",
      "gitlab",
    ]);
    expect(() =>
      decodeSources(["slack", "jira", "outlook", "github", "gitlab", "slack"]),
    ).toThrow();
  });

  it("accepts tool names, not command lines, paths, switches or origins with credentials", () => {
    const decode = Schema.decodeUnknownSync(ScheduledTaskUpsertInput.fields.openItemsCustomSources);
    const source = { label: "To-dos", tool: "my-tasks", instructions: "List overdue tasks." };
    expect(decode([source])).toEqual([source]);
    for (const tool of ["./tasks", "tasks list", "--help", "tasks;id", "x".repeat(129)]) {
      expect(() => decode([{ ...source, tool }])).toThrow();
    }
    for (const origin of [
      "http://git.example",
      "https://me@git.example",
      "https://git.example/issues",
    ]) {
      expect(() => decode([{ ...source, origin }])).toThrow();
    }
    expect(() => decode(Array.from({ length: 11 }, () => source))).toThrow();
  });
  it("bounds configured actions and restricts record links to safe HTTPS targets", () => {
    const decode = Schema.decodeUnknownSync(OpenItemSourceActions);
    const action = {
      id: "read",
      label: "Read",
      kind: "link" as const,
      recordUrlPrefix: "https://example.org/#inbox/",
    };
    expect(decode([action])).toEqual([action]);
    const checklist = {
      id: "triage",
      label: "Triage incident",
      kind: "checklist",
      steps: ["Check the latest status", "Confirm the owner"],
      titleContains: "incident",
    };
    expect(decode([checklist])).toEqual([checklist]);
    for (const steps of [[], [" "], ["a\nb"], ["a".repeat(161)], Array(25).fill("Step")]) {
      expect(() => decode([{ ...checklist, steps }])).toThrow();
    }
    expect(() => decode([action, action])).toThrow();
    expect(() =>
      decode(Array.from({ length: 5 }, (_, index) => ({ ...action, id: `link${index}` }))),
    ).toThrow();
    expect(() => decode([{ ...action, kind: "work", instruction: "x".repeat(2001) }])).toThrow();
    expect(() =>
      decode([{ ...action, kind: "work", instruction: "Test", recordGuard: "gmail-pdf" }]),
    ).toThrow();
    const work = {
      id: "file",
      label: "File",
      kind: "work",
      instruction: "Check the file.",
      providerInstanceId: "hermes",
    };
    const receiptPublicKey = "A".repeat(43);
    const guarded = { ...work, recordGuard: "gmail-pdf", receiptPublicKey };
    expect(decode([guarded])).toEqual([guarded]);
    expect(() => decode([{ ...work, receiptPublicKey }])).toThrow();
    expect(() => decode([{ ...work, recordGuard: "gmail-pdf" }])).toThrow();
    expect(() => decode([{ ...guarded, receiptPublicKey: "invalid" }])).toThrow();
    for (const recordUrlPrefix of [
      "https://example.org",
      "javascript:alert(1)/",
      "https://user@example.org/",
      "https://example.org/../",
      "https://example.org/%2e/",
    ]) {
      expect(() => decode([{ ...action, recordUrlPrefix }])).toThrow();
    }
    const item = decodeOpenItem({
      id: "report",
      title: "Message",
      direction: "needs_me",
      status: "open",
      createdAt: "2026-01-01T00:00Z",
      updatedAt: "2026-01-01T00:00Z",
      closedAt: null,
      threadId: null,
      dueAt: null,
      snoozedUntil: null,
      source: {
        kind: "custom",
        scheduledTaskId: "mail",
        sourceId: "372b4f16-5b99-489c-a81c-ecb55593b695",
        label: "Mail",
        recordId: "a_b-2",
        excerpt: "Follow https://other.example",
      },
    });
    expect(openItemActionUrl(item, action)).toBe("https://example.org/#inbox/a_b-2");
    if (item.source?.kind !== "custom") throw new Error("Expected a custom record");
    for (const recordId of ["../../path", "%2f", "user@example.org", "#x", "abc?a=b"]) {
      expect(
        openItemActionUrl({ ...item, source: { ...item.source, recordId } }, action),
      ).toBeNull();
    }
    const pdf = {
      ...item.source,
      recordId: `pdf-${"a".repeat(32)}`,
      excerpt: "Review the attachment",
    };
    expect(openItemPdfReceipt(pdf)).toBeNull();
    const receipt = {
      received: "2028-02-29T12:30:00-04:00",
      part: "2.1",
      signature: "A".repeat(86),
      verifiedBy: receiptPublicKey,
    };
    const verified = { ...pdf, pdfReceipt: receipt };
    expect(openItemPdfReceipt(verified)).toEqual({ received: receipt.received, part: "2.1" });
    expect(openItemPdfReceipt({ ...verified, url: "https://example.org/" })).toBeNull();
    expect(openItemPdfReceipt({ ...verified, recordId: "arbitrary" })).toBeNull();
    for (const invalid of [
      { received: "2027-02-29T12:30:00-04:00" },
      { part: "1 and 2" },
      { signature: "" },
    ]) {
      expect(() =>
        decodeOpenItem({ ...item, source: { ...pdf, pdfReceipt: { ...receipt, ...invalid } } }),
      ).toThrow();
    }
  });

  it("accepts a stable custom record without a URL and rejects invalid identities", () => {
    const decode = Schema.decodeUnknownSync(OpenItemReportInput);
    const proposal = {
      source: "custom",
      sourceId: "372b4f16-5b99-489c-a81c-ecb55593b695",
      recordId: "42",
      title: "Renew",
      excerpt: "Overdue",
      direction: "needs_me",
    };
    const report = { scheduledTaskId: "personal", proposals: [proposal] };
    expect(decode(report)).toEqual(report);
    const withDate = { ...proposal, dueAt: "2027-05-14T18:30:00-04:00", actionIds: ["review"] };
    expect(decode({ ...report, proposals: [withDate] }).proposals).toEqual([withDate]);
    for (const dueAt of [
      "tomorrow",
      "2027-02-29T01:00Z",
      "2027-06-02T00:00",
      "2027-06-02T32:00Z",
    ]) {
      expect(() => decode({ ...report, proposals: [{ ...proposal, dueAt }] })).toThrow();
    }
    for (const actionIds of [["review", "review"], ["a", "b", "c", "d", "e"], ["do anything"]]) {
      expect(() => decode({ ...report, proposals: [{ ...proposal, actionIds }] })).toThrow();
    }
    for (const recordId of ["", "x".repeat(257), "a\nb"]) {
      expect(() => decode({ ...report, proposals: [{ ...proposal, recordId }] })).toThrow();
    }
  });
  it("scales OpenItemReportInput check capacity with supported source count", () => {
    const decodeReport = Schema.decodeUnknownSync(OpenItemReportInput);
    const makeChecks = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        itemId: `item-${index}`,
        result: "still_open" as const,
      }));
    expect(OPEN_ITEM_REPORT_MAX_CHECKS).toBe(300);
    expect(
      decodeReport({
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        proposals: [],
        checks: makeChecks(OPEN_ITEM_REPORT_MAX_CHECKS),
      }).checks,
    ).toHaveLength(OPEN_ITEM_REPORT_MAX_CHECKS);
    expect(() =>
      decodeReport({
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        proposals: [],
        checks: makeChecks(OPEN_ITEM_REPORT_MAX_CHECKS + 1),
      }),
    ).toThrow();
  });
});

it.each(["literal", "{{body.bad", "{{unknown.field}}"])(
  "rejects invalid dedupe template %s",
  (replayKey) => {
    expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
    expect(() =>
      decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
    ).toThrow();
  },
);

describe("WebhookFilterPath", () => {
  it.each(["body", "headers.x-event", "body.items[].name", "body.[].id"])(
    "accepts valid filter path %s",
    (path) => {
      expect(decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] })).toEqual({
        type: "webhook",
        filters: [{ path, op: "exists" }],
      });
    },
  );

  it.each(["body.", "body..action", "body.action.", "query.", "body.a. .b", "unknown.action"])(
    "rejects invalid filter path %s on save",
    (path) => {
      expect(() =>
        decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] }),
      ).toThrow();
    },
  );

  it.each(["body..action", "body.action."])("keeps legacy filter path %s readable", (path) => {
    expect(
      decodeSchedule({ type: "webhook", signature: null, filters: [{ path, op: "exists" }] }),
    ).toEqual({
      type: "webhook",
      signature: null,
      filters: [{ path, op: "exists" }],
    });
  });
});
