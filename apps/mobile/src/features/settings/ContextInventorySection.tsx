import {
  buildContextInventorySummary,
  formatContextBytes,
} from "@t3tools/client-runtime/state/context-inventory";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "./components/SettingsSection";

export function ContextInventorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly title: string;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.toolsList({
      environmentId: props.environmentId,
      input: props.projectId === undefined ? {} : { projectId: props.projectId },
    }),
  );

  const scopeLabel = props.projectId === undefined ? gt`Environment scope` : gt`Project scope`;

  return (
    <SettingsSection
      title={props.title}
      footer={gt`Static estimate of enabled MCP tool schemas and skill metadata (~4 bytes/token). Actual token usage varies by model.`}
    >
      {query.isPending && query.data === null ? (
        <View className="flex-row items-center gap-2 px-4 py-3">
          <AppActivityIndicator size="small" />
          <Text className="text-sm text-foreground-muted">{gt`Loading context inventory…`}</Text>
        </View>
      ) : query.data === null ? (
        <View className="px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            {gt`Context inventory is currently unavailable.`}
          </Text>
        </View>
      ) : (
        <ContextInventoryRows
          scopeLabel={scopeLabel}
          summary={buildContextInventorySummary(query.data)}
        />
      )}
    </SettingsSection>
  );
}

function ContextInventoryRows(props: {
  readonly scopeLabel: string;
  readonly summary: ReturnType<typeof buildContextInventorySummary>;
}) {
  const gt = useGT();
  const { summary } = props;

  return (
    <View className="gap-2.5 px-4 py-3">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="text-sm font-semibold text-foreground">
          {gt`Est. ~${summary.estimatedTokens.toLocaleString()} tok (${formatContextBytes(summary.totalEstimatedBytes)})`}
        </Text>
        <Text className="text-xs text-foreground-muted">{props.scopeLabel}</Text>
      </View>

      <Text className="text-xs text-foreground-muted">
        {gt`${summary.enabledMcpCount}/${summary.totalMcpCount} MCP · ${summary.cachedMcpToolCount} cached tools · ${summary.enabledSkillCount}/${summary.totalSkillCount} skills`}
      </Text>

      {summary.hasUncachedEnabledMcp || summary.hasUnmeasuredEnabledSkills ? (
        <Text className="text-xs text-foreground-muted">
          {gt`Some enabled tools or skills are not yet cached or measured and are excluded from the byte estimate.`}
        </Text>
      ) : null}

      {summary.mcpServers.slice(0, 8).map((entry) => (
        <View
          key={entry.server.name}
          className="flex-row items-center justify-between gap-2 border-t border-border/50 pt-2"
        >
          <Text className="flex-1 text-xs font-medium text-foreground" numberOfLines={1}>
            {entry.server.name}
            {!entry.server.enabled ? ` (${gt`off`})` : ""}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {entry.estimatedTokens !== null
              ? gt`${entry.cachedToolCount ?? 0} tools · ~${entry.estimatedTokens.toLocaleString()} tok`
              : gt`Not cached`}
          </Text>
        </View>
      ))}

      {summary.skills.slice(0, 6).map((entry) => (
        <View
          key={entry.skill.name}
          className="flex-row items-center justify-between gap-2 border-t border-border/50 pt-2"
        >
          <Text className="flex-1 text-xs text-foreground" numberOfLines={1}>
            {entry.skill.name}
            {!entry.skill.enabled ? ` (${gt`off`})` : ""}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {entry.estimatedTokens !== null
              ? gt`~${entry.estimatedTokens.toLocaleString()} tok`
              : gt`Not measured`}
          </Text>
        </View>
      ))}
    </View>
  );
}
