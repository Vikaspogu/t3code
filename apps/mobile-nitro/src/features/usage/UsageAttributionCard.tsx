import type { MergedUsageAttribution } from "@t3tools/client-runtime/state/usage-attribution";
import { formatCount, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";

export type AttributionTab = "projects" | "threads";

export function UsageAttributionCard(props: {
  readonly merged: MergedUsageAttribution;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly showEnvironment: boolean;
  readonly tab: AttributionTab;
  readonly onSelectTab: (tab: AttributionTab) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const hasPartialOrUnmeasured =
    props.merged.totals.partialTurns > 0 || props.merged.totals.unmeasuredTurns > 0;

  return (
    <View layout={{ gap: 10, padding: 16 }}>
      <SegmentedControl<AttributionTab>
        selected={props.tab}
        onSelect={props.onSelectTab}
        options={[
          { value: "projects", label: m(msg("Projects")) },
          { value: "threads", label: m(msg("Threads")) },
        ]}
      />

      {props.isPending ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("Loading attribution…"))}
        </Text>
      ) : props.tab === "projects" ? (
        props.merged.projects.length === 0 ? (
          <Text fontSize={14} color={theme.secondary}>
            {props.error !== null
              ? m(msg("Could not load usage attribution."))
              : m(msg("No T3 Code turn activity in this window."))}
          </Text>
        ) : (
          props.merged.projects.slice(0, 10).map((project) => {
            const totalTurns = project.totals.measuredTurns + project.totals.unmeasuredTurns;
            const subtitleParts = [
              ...(props.showEnvironment ? [project.environmentLabel] : []),
              `${formatCount(project.threadCount, locale)} ${m(msg("threads"))}`,
              `${formatCount(totalTurns, locale)} ${m(msg("turns"))}`,
            ];
            if (project.totals.reportedCostUsd !== null) {
              subtitleParts.push(formatUsd(project.totals.reportedCostUsd, locale));
            }
            return (
              <GroupedRow
                key={project.key}
                title={project.projectTitle}
                subtitle={subtitleParts.join(" · ")}
                detail={formatTokens(project.totals.totalTokens, locale)}
              />
            );
          })
        )
      ) : props.merged.threads.length === 0 ? (
        <Text fontSize={14} color={theme.secondary}>
          {props.error !== null
            ? m(msg("Could not load usage attribution."))
            : m(msg("No T3 Code turn activity in this window."))}
        </Text>
      ) : (
        props.merged.threads.slice(0, 15).map((thread) => {
          const totalTurns = thread.totals.measuredTurns + thread.totals.unmeasuredTurns;
          const subtitleParts = [
            thread.projectTitle,
            ...(props.showEnvironment ? [thread.environmentLabel] : []),
            ...(thread.provider ? [thread.provider] : []),
            `${formatCount(totalTurns, locale)} ${m(msg("turns"))}`,
          ];
          if (thread.totals.reportedCostUsd !== null) {
            subtitleParts.push(formatUsd(thread.totals.reportedCostUsd, locale));
          }
          return (
            <GroupedRow
              key={thread.key}
              title={thread.title}
              subtitle={subtitleParts.join(" · ")}
              detail={formatTokens(thread.totals.totalTokens, locale)}
              onPress={() => {
                navigation.push("Thread", {
                  environmentId: thread.environmentId,
                  threadId: thread.threadId,
                  title: thread.title,
                  subtitle: thread.projectTitle,
                });
              }}
            />
          );
        })
      )}

      <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
        {hasPartialOrUnmeasured
          ? m(
              msg(
                "Turn-level tokens recorded by T3 Code in this window (some turns are unmeasured). Reported cost covers threads created in this window where the provider emitted a cost.",
              ),
            )
          : m(
              msg(
                "Turn-level tokens recorded by T3 Code in this window. Reported cost covers threads created in this window where the provider emitted a cost.",
              ),
            )}
      </Text>
    </View>
  );
}
