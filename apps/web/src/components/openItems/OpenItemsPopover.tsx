import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { agentsWaiting } from "@t3tools/client-runtime/state/open-items";
import type {
  EnvironmentId,
  OpenItem,
  OpenItemId,
  OpenItemSourceHealth,
  OpenItemsSlackSocketStatus,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { InboxIcon, SettingsIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useVisibleThreadShells } from "../../state/entities";
import { useOpenItemActions, useOpenItems, useOpenItemsClock } from "../../state/openItems";
import {
  buildOpenItemsWatermarks,
  lookupOpenItemsLastSeenAt,
  markOpenItemsSeenBatch,
  type OpenItemsLastSeenMap,
  seedOpenItemsLastSeenBatchIfUnset,
  useOpenItemsLastSeenMap,
} from "../../state/openItemsSeen";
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
  const groups = groupOpenItemsBoard(items, now);
  const sections = [
    { key: "needs-you", title: gt`Needs you`, items: groups.needsYou, tone: "urgent" as const },
    {
      key: "waiting",
      title: gt`Waiting on others`,
      items: groups.waiting,
      tone: "neutral" as const,
    },
    { key: "later", title: gt`Later`, items: groups.later, tone: "muted" as const },
  ];
  const go = (to: "/open-items" | "/settings/scheduled-tasks") => {
    onClosePopover();
    onNavigate();
    void navigate({ to });
  };
  return (
    <div className="grid max-h-[min(72vh,580px)] grid-cols-1 gap-3.5 overflow-y-auto">
      <header className="flex items-center gap-1 border-b border-border/60 pb-2.5">
        <h2 className="font-semibold text-sm tracking-tight">{gt`Open items`}</h2>
        <Button
          size="xs"
          variant="ghost-muted"
          className="ml-auto"
          onClick={() => go("/open-items")}
        >
          {gt`Open full page`}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Open items settings`}
          onClick={() => go("/settings/scheduled-tasks")}
        >
          <SettingsIcon />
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
      {waiting.length > 0 ? (
        <section aria-label={gt`Agents waiting`} className="grid grid-cols-1 gap-2">
          <OpenItemsSectionHeader
            title={gt`Agents waiting`}
            count={waiting.length}
            tone="urgent"
            heading="h3"
          />
          <ul className="grid grid-cols-1 gap-1.5">
            {waiting.map(({ thread, reason }) => (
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
                  {reason === "approval" ? gt`Needs approval` : gt`Needs an answer`}
                </Badge>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {sections.map((section) =>
        section.items.length === 0 ? null : (
          <section key={section.key} aria-label={section.title} className="grid grid-cols-1 gap-2">
            <OpenItemsSectionHeader
              title={section.title}
              count={section.items.length}
              tone={section.tone}
              heading="h3"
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
        ),
      )}
      {!isPending &&
      !error &&
      waiting.length === 0 &&
      sections.every((section) => section.items.length === 0) ? (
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
