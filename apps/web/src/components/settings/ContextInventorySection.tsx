import {
  buildContextInventorySummary,
  formatContextBytes,
} from "@t3tools/client-runtime/state/context-inventory";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Spinner } from "../ui/spinner";
import { SettingsSection } from "./settingsLayout";

export function ContextInventorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.toolsList({
      environmentId: props.environmentId,
      input: props.projectId === undefined ? {} : { projectId: props.projectId },
    }),
    m,
  );

  const scopeLabel = props.projectId === undefined ? gt`Environment scope` : gt`Project scope`;

  return (
    <SettingsSection
      id="context-inventory"
      title={gt`Context inventory`}
      description={
        <T>
          Static estimate of enabled MCP tool schemas and skill metadata loaded into agent prompts.
          Actual token usage varies by provider and model.
        </T>
      }
    >
      {query.isPending && query.data === null ? (
        <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>{gt`Loading context inventory…`}</span>
        </div>
      ) : query.data === null ? (
        <p className="text-xs text-muted-foreground">
          {query.error ?? gt`Context inventory is currently unavailable.`}
        </p>
      ) : (
        <ContextInventoryBody
          scopeLabel={scopeLabel}
          summary={buildContextInventorySummary(query.data)}
        />
      )}
    </SettingsSection>
  );
}

function ContextInventoryBody(props: {
  readonly scopeLabel: string;
  readonly summary: ReturnType<typeof buildContextInventorySummary>;
}) {
  const gt = useGT();
  const { summary } = props;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>
            <span className="font-medium text-foreground">
              {gt`Est. ~${summary.estimatedTokens.toLocaleString()} tok`}
            </span>{" "}
            <span className="text-muted-foreground">
              ({formatContextBytes(summary.totalEstimatedBytes)})
            </span>
          </span>
          <span className="text-muted-foreground">
            {gt`${summary.enabledMcpCount}/${summary.totalMcpCount} MCP enabled`}
          </span>
          <span className="text-muted-foreground">
            {gt`${summary.cachedMcpToolCount} cached tools`}
          </span>
          <span className="text-muted-foreground">
            {gt`${summary.enabledSkillCount}/${summary.totalSkillCount} skills enabled`}
          </span>
        </div>
        <Badge variant="outline" size="sm">
          {props.scopeLabel}
        </Badge>
      </div>

      {summary.hasUncachedEnabledMcp || summary.hasUnmeasuredEnabledSkills ? (
        <p className="text-xs text-muted-foreground">
          {gt`Some enabled tools or skills are not yet cached or measured and are excluded from the byte estimate.`}
        </p>
      ) : null}

      {summary.mcpServers.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs font-medium text-muted-foreground">{gt`MCP servers`}</p>
          <div className="divide-y divide-border/50 rounded-lg border border-border/60">
            {summary.mcpServers.map((entry) => (
              <div
                key={entry.server.name}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium text-foreground">{entry.server.name}</span>
                  <Badge variant="outline" size="sm">
                    {entry.server.definedBy === "project" ? gt`Project` : gt`Settings`}
                  </Badge>
                  {!entry.server.enabled ? (
                    <Badge variant="secondary" size="sm">
                      {gt`Disabled`}
                    </Badge>
                  ) : null}
                </div>
                <span className="shrink-0 text-muted-foreground">
                  {entry.estimatedTokens !== null && entry.cachedSchemaBytes !== null
                    ? gt`${entry.cachedToolCount ?? 0} tools · est. ~${entry.estimatedTokens.toLocaleString()} tok (${formatContextBytes(entry.cachedSchemaBytes)})`
                    : gt`Not cached yet`}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {summary.skills.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs font-medium text-muted-foreground">{gt`Skills (metadata)`}</p>
          <div className="divide-y divide-border/50 rounded-lg border border-border/60">
            {summary.skills.slice(0, 12).map((entry) => (
              <div
                key={entry.skill.name}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium text-foreground">{entry.skill.name}</span>
                  {!entry.skill.enabled ? (
                    <Badge variant="secondary" size="sm">
                      {gt`Disabled`}
                    </Badge>
                  ) : null}
                </div>
                <span className="shrink-0 text-muted-foreground">
                  {entry.estimatedTokens !== null && entry.metadataBytes !== null
                    ? gt`est. ~${entry.estimatedTokens.toLocaleString()} tok (${formatContextBytes(entry.metadataBytes)})`
                    : gt`Not measured`}
                </span>
              </div>
            ))}
            {summary.skills.length > 12 ? (
              <div className="px-3 py-1.5 text-2xs text-muted-foreground">
                {gt`Showing top 12 of ${summary.skills.length} skills by metadata size.`}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
