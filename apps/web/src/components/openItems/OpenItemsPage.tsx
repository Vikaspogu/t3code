import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agentsWaiting,
  groupOpenItems,
  openItemDueAtFromLocalDate,
  openItemDueState,
  openItemLinkHost,
  openItemsWeek,
} from "@t3tools/client-runtime/state/open-items";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  type OpenItem,
  type OpenItemDirection,
  type OpenItemSourceHealth,
  type OpenItemsSourceKind,
  type OpenItemTransition,
  type ScheduledTask,
  type ScheduledTaskId,
  scheduledTaskOpenItemsSources,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  CheckIcon,
  ExternalLinkIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import {
  type CSSProperties,
  type Dispatch,
  type FormEvent,
  type ReactNode,
  type SetStateAction,
  useRef,
  useState,
} from "react";

import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { cn } from "~/lib/utils";

import { getFormattingLocale } from "../../i18n/runtime";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShell, useVisibleThreadShells } from "../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironmentIdentities } from "../../state/environments";
import {
  useOpenItemActions,
  useOpenItems,
  useOpenItemsClock,
  useOpenItemsSourceHealthClock,
} from "../../state/openItems";
import { scheduledTasksListAtom } from "../../state/scheduledTasks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { pickSnoozePreset, resolveSnoozePresets } from "../Sidebar.snooze";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import {
  describeOpenItemSourceHealth,
  filterOpenItemsBySource,
  groupOpenItemsBoard,
  OPEN_ITEM_SOURCE_NAMES,
  openItemsFilterOrigins,
  type OpenItemsSourceFilter,
  openItemsWeekHistory,
  retryDurationParts,
} from "./openItemsBoard.logic";

const NO_TASKS: ReadonlyArray<ScheduledTask> = [];
type OpenItemActions = ReturnType<typeof useOpenItemActions>;

const OPEN_ITEM_SOURCE_COLORS: Record<OpenItemsSourceKind, string> = {
  outlook: "#3b82f6",
  slack: "#a855f7",
  jira: "#14b8a6",
};

type OpenItemsSectionTone = "urgent" | "neutral" | "muted";

export function OpenItemsSectionHeader({
  title,
  count,
  tone = "neutral",
  heading = "h2",
  trailing,
}: {
  readonly title: string;
  readonly count?: number;
  readonly tone?: OpenItemsSectionTone;
  readonly heading?: "h2" | "h3";
  readonly trailing?: ReactNode;
}) {
  const Heading = heading;
  return (
    <Heading className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          tone === "urgent"
            ? "bg-destructive"
            : tone === "neutral"
              ? "bg-muted-foreground/55"
              : "bg-muted-foreground/35",
        )}
      />
      <span>{title}</span>
      {count !== undefined ? (
        <Badge
          size="sm"
          variant={tone === "urgent" ? "error" : tone === "neutral" ? "secondary" : "outline"}
        >
          <span className="tabular-nums">{count}</span>
        </Badge>
      ) : null}
      {trailing}
    </Heading>
  );
}

function OpenItemSourceBadge({ source }: { readonly source: OpenItemsSourceKind | null }) {
  const gt = useGT();
  if (source === null) {
    return (
      <Badge size="sm" variant="secondary" className="shrink-0">
        {gt("T3 agent")}
      </Badge>
    );
  }
  return (
    <Badge
      size="sm"
      variant="label"
      className="shrink-0"
      style={{ "--label": OPEN_ITEM_SOURCE_COLORS[source] } as CSSProperties}
    >
      {OPEN_ITEM_SOURCE_NAMES[source]}
    </Badge>
  );
}

