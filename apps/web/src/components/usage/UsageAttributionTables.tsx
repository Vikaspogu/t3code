import { useNavigate } from "@tanstack/react-router";
import type { MergedUsageAttribution } from "@t3tools/client-runtime/state/usage-attribution";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale } from "gt-react";

import { cn } from "~/lib/utils";

function AttributionFootnote({ merged }: { readonly merged: MergedUsageAttribution }) {
  const gt = useGT();
  const locale = useLocale();
  const hasPartialOrUnmeasured =
    merged.totals.partialTurns > 0 || merged.totals.unmeasuredTurns > 0;

  return (
    <p className="text-xs text-muted-foreground">
      {hasPartialOrUnmeasured
        ? gt`Turn-level tokens recorded by T3 Code in this window (${{ measured: formatCount(merged.totals.measuredTurns, locale) }} measured, ${{ unmeasured: formatCount(merged.totals.unmeasuredTurns, locale) }} unmeasured). Reported cost covers threads created in this window where the provider emitted a cost.`
        : gt`Turn-level tokens recorded by T3 Code in this window. Reported cost covers threads created in this window where the provider emitted a cost.`}
    </p>
  );
}

export function UsageProjectAttributionTable({
  merged,
  isPending,
  error,
  showEnvironment,
}: {
  readonly merged: MergedUsageAttribution;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly showEnvironment: boolean;
}) {
  const locale = useLocale();
  const peak = merged.projects[0]?.totals.totalTokens ?? 0;

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-right text-xs text-muted-foreground">
              <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
              <th className="w-full py-2 text-left font-normal">
                <T>Project</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal sm:table-cell">
                <T>Threads</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal md:table-cell">
                <T>Turns</T>
              </th>
              <th className="py-2 pl-6 font-normal">
                <T>Reported cost</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal sm:table-cell">
                <T context="column heading, percentage share">Share</T>
              </th>
              <th className="py-2 pr-2 pl-6 font-normal">
                <T>Tokens</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {isPending ? (
              <tr>
                <td colSpan={7} className="py-6 text-center text-muted-foreground">
                  <T>Loading project attribution…</T>
                </td>
              </tr>
            ) : merged.projects.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-6 text-center text-muted-foreground">
                  {error !== null ? (
                    <T>Could not load usage attribution.</T>
                  ) : (
                    <T>No T3 Code turn activity in this window.</T>
                  )}
                </td>
              </tr>
            ) : (
              merged.projects.map((project, index) => {
                const totalTurns = project.totals.measuredTurns + project.totals.unmeasuredTurns;
                const share =
                  merged.totals.totalTokens > 0
                    ? project.totals.totalTokens / merged.totals.totalTokens
                    : 0;
                const hasBar = project.totals.totalTokens > 0 && peak > 0;
                return (
                  <tr
                    key={project.key}
                    className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums"
                  >
                    <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                    <td className="py-2.5 text-left whitespace-normal">
                      <div className="flex flex-wrap items-baseline gap-2 text-foreground">
                        <span className="font-medium">{project.projectTitle}</span>
                        {showEnvironment ? (
                          <span className="text-xs text-muted-foreground">
                            {project.environmentLabel}
                          </span>
                        ) : null}
                      </div>
                      {hasBar ? (
                        <div aria-hidden className="mt-1.5 h-0.5 max-w-48">
                          <div
                            className="h-full rounded-full bg-primary/70"
                            style={{
                              width: `max(0.5rem, ${(project.totals.totalTokens / peak) * 100}%)`,
                            }}
                          />
                        </div>
                      ) : null}
                    </td>
                    <td className="hidden py-2.5 pl-6 sm:table-cell">
                      {formatCount(project.threadCount, locale)}
                    </td>
                    <td className="hidden py-2.5 pl-6 md:table-cell">
                      {formatCount(totalTurns, locale)}
                    </td>
                    <td className="py-2.5 pl-6 text-foreground">
                      {project.totals.reportedCostUsd === null ? (
                        <span className="text-muted-foreground">-</span>
                      ) : (
                        formatUsd(project.totals.reportedCostUsd, locale)
                      )}
                    </td>
                    <td className="hidden py-2.5 pl-6 sm:table-cell">
                      {formatPercent(share, undefined, locale)}
                    </td>
                    <td className="py-2.5 pr-2 pl-6 text-foreground">
                      {formatTokens(project.totals.totalTokens, locale)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      <AttributionFootnote merged={merged} />
    </div>
  );
}

export function UsageThreadAttributionTable({
  merged,
  isPending,
  error,
  showEnvironment,
}: {
  readonly merged: MergedUsageAttribution;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly showEnvironment: boolean;
}) {
  const navigate = useNavigate();
  const locale = useLocale();
  const peak = merged.threads[0]?.totals.totalTokens ?? 0;

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-right text-xs text-muted-foreground">
              <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
              <th className="w-full py-2 text-left font-normal">
                <T>Thread</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal md:table-cell">
                <T>Turns</T>
              </th>
              <th className="py-2 pl-6 font-normal">
                <T>Reported cost</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal sm:table-cell">
                <T context="column heading, percentage share">Share</T>
              </th>
              <th className="py-2 pr-2 pl-6 font-normal">
                <T>Tokens</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {isPending ? (
              <tr>
                <td colSpan={6} className="py-6 text-center text-muted-foreground">
                  <T>Loading thread attribution…</T>
                </td>
              </tr>
            ) : merged.threads.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-6 text-center text-muted-foreground">
                  {error !== null ? (
                    <T>Could not load usage attribution.</T>
                  ) : (
                    <T>No T3 Code turn activity in this window.</T>
                  )}
                </td>
              </tr>
            ) : (
              merged.threads.map((thread, index) => {
                const totalTurns = thread.totals.measuredTurns + thread.totals.unmeasuredTurns;
                const share =
                  merged.totals.totalTokens > 0
                    ? thread.totals.totalTokens / merged.totals.totalTokens
                    : 0;
                const hasBar = thread.totals.totalTokens > 0 && peak > 0;
                return (
                  <tr
                    key={thread.key}
                    className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
                  >
                    <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                    <td className="py-2.5 text-left whitespace-normal">
                      <button
                        type="button"
                        onClick={() =>
                          void navigate({
                            to: "/$environmentId/$threadId",
                            params: {
                              environmentId: thread.environmentId,
                              threadId: thread.threadId,
                            },
                          })
                        }
                        className={cn(
                          "flex flex-col items-start gap-0.5 text-left text-foreground outline-none after:absolute after:inset-0",
                          !hasBar && "py-0.5",
                        )}
                      >
                        <span className="font-medium">{thread.title}</span>
                        <span className="text-xs text-muted-foreground">
                          {[
                            thread.projectTitle,
                            ...(showEnvironment ? [thread.environmentLabel] : []),
                            ...(thread.provider ? [thread.provider] : []),
                          ].join(" · ")}
                        </span>
                      </button>
                      {hasBar ? (
                        <div aria-hidden className="mt-1.5 h-0.5 max-w-48">
                          <div
                            className="h-full rounded-full bg-primary/70"
                            style={{
                              width: `max(0.5rem, ${(thread.totals.totalTokens / peak) * 100}%)`,
                            }}
                          />
                        </div>
                      ) : null}
                    </td>
                    <td className="hidden py-2.5 pl-6 md:table-cell">
                      {formatCount(totalTurns, locale)}
                    </td>
                    <td className="py-2.5 pl-6 text-foreground">
                      {thread.totals.reportedCostUsd === null ? (
                        <span className="text-muted-foreground">-</span>
                      ) : (
                        formatUsd(thread.totals.reportedCostUsd, locale)
                      )}
                    </td>
                    <td className="hidden py-2.5 pl-6 sm:table-cell">
                      {formatPercent(share, undefined, locale)}
                    </td>
                    <td className="py-2.5 pr-2 pl-6 text-foreground">
                      {formatTokens(thread.totals.totalTokens, locale)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      <AttributionFootnote merged={merged} />
    </div>
  );
}
