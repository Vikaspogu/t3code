import { useAtomValue } from "@effect/atom-react";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import {
  buildFleetSnapshot,
  filterFleetEntries,
  fleetFilterLabel,
  fleetStatusLabel,
  type FleetFilter,
} from "@t3tools/client-runtime/state/fleet-monitor";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useMemo, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useDebouncedValue } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { FieldRow, Note, SettingsPage } from "../settings/controls.tsx";

type PrimaryFleetFilter = "all" | "attention" | "done" | "active";

const PRIMARY_FILTERS: ReadonlyArray<PrimaryFleetFilter> = ["all", "attention", "done", "active"];

export function FleetScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();

  const threads = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);

  const [filter, setFilter] = useState<FleetFilter>("all");
  const [query, setQuery] = useState("");
  const [includeSettledIdle, setIncludeSettledIdle] = useState(false);

  const debouncedQuery = useDebouncedValue(query, 120);

  const environmentLabels = useMemo(() => {
    const map = new Map<EnvironmentId, string>();
    for (const [environmentId, presentation] of presentations.entries()) {
      map.set(environmentId, presentation.entry.target.label);
    }
    return map;
  }, [presentations]);

  const snapshot = useMemo(
    () =>
      buildFleetSnapshot({
        threads,
        projects,
        environmentLabels,
        includeSettledIdle,
      }),
    [threads, projects, environmentLabels, includeSettledIdle],
  );

  const visibleEntries = useMemo(
    () =>
      filterFleetEntries(snapshot.entries, {
        filter,
        query: debouncedQuery,
      }),
    [snapshot.entries, filter, debouncedQuery],
  );

  const countForFilter = (target: FleetFilter): number => {
    if (target === "all") return snapshot.summary.total;
    return snapshot.summary.counts[target];
  };

  return (
    <SettingsPage>
      <NavigationBar title={{ text: m(msg("Fleet")) }} />

      <GroupedSection>
        <FieldRow label={m(msg("Search fleet"))} defaultValue={query} onChange={setQuery} />
        <SegmentedControl<PrimaryFleetFilter>
          selected={filter === "degraded" || filter === "idle" ? undefined : filter}
          onSelect={(next) => setFilter(next)}
          options={PRIMARY_FILTERS.map((bucket) => ({
            value: bucket,
            label: `${m(fleetFilterLabel(bucket))} (${countForFilter(bucket)})`,
          }))}
        />
        {snapshot.summary.counts.degraded > 0 || filter === "degraded" ? (
          <GroupedRow
            title={m(msg("Degraded"))}
            detail={
              filter === "degraded"
                ? `${m(msg("Active"))} (${snapshot.summary.counts.degraded})`
                : `${snapshot.summary.counts.degraded}`
            }
            onPress={() => setFilter((current) => (current === "degraded" ? "all" : "degraded"))}
          />
        ) : null}
        <GroupedRow
          title={includeSettledIdle ? m(msg("Hide settled")) : m(msg("Show settled"))}
          detail={includeSettledIdle ? m(msg("Shown")) : m(msg("Hidden"))}
          onPress={() => setIncludeSettledIdle((previous) => !previous)}
        />
      </GroupedSection>

      <GroupedSection
        title={m(
          msg`${{ count: snapshot.summary.total }} threads across ${{ projects: snapshot.projectCount }} projects`,
        )}
      >
        {visibleEntries.length === 0 ? (
          <Note>{m(msg("No matching threads"))}</Note>
        ) : (
          visibleEntries.map((entry) => {
            const relativeTime = formatCompactRelativeTime(entry.activityAt, m);
            const metaParts = [
              entry.projectTitle,
              ...(presentations.size > 1 ? [entry.environmentLabel] : []),
              ...(entry.thread.branch ? [entry.thread.branch] : []),
              ...(relativeTime ? [relativeTime] : []),
            ];
            const statusText = m(fleetStatusLabel(entry.classification)) ?? "";
            return (
              <GroupedRow
                key={`${entry.thread.environmentId}:${entry.thread.id}`}
                title={entry.thread.title}
                subtitle={metaParts.join(" / ")}
                detail={statusText}
                onPress={() => {
                  navigation.push("Thread", {
                    environmentId: entry.thread.environmentId,
                    threadId: entry.thread.id,
                    title: entry.thread.title,
                    subtitle: entry.projectTitle,
                  });
                }}
              />
            );
          })
        )}
      </GroupedSection>
    </SettingsPage>
  );
}
