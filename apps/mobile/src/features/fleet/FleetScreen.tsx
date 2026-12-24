import { StackActions, useNavigation } from "@react-navigation/native";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import {
  buildFleetSnapshot,
  filterFleetEntries,
  fleetFilterLabel,
  fleetStatusLabel,
  type FleetFilter,
} from "@t3tools/client-runtime/state/fleet-monitor";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText, AppTextInput } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useDebouncedValue } from "../../state/queries";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";

const FLEET_FILTERS: ReadonlyArray<FleetFilter> = [
  "all",
  "attention",
  "done",
  "active",
  "degraded",
  "idle",
];

export function FleetScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();

  const threads = useVisibleThreadShells();
  const projects = useProjects();
  const { environments } = useEnvironments();

  const [filter, setFilter] = useState<FleetFilter>("all");
  const [query, setQuery] = useState("");
  const [includeSettledIdle, setIncludeSettledIdle] = useState(false);

  const debouncedQuery = useDebouncedValue(query, 120);

  const environmentLabels = useMemo(() => {
    const map = new Map<EnvironmentId, string>();
    for (const env of environments) {
      map.set(env.environmentId, env.label);
    }
    return map;
  }, [environments]);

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
    <SettingsScreen title={gt`Fleet`}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <View className="gap-3">
          <AppText className="text-xs text-muted-foreground">
            {gt`${snapshot.summary.total} threads across ${snapshot.projectCount} projects`}
          </AppText>

          <AppTextInput
            value={query}
            onChangeText={setQuery}
            placeholder={gt`Search threads, projects, or branches`}
            accessibilityLabel={gt`Search fleet`}
            className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground"
          />

          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View className="flex-row gap-2">
              {FLEET_FILTERS.map((bucket) => {
                const active = filter === bucket;
                const count = countForFilter(bucket);
                return (
                  <Pressable
                    key={bucket}
                    onPress={() => setFilter(bucket)}
                    className={
                      active
                        ? "rounded-full bg-primary px-3 py-1.5"
                        : "rounded-full border border-border bg-card px-3 py-1.5"
                    }
                  >
                    <AppText
                      className={
                        active
                          ? "text-xs font-medium text-primary-foreground"
                          : "text-xs font-medium text-foreground"
                      }
                    >
                      {`${m(fleetFilterLabel(bucket))} (${count})`}
                    </AppText>
                  </Pressable>
                );
              })}
              <Pressable
                onPress={() => setIncludeSettledIdle((previous) => !previous)}
                className={
                  includeSettledIdle
                    ? "rounded-full bg-secondary px-3 py-1.5"
                    : "rounded-full border border-border bg-card px-3 py-1.5"
                }
              >
                <AppText className="text-xs font-medium text-foreground">
                  {includeSettledIdle ? gt`Settled shown` : gt`Show settled`}
                </AppText>
              </Pressable>
            </View>
          </ScrollView>
        </View>

        <SettingsSection title={gt`Threads`}>
          {visibleEntries.length === 0 ? (
            <View className="px-4 py-6">
              <AppText className="text-sm text-muted-foreground">{gt`No matching threads`}</AppText>
            </View>
          ) : (
            visibleEntries.map((entry) => {
              const relativeTime = formatCompactRelativeTime(entry.activityAt, m);
              const metaParts = [
                entry.projectTitle,
                ...(environments.length > 1 ? [entry.environmentLabel] : []),
                ...(entry.thread.branch ? [entry.thread.branch] : []),
                ...(relativeTime ? [relativeTime] : []),
              ];
              return (
                <ListRow
                  key={`${entry.thread.environmentId}:${entry.thread.id}`}
                  label={entry.thread.title}
                  description={metaParts.join(" / ")}
                  detail={m(fleetStatusLabel(entry.classification))}
                  onPress={() => {
                    navigation.dispatch(
                      StackActions.push("Thread", {
                        environmentId: entry.thread.environmentId,
                        threadId: entry.thread.id,
                      }),
                    );
                  }}
                />
              );
            })
          )}
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
