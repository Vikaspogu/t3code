import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { agentsWaiting, openItemWorkStatus } from "@t3tools/client-runtime/state/open-items";
import type {
  EnvironmentId,
  OpenItem,
  OpenItemId,
  OpenItemSourceHealth,
  OpenItemsSlackSocketStatus,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  CheckIcon,
  ClockIcon,
  HelpCircleIcon,
  HourglassIcon,
  InboxIcon,
  Maximize2Icon,
  MessageSquareIcon,
  PlayCircleIcon,
  SettingsIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { useThreadShells, useVisibleThreadShells } from "../../state/entities";
import { useOpenItemActions, useOpenItems, useOpenItemsClock } from "../../state/openItems";
import {
  buildOpenItemsWatermarks,
  lookupOpenItemsLastSeenAt,
  markOpenItemsSeenBatch,
  type OpenItemsLastSeenMap,
  seedOpenItemsLastSeenBatchIfUnset,
  useOpenItemsLastSeenMap,
} from "../../state/openItemsSeen";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import {
  groupOpenItemsBoard,
  isOpenItemUnseen,
  openItemSelectionKey,
  openItemsBoardBadge,
} from "./openItemsBoard.logic";
import {
  OpenItemRow,
  OpenItemsSectionHeader,
  OpenItemsSourceHealth,
  OpenItemThreadLink,
  type OpenItemTitleEdit,
} from "./OpenItemsPage";
import { OpenItemWorkStatusBadge } from "./OpenItemsShared";

const POPOVER_IN_PROGRESS_LIMIT = 3;
/** Sidebar footer button that opens a compact Open items board. */
export function OpenItemsBoardButton({ onNavigate }: { readonly onNavigate: () => void }) {
  const gt = useGT();
  const {
    environmentId,
    environmentIds,
    enabled,
    items,
    itemEnvironmentById,
    sourceHealth,
    sourceHealthByEnvironment,
    loadedEnvironmentIds,
    slackSocketByEnvironment,
    error,
    isPending,
  } = useOpenItems();
  const scopeEnvironmentIds = environmentIds ?? (environmentId === null ? [] : [environmentId]);
  const scopeEnvironmentSet = new Set(scopeEnvironmentIds);
  const threads = useVisibleThreadShells(enabled).filter((thread) =>
    scopeEnvironmentSet.has(thread.environmentId),
  );
  const allThreads = useThreadShells(enabled).filter((thread) =>
    scopeEnvironmentSet.has(thread.environmentId),
  );
  const now = useOpenItemsClock(items, threads);
  const lastSeenMap = useOpenItemsLastSeenMap();
  const [popoverOpen, setPopoverOpen] = useState(false);

  const resolveEnvironmentId = (item: { readonly id: string }): EnvironmentId | null =>
    itemEnvironmentById?.get(item.id as OpenItemId) ?? environmentId;

  const markScopeSeen = () => {
    if (loadedEnvironmentIds.length === 0) return;
    markOpenItemsSeenBatch(
      buildOpenItemsWatermarks(items, loadedEnvironmentIds, resolveEnvironmentId),
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- seed per-environment localStorage seen baselines once after first snapshot so pre-existing items are not flagged new
  useEffect(() => {
    if (!enabled || loadedEnvironmentIds.length === 0) return;
    const hasUnseededEnv = loadedEnvironmentIds.some(
      (envId) => lookupOpenItemsLastSeenAt(lastSeenMap, envId) === null,
    );
    if (!hasUnseededEnv) return;
    seedOpenItemsLastSeenBatchIfUnset(
      buildOpenItemsWatermarks(
        items,
        loadedEnvironmentIds,
        (item) => itemEnvironmentById?.get(item.id as OpenItemId) ?? environmentId,
      ),
    );
  }, [enabled, items, lastSeenMap, loadedEnvironmentIds, itemEnvironmentById, environmentId]);

  if (!enabled) return null;
  const waiting = agentsWaiting(threads, now);
  const badge = openItemsBoardBadge(items, waiting.length, now, (item) =>
    lookupOpenItemsLastSeenAt(lastSeenMap, resolveEnvironmentId(item)),
  );
  const badgeVariant = badge.urgent
    ? "destructive"
    : badge.unseenCount > 0
      ? "default"
      : "secondary";

  const handleOpenChange = (open: boolean) => {
    if (popoverOpen && !open) {
      markScopeSeen();
    }
    setPopoverOpen(open);
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={popoverOpen} onOpenChange={handleOpenChange}>
        <PopoverTrigger
          render={
            <SidebarMenuButton
              size="icon"
              aria-label={
                badge.count === 0
                  ? gt`Open items`
                  : badge.unseenCount > 0
                    ? gt`Open items, ${{ count: badge.count }} need you, ${{ unseen: badge.unseenCount }} new`
                    : gt`Open items, ${{ count: badge.count }} need you`
              }
            />
          }
        >
          <InboxIcon />
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" width="lg" padding="compact">
          <OpenItemsBoard
            environmentId={environmentId}
            environmentIds={scopeEnvironmentIds}
            items={items}
            itemEnvironmentById={itemEnvironmentById}
            sourceHealth={sourceHealth}
            sourceHealthByEnvironment={sourceHealthByEnvironment}
            slackSocketByEnvironment={slackSocketByEnvironment}
            error={error}
            waiting={waiting}
            threads={allThreads}
            now={now}
            lastSeenMap={lastSeenMap}
            isPending={isPending}
            onClosePopover={() => {
              markScopeSeen();
              setPopoverOpen(false);
            }}
            onNavigate={onNavigate}
          />
        </PopoverPopup>
      </Popover>
      {badge.count === 0 ? null : (
        <span className="pointer-events-none absolute -end-1 -top-1">
          <Badge size="sm" variant={badgeVariant}>
            {badge.count}
          </Badge>
        </span>
      )}
    </SidebarMenuItem>
  );
}

function OpenItemsBoard({
  environmentId,
  environmentIds,
  items,
  itemEnvironmentById,
  sourceHealth,
  sourceHealthByEnvironment,
  slackSocketByEnvironment,
  error,
  waiting,
  threads,
  now,
  lastSeenMap,
  isPending,
  onClosePopover,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly items: ReadonlyArray<OpenItem>;
  readonly itemEnvironmentById?: ReadonlyMap<OpenItemId, EnvironmentId>;
  readonly sourceHealth: ReadonlyArray<OpenItemSourceHealth>;
  readonly sourceHealthByEnvironment?: ReadonlyMap<
    EnvironmentId,
    ReadonlyArray<OpenItemSourceHealth>
  >;
  readonly slackSocketByEnvironment?: ReadonlyMap<EnvironmentId, OpenItemsSlackSocketStatus>;
  readonly error: string | null;
  readonly waiting: ReturnType<typeof agentsWaiting<EnvironmentThreadShell>>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly now: Date;
  readonly lastSeenMap: OpenItemsLastSeenMap;
  readonly isPending: boolean;
  readonly onClosePopover: () => void;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const actions = useOpenItemActions(environmentId, itemEnvironmentById, environmentIds);
  const [edit, setEdit] = useState<OpenItemTitleEdit | null>(null);
  const threadByScopedId = new Map(
    threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread] as const),
  );
  const resolveWorkThread = (item: OpenItem) => {
    if (item.workThreadId == null) return undefined;
    const itemEnvId = itemEnvironmentById?.get(item.id) ?? environmentId;
    if (itemEnvId === null) return undefined;
    return threadByScopedId.get(`${itemEnvId}:${item.workThreadId}`);
  };
  const workStatusOf = (item: OpenItem) => openItemWorkStatus(resolveWorkThread(item));
  const groups = groupOpenItemsBoard(items, now, { workStatusOf });
  const visibleInProgress = groups.inProgress.slice(0, POPOVER_IN_PROGRESS_LIMIT);
  const visibleInProgressThreadKeys = new Set(
    visibleInProgress.flatMap((item) => {
      const workThread = resolveWorkThread(item);
      return workThread ? [`${workThread.environmentId}:${workThread.id}`] : [];
    }),
  );
  const visibleWaiting = waiting.filter(
    ({ thread }) => !visibleInProgressThreadKeys.has(`${thread.environmentId}:${thread.id}`),
  );
  const sectionsBeforeInProgress = [
    {
      key: "needs-you",
      title: gt`Needs you`,
      items: groups.needsYou,
      tone: "urgent" as const,
      icon: <InboxIcon />,
    },
  ];
  const sectionsAfterInProgress = [
    {
      key: "waiting",
      title: gt`Waiting on others`,
      items: groups.waiting,
      tone: "neutral" as const,
      icon: <HourglassIcon />,
    },
    {
      key: "later",
      title: gt`Later`,
      items: groups.later,
      tone: "muted" as const,
      icon: <ClockIcon />,
    },
  ];
  const renderSection = (section: {
    readonly key: string;
    readonly title: string;
    readonly items: ReadonlyArray<OpenItem>;
    readonly tone: "urgent" | "neutral" | "muted";
    readonly icon: ReactNode;
  }) =>
    section.items.length === 0 ? null : (
      <section key={section.key} aria-label={section.title} className="grid grid-cols-1 gap-2">
        <OpenItemsSectionHeader
          title={section.title}
          count={section.items.length}
          tone={section.tone}
          heading="h3"
          icon={section.icon}
        />
        <ul className="grid grid-cols-1 gap-2">
          {section.items.map((item) => {
            const itemEnvironmentId = itemEnvironmentById?.get(item.id) ?? environmentId;
            return (
              <OpenItemRow
                key={`${itemEnvironmentId ?? ""}:${item.id}`}
                item={item}
                now={now}
                environmentId={itemEnvironmentId}
                actions={actions}
                edit={edit?.id === item.id ? edit : null}
                setEdit={setEdit}
                layout="popover"
                onOpenWorkThread={() => {
                  onClosePopover();
                  onNavigate();
                }}
                onViewDetail={
                  itemEnvironmentId === null
                    ? undefined
                    : () => {
                        onClosePopover();
                        onNavigate();
                        void navigate({
                          to: "/open-items",
                          search: {
                            focusItem: openItemSelectionKey(itemEnvironmentId, item.id),
                          },
                        });
                      }
                }
                isNew={isOpenItemUnseen(
                  item,
                  lookupOpenItemsLastSeenAt(lastSeenMap, itemEnvironmentId),
                  now,
                )}
              />
            );
          })}
        </ul>
      </section>
    );
  const go = (to: "/open-items" | "/settings/scheduled-tasks") => {
    onClosePopover();
    onNavigate();
    void navigate({ to });
  };
  return (
    <div className="grid max-h-[min(72vh,580px)] grid-cols-1 gap-3.5 overflow-y-auto">
      <header className="flex items-center gap-1.5 border-b border-border/60 pb-2.5">
        <InboxIcon aria-hidden className="size-4 shrink-0 text-primary" />
        <h2 className="font-semibold text-sm tracking-tight">{gt`Open items`}</h2>
        <Button size="xs" variant="outline" className="ml-auto" onClick={() => go("/open-items")}>
          <Maximize2Icon aria-hidden />
          {gt`Open full page`}
        </Button>
        <Button
          size="icon-xs"
          variant="outline"
          aria-label={gt`Open items settings`}
          onClick={() => go("/settings/scheduled-tasks")}
        >
          <SettingsIcon aria-hidden />
        </Button>
      </header>
      {error ? (
        <p
          className="rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-destructive-foreground text-xs"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {visibleWaiting.length > 0 ? (
        <section aria-label={gt`Agents waiting`} className="grid grid-cols-1 gap-2">
          <OpenItemsSectionHeader
            title={gt`Agents waiting`}
            count={visibleWaiting.length}
            tone="urgent"
            heading="h3"
          />
          <ul className="grid grid-cols-1 gap-1.5">
            {visibleWaiting.map(({ thread, reason }) => (
              <li
                key={`${thread.environmentId}:${thread.id}`}
                className="flex min-w-0 items-center gap-2 rounded-lg border border-destructive/25 bg-destructive/6 px-2.5 py-2 text-sm"
              >
                <OpenItemThreadLink
                  environmentId={thread.environmentId}
                  threadId={thread.id}
                  className="font-medium text-foreground"
                />
                <Badge variant="error" size="sm" className="ml-auto shrink-0">
                  {reason === "approval" ? (
                    <ShieldAlertIcon aria-hidden />
                  ) : (
                    <HelpCircleIcon aria-hidden />
                  )}
                  {reason === "approval" ? gt`Needs approval` : gt`Needs an answer`}
                </Badge>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {sectionsBeforeInProgress.map(renderSection)}
      {groups.inProgress.length > 0 ? (
        <section aria-label={gt`In progress`} className="grid grid-cols-1 gap-2">
          <OpenItemsSectionHeader
            title={gt`In progress`}
            count={groups.inProgress.length}
            tone="active"
            heading="h3"
            icon={<PlayCircleIcon />}
            trailing={
              groups.inProgress.length > POPOVER_IN_PROGRESS_LIMIT ? (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  className="ml-auto"
                  onClick={() => {
                    onClosePopover();
                    onNavigate();
                    void navigate({
                      to: "/open-items",
                      search: { tab: "in-progress" },
                    });
                  }}
                >
                  {gt`View all ${{ count: groups.inProgress.length }}`}
                  <ArrowRightIcon aria-hidden />
                </Button>
              ) : null
            }
          />
          <ul className="grid grid-cols-1 gap-1.5">
            {visibleInProgress.map((item) => {
              const itemEnvironmentId = itemEnvironmentById?.get(item.id) ?? environmentId;
              const workThread = resolveWorkThread(item);
              const status = openItemWorkStatus(workThread);
              const canWrite = actions.canWriteItem
                ? actions.canWriteItem(item.id)
                : actions.canWrite;
              return (
                <li
                  key={`${itemEnvironmentId ?? ""}:${item.id}`}
                  className="flex min-w-0 items-center gap-2 rounded-lg border border-border/60 bg-card/35 px-2.5 py-2"
                >
                  <button
                    type="button"
                    className="grid min-w-0 flex-1 grid-cols-1 gap-0.5 text-left"
                    onClick={() => {
                      if (itemEnvironmentId === null) {
                        go("/open-items");
                        return;
                      }
                      onClosePopover();
                      onNavigate();
                      void navigate({
                        to: "/open-items",
                        search: {
                          focusItem: openItemSelectionKey(itemEnvironmentId, item.id),
                        },
                      });
                    }}
                  >
                    <span className="min-w-0 truncate font-medium text-foreground text-sm leading-snug">
                      {item.title}
                    </span>
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
                      <OpenItemWorkStatusBadge status={status} />
                      {item.inProgressAt != null ? (
                        <span className="shrink-0 tabular-nums">
                          {gt`Started ${{ time: formatRelativeTimeLabel(item.inProgressAt, now.getTime()) }}`}
                        </span>
                      ) : null}
                    </span>
                  </button>
                  {workThread !== undefined ? (
                    <Button
                      size="xs"
                      variant="outline"
                      className="shrink-0"
                      onClick={() => {
                        onClosePopover();
                        onNavigate();
                        void navigate({
                          to: "/$environmentId/$threadId",
                          params: buildThreadRouteParams(
                            scopeThreadRef(workThread.environmentId, workThread.id),
                          ),
                        });
                      }}
                    >
                      <MessageSquareIcon aria-hidden />
                      {gt`Open thread`}
                    </Button>
                  ) : canWrite ? (
                    <Button
                      size="xs"
                      variant="success-outline"
                      className="shrink-0"
                      onClick={() => void actions.update({ id: item.id, status: "done" })}
                    >
                      <CheckIcon aria-hidden />
                      {gt`Done`}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {sectionsAfterInProgress.map(renderSection)}
      {!isPending &&
      !error &&
      visibleWaiting.length === 0 &&
      groups.inProgress.length === 0 &&
      groups.needsYou.length === 0 &&
      groups.waiting.length === 0 &&
      groups.later.length === 0 ? (
        <p className="py-2 text-center text-muted-foreground text-xs">{gt`Nothing open`}</p>
      ) : null}
      <OpenItemsSourceHealth
        environmentId={environmentId}
        environmentIds={environmentIds}
        sourceHealth={sourceHealth}
        sourceHealthByEnvironment={sourceHealthByEnvironment}
        slackSocketByEnvironment={slackSocketByEnvironment}
        layout="popover"
        onNavigate={onNavigate}
      />
    </div>
  );
}