export function OpenItemsPage({ draftThreadId }: { readonly draftThreadId: ThreadId | null }) {
  const gt = useGT();
  const {
    environmentId,
    environmentIds,
    enabled,
    items,
    itemEnvironmentById,
    transitions,
    sourceHealth,
    sourceHealthByEnvironment,
    error,
    isPending,
  } = useOpenItems();
  const scopeEnvironmentIds = environmentIds ?? (environmentId === null ? [] : [environmentId]);
  const scopeEnvironmentSet = new Set(scopeEnvironmentIds);
  const threads = useVisibleThreadShells(enabled).filter((thread) =>
    scopeEnvironmentSet.has(thread.environmentId),
  );
  const now = useOpenItemsClock(items, threads);
  const actions = useOpenItemActions(environmentId, itemEnvironmentById, scopeEnvironmentIds);
  const [pickedSourceFilter, setSourceFilter] = useState<OpenItemsSourceFilter>("all");
  const origins = openItemsFilterOrigins(items, sourceHealth);
  // A source whose last item was closed or dismissed falls back to All, so the filter never strands the list.
  const sourceFilter =
    pickedSourceFilter !== "all" && origins.length > 1 && origins.includes(pickedSourceFilter)
      ? pickedSourceFilter
      : "all";
  const visibleItems = filterOpenItemsBySource(items, sourceFilter);
  const groups = groupOpenItems(visibleItems, now);
  const waitingThreads =
    sourceFilter === "all" || sourceFilter === "t3" ? agentsWaiting(threads, now) : [];
  // Kept here so a title edit survives its row moving to another section, such as a snooze ending.
  const [edit, setEdit] = useState<OpenItemTitleEdit | null>(null);
  const sections = [
    {
      key: "needs-me",
      title: gt("Needs you"),
      items: groupOpenItemsBoard(visibleItems, now).needsYou,
      tone: "urgent" as const,
    },
    {
      key: "waiting",
      title: gt("Waiting on others"),
      items: groups.waitingOnOther,
      tone: "neutral" as const,
    },
    { key: "snoozed", title: gt("Snoozed"), items: groups.snoozed, tone: "muted" as const },
    { key: "done-today", title: gt("Done today"), items: groups.doneToday, tone: "muted" as const },
  ];

  return (
    <SidebarInset
      {...workspaceAreaProps("open-items", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt("Open items breadcrumb")}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, personal list of things to follow up on">Open items</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="readable" className="min-h-full gap-6">
            {!enabled ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{gt("Open items is off")}</EmptyTitle>
                  <EmptyDescription>
                    {gt("Turn on Open items in Settings to track what needs you.")}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                {environmentId !== null && actions.canWrite ? (
                  <OpenItemAddForm
                    key={`thread:${draftThreadId ?? ""}`}
                    environmentId={environmentId}
                    draftThreadId={draftThreadId}
                    actions={actions}
                  />
                ) : null}
                {origins.length > 1 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-muted-foreground text-xs">
                      {gt("Filter")}
                    </span>
                    <ToggleGroup
                      aria-label={gt("Filter by source")}
                      variant="segmented"
                      value={[sourceFilter]}
                      onValueChange={(next) => {
                        const value = next[0];
                        if (value === "all" || origins.some((origin) => origin === value)) {
                          setSourceFilter(value as OpenItemsSourceFilter);
                        }
                      }}
                    >
                      <Toggle value="all">{gt("All")}</Toggle>
                      {origins.map((origin) => (
                        <Toggle key={origin} value={origin}>
                          {origin === "t3" ? gt("T3 agent") : OPEN_ITEM_SOURCE_NAMES[origin]}
                        </Toggle>
                      ))}
                    </ToggleGroup>
                  </div>
                ) : null}
                {error ? (
                  <p
                    className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-destructive-foreground text-sm"
                    role="alert"
                  >
                    {error}
                  </p>
                ) : null}
                {waitingThreads.length > 0 ? (
                  <section aria-label={gt("Agents waiting")} className="grid gap-2">
                    <OpenItemsSectionHeader
                      title={gt("Agents waiting")}
                      count={waitingThreads.length}
                      tone="urgent"
                    />
                    <ul className="grid gap-2">
                      {waitingThreads.map(({ thread, reason }) => (
                        <li
                          key={`${thread.environmentId}:${thread.id}`}
                          className="flex min-w-0 items-center gap-2.5 rounded-lg border border-destructive/25 bg-destructive/6 px-3.5 py-2.5 text-sm transition-colors hover:bg-destructive/10"
                        >
                          <OpenItemThreadLink
                            environmentId={thread.environmentId}
                            threadId={thread.id}
                            className="font-medium text-foreground"
                          />
                          <Badge variant="error" size="sm" className="shrink-0">
                            {reason === "approval" ? gt("Needs approval") : gt("Needs an answer")}
                          </Badge>
                          <span className="ml-auto shrink-0 text-muted-foreground text-xs tabular-nums">
                            {formatWhen(thread.updatedAt)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
                {!isPending &&
                waitingThreads.length === 0 &&
                sections.every((section) => section.items.length === 0) &&
                !error ? (
                  <p className="rounded-lg border border-border/60 border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
                    {sourceFilter === "all"
                      ? gt("Nothing open. Add what you need to follow up on.")
                      : gt("No open items from {source}.", {
                          source:
                            sourceFilter === "t3"
                              ? gt("T3 agent")
                              : OPEN_ITEM_SOURCE_NAMES[sourceFilter],
                        })}
                  </p>
                ) : null}
                {sections.map((section) =>
                  section.items.length === 0 ? null : (
                    <section key={section.key} aria-label={section.title} className="grid gap-2">
                      <OpenItemsSectionHeader
                        title={section.title}
                        count={section.items.length}
                        tone={section.tone}
                      />
                      <ul className="grid gap-2">
                        {section.items.map((item) => {
                          const itemEnvironmentId =
                            itemEnvironmentById?.get(item.id) ?? environmentId;
                          return (
                            <OpenItemRow
                              key={`${itemEnvironmentId ?? ""}:${item.id}`}
                              item={item}
                              now={now}
                              environmentId={itemEnvironmentId}
                              actions={actions}
                              edit={edit?.id === item.id ? edit : null}
                              setEdit={setEdit}
                              layout="page"
                            />
                          );
                        })}
                      </ul>
                    </section>
                  ),
                )}
                <OpenItemsWeekSummary items={items} now={now} />
                <OpenItemsHistory
                  transitions={transitions}
                  items={items}
                  actions={actions}
                  now={now}
                />
                <OpenItemsSourceHealth
                  environmentId={environmentId}
                  environmentIds={scopeEnvironmentIds}
                  sourceHealth={sourceHealth}
                  sourceHealthByEnvironment={sourceHealthByEnvironment}
                  heading="h2"
                />
              </>
            )}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}

function OpenItemsWeekSummary({
  items,
  now,
}: {
  readonly items: ReadonlyArray<OpenItem>;
  readonly now: Date;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const week = openItemsWeek(items, now);
  const tiles = [
    { key: "closed", label: gt("Closed"), items: week.closed },
    { key: "needs-me", label: gt("Still need you"), items: week.needsMe },
    { key: "waiting", label: gt("Waiting on others"), items: week.waitingOnOther },
  ];
  if (tiles.every((tile) => tile.items.length === 0)) return null;
  const markdown = [
    `## ${gt("Last 7 days")}`,
    ...[
      ...tiles,
      { key: "longest", label: gt("Open the longest"), items: week.openLongest },
    ].flatMap((tile) =>
      tile.items.length === 0
        ? []
        : [
            "",
            `### ${tile.label} (${tile.items.length})`,
            ...tile.items.map((item) => `- ${item.title}`),
          ],
    ),
  ].join("\n");
  return (
    <section aria-label={gt("Last 7 days")} className="grid gap-2.5 border-t border-border/60 pt-5">
      <div className="flex items-center gap-2">
        <h2 className="font-medium text-muted-foreground text-xs">{gt("Last 7 days")}</h2>
        <Button
          size="xs"
          variant="ghost-muted"
          className="ml-auto"
          onClick={() => copyToClipboard(markdown, undefined)}
        >
          {isCopied ? gt("Copied") : gt("Copy as Markdown")}
        </Button>
      </div>
      <dl className="grid grid-cols-3 gap-2.5">
        {tiles.map((tile) => (
          <div
            key={tile.key}
            className="rounded-lg border border-border/65 bg-card/40 px-3.5 py-2.5"
          >
            <dt className="text-muted-foreground text-xs">{tile.label}</dt>
            <dd
              className={cn(
                "mt-0.5 font-semibold text-xl tabular-nums tracking-tight",
                tile.key === "needs-me" && tile.items.length > 0
                  ? "text-destructive-foreground"
                  : tile.key === "closed" && tile.items.length > 0
                    ? "text-success-foreground"
                    : "text-foreground",
              )}
            >
              {tile.items.length}
            </dd>
          </div>
        ))}
      </dl>
      {week.openLongest.length > 0 ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <p className="truncate rounded-md bg-muted/35 px-3 py-1.5 text-muted-foreground text-xs">
                {gt("Open the longest")}: {week.openLongest.map((item) => item.title).join(", ")}
              </p>
            }
          />
          <TooltipPopup>{week.openLongest.map((item) => item.title).join(", ")}</TooltipPopup>
        </Tooltip>
      ) : null}
    </section>
  );
}

function OpenItemsHistory({
  transitions,
  items,
  actions,
  now,
}: {
  readonly transitions: ReadonlyArray<OpenItemTransition>;
  readonly items: ReadonlyArray<OpenItem>;
  readonly actions: OpenItemActions;
  readonly now: Date;
}) {
  const gt = useGT();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const history = openItemsWeekHistory(transitions, now);
  // Done today already offers Reopen; older closes are only reachable here.
  const reopenable = new Set(
    items.filter((item) => item.status === "done").map((item) => item.id as string),
  );
  if (history.length === 0) return null;
  const kindLabels = {
    closed: gt("Done"),
    reopened: gt("Reopened"),
    dismissed: gt("Dismissed"),
  } satisfies Record<OpenItemTransition["kind"], string>;
  const toggleExpanded = (id: string) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };
  return (
    <section aria-label={gt("This week")} className="grid gap-2">
      <OpenItemsSectionHeader title={gt("This week")} count={history.length} tone="muted" />
      <ul className="grid divide-y divide-border/50 rounded-lg border border-border/65 bg-card/30">
        {history.map((transition) => {
          const closedByAgent = transition.kind === "closed" && transition.closedBy === "agent";
          const evidence = transition.evidence?.trim() ?? "";
          const hasEvidence = evidence.length > 0;
          const expanded = expandedIds.has(transition.id);
          const statusSummary = `${closedByAgent ? gt("Closed by agent") : kindLabels[transition.kind]} · ${formatHistoryDay(transition.createdAt)}`;
          return (
            <li key={transition.id} className="grid gap-1.5 px-3.5 py-2.5 text-sm">
              <div className="flex min-w-0 items-center gap-2">
                {transition.kind === "closed" ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
                ) : transition.kind === "reopened" ? (
                  <RotateCcwIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
                ) : (
                  <XIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {transition.title}
                </span>
                {closedByAgent ? (
                  <Badge size="sm" variant="info" className="shrink-0">
                    {statusSummary}
                  </Badge>
                ) : (
                  <span className="shrink-0 text-muted-foreground text-xs">{statusSummary}</span>
                )}
                {(actions.canWriteItem
                  ? actions.canWriteItem(transition.itemId)
                  : actions.canWrite) &&
                transition.kind === "closed" &&
                reopenable.delete(transition.itemId) ? (
                  <Button
                    size="compact"
                    variant="outline"
                    onClick={() => void actions.update({ id: transition.itemId, status: "open" })}
                  >
                    {gt("Reopen")}
                  </Button>
                ) : null}
              </div>
              {hasEvidence ? (
                <div className="ml-5.5 flex min-w-0 items-start gap-2 rounded-md border-l-2 border-info/50 bg-muted/35 px-2.5 py-1.5 text-muted-foreground text-xs">
                  <span
                    className={
                      expanded
                        ? "min-w-0 flex-1 whitespace-pre-wrap break-words"
                        : "min-w-0 flex-1 truncate"
                    }
                  >
                    {gt('Evidence: "{quote}"', { quote: evidence })}
                  </span>
                  <InlineButton
                    tone="muted"
                    aria-expanded={expanded}
                    onClick={() => toggleExpanded(transition.id)}
                  >
                    {expanded ? gt("Collapse") : gt("Expand")}
                  </InlineButton>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
const failureMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const runScheduledTaskPermissionsAtom = environmentAtomList(
  "web-open-items-run-task-permissions",
  serverEnvironment.runScheduledTaskNow.permissionAtom,
);
const retryOpenItemSourcePermissionsAtom = environmentAtomList(
  "web-open-items-retry-source-permissions",
  serverEnvironment.retryOpenItemSource.permissionAtom,
);

export function OpenItemsSourceHealth({
  environmentId,
  environmentIds,
  sourceHealth,
  sourceHealthByEnvironment,
  heading = "h3",
  layout = "page",
  onNavigate,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly environmentIds?: ReadonlyArray<EnvironmentId> | undefined;
  readonly sourceHealth: ReadonlyArray<OpenItemSourceHealth>;
  readonly sourceHealthByEnvironment?:
    | ReadonlyMap<EnvironmentId, ReadonlyArray<OpenItemSourceHealth>>
    | undefined;
  readonly heading?: "h2" | "h3";
  readonly layout?: "page" | "popover";
  readonly onNavigate?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const now = useOpenItemsSourceHealthClock(sourceHealth);
  const environments = useEnvironmentIdentities();
  const targetEnvironmentIds = environmentIds ?? (environmentId === null ? [] : [environmentId]);
  const targetKey = environmentIdsKey(targetEnvironmentIds);
  const queries = useAtomValue(scheduledTasksListAtom(targetKey));
  const runPermissions = useAtomValue(runScheduledTaskPermissionsAtom(targetKey));
  const retryPermissions = useAtomValue(retryOpenItemSourcePermissionsAtom(targetKey));
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "open items source refresh",
  });
  const retryCommand = useAtomCommand(serverEnvironment.retryOpenItemSource, {
    label: "open items source retry",
    reportFailure: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [retryingKeys, setRetryingKeys] = useState<ReadonlySet<string>>(() => new Set());
  if (targetEnvironmentIds.length === 0) return null;

  const entries: Array<{ readonly environmentId: EnvironmentId; readonly task: ScheduledTask }> =
    [];
  let anyLoaded = false;
  for (let index = 0; index < targetEnvironmentIds.length; index += 1) {
    const envId = targetEnvironmentIds[index]!;
    const query = queries[index];
    const taskList = query === undefined ? null : AsyncResult.getOrElse(query, () => null);
    if (taskList !== null) anyLoaded = true;
    for (const task of taskList?.tasks ?? NO_TASKS) {
      if (task.openItemsEnabled === true) entries.push({ environmentId: envId, task });
    }
  }

  const canRunByEnv = new Map(
    targetEnvironmentIds.map((id, index) => [id, runPermissions[index] === true]),
  );
  const canRetryByEnv = new Map(
    targetEnvironmentIds.map((id, index) => [id, retryPermissions[index] === true]),
  );
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  const showEnvironmentLabel = targetEnvironmentIds.length > 1;
  const runnable = entries.filter(
    ({ environmentId: envId, task }) =>
      task.enabled && task.lastRunStatus !== "running" && canRunByEnv.get(envId) === true,
  );
  const healthByKey = new Map<string, OpenItemSourceHealth>();
  if (sourceHealthByEnvironment !== undefined && sourceHealthByEnvironment.size > 0) {
    for (const [envId, list] of sourceHealthByEnvironment) {
      for (const entry of list) {
        healthByKey.set(`${envId}:${entry.scheduledTaskId}:${entry.source}`, entry);
      }
    }
  } else {
    for (const entry of sourceHealth) {
      healthByKey.set(`${entry.scheduledTaskId}:${entry.source}`, entry);
    }
  }
  const lookupHealth = (
    envId: EnvironmentId,
    scheduledTaskId: ScheduledTaskId,
    source: OpenItemsSourceKind,
  ) =>
    healthByKey.get(`${envId}:${scheduledTaskId}:${source}`) ??
    healthByKey.get(`${scheduledTaskId}:${source}`);

  const refresh = async () => {
    setRefreshing(true);
    const results = await Promise.all(
      runnable.map(({ environmentId: envId, task }) =>
        run({ environmentId: envId, input: { id: task.id } }),
      ),
    );
    setRefreshing(false);
    for (const result of results) {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) continue;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not refresh Open items"),
          description: failureMessage(squashAtomCommandFailure(result)),
        }),
      );
      return;
    }
  };
  const retrySource = async (
    envId: EnvironmentId,
    scheduledTaskId: ScheduledTaskId,
    source: OpenItemsSourceKind,
  ) => {
    const key = `${envId}:${scheduledTaskId}:${source}`;
    setRetryingKeys((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    const result = await retryCommand({
      environmentId: envId,
      input: { scheduledTaskId, source },
    });
    setRetryingKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not retry {source}", { source: OPEN_ITEM_SOURCE_NAMES[source] }),
          description: failureMessage(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  const Heading = heading;
  const setupEnvironmentId = environmentId ?? targetEnvironmentIds[0] ?? null;
  return (
    <section
      aria-label={gt("Sources")}
      className={cn(
        "grid grid-cols-1 gap-2 border-t border-border/60",
        layout === "popover" ? "pt-3" : "pt-5",
      )}
    >
      <Heading className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
        {gt("Sources")}
        {entries.length > 0 ? (
          <Button
            size="xs"
            variant="ghost-muted"
            className="ml-auto"
            disabled={refreshing || runnable.length === 0}
            onClick={() => void refresh()}
          >
            <RefreshCwIcon />
            {gt("Refresh")}
          </Button>
        ) : null}
      </Heading>
      {!anyLoaded ? null : entries.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 border-dashed px-3 py-2.5">
          <p className="text-muted-foreground text-xs">
            {gt("No sources. Turn on Send to Open items in a scheduled task.")}
          </p>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              onNavigate?.();
              void navigate({
                to: "/settings/scheduled-tasks",
                ...(setupEnvironmentId !== null
                  ? { search: { environmentId: setupEnvironmentId } }
                  : {}),
              });
            }}
          >
            {gt("Set up source")}
          </Button>
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-2.5">
          {entries.map(({ environmentId: envId, task }) => {
            const sources = scheduledTaskOpenItemsSources(task);
            const envLabel = showEnvironmentLabel ? environmentLabelById.get(envId) : undefined;
            const canRetry = canRetryByEnv.get(envId) === true;
            const runScheduleText = (
              <>
                {task.lastRunAt === null
                  ? gt("Never run")
                  : gt("Last run {time}", {
                      time: formatRelativeTimeLabel(task.lastRunAt, now.getTime()),
                    })}
                {task.enabled && task.nextRunAt
                  ? ` · ${gt("next {time}", { time: formatRelativeTimeLabel(task.nextRunAt, now.getTime()) })}`
                  : null}
              </>
            );
            return (
              <li
                key={`${envId}:${task.id}`}
                className="grid grid-cols-1 gap-2 rounded-lg border border-border/65 bg-card/30 p-3 text-xs"
              >
                <div className="grid grid-cols-1 gap-0.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {task.threadId !== null ? (
                      <OpenItemThreadLink
                        environmentId={envId}
                        threadId={task.threadId}
                        label={task.title}
                        className="font-medium text-foreground"
                      />
                    ) : (
                      <span className="min-w-0 truncate font-medium text-foreground">
                        {task.title}
                      </span>
                    )}
                    {envLabel ? (
                      <Badge size="sm" variant="outline" className="shrink-0">
                        {envLabel}
                      </Badge>
                    ) : null}
                    {!task.enabled ? (
                      <Badge size="sm" variant="outline" className="shrink-0">
                        {gt("Paused")}
                      </Badge>
                    ) : task.lastRunStatus === "failed" ? (
                      <Badge size="sm" variant="error" className="shrink-0">
                        {gt("Failed")}
                      </Badge>
                    ) : task.lastRunStatus === "running" ? (
                      <Badge size="sm" variant="info" className="shrink-0">
                        {gt("Running")}
                      </Badge>
                    ) : null}
                    {layout === "page" ? (
                      <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                        {runScheduleText}
                      </span>
                    ) : null}
                  </div>
                  {layout === "popover" ? (
                    <span className="text-2xs text-muted-foreground tabular-nums">
                      {runScheduleText}
                    </span>
                  ) : null}
                </div>
                {task.lastRunStatus === "failed" ? (
                  <p className="rounded-md border border-destructive/25 bg-destructive/8 px-2.5 py-1.5 text-destructive-foreground">
                    {task.lastRunError ??
                      gt("Check that the source CLIs are installed and signed in.")}
                  </p>
                ) : null}
                <ul className="grid grid-cols-1 gap-1.5">
                  {sources.map((source) => {
                    const key = `${envId}:${task.id}:${source}`;
                    return (
                      <OpenItemSourceRow
                        key={source}
                        source={source}
                        health={lookupHealth(envId, task.id, source)}
                        now={now}
                        canRetry={canRetry}
                        isRetrying={retryingKeys.has(key)}
                        taskRunning={task.lastRunStatus === "running"}
                        onRetry={() => void retrySource(envId, task.id, source)}
                      />
                    );
                  })}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function OpenItemSourceRow({
  source,
  health,
  now,
  canRetry,
  isRetrying,
  taskRunning,
  onRetry,
}: {
  readonly source: OpenItemsSourceKind;
  readonly health: OpenItemSourceHealth | undefined;
  readonly now: Date;
  readonly canRetry: boolean;
  readonly isRetrying: boolean;
  readonly taskRunning: boolean;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const summary = describeOpenItemSourceHealth(health, now);
  const sourceName = OPEN_ITEM_SOURCE_NAMES[source];

  let statusText: string;
  if (summary.state === "ok") {
    statusText = gt("last ok {time}", {
      time: formatRelativeTimeLabel(summary.lastSuccessAt, now.getTime()),
    });
  } else if (summary.state === "pending") {
    statusText = gt("Not checked yet");
  } else if (summary.state === "ready") {
    statusText = gt("Ready to retry");
  } else {
    const durationParts = summary.retryInMs === null ? null : retryDurationParts(summary.retryInMs);
    const retryDuration =
      durationParts === null
        ? null
        : durationParts.kind === "minutes"
          ? gt("{count}m", { count: durationParts.minutes, $context: "minutes, abbreviated" })
          : durationParts.kind === "hours"
            ? gt("{count}h", { count: durationParts.hours, $context: "hours, abbreviated" })
            : gt("{hours}h {minutes}m", {
                hours: durationParts.hours,
                minutes: durationParts.minutes,
                $context: "hours and minutes, abbreviated",
              });
    const count = summary.consecutiveFailures;
    if (summary.failureKind === "auth_failed") {
      statusText =
        retryDuration !== null
          ? gt("auth failed ×{count} · retry in {duration}", { count, duration: retryDuration })
          : gt("auth failed ×{count}", { count });
    } else if (summary.failureKind === "rate_limited") {
      statusText =
        retryDuration !== null
          ? gt("rate limited ×{count} · retry in {duration}", { count, duration: retryDuration })
          : gt("rate limited ×{count}", { count });
    } else {
      statusText =
        retryDuration !== null
          ? gt("failed ×{count} · retry in {duration}", { count, duration: retryDuration })
          : gt("failed ×{count}", { count });
    }
  }

  const isRateLimited = summary.state === "error" && summary.failureKind === "rate_limited";

  return (
    <li
      className={cn(
        "grid grid-cols-1 gap-1",
        summary.state === "error"
          ? cn(
              "rounded-md border px-2.5 py-2",
              isRateLimited
                ? "border-warning/25 bg-warning/8"
                : "border-destructive/25 bg-destructive/8",
            )
          : "px-1 py-0.5",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {summary.state === "ok" ? (
          <span aria-hidden className="inline-flex size-3.5 shrink-0 items-center justify-center">
            <span className="size-1.5 rounded-full bg-success" />
          </span>
        ) : summary.state === "error" ? (
          <TriangleAlertIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0",
              isRateLimited ? "text-warning-foreground" : "text-destructive-foreground",
            )}
          />
        ) : (
          <span aria-hidden className="inline-flex size-3.5 shrink-0 items-center justify-center">
            <span className="size-1.5 rounded-full bg-muted-foreground/40" />
          </span>
        )}
        <span className="w-14 shrink-0 font-medium text-foreground">{sourceName}</span>
        {summary.state === "ok" ? (
          <>
            <Badge size="sm" variant="success" className="shrink-0">
              {gt("ok")}
            </Badge>
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="min-w-0 flex-1 truncate text-muted-foreground tabular-nums">
                    {statusText}
                  </span>
                }
              />
              <TooltipPopup>{statusText}</TooltipPopup>
            </Tooltip>
          </>
        ) : summary.state === "error" ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="min-w-0 flex-1">
                  <Badge
                    size="sm"
                    variant={isRateLimited ? "warning" : "error"}
                    className="max-w-full"
                  >
                    <span className="truncate">{statusText}</span>
                  </Badge>
                </span>
              }
            />
            <TooltipPopup>{statusText}</TooltipPopup>
          </Tooltip>
        ) : (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{statusText}</span>
        )}
        {summary.canRetry ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="micro"
                  variant={isRateLimited ? "warning-outline" : "destructive-outline"}
                  aria-label={gt("Retry {source}", { source: sourceName })}
                  disabled={!canRetry || isRetrying || taskRunning}
                  onClick={onRetry}
                >
                  {gt("Retry")}
                </Button>
              }
            />
            <TooltipPopup>
              {gt("Clear backoff so {source} runs on the next check", { source: sourceName })}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {summary.state === "error" && summary.errorDetail !== null ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <p
                className={cn(
                  "line-clamp-2 break-words pl-5.5 text-2xs leading-snug",
                  isRateLimited ? "text-warning-foreground" : "text-destructive-foreground",
                )}
              >
                {`"${summary.errorDetail}"`}
              </p>
            }
          />
          <TooltipPopup>{summary.errorDetail}</TooltipPopup>
        </Tooltip>
      ) : null}
      {summary.state === "error" && summary.lastSuccessAt !== null ? (
        <p className="pl-5.5 text-2xs text-muted-foreground tabular-nums">
          {gt("last ok {time}", {
            time: formatRelativeTimeLabel(summary.lastSuccessAt, now.getTime()),
          })}
        </p>
      ) : null}
    </li>
  );
}
function OpenItemAddForm({
  environmentId,
  draftThreadId,
  actions,
}: {
  readonly environmentId: EnvironmentId;
  readonly draftThreadId: ThreadId | null;
  readonly actions: OpenItemActions;
}) {
  const gt = useGT();
  const router = useRouter();
  const draftThread = useQuietThreadShell(
    draftThreadId === null ? null : scopeThreadRef(environmentId, draftThreadId),
  );
  const [typedTitle, setTitle] = useState<string | null>(null);
  const title = typedTitle ?? draftThread?.title ?? "";
  const [direction, setDirection] = useState<OpenItemDirection>("needs_me");
  const [dueDate, setDueDate] = useState("");
  const [threadId, setThreadId] = useState(draftThreadId);
  const [pending, setPending] = useState(false);
  // React clears this ref on unmount, so a late add cannot clear the URL of a draft opened later.
  const form = useRef<HTMLFormElement>(null);
  const dueAt = dueDate === "" ? null : openItemDueAtFromLocalDate(dueDate);
  const dueDateInvalid = dueDate !== "" && dueAt === null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (trimmed.length === 0 || pending || dueDateInvalid) return;
    setPending(true);
    const added = await actions.add({
      title: trimmed,
      direction,
      dueAt,
      threadId,
    });
    setPending(false);
    if (!added || !form.current) return;
    setTitle("");
    setDueDate("");
    setThreadId(null);
    // Drop ?threadId so a later "Add to Open items" for the same thread prefills again.
    // The user may have left or opened another thread's draft while the add was in flight.
    const { location } = router.state;
    if (
      draftThreadId !== null &&
      location.pathname === "/open-items" &&
      location.search.threadId === draftThreadId
    ) {
      void router.navigate({ to: "/open-items", search: {}, replace: true });
    }
  };

  return (
    <form
      ref={form}
      className="grid gap-2.5 rounded-xl border border-border/70 bg-card/40 p-3.5"
      onSubmit={submit}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-48 flex-1">
          <Input
            autoFocus
            aria-label={gt("New open item")}
            placeholder={gt("Add an open item")}
            value={title}
            maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
            readOnly={pending}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </div>
        <div className="w-40">
          <Input
            type="date"
            aria-label={gt("Due date")}
            value={dueDate}
            readOnly={pending}
            aria-invalid={dueDateInvalid}
            onChange={(event) => setDueDate(event.currentTarget.value)}
          />
        </div>
        <Button type="submit" disabled={pending || dueDateInvalid || title.trim().length === 0}>
          {gt("Add")}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
        <ToggleGroup
          aria-label={gt("Who owes the next step")}
          variant="segmented"
          value={[direction]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "needs_me" || value === "waiting_on_other") setDirection(value);
          }}
        >
          <Toggle value="needs_me">{gt("Needs you")}</Toggle>
          <Toggle value="waiting_on_other">{gt("Waiting on others")}</Toggle>
        </ToggleGroup>
        {threadId !== null ? (
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate">
              {gt("Linked to {title}", { title: draftThread?.title ?? gt("thread") })}
            </span>
            <Button
              type="button"
              size="compact"
              variant="ghost"
              disabled={pending}
              onClick={() => setThreadId(null)}
            >
              {gt("Unlink")}
            </Button>
          </span>
        ) : null}
      </div>
    </form>
  );
}

export function OpenItemRow({
  item,
  now,
  environmentId,
  actions,
  edit,
  setEdit,
  layout = "page",
}: {
  readonly item: OpenItem;
  readonly now: Date;
  readonly environmentId: EnvironmentId | null;
  readonly actions: OpenItemActions;
  readonly edit: OpenItemTitleEdit | null;
  readonly setEdit: Dispatch<SetStateAction<OpenItemTitleEdit | null>>;
  readonly layout?: "page" | "popover";
}) {
  const gt = useGT();
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const sourceName = item.source ? OPEN_ITEM_SOURCE_NAMES[item.source.kind] : null;
  const externalUrl = item.source?.url ?? null;
  const linkHost = openItemLinkHost(item);
  const externalExcerpt = item.source?.excerpt ?? null;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const isDone = item.status === "done";
  const snoozed = item.snoozedUntil !== null && Date.parse(item.snoozedUntil) > now.getTime();
  const isNeedsAttention =
    !isDone && !snoozed && (item.direction === "needs_me" || item.direction === "maybe");
  const canWrite = actions.canWriteItem ? actions.canWriteItem(item.id) : actions.canWrite;
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const snoozePresets =
    snoozeOpen && environmentId !== null
      ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
        resolveSnoozePresets(new Date(), timestampFormat, environmentId)
      : [];

  const openExternal = () => {
    if (externalUrl === null) return;
    void openInSystemBrowser(externalUrl).catch(() => {
      toastManager.add(stackedThreadToast({ type: "error", title: gt("Could not open link") }));
    });
  };

  const actionControls = canWrite ? (
    <div className="flex shrink-0 items-center gap-1">
      {isDone ? (
        <Button
          size="compact"
          variant="outline"
          onClick={() => void actions.update({ id: item.id, status: "open" })}
        >
          {gt("Reopen")}
        </Button>
      ) : (
        <>
          {snoozed ? (
            <Button
              size="compact"
              variant="ghost-muted"
              onClick={() => void actions.update({ id: item.id, snoozedUntil: null })}
            >
              {gt("Wake")}
            </Button>
          ) : (
            <Menu open={snoozeOpen} onOpenChange={setSnoozeOpen}>
              <MenuTrigger render={<Button size="compact" variant="ghost-muted" />}>
                {gt("Snooze")}
              </MenuTrigger>
              <MenuPopup align="end">
                {snoozePresets.map((preset) => (
                  <MenuItem
                    key={preset.id}
                    onClick={() => {
                      if (environmentId === null) return;
                      const picked = pickSnoozePreset(
                        snoozePresets,
                        preset.id,
                        timestampFormat,
                        environmentId,
                      );
                      if (picked) {
                        void actions.update({ id: item.id, snoozedUntil: picked.snoozedUntil });
                      }
                    }}
                  >
                    {preset.label}
                    <span className="ms-auto ps-4 text-muted-foreground text-xs">
                      {preset.whenLabel}
                    </span>
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          )}
          <Button
            size="compact"
            variant="outline"
            onClick={() => void actions.update({ id: item.id, status: "done" })}
          >
            {gt("Done")}
          </Button>
          {layout === "page" ? (
            <Button
              size="compact"
              variant="ghost-muted"
              onClick={() => void actions.remove(item.id)}
            >
              {gt("Dismiss")}
            </Button>
          ) : null}
        </>
      )}
      <Menu>
        <MenuTrigger
          render={<Button size="icon-tiny" variant="ghost-muted" aria-label={gt("More actions")} />}
        >
          <MoreHorizontalIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem
            onClick={() =>
              setEdit((current) =>
                current?.id === item.id
                  ? current
                  : { id: item.id, title: item.title, saving: false, session: Symbol("edit") },
              )
            }
          >
            {gt("Edit")}
          </MenuItem>
          {isDone ? null : (
            <MenuItem
              onClick={() =>
                void actions.update({
                  id: item.id,
                  direction: item.direction === "needs_me" ? "waiting_on_other" : "needs_me",
                })
              }
            >
              {item.direction === "needs_me"
                ? gt("Move to Waiting on others")
                : gt("Move to Needs you")}
            </MenuItem>
          )}
          {item.dueAt !== null && !isDone ? (
            <MenuItem onClick={() => void actions.update({ id: item.id, dueAt: null })}>
              {gt("Clear due date")}
            </MenuItem>
          ) : null}
          {layout === "popover" && !isDone ? (
            <MenuItem variant="destructive" onClick={() => void actions.remove(item.id)}>
              {gt("Dismiss")}
            </MenuItem>
          ) : null}
        </MenuPopup>
      </Menu>
    </div>
  ) : null;

  return (
    <li
      className={cn(
        "grid min-w-0 grid-cols-1 gap-2 rounded-lg border transition-colors hover:bg-accent/30",
        layout === "popover" ? "p-3" : "px-3.5 py-3",
        isNeedsAttention
          ? "border-border/80 border-l-2 border-l-destructive/75 bg-card/50"
          : isDone
            ? "border-border/50 bg-card/20 opacity-80"
            : "border-border/65 bg-card/35",
      )}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="grid min-w-0 flex-1 basis-56 grid-cols-1 gap-1.5">
          {edit ? (
            <OpenItemTitleEditor
              item={item}
              edit={edit}
              setEdit={setEdit}
              onSave={(title) => actions.update({ id: item.id, title })}
            />
          ) : (
            <p
              className={cn(
                "line-clamp-2 min-w-0 break-words font-medium text-sm leading-snug",
                isDone ? "text-muted-foreground line-through" : "text-foreground",
              )}
            >
              {item.title}
            </p>
          )}
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
            <OpenItemSourceBadge source={item.source?.kind ?? null} />
            {linkHost !== null ? <span className="shrink-0">{linkHost}</span> : null}
            {item.direction === "maybe" && !isDone ? (
              <Badge size="sm" variant="warning" className="shrink-0">
                {gt("Needs review")}
              </Badge>
            ) : null}
            {isDone ? null : (
              <span className="shrink-0 tabular-nums">
                {formatRelativeTimeLabel(item.createdAt, now.getTime())}
              </span>
            )}
            {item.dueAt !== null && !isDone ? <OpenItemDueBadge item={item} now={now} /> : null}
            {snoozed && item.snoozedUntil !== null ? (
              <Badge size="sm" variant="outline" className="shrink-0">
                {gt("Until {time}", { time: formatWhen(item.snoozedUntil) })}
              </Badge>
            ) : null}
            {item.threadId !== null && environmentId !== null ? (
              <OpenItemThreadLink environmentId={environmentId} threadId={item.threadId} />
            ) : null}
          </div>
        </div>
        {layout === "page" ? actionControls : null}
      </div>
      {externalExcerpt !== null ? (
        <p className="line-clamp-2 min-w-0 break-words text-muted-foreground text-xs leading-relaxed">
          {externalExcerpt}
        </p>
      ) : null}
      {layout === "popover" ? (
        externalUrl !== null || actionControls !== null ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-t border-border/45 pt-2 text-xs">
            {externalUrl !== null ? (
              <InlineButton tone="default" onClick={openExternal}>
                {gt("Open in {source}", { source: sourceName ?? "" })}
                <ExternalLinkIcon aria-hidden className="size-3 text-muted-foreground" />
              </InlineButton>
            ) : null}
            {actionControls !== null ? <div className="ml-auto">{actionControls}</div> : null}
          </div>
        ) : null
      ) : externalUrl !== null ? (
        <div className="flex min-w-0 items-center text-xs">
          <InlineButton tone="default" onClick={openExternal}>
            {gt("Open in {source}", { source: sourceName ?? "" })}
            <ExternalLinkIcon aria-hidden className="size-3 text-muted-foreground" />
          </InlineButton>
        </div>
      ) : null}
    </li>
  );
}

export type OpenItemTitleEdit = {
  readonly id: OpenItem["id"];
  readonly title: string;
  readonly saving: boolean;
  // Each opened editor gets its own session, so a late save can only close the editor that sent it.
  readonly session: symbol;
};

function OpenItemTitleEditor({
  item,
  edit,
  setEdit,
  onSave,
}: {
  readonly item: OpenItem;
  readonly edit: OpenItemTitleEdit;
  readonly setEdit: Dispatch<SetStateAction<OpenItemTitleEdit | null>>;
  readonly onSave: (title: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const patch = (next: Partial<OpenItemTitleEdit> | null) =>
    setEdit((current) =>
      current?.session !== edit.session ? current : next === null ? null : { ...current, ...next },
    );
  const save = async () => {
    const trimmed = edit.title.trim();
    if (edit.saving) return;
    if (trimmed.length === 0 || trimmed === item.title) return patch(null);
    patch({ saving: true });
    patch((await onSave(trimmed)) ? null : { saving: false });
  };
  return (
    <Input
      autoFocus
      size="sm"
      aria-label={gt("Open item title")}
      value={edit.title}
      maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
      readOnly={edit.saving}
      onChange={(event) => patch({ title: event.currentTarget.value })}
      onBlur={() => void save()}
      onKeyDown={(event) => {
        if (event.key === "Enter") void save();
        // Closing mid-save would let the late result close a reopened editor.
        if (event.key === "Escape" && !edit.saving) patch(null);
      }}
    />
  );
}

function OpenItemDueBadge({ item, now }: { readonly item: OpenItem; readonly now: Date }) {
  const gt = useGT();
  const state = openItemDueState(item, now);
  const date = item.dueAt === null ? "" : formatDueDate(item.dueAt);
  return (
    <Badge
      size="sm"
      variant={state === "overdue" ? "error" : state === "due_soon" ? "warning" : "outline"}
    >
      {state === "overdue" ? gt("Overdue {date}", { date }) : gt("Due {date}", { date })}
    </Badge>
  );
}

export function OpenItemThreadLink({
  environmentId,
  threadId,
  label,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label?: string;
  readonly className?: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  if (thread === null) {
    if (label !== undefined) {
      return <span className={cn("min-w-0 truncate", className)}>{label}</span>;
    }
    return <span className="italic">{gt("Linked thread not found")}</span>;
  }
  return (
    <button
      type="button"
      className={cn(
        "min-w-0 truncate underline-offset-2 hover:text-foreground hover:underline",
        className,
      )}
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        })
      }
    >
      {label ?? thread.title}
    </button>
  );
}

function formatDueDate(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), { month: "short", day: "numeric" }).format(
    new Date(iso),
  );
}

function formatWhen(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

function formatHistoryDay(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), { weekday: "short" }).format(new Date(iso));
}
