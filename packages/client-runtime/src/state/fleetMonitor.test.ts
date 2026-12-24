import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFleetSnapshot,
  filterFleetEntries,
  fleetFilterLabel,
  fleetStatusLabel,
} from "./fleetMonitor.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { scopeThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJ_A = ProjectId.make("proj-a");
const PROJ_B = ProjectId.make("proj-b");

function makeThread(
  overrides: Omit<Partial<EnvironmentThreadShell>, "id" | "environmentId" | "projectId"> & {
    readonly id: string;
    readonly title?: string;
    readonly environmentId?: EnvironmentId;
    readonly projectId?: ProjectId;
  },
): EnvironmentThreadShell {
  const base = scopeThreadShell(overrides.environmentId ?? ENV_LOCAL, {
    ...v2ThreadShell,
    id: ThreadId.make(overrides.id),
    projectId: overrides.projectId ?? PROJ_A,
    title: overrides.title ?? overrides.id,
  });
  return {
    ...base,
    ...overrides,
    id: ThreadId.make(overrides.id),
    environmentId: overrides.environmentId ?? ENV_LOCAL,
    projectId: overrides.projectId ?? PROJ_A,
    title: overrides.title ?? overrides.id,
  };
}

describe("fleetMonitor", () => {
  it("sorts threads by attention priority then recency and computes rollup summary", () => {
    const failedThread = makeThread({
      id: "t-failed",
      title: "Fix flaky CI",
      runtime: {
        status: "failed",
        lastErrorClass: null,
        updatedAt: "2026-04-18T10:00:00.000Z",
      } as EnvironmentThreadShell["runtime"],
      latestRun: {
        id: "run-failed" as never,
        status: "failed",
        startedAt: "2026-04-18T09:50:00.000Z",
        completedAt: "2026-04-18T10:00:00.000Z",
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-04-18T09:00:00.000Z",
    });

    const approvalThread = makeThread({
      id: "t-approval",
      title: "Run migration",
      hasPendingApprovals: true,
      updatedAt: "2026-04-18T12:00:00.000Z",
    });

    const doneThread = makeThread({
      id: "t-done",
      title: "Refactor parser",
      environmentId: ENV_REMOTE,
      projectId: PROJ_B,
      latestRun: {
        id: "run-done" as never,
        status: "completed",
        startedAt: "2026-04-18T10:50:00.000Z",
        completedAt: "2026-04-18T11:00:00.000Z",
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-04-18T10:00:00.000Z",
    });

    const workingOlder = makeThread({
      id: "t-working-old",
      title: "Old build",
      runtime: {
        status: "running",
        updatedAt: "2026-04-18T08:00:00.000Z",
      } as EnvironmentThreadShell["runtime"],
      updatedAt: "2026-04-18T08:00:00.000Z",
    });

    const workingNewer = makeThread({
      id: "t-working-new",
      title: "New build",
      runtime: {
        status: "running",
        updatedAt: "2026-04-18T11:30:00.000Z",
      } as EnvironmentThreadShell["runtime"],
      updatedAt: "2026-04-18T11:30:00.000Z",
    });

    const archivedThread = makeThread({
      id: "t-archived",
      archivedAt: "2026-04-18T07:00:00.000Z",
      hasPendingApprovals: true,
    });

    const settledIdle = makeThread({
      id: "t-settled-idle",
      settledAt: "2026-04-18T06:00:00.000Z",
    });

    const settledWithAttention = makeThread({
      id: "t-settled-approval",
      settledAt: "2026-04-18T06:00:00.000Z",
      hasPendingApprovals: true,
      updatedAt: "2026-04-18T11:45:00.000Z",
    });

    const snapshot = buildFleetSnapshot({
      threads: [
        workingOlder,
        doneThread,
        approvalThread,
        failedThread,
        workingNewer,
        archivedThread,
        settledIdle,
        settledWithAttention,
      ],
      projects: [
        { environmentId: ENV_LOCAL, id: PROJ_A, title: "Core API" },
        { environmentId: ENV_REMOTE, id: PROJ_B, title: "Mobile App" },
      ],
      environmentLabels: new Map([
        [ENV_LOCAL, "MacBook Pro"],
        [ENV_REMOTE, "Linux VM"],
      ]),
    });

    expect(snapshot.entries.map((entry) => entry.thread.id)).toEqual([
      "t-failed",
      "t-approval",
      "t-settled-approval",
      "t-done",
      "t-working-new",
      "t-working-old",
    ]);
    expect(snapshot.summary.total).toBe(6);
    expect(snapshot.summary.counts).toEqual({
      attention: 3,
      done: 1,
      active: 2,
      degraded: 0,
      idle: 0,
    });
    expect(snapshot.environmentCount).toBe(2);
    expect(snapshot.projectCount).toBe(2);
    expect(snapshot.entries[3]?.projectTitle).toBe("Mobile App");
    expect(snapshot.entries[3]?.environmentLabel).toBe("Linux VM");
    expect(fleetStatusLabel(snapshot.entries[3]!.classification)).toBe("Done");
    expect(fleetStatusLabel(snapshot.entries[0]!.classification)).toBe("Failed");
    expect(fleetFilterLabel("attention")).toBe("Attention");
  });

  it("filters entries by bucket, environment, and multi-token search query", () => {
    const t1 = makeThread({
      id: "t-1",
      title: "Deploy ingress controller",
      branch: "feat/ingress",
      hasPendingApprovals: true,
      environmentId: ENV_LOCAL,
      projectId: PROJ_A,
    });
    const t2 = makeThread({
      id: "t-2",
      title: "Audit ingress TLS",
      branch: "main",
      runtime: {
        status: "running",
        updatedAt: "2026-04-18T11:00:00.000Z",
      } as EnvironmentThreadShell["runtime"],
      environmentId: ENV_REMOTE,
      projectId: PROJ_B,
    });

    const snapshot = buildFleetSnapshot({
      threads: [t1, t2],
      projects: [
        { environmentId: ENV_LOCAL, id: PROJ_A, title: "Cluster" },
        { environmentId: ENV_REMOTE, id: PROJ_B, title: "Edge" },
      ],
      environmentLabels: new Map([
        [ENV_LOCAL, "Workstation"],
        [ENV_REMOTE, "Prod VM"],
      ]),
    });

    expect(
      filterFleetEntries(snapshot.entries, { filter: "attention" }).map((e) => e.thread.id),
    ).toEqual(["t-1"]);
    expect(
      filterFleetEntries(snapshot.entries, { filter: "all", environmentId: ENV_REMOTE }).map(
        (e) => e.thread.id,
      ),
    ).toEqual(["t-2"]);
    expect(
      filterFleetEntries(snapshot.entries, { filter: "all", query: "ingress prod" }).map(
        (e) => e.thread.id,
      ),
    ).toEqual(["t-2"]);
  });
});
