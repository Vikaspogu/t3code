import { StackActions, useNavigation } from "@react-navigation/native";
import { formatCount, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
import type { UsageAttributionView } from "../../state/usage";
import { SettingsSection } from "../settings/components/SettingsSection";

type AttributionTab = "projects" | "threads";

export function UsageAttributionSection({
  attribution,
  showEnvironment,
}: {
  readonly attribution: UsageAttributionView;
  readonly showEnvironment: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const navigation = useNavigation();
  const [tab, setTab] = useState<AttributionTab>("projects");
  const { merged, isPending, error } = attribution;
  const hasPartialOrUnmeasured =
    merged.totals.partialTurns > 0 || merged.totals.unmeasuredTurns > 0;

  return (
    <SettingsSection title={gt`By project & thread`}>
      <View className="flex-row gap-2 px-4 pt-3 pb-2">
        {(
          [
            { value: "projects", label: gt`Projects` },
            { value: "threads", label: gt`Threads` },
          ] as const
        ).map((option) => {
          const selected = tab === option.value;
          return (
            <Pressable
              key={option.value}
              onPress={() => setTab(option.value)}
              className={
                selected
                  ? "rounded-full bg-primary px-3 py-1.5"
                  : "rounded-full bg-muted px-3 py-1.5"
              }
            >
              <AppText
                className={
                  selected
                    ? "text-xs font-medium text-primary-foreground"
                    : "text-xs font-medium text-foreground"
                }
              >
                {option.label}
              </AppText>
            </Pressable>
          );
        })}
      </View>

      {isPending ? (
        <View className="px-4 py-4">
          <AppText className="text-sm text-muted-foreground">{gt`Loading attribution…`}</AppText>
        </View>
      ) : tab === "projects" ? (
        merged.projects.length === 0 ? (
          <View className="px-4 py-4">
            <AppText className="text-sm text-muted-foreground">
              {error !== null
                ? gt`Could not load usage attribution.`
                : gt`No T3 Code turn activity in this window.`}
            </AppText>
          </View>
        ) : (
          merged.projects.slice(0, 10).map((project) => {
            const totalTurns = project.totals.measuredTurns + project.totals.unmeasuredTurns;
            const meta = [
              ...(showEnvironment ? [project.environmentLabel] : []),
              gt`${{ count: formatCount(project.threadCount, locale) }} threads`,
              gt`${{ count: formatCount(totalTurns, locale) }} turns`,
            ];
            if (project.totals.reportedCostUsd !== null) {
              meta.push(formatUsd(project.totals.reportedCostUsd, locale));
            }
            return (
              <View
                key={project.key}
                className="flex-row items-center justify-between gap-3 border-t border-border/50 px-4 py-3"
              >
                <View className="min-w-0 flex-1">
                  <AppText className="text-sm font-medium text-foreground" numberOfLines={1}>
                    {project.projectTitle}
                  </AppText>
                  <AppText className="text-xs text-muted-foreground" numberOfLines={1}>
                    {meta.join(" · ")}
                  </AppText>
                </View>
                <AppText className="text-sm font-medium text-foreground tabular-nums">
                  {formatTokens(project.totals.totalTokens, locale)}
                </AppText>
              </View>
            );
          })
        )
      ) : merged.threads.length === 0 ? (
        <View className="px-4 py-4">
          <AppText className="text-sm text-muted-foreground">
            {error !== null
              ? gt`Could not load usage attribution.`
              : gt`No T3 Code turn activity in this window.`}
          </AppText>
        </View>
      ) : (
        merged.threads.slice(0, 15).map((thread) => {
          const totalTurns = thread.totals.measuredTurns + thread.totals.unmeasuredTurns;
          const meta = [
            thread.projectTitle,
            ...(showEnvironment ? [thread.environmentLabel] : []),
            ...(thread.provider ? [thread.provider] : []),
            gt`${{ count: formatCount(totalTurns, locale) }} turns`,
          ];
          if (thread.totals.reportedCostUsd !== null) {
            meta.push(formatUsd(thread.totals.reportedCostUsd, locale));
          }
          return (
            <ListRow
              key={thread.key}
              label={thread.title}
              description={meta.join(" · ")}
              detail={formatTokens(thread.totals.totalTokens, locale)}
              onPress={() => {
                navigation.dispatch(
                  StackActions.push("Thread", {
                    environmentId: thread.environmentId,
                    threadId: thread.threadId,
                  }),
                );
              }}
            />
          );
        })
      )}

      <View className="px-4 py-3">
        <AppText className="text-xs text-muted-foreground">
          {hasPartialOrUnmeasured
            ? gt`Turn-level tokens recorded by T3 Code in this window (${{ measured: formatCount(merged.totals.measuredTurns, locale) }} measured, ${{ unmeasured: formatCount(merged.totals.unmeasuredTurns, locale) }} unmeasured). Reported cost covers threads created in this window where the provider emitted a cost.`
            : gt`Turn-level tokens recorded by T3 Code in this window. Reported cost covers threads created in this window where the provider emitted a cost.`}
        </AppText>
      </View>
    </SettingsSection>
  );
}
