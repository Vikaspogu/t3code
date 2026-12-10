import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ScheduledTaskUpsertSchedule, scheduledTaskPrompt } from "./scheduledTask.ts";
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
    for (const id of ["for slack", "for jira", "for outlook", "focusedCommentId"]) {
      expect(prompt).toContain(id);
    }
    expect(scheduledTaskPrompt({ ...task, openItemsEnabled: false })).toBe(task.prompt);
    expect(scheduledTaskPrompt({ id: task.id, prompt: task.prompt })).toBe(task.prompt);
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
