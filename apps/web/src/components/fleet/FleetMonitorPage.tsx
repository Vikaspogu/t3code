import { useNavigate } from "@tanstack/react-router";
import {
  buildFleetSnapshot,
  filterFleetEntries,
  fleetFilterLabel,
  fleetStatusLabel,
  type FleetFilter,
} from "@t3tools/client-runtime/state/fleet-monitor";
import type { ThreadAttentionClassification } from "@t3tools/client-runtime/state/thread-status";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ActivityIcon, GitBranchIcon } from "lucide-react";
import { useState } from "react";

import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useDebouncedValue } from "~/state/queries";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const FLEET_FILTERS: ReadonlyArray<FleetFilter> = [
  "all",
  "attention",
  "done",
  "active",
  "degraded",
  "idle",
];

const ALL_ENVIRONMENTS_VALUE = "__all__";

function statusBadgeVariant(
  classification: ThreadAttentionClassification,
): "error" | "warning" | "success" | "info" | "secondary" | "outline" {
  if (classification.status === "failed") return "error";
  if (classification.bucket === "attention") return "warning";
  if (classification.bucket === "done") return "success";
  if (classification.bucket === "active") return "info";
  if (classification.bucket === "degraded") return "secondary";
  return "outline";
}

export function FleetMonitorPage() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();

  const threads = useVisibleThreadShells();
  const projects = useProjects();
  const { environments } = useEnvironments();

  const [filter, setFilter] = useState<FleetFilter>("all");
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [query, setQuery] = useState("");
  const [includeSettledIdle, setIncludeSettledIdle] = useState(false);

  const debouncedQuery = useDebouncedValue(query, 120);

  const environmentLabels = new Map<EnvironmentId, string>();
  for (const env of environments) {
    environmentLabels.set(env.environmentId, env.label);
  }

  if (selectedEnvironmentId !== null && !environmentLabels.has(selectedEnvironmentId)) {
    setSelectedEnvironmentId(null);
  }
  const effectiveEnvironmentId =
    selectedEnvironmentId !== null && environmentLabels.has(selectedEnvironmentId)
      ? selectedEnvironmentId
      : null;

  const snapshot = buildFleetSnapshot({
    threads,
    projects,
    environmentLabels,
    includeSettledIdle,
  });

  const visibleEntries = filterFleetEntries(snapshot.entries, {
    filter,
    query: debouncedQuery,
    environmentId: effectiveEnvironmentId,
  });

  const countForFilter = (target: FleetFilter): number => {
    if (target === "all") return snapshot.summary.total;
    return snapshot.summary.counts[target];
  };

  const selectedEnvLabel =
    effectiveEnvironmentId === null
      ? gt`All environments`
      : (environmentLabels.get(effectiveEnvironmentId) ?? String(effectiveEnvironmentId));

  return (
    <AppRouteModal label={gt`Fleet`}>
      <header className="flex min-h-14 items-center gap-3 border-b px-4 sm:px-6">
        <ActivityIcon className="size-4 text-muted-foreground" />
        <div className="min-w-0">
          <h1 className="text-sm font-semibold">
            <T>Fleet</T>
          </h1>
          <p className="truncate text-xs text-muted-foreground">
            {gt`${snapshot.summary.total} threads across ${snapshot.projectCount} projects`}
          </p>
        </div>
        <div className="ms-auto flex items-center gap-2">
          {environments.length > 1 ? (
            <Select
              value={effectiveEnvironmentId ?? ALL_ENVIRONMENTS_VALUE}
              onValueChange={(value) => {
                if (!value || value === ALL_ENVIRONMENTS_VALUE) {
                  setSelectedEnvironmentId(null);
                } else {
                  setSelectedEnvironmentId(value as EnvironmentId);
                }
              }}
            >
              <SelectTrigger variant="ghost" size="sm" aria-label={gt`Environment`}>
                <SelectValue>{selectedEnvLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                <SelectItem value={ALL_ENVIRONMENTS_VALUE}>{gt`All environments`}</SelectItem>
                {environments.map((env) => (
                  <SelectItem key={env.environmentId} value={env.environmentId}>
                    {env.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <Button
            type="button"
            variant={includeSettledIdle ? "secondary" : "ghost"}
            size="sm"
            onClick={() => setIncludeSettledIdle((previous) => !previous)}
          >
            {includeSettledIdle ? gt`Hiding settled: off` : gt`Show settled`}
          </Button>
          <AppRouteModalClose />
        </div>
      </header>

      <div className="flex flex-col gap-3 border-b px-4 py-3 sm:px-6">
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="tablist"
          aria-label={gt`Fleet status filter`}
        >
          {FLEET_FILTERS.map((bucket) => {
            const count = countForFilter(bucket);
            const active = filter === bucket;
            return (
              <Button
                key={bucket}
                type="button"
                role="tab"
                aria-selected={active}
                variant={active ? "secondary" : "ghost"}
                size="sm"
                onClick={() => setFilter(bucket)}
              >
                <span>{m(fleetFilterLabel(bucket))}</span>
                <Badge variant={active ? "default" : "outline"} size="sm">
                  {count}
                </Badge>
              </Button>
            );
          })}
        </div>

        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={gt`Filter by thread, project, environment, branch, or status`}
          aria-label={gt`Search fleet`}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 sm:px-6">
        {visibleEntries.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                <T>No matching threads</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Adjust your status filter, environment, or search query to see other threads.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border bg-card">
            {visibleEntries.map((entry) => {
              const relativeTime = formatCompactRelativeTime(entry.activityAt, m);
              return (
                <button
                  key={`${entry.thread.environmentId}:${entry.thread.id}`}
                  type="button"
                  onClick={() => {
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: {
                        environmentId: entry.thread.environmentId,
                        threadId: entry.thread.id,
                      },
                    });
                  }}
                  className="flex w-full items-center gap-3 px-3.5 py-2.5 text-start transition-colors hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none"
                >
                  <Badge variant={statusBadgeVariant(entry.classification)} size="sm">
                    {m(fleetStatusLabel(entry.classification))}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">
                      {entry.thread.title}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                      <span className="truncate">{entry.projectTitle}</span>
                      {environments.length > 1 ? (
                        <span className="truncate">{entry.environmentLabel}</span>
                      ) : null}
                      {entry.thread.branch ? (
                        <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono">
                          <GitBranchIcon className="size-3 shrink-0" />
                          <span className="truncate">{entry.thread.branch}</span>
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {relativeTime ? (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {relativeTime}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </AppRouteModal>
  );
}
