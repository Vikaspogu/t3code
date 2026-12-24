import { describe, expect, it } from "vite-plus/test";

import {
  classifyThreadAttention,
  summarizeWorkspaceAttention,
  type ThreadListRowStatusInput,
} from "./threadStatus.ts";

function makeThread(overrides: Partial<ThreadListRowStatusInput> = {}): ThreadListRowStatusInput {
  return {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    latestRun: null,
    lastVisitedAt: null,
    ...overrides,
  };
}

describe("classifyThreadAttention", () => {
  it("prioritizes unseen failures ahead of approvals, input, actions, requests, and limits", () => {
    const failed = classifyThreadAttention(
      makeThread({
        runtime: {
          status: "failed",
          lastErrorClass: "unknown",
        } as ThreadListRowStatusInput["runtime"],
      }),
    );
    const approval = classifyThreadAttention(makeThread({ hasPendingApprovals: true }));
    const input = classifyThreadAttention(makeThread({ hasPendingUserInput: true }));
    const action = classifyThreadAttention(
      makeThread({
        hasPendingUserInput: true,
        pendingBackgroundTasks: [
          {
            needsUserAction: true,
          } as NonNullable<ThreadListRowStatusInput["pendingBackgroundTasks"]>[number],
        ],
      }),
    );
    const request = classifyThreadAttention(makeThread({ pendingGuestMessageCount: 1 }));
    const limited = classifyThreadAttention(
      makeThread({
        runtime: {
          status: "failed",
          lastErrorClass: "usage_limit",
        } as ThreadListRowStatusInput["runtime"],
      }),
    );

    expect(failed.bucket).toBe("attention");
    expect(approval.bucket).toBe("attention");
    expect(input.bucket).toBe("attention");
    expect(action.bucket).toBe("attention");
    expect(request.bucket).toBe("attention");
    expect(limited.bucket).toBe("attention");

    expect(failed.priority).toBeLessThan(approval.priority);
    expect(approval.priority).toBeLessThan(input.priority);
    expect(input.priority).toBeLessThan(action.priority);
    expect(action.priority).toBeLessThan(request.priority);
    expect(request.priority).toBeLessThan(limited.priority);
  });

  it("classifies ready threads with unseen completion as done and visited ready threads as idle", () => {
    const unseenDone = classifyThreadAttention(
      makeThread({
        lastVisitedAt: "2026-04-20T10:00:00.000Z",
        latestRun: {
          status: "completed",
          completedAt: "2026-04-20T10:05:00.000Z",
        } as ThreadListRowStatusInput["latestRun"],
      }),
    );
    const seenIdle = classifyThreadAttention(
      makeThread({
        lastVisitedAt: "2026-04-20T10:10:00.000Z",
        latestRun: {
          status: "completed",
          completedAt: "2026-04-20T10:05:00.000Z",
        } as ThreadListRowStatusInput["latestRun"],
      }),
    );

    expect(unseenDone).toMatchObject({
      bucket: "done",
      status: "ready",
      hasUnseenCompletion: true,
    });
    expect(seenIdle).toMatchObject({
      bucket: "idle",
      status: "ready",
      hasUnseenCompletion: false,
    });
    expect(unseenDone.priority).toBeLessThan(seenIdle.priority);
  });

  it("ranks done ahead of degraded and active work", () => {
    const done = classifyThreadAttention(
      makeThread({
        lastVisitedAt: "2026-04-20T10:00:00.000Z",
        latestRun: {
          status: "completed",
          completedAt: "2026-04-20T10:05:00.000Z",
        } as ThreadListRowStatusInput["latestRun"],
      }),
    );
    const offline = classifyThreadAttention(
      makeThread({
        connectionPhase: "offline",
        runtime: { status: "running" } as ThreadListRowStatusInput["runtime"],
      }),
    );
    const working = classifyThreadAttention(
      makeThread({
        runtime: { status: "running" } as ThreadListRowStatusInput["runtime"],
      }),
    );

    expect(done.bucket).toBe("done");
    expect(offline.bucket).toBe("degraded");
    expect(working.bucket).toBe("active");
    expect(done.priority).toBeLessThan(offline.priority);
    expect(offline.priority).toBeLessThan(working.priority);
  });
});

describe("summarizeWorkspaceAttention", () => {
  it("returns zeroed counts and null top for an empty workspace", () => {
    expect(summarizeWorkspaceAttention([])).toEqual({
      total: 0,
      counts: {
        attention: 0,
        done: 0,
        active: 0,
        degraded: 0,
        idle: 0,
      },
      top: null,
    });
  });

  it("aggregates bucket counts and surfaces the highest-urgency classification", () => {
    const summary = summarizeWorkspaceAttention([
      makeThread(),
      makeThread({
        runtime: { status: "running" } as ThreadListRowStatusInput["runtime"],
      }),
      makeThread({ hasPendingApprovals: true }),
      makeThread({
        runtime: {
          status: "failed",
          lastErrorClass: "unknown",
        } as ThreadListRowStatusInput["runtime"],
      }),
      makeThread({
        lastVisitedAt: "2026-04-20T10:00:00.000Z",
        latestRun: {
          status: "completed",
          completedAt: "2026-04-20T10:05:00.000Z",
        } as ThreadListRowStatusInput["latestRun"],
      }),
    ]);

    expect(summary.total).toBe(5);
    expect(summary.counts).toEqual({
      attention: 2,
      done: 1,
      active: 1,
      degraded: 0,
      idle: 1,
    });
    expect(summary.top).toMatchObject({
      bucket: "attention",
      status: "failed",
      priority: 0,
    });
  });
});
