import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type UsageAttributionSummary,
  UsageDay,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mergeUsageAttribution, usageAttributionInputFromUsageWindow } from "./usageAttribution.ts";

const makeSummary = (overrides: Partial<UsageAttributionSummary>): UsageAttributionSummary => ({
  sinceDay: UsageDay.make("2026-04-14"),
  untilDay: UsageDay.make("2026-04-15"),
  timeZone: "UTC",
  totals: {
    inputTokens: 1000,
    outputTokens: 500,
    cachedInputTokens: 200,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    otherInputTokens: 0,
    otherOutputTokens: 0,
    totalTokens: 1500,
    measuredTurns: 2,
    partialTurns: 0,
    unmeasuredTurns: 0,
    reportedCostUsd: 0.75,
  },
  totalProjects: 1,
  totalThreads: 1,
  projects: [
    {
      projectId: ProjectId.make("proj-1"),
      projectTitle: "Alpha",
      threadCount: 1,
      lastActivityAt: "2026-04-15T10:00:00.000Z",
      totals: {
        inputTokens: 1000,
        outputTokens: 500,
        cachedInputTokens: 200,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        otherInputTokens: 0,
        otherOutputTokens: 0,
        totalTokens: 1500,
        measuredTurns: 2,
        partialTurns: 0,
        unmeasuredTurns: 0,
        reportedCostUsd: 0.75,
      },
    },
  ],
  threads: [
    {
      threadId: ThreadId.make("thread-1"),
      projectId: ProjectId.make("proj-1"),
      projectTitle: "Alpha",
      threadTitle: "Implement feature",
      provider: "claude",
      lastActivityAt: "2026-04-15T10:00:00.000Z",
      totals: {
        inputTokens: 1000,
        outputTokens: 500,
        cachedInputTokens: 200,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        otherInputTokens: 0,
        otherOutputTokens: 0,
        totalTokens: 1500,
        measuredTurns: 2,
        partialTurns: 0,
        unmeasuredTurns: 0,
        reportedCostUsd: 0.75,
      },
    },
  ],
  ...overrides,
});

describe("usageAttribution", () => {
  it("merges multiple environments and sorts projects and threads by total tokens desc", () => {
    const merged = mergeUsageAttribution([
      {
        environmentId: EnvironmentId.make("env-local"),
        label: "Local",
        summary: makeSummary({}),
      },
      {
        environmentId: EnvironmentId.make("env-vm"),
        label: "Build VM",
        summary: makeSummary({
          totals: {
            inputTokens: 4000,
            outputTokens: 1000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            reasoningTokens: 0,
            otherInputTokens: 0,
            otherOutputTokens: 0,
            totalTokens: 5000,
            measuredTurns: 5,
            partialTurns: 1,
            unmeasuredTurns: 0,
            reportedCostUsd: null,
          },
          projects: [
            {
              projectId: ProjectId.make("proj-2"),
              projectTitle: "Beta",
              threadCount: 2,
              lastActivityAt: "2026-04-15T11:00:00.000Z",
              totals: {
                inputTokens: 4000,
                outputTokens: 1000,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                reasoningTokens: 0,
                otherInputTokens: 0,
                otherOutputTokens: 0,
                totalTokens: 5000,
                measuredTurns: 5,
                partialTurns: 1,
                unmeasuredTurns: 0,
                reportedCostUsd: null,
              },
            },
          ],
          threads: [
            {
              threadId: ThreadId.make("thread-2"),
              projectId: ProjectId.make("proj-2"),
              projectTitle: "Beta",
              threadTitle: "Heavy refactor",
              provider: "codex",
              lastActivityAt: "2026-04-15T11:00:00.000Z",
              totals: {
                inputTokens: 4000,
                outputTokens: 1000,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                reasoningTokens: 0,
                otherInputTokens: 0,
                otherOutputTokens: 0,
                totalTokens: 5000,
                measuredTurns: 5,
                partialTurns: 1,
                unmeasuredTurns: 0,
                reportedCostUsd: null,
              },
            },
          ],
        }),
      },
      {
        environmentId: EnvironmentId.make("env-offline"),
        label: "Offline",
        summary: null,
      },
    ]);

    expect(merged.totalProjects).toBe(2);
    expect(merged.totalThreads).toBe(2);
    expect(merged.totals.totalTokens).toBe(6500);
    expect(merged.totals.reportedCostUsd).toBe(0.75);
    expect(merged.projects[0]?.projectTitle).toBe("Beta");
    expect(merged.projects[0]?.environmentLabel).toBe("Build VM");
    expect(merged.threads[0]?.title).toBe("Heavy refactor");
    expect(merged.threads[1]?.title).toBe("Implement feature");
  });

  it("extracts attribution window fields from UsageSummaryInput", () => {
    expect(
      usageAttributionInputFromUsageWindow({
        sinceDay: UsageDay.make("2026-04-14"),
        untilDay: UsageDay.make("2026-04-15"),
        timeZone: "America/Los_Angeles",
        sinceTime: "2026-04-14T18:00:00.000Z",
        untilTime: "2026-04-15T18:00:00.000Z",
      }),
    ).toEqual({
      sinceDay: UsageDay.make("2026-04-14"),
      untilDay: UsageDay.make("2026-04-15"),
      timeZone: "America/Los_Angeles",
      sinceTime: "2026-04-14T18:00:00.000Z",
      untilTime: "2026-04-15T18:00:00.000Z",
    });
  });
});
