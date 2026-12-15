import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  LEGACY_OPEN_ITEMS_SOURCES,
  OPEN_ITEM_REPORT_MAX_CHECKS,
  OpenItemReportInput,
} from "./openItems.ts";
import {
  ScheduledTaskUpsertInput,
  ScheduledTaskUpsertSchedule,
  scheduledTaskOpenItemsSources,
  scheduledTaskPrompt,
} from "./scheduledTask.ts";
import { ScheduledTaskId } from "./baseSchemas.ts";
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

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
    expect(OPEN_ITEM_REPORT_MAX_CHECKS).toBe(100);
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
