import {
  buildContextInventorySummary,
  formatContextBytes,
} from "@t3tools/client-runtime/state/context-inventory";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BookOpenIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsSection } from "./settingsLayout";

const INITIAL_SKILLS_SHOWN = 10;

const INVENTORY_GRID =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_minmax(6.5rem,8rem)_max-content]";
const SUBGRID_ROW =
  "@min-[42rem]/tools-table:col-span-full @min-[42rem]/tools-table:grid-cols-subgrid @min-[42rem]/tools-table:gap-x-4";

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
      headerAction={
        <Badge variant="outline" size="sm">
          {scopeLabel}
        </Badge>
      }
    >
      {query.isPending && query.data === null ? (
        <div className="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>{gt`Loading context inventory…`}</span>
        </div>
      ) : query.data === null ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          {query.error ?? gt`Context inventory is currently unavailable.`}
        </p>
      ) : (
        <ContextInventoryTable summary={buildContextInventorySummary(query.data)} />
      )}
    </SettingsSection>
  );
}

function ContextInventoryTable(props: {
  readonly summary: ReturnType<typeof buildContextInventorySummary>;
}) {
  const gt = useGT();
  const [showAllSkills, setShowAllSkills] = useState(false);
  const { summary } = props;

  const hasMcp = summary.mcpServers.length > 0;
  const hasSkills = summary.skills.length > 0;
  const hasAnyRows = hasMcp || hasSkills;
  const visibleSkills = showAllSkills
    ? summary.skills
    : summary.skills.slice(0, INITIAL_SKILLS_SHOWN);
  const hasMoreSkills = summary.skills.length > INITIAL_SKILLS_SHOWN;

  return (
    <div className="@container/tools-table">
      <div
        className={cn(
          "flex flex-col gap-1 bg-muted/20 px-4 py-2.5 text-xs first:rounded-t-xl",
          hasAnyRows ? "border-b border-border/50" : "rounded-b-xl",
        )}
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>
            <span className="font-medium text-foreground tabular-nums">
              {gt`Est. ~${summary.estimatedTokens.toLocaleString()} tok`}
            </span>{" "}
            <span className="text-muted-foreground tabular-nums">
              ({formatContextBytes(summary.totalEstimatedBytes)})
            </span>
          </span>
          <span className="text-muted-foreground tabular-nums">
            {gt`${summary.enabledMcpCount}/${summary.totalMcpCount} MCP enabled`}
          </span>
          <span className="text-muted-foreground tabular-nums">
            {gt`${summary.cachedMcpToolCount} cached tools`}
          </span>
          <span className="text-muted-foreground tabular-nums">
            {gt`${summary.enabledSkillCount}/${summary.totalSkillCount} skills enabled`}
          </span>
        </div>
        {summary.hasUncachedEnabledMcp || summary.hasUnmeasuredEnabledSkills ? (
          <p className="text-muted-foreground">
            {gt`Some enabled tools or skills are not yet cached or measured and are excluded from the byte estimate.`}
          </p>
        ) : null}
      </div>

      {hasAnyRows ? (
        <div className={INVENTORY_GRID}>
          <div
            aria-hidden
            className={cn(
              "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center",
              SUBGRID_ROW,
            )}
          >
            <span>
              <T context="table column heading for context inventory item name">Name</T>
            </span>
            <span>
              <T context="table column heading for context inventory item details">Source</T>
            </span>
            <span>
              <T context="table column heading for context inventory item status">Status</T>
            </span>
            <span className="text-right">
              <T context="table column heading for estimated prompt context size">Estimated size</T>
            </span>
          </div>

          {hasMcp ? (
            <>
              <h3 className="px-4 pt-2.5 pb-1 text-xs font-medium text-muted-foreground @min-[42rem]/tools-table:col-span-full">
                {gt`MCP servers`}
              </h3>
              {summary.mcpServers.map((entry, index) => {
                const dimmed = !entry.server.enabled;
                const sourceText =
                  entry.server.definedBy === "project" ? gt`Project` : gt`Settings`;
                const detailText =
                  entry.cachedToolCount !== null
                    ? gt`${sourceText} · ${entry.cachedToolCount} tools`
                    : sourceText;
                return (
                  <div
                    key={`mcp:${entry.server.name}`}
                    className={cn(
                      "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
                      SUBGRID_ROW,
                      index > 0 && "border-t border-border/50",
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span
                        className={cn(
                          "truncate text-sm font-medium",
                          dimmed ? "text-muted-foreground" : "text-foreground",
                        )}
                      >
                        {entry.server.name}
                      </span>
                      {dimmed ? (
                        <span className="shrink-0 text-xs text-muted-foreground @min-[42rem]/tools-table:hidden">
                          {gt`Disabled`}
                        </span>
                      ) : null}
                    </div>
                    <div className="col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1">
                      <span className="block truncate font-mono text-xs text-muted-foreground">
                        {detailText}
                      </span>
                    </div>
                    <div className="hidden min-w-0 text-xs text-muted-foreground @min-[42rem]/tools-table:block">
                      {entry.server.enabled ? gt`Enabled` : gt`Disabled`}
                    </div>
                    <div className="col-start-2 row-span-2 self-center text-right font-mono text-xs tabular-nums text-muted-foreground @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
                      {entry.estimatedTokens !== null && entry.cachedSchemaBytes !== null
                        ? gt`~${entry.estimatedTokens.toLocaleString()} tok (${formatContextBytes(entry.cachedSchemaBytes)})`
                        : gt`Not cached`}
                    </div>
                  </div>
                );
              })}
            </>
          ) : null}

          {hasSkills ? (
            <>
              <h3
                className={cn(
                  "px-4 pt-2.5 pb-1 text-xs font-medium text-muted-foreground @min-[42rem]/tools-table:col-span-full",
                  hasMcp && "border-t border-border/50",
                )}
              >
                {gt`Skills (metadata)`}
              </h3>
              {visibleSkills.map((entry, index) => {
                const dimmed = !entry.skill.enabled;
                return (
                  <div
                    key={`skill:${entry.skill.name}`}
                    className={cn(
                      "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
                      SUBGRID_ROW,
                      index > 0 && "border-t border-border/50",
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <BookOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span
                        className={cn(
                          "truncate text-sm font-medium",
                          dimmed ? "text-muted-foreground" : "text-foreground",
                        )}
                      >
                        {entry.skill.name}
                      </span>
                      {dimmed ? (
                        <span className="shrink-0 text-xs text-muted-foreground @min-[42rem]/tools-table:hidden">
                          {gt`Disabled`}
                        </span>
                      ) : null}
                    </div>
                    <div className="col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1">
                      <span className="block truncate font-mono text-xs text-muted-foreground">
                        {gt`Skill metadata`}
                      </span>
                    </div>
                    <div className="hidden min-w-0 text-xs text-muted-foreground @min-[42rem]/tools-table:block">
                      {entry.skill.enabled ? gt`Enabled` : gt`Disabled`}
                    </div>
                    <div className="col-start-2 row-span-2 self-center text-right font-mono text-xs tabular-nums text-muted-foreground @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
                      {entry.estimatedTokens !== null && entry.metadataBytes !== null
                        ? gt`~${entry.estimatedTokens.toLocaleString()} tok (${formatContextBytes(entry.metadataBytes)})`
                        : gt`Not measured`}
                    </div>
                  </div>
                );
              })}
              {hasMoreSkills ? (
                <div className="flex items-center justify-between gap-2 border-t border-border/50 px-4 py-2 text-xs text-muted-foreground last:rounded-b-xl @min-[42rem]/tools-table:col-span-full">
                  <span>
                    {showAllSkills
                      ? gt`Showing all ${summary.skills.length} skills by metadata size.`
                      : gt`Showing top ${INITIAL_SKILLS_SHOWN} of ${summary.skills.length} skills by metadata size.`}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setShowAllSkills((open) => !open)}
                  >
                    {showAllSkills ? gt`Show fewer` : gt`Show all ${summary.skills.length}`}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
