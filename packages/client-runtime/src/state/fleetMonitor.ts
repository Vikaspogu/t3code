import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import {
  classifyThreadAttention,
  type ThreadAttentionBucket,
  type ThreadAttentionClassification,
  type ThreadListStatus,
  type WorkspaceAttentionSummary,
} from "./threadStatus.ts";

export type FleetFilter = "all" | ThreadAttentionBucket;

export interface FleetThreadEntry {
  readonly thread: EnvironmentThreadShell;
  readonly classification: ThreadAttentionClassification;
  readonly projectTitle: string;
  readonly environmentLabel: string;
  readonly activityAt: string;
}

export interface FleetSnapshot {
  readonly summary: WorkspaceAttentionSummary;
  readonly entries: ReadonlyArray<FleetThreadEntry>;
  readonly environmentCount: number;
  readonly projectCount: number;
}

export interface BuildFleetSnapshotInput {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<Pick<EnvironmentProject, "environmentId" | "id" | "title">>;
  readonly environmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly includeArchived?: boolean | undefined;
  readonly includeSettledIdle?: boolean | undefined;
}

export interface FilterFleetEntriesOptions {
  readonly filter: FleetFilter;
  readonly query?: string | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
}

const FLEET_STATUS_LABELS: Record<ThreadListStatus, string> = {
  failed: msg("Failed"),
  approval: msg("Approval needed"),
  input: msg("Input needed"),
  action: msg("Action needed"),
  request: msg("Guest request"),
  limited: msg("Rate limited"),
  offline: msg("Offline"),
  reconnecting: msg("Reconnecting"),
  connecting: msg("Connecting"),
  working: msg("Working"),
  preparing: msg("Preparing"),
  waiting: msg("Waiting"),
  ready: msg("Idle"),
};

const FLEET_FILTER_LABELS: Record<FleetFilter, string> = {
  all: msg("All"),
  attention: msg("Attention"),
  done: msg("Done"),
  active: msg("Active"),
  degraded: msg("Degraded"),
  idle: msg("Idle"),
};

export function fleetStatusLabel(classification: ThreadAttentionClassification): string {
  if (classification.bucket === "done") {
    return msg("Done");
  }
  return FLEET_STATUS_LABELS[classification.status];
}

export function fleetFilterLabel(filter: FleetFilter): string {
  return FLEET_FILTER_LABELS[filter];
}

function projectKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return `${environmentId}:${projectId}`;
}

function resolveFleetThreadActivityAt(thread: EnvironmentThreadShell): string {
  return (
    thread.latestRun?.completedAt ??
    thread.latestRun?.startedAt ??
    thread.updatedAt ??
    thread.createdAt
  );
}

function parseTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function buildFleetSnapshot(input: BuildFleetSnapshotInput): FleetSnapshot {
  const projectTitles = new Map<string, string>();
  for (const project of input.projects) {
    projectTitles.set(projectKey(project.environmentId, project.id), project.title);
  }

  const counts: Record<ThreadAttentionBucket, number> = {
    attention: 0,
    done: 0,
    active: 0,
    degraded: 0,
    idle: 0,
  };
  let top: ThreadAttentionClassification | null = null;
  const sortable: Array<{ readonly entry: FleetThreadEntry; readonly activityMs: number }> = [];
  const environments = new Set<EnvironmentId>();
  const projects = new Set<string>();

  for (const thread of input.threads) {
    if (thread.deletedAt !== null) continue;
    if (!input.includeArchived && thread.archivedAt !== null) continue;

    const classification = classifyThreadAttention(thread);
    const isSettled = thread.settledAt !== null && thread.settledOverride !== "active";
    if (!input.includeSettledIdle && isSettled && classification.bucket === "idle") {
      continue;
    }

    counts[classification.bucket] += 1;
    if (top === null || classification.priority < top.priority) {
      top = classification;
    }

    environments.add(thread.environmentId);
    const key = projectKey(thread.environmentId, thread.projectId);
    projects.add(key);

    const activityAt = resolveFleetThreadActivityAt(thread);
    sortable.push({
      activityMs: parseTimestampMs(activityAt),
      entry: {
        thread,
        classification,
        projectTitle: projectTitles.get(key) ?? String(thread.projectId),
        environmentLabel:
          input.environmentLabels?.get(thread.environmentId) ?? String(thread.environmentId),
        activityAt,
      },
    });
  }

  sortable.sort((left, right) => {
    if (left.entry.classification.priority !== right.entry.classification.priority) {
      return left.entry.classification.priority - right.entry.classification.priority;
    }
    if (right.activityMs !== left.activityMs) {
      return right.activityMs - left.activityMs;
    }
    return left.entry.thread.title.localeCompare(right.entry.thread.title);
  });

  const entries = sortable.map((item) => item.entry);

  return {
    summary: {
      total: entries.length,
      counts,
      top,
    },
    entries,
    environmentCount: environments.size,
    projectCount: projects.size,
  };
}

export function filterFleetEntries(
  entries: ReadonlyArray<FleetThreadEntry>,
  options: FilterFleetEntriesOptions,
): ReadonlyArray<FleetThreadEntry> {
  const tokens = (options.query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  return entries.filter((entry) => {
    if (options.filter !== "all" && entry.classification.bucket !== options.filter) {
      return false;
    }
    if (
      options.environmentId !== undefined &&
      options.environmentId !== null &&
      entry.thread.environmentId !== options.environmentId
    ) {
      return false;
    }
    if (tokens.length === 0) {
      return true;
    }
    const haystack = [
      entry.thread.title,
      entry.projectTitle,
      entry.environmentLabel,
      entry.thread.branch ?? "",
      entry.classification.status,
      entry.classification.bucket,
    ]
      .join(" ")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}
