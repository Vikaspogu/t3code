import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  UsageAttributionInput,
  UsageAttributionSummary,
  UsageAttributionTotals,
  UsageSummaryInput,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

import { executeAtomQuery } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

export interface EnvironmentUsageAttributionStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  readonly error: string | null;
  readonly summary: UsageAttributionSummary | null;
}

export interface MergedUsageAttributionProject {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly threadCount: number;
  readonly lastActivityAt: string | null;
  readonly totals: UsageAttributionTotals;
}

export interface MergedUsageAttributionThread {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly title: string;
  readonly provider: string | null;
  readonly lastActivityAt: string | null;
  readonly totals: UsageAttributionTotals;
}

export interface MergedUsageAttribution {
  readonly totals: UsageAttributionTotals;
  readonly totalProjects: number;
  readonly totalThreads: number;
  readonly projects: readonly MergedUsageAttributionProject[];
  readonly threads: readonly MergedUsageAttributionThread[];
}

const EMPTY_USAGE_ATTRIBUTION_TOTALS: UsageAttributionTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  reasoningTokens: 0,
  otherInputTokens: 0,
  otherOutputTokens: 0,
  totalTokens: 0,
  measuredTurns: 0,
  partialTurns: 0,
  unmeasuredTurns: 0,
  reportedCostUsd: null,
};

export const EMPTY_MERGED_USAGE_ATTRIBUTION: MergedUsageAttribution = {
  totals: EMPTY_USAGE_ATTRIBUTION_TOTALS,
  totalProjects: 0,
  totalThreads: 0,
  projects: [],
  threads: [],
};

export function usageAttributionInputFromUsageWindow(
  input: Pick<UsageSummaryInput, "sinceDay" | "untilDay" | "timeZone" | "sinceTime" | "untilTime">,
): UsageAttributionInput {
  return {
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    ...(input.sinceTime !== undefined ? { sinceTime: input.sinceTime } : {}),
    ...(input.untilTime !== undefined ? { untilTime: input.untilTime } : {}),
  };
}

function addAttributionTotals(
  target: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheCreationTokens: number;
    reasoningTokens: number;
    otherInputTokens: number;
    otherOutputTokens: number;
    totalTokens: number;
    measuredTurns: number;
    partialTurns: number;
    unmeasuredTurns: number;
    reportedCostUsd: number | null;
  },
  source: UsageAttributionTotals,
): void {
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.cacheCreationTokens += source.cacheCreationTokens;
  target.reasoningTokens += source.reasoningTokens;
  target.otherInputTokens += source.otherInputTokens;
  target.otherOutputTokens += source.otherOutputTokens;
  target.totalTokens += source.totalTokens;
  target.measuredTurns += source.measuredTurns;
  target.partialTurns += source.partialTurns;
  target.unmeasuredTurns += source.unmeasuredTurns;
  if (source.reportedCostUsd !== null) {
    target.reportedCostUsd = (target.reportedCostUsd ?? 0) + source.reportedCostUsd;
  }
}

function compareAttributionRows(
  a: {
    readonly totals: UsageAttributionTotals;
    readonly lastActivityAt: string | null;
    readonly name: string;
  },
  b: {
    readonly totals: UsageAttributionTotals;
    readonly lastActivityAt: string | null;
    readonly name: string;
  },
): number {
  if (b.totals.totalTokens !== a.totals.totalTokens) {
    return b.totals.totalTokens - a.totals.totalTokens;
  }
  const aTurns = a.totals.measuredTurns + a.totals.unmeasuredTurns;
  const bTurns = b.totals.measuredTurns + b.totals.unmeasuredTurns;
  if (bTurns !== aTurns) return bTurns - aTurns;
  if (b.lastActivityAt !== a.lastActivityAt) {
    return (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "");
  }
  return a.name.localeCompare(b.name);
}

export function mergeUsageAttribution(
  environments: readonly Pick<
    EnvironmentUsageAttributionStatus,
    "environmentId" | "label" | "summary"
  >[],
): MergedUsageAttribution {
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    otherInputTokens: 0,
    otherOutputTokens: 0,
    totalTokens: 0,
    measuredTurns: 0,
    partialTurns: 0,
    unmeasuredTurns: 0,
    reportedCostUsd: null as number | null,
  };
  let totalProjects = 0;
  let totalThreads = 0;
  const projects: MergedUsageAttributionProject[] = [];
  const threads: MergedUsageAttributionThread[] = [];

  for (const environment of environments) {
    const summary = environment.summary;
    if (summary === null) continue;
    addAttributionTotals(totals, summary.totals);
    totalProjects += summary.totalProjects;
    totalThreads += summary.totalThreads;

    for (const project of summary.projects) {
      projects.push({
        key: `${environment.environmentId}:${project.projectId}`,
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
        projectId: project.projectId,
        projectTitle: project.projectTitle,
        threadCount: project.threadCount,
        lastActivityAt: project.lastActivityAt,
        totals: project.totals,
      });
    }

    for (const thread of summary.threads) {
      threads.push({
        key: `${environment.environmentId}:${thread.threadId}`,
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
        threadId: thread.threadId,
        projectId: thread.projectId,
        projectTitle: thread.projectTitle,
        title: thread.threadTitle,
        provider: thread.provider,
        lastActivityAt: thread.lastActivityAt,
        totals: thread.totals,
      });
    }
  }

  projects.sort((a, b) =>
    compareAttributionRows(
      { totals: a.totals, lastActivityAt: a.lastActivityAt, name: a.projectTitle },
      { totals: b.totals, lastActivityAt: b.lastActivityAt, name: b.projectTitle },
    ),
  );
  threads.sort((a, b) =>
    compareAttributionRows(
      { totals: a.totals, lastActivityAt: a.lastActivityAt, name: a.title },
      { totals: b.totals, lastActivityAt: b.lastActivityAt, name: b.title },
    ),
  );

  return {
    totals: {
      ...totals,
      reportedCostUsd:
        totals.reportedCostUsd === null
          ? null
          : Math.round(totals.reportedCostUsd * 1_000_000) / 1_000_000,
    },
    totalProjects,
    totalThreads,
    projects,
    threads,
  };
}

export async function refreshUsageAttribution({
  registry,
  server,
  environmentIds,
  input,
}: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "usageAttribution">;
  readonly environmentIds: readonly EnvironmentId[];
  readonly input: UsageAttributionInput;
}): Promise<void> {
  await Promise.allSettled(
    environmentIds.map((environmentId) =>
      executeAtomQuery(registry, server.usageAttribution({ environmentId, input })),
    ),
  );
}
