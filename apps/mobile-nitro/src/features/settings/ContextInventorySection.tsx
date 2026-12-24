import { useAtomValue } from "@effect/atom-react";
import {
  buildContextInventorySummary,
  formatContextBytes,
} from "@t3tools/client-runtime/state/context-inventory";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";

export function ContextInventorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly title: string;
}) {
  const m = useMessages();
  const result = useAtomValue(
    serverEnvironment.toolsList({
      environmentId: props.environmentId,
      input: props.projectId === undefined ? {} : { projectId: props.projectId },
    }),
  );
  const data = AsyncResult.getOrElse(result, () => null);
  const scopeLabel =
    props.projectId === undefined ? m(msg("Environment scope")) : m(msg("Project scope"));

  if (data === null) {
    return (
      <GroupedSection
        title={props.title}
        footer={m(
          msg(
            "Static estimate of enabled MCP tool schemas and skill metadata (~4 bytes/token). Actual token usage varies by model.",
          ),
        )}
      >
        <GroupedRow
          title={
            result.waiting
              ? m(msg("Loading context inventory…"))
              : m(msg("Context inventory unavailable"))
          }
          detail={scopeLabel}
        />
      </GroupedSection>
    );
  }

  const summary = buildContextInventorySummary(data);
  const offSuffix = ` (${m(msg("off"))})`;
  const footer =
    summary.hasUncachedEnabledMcp || summary.hasUnmeasuredEnabledSkills
      ? m(
          msg(
            "Static estimate (~4 bytes/token) from cached MCP schemas and skill metadata. Uncached or unmeasured items are excluded.",
          ),
        )
      : m(
          msg(
            "Static estimate (~4 bytes/token) from cached MCP schemas and skill metadata. Actual token usage varies by model.",
          ),
        );

  return (
    <GroupedSection title={props.title} footer={footer}>
      <GroupedRow
        title={m(msg("Estimated static prompt size"))}
        detail={m(
          msg`~${{ tokens: summary.estimatedTokens.toLocaleString() }} tok (${{ bytes: formatContextBytes(summary.totalEstimatedBytes) }})`,
        )}
      />
      <GroupedRow title={m(msg("Scope"))} detail={scopeLabel} />
      <GroupedRow
        title={m(msg("Enabled MCP servers"))}
        detail={`${summary.enabledMcpCount}/${summary.totalMcpCount} (${summary.cachedMcpToolCount})`}
      />
      <GroupedRow
        title={m(msg("Enabled skills"))}
        detail={`${summary.enabledSkillCount}/${summary.totalSkillCount}`}
      />
      {summary.mcpServers.slice(0, 8).map((entry) => (
        <GroupedRow
          key={`mcp-${entry.server.name}`}
          title={entry.server.enabled ? entry.server.name : `${entry.server.name}${offSuffix}`}
          detail={
            entry.estimatedTokens !== null
              ? m(
                  msg`${{ tools: entry.cachedToolCount ?? 0 }} · ~${{ tokens: entry.estimatedTokens.toLocaleString() }} tok`,
                )
              : m(msg("Not cached"))
          }
        />
      ))}
      {summary.skills.slice(0, 6).map((entry) => (
        <GroupedRow
          key={`skill-${entry.skill.name}`}
          title={entry.skill.enabled ? entry.skill.name : `${entry.skill.name}${offSuffix}`}
          detail={
            entry.estimatedTokens !== null
              ? m(msg`~${{ tokens: entry.estimatedTokens.toLocaleString() }} tok`)
              : m(msg("Not measured"))
          }
        />
      ))}
    </GroupedSection>
  );
}
