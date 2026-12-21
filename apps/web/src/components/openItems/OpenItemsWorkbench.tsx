import {
  isOpenItemInProgress,
  isOpenItemSnoozed,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import type {
  EnvironmentId,
  OpenItem,
  OpenItemChecklistTemplate,
  OpenItemSourceHealth,
  OpenItemTransition,
} from "@t3tools/contracts";
import {
  BellRingIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EyeIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { useGT, useMessages } from "gt-react";
import {
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";

import { cn } from "~/lib/utils";

import { getFormattingLocale } from "../../i18n/runtime";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  type DoneItemEntry,
  type DoneItemsProjection,
  type InboxBand,
  type OpenItemRow,
  openItemPreview,
  openItemDisplayTitle,
  OPEN_ITEM_SOURCE_NAMES,
  type OpenItemPriority,
  type OpenItemBand,
  type OpenItemsPageSlice,
  openItemSelectionKey,
  type OpenItemsSourceFilter,
} from "./openItemsBoard.logic";
import { Checkbox } from "../ui/checkbox";
import type { OpenItemSelection } from "./OpenItemSelection";
import { OpenItemDetailPane } from "./OpenItemDetailPane";
import { OpenItemChecklistProgress } from "./OpenItemChecklistPanel";
import {
  formatHistoryDay,
  type OpenItemActions,
  OpenItemDeferralBadge,
  OpenItemDueBadge,
  OpenItemRestoreButton,
  OpenItemSnoozeMenu,
  OpenItemSourceIcon,
  type OpenItemTitleEdit,
  OpenItemWorkStatusBadge,
} from "./OpenItemsShared";
import { useOpenItemSourceActions } from "./useOpenItemSourceActions";

function PendingImportBadge({
  item,
  environmentId,
}: {
  item: OpenItem;
  environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const { pdfReceipt } = useOpenItemSourceActions(item, environmentId);
  return pdfReceipt ? <Badge size="sm" variant="info">{gt`Pending import`}</Badge> : null;
}

export type OpenItemsTab =
  | "needs-you"
  | "all-open"
  | "in-progress"
  | "waiting"
  | "snoozed"
  | "done";
export type OpenItemSnoozeMenuTarget =
  | { readonly kind: "detail" }
  | { readonly kind: "row"; readonly key: string };
function resetScrollContainer(element: HTMLElement | null) {
  if (!element) return;
  element.scrollTop = 0;
  const sharedBody = element.closest<HTMLElement>("[data-open-items-scroll-body]");
  if (sharedBody) sharedBody.scrollTop = 0;
}

export function OpenItemsWorkbench({
  tab,
  sourceFilter,
  sourceFilterLabel,
  viewFiltered,
  capture,
  emptyState,
  sections,
  pagination,
  onPageChange,
  onJumpToBand,
  flatRows,
  workStatusOf,
  doneProjection,
  monitoringFeatureEnvironmentIds,
  sourceHealthByEnvironment,
  checklistTemplates,
  onReview,
  selectedItem,
  selectedKey,
  selectedEnvironmentId,
  selectedPriority,
  selectedIsManualPriority,
  selectedDoneMeta,
  selectedWorkStatus,
  detailOpen,
  detailHidden,
  collapsedBands,
  onToggleBand,
  onSelect,
  onBackToList,
  onSetPriority,
  onResetSourceFilter,
  now,
  actions,
  edit,
  setEdit,
  snoozeMenuTarget,
  onSnoozeMenuTargetChange,
  detailContainerRef,
  resolveEnvironmentId,
  resolveTransitionEnvironmentId,
  onBeforeRemoveSelected,
  onAfterRemoveSelected,
  registerRowButton,
  onListKeyDown,
  inboxItems,
  selection,
  changeOf,
  waitingSection,
  overview,
}: {
  readonly overview: ReactNode;
  readonly tab: OpenItemsTab;
  readonly sourceFilter: OpenItemsSourceFilter;
  readonly sourceFilterLabel: string;
  readonly viewFiltered: boolean;
  readonly capture: ReactNode;
  readonly emptyState: ReactNode;
  readonly sections: readonly {
    readonly band: InboxBand;
    readonly rows: readonly OpenItemRow[];
    readonly count: number;
  }[];
  readonly pagination: OpenItemsPageSlice<unknown>;
  readonly onPageChange: (page: number) => void;
  readonly onJumpToBand: (band: InboxBand) => void;
  readonly flatRows: readonly OpenItemRow[];
  readonly workStatusOf: (item: OpenItem) => OpenItemWorkStatus | null;
  readonly doneProjection: DoneItemsProjection;
  readonly monitoringFeatureEnvironmentIds: readonly EnvironmentId[];
  readonly sourceHealthByEnvironment: ReadonlyMap<EnvironmentId, readonly OpenItemSourceHealth[]>;
  readonly checklistTemplates: readonly OpenItemChecklistTemplate[] | undefined;
  readonly onReview: (() => void) | undefined;
  readonly selectedItem: OpenItem | null;
  readonly selectedKey: string | null;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedPriority: OpenItemBand | null;
  readonly selectedIsManualPriority: boolean;
  readonly selectedDoneMeta: DoneItemEntry | null;
  readonly selectedWorkStatus: OpenItemWorkStatus | null;
  readonly detailOpen: boolean;
  readonly detailHidden: boolean;
  readonly collapsedBands: ReadonlySet<InboxBand>;
  readonly onToggleBand: (band: InboxBand) => void;
  readonly onSelect: (key: string, openDetail: boolean) => void;
  readonly onBackToList: () => void;
  readonly onSetPriority: (priority: OpenItemPriority | null) => void;
  readonly onResetSourceFilter: () => void;
  readonly now: Date;
  readonly actions: OpenItemActions;
  readonly edit: OpenItemTitleEdit | null;
  readonly setEdit: Dispatch<SetStateAction<OpenItemTitleEdit | null>>;
  readonly snoozeMenuTarget: OpenItemSnoozeMenuTarget | null;
  readonly onSnoozeMenuTargetChange: (target: OpenItemSnoozeMenuTarget | null) => void;
  readonly detailContainerRef: RefObject<HTMLDivElement | null>;
  readonly resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null;
  readonly resolveTransitionEnvironmentId: (entry: OpenItemTransition) => EnvironmentId | null;
  readonly onBeforeRemoveSelected: (key: string) => number;
  readonly onAfterRemoveSelected: (key: string, ok: boolean, token: number) => void;
  readonly registerRowButton: (key: string, element: HTMLButtonElement | null) => void;
  readonly onListKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  readonly inboxItems: readonly OpenItem[] | undefined;
  readonly selection: OpenItemSelection | null;
  readonly changeOf: (item: OpenItem) => "new" | "changed" | null;
  readonly waitingSection?: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [activityOpen, setActivityOpen] = useState(false);
  const [expandedActivityIds, setExpandedActivityIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const detailScrollRef = useRef<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reset detail scroll container to top when selected item changes
  useEffect(() => {
    if (selectedKey !== null) {
      resetScrollContainer(detailScrollRef.current);
    }
  }, [selectedKey]);
  const queueScrollRef = useRef<HTMLDivElement | null>(null);
  const focusQueueAfterPageChangeRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reset queue scroll container to top when switching tab, source filter, or page
  useEffect(() => {
    if (tab && sourceFilter && pagination.page >= 0) {
      resetScrollContainer(queueScrollRef.current);
      if (focusQueueAfterPageChangeRef.current) {
        focusQueueAfterPageChangeRef.current = false;
        const firstRow =
          queueScrollRef.current?.querySelector<HTMLElement>(
            'button[data-open-item-row][aria-current="true"]',
          ) ?? queueScrollRef.current?.querySelector<HTMLElement>("button[data-open-item-row]");
        firstRow?.focus();
      }
    }
  }, [tab, sourceFilter, pagination.page]);
  const bandRefs = useRef<Partial<Record<InboxBand, HTMLElement | null>>>({});

  const bandLabels: Record<InboxBand, string> = {
    recent: gt`Since your last visit`,
    decisions: gt`Decisions & reviews`,
    unread: gt`Still unread`,
    earlier: gt`Earlier`,
    now: gt({ context: "priority band, urgent" })`Now`,
    today: gt({ context: "priority band, normal" })`Today`,
    upcoming: gt`Upcoming`,
    undated: gt`Undated`,
    low: gt({ context: "priority band, low" })`Can wait`,
  };

  const nonEmptyBands = sections.filter(
    ({ band, rows }) => rows.length > 0 || collapsedBands.has(band),
  );

  const jumpToBand = (band: InboxBand) => {
    onJumpToBand(band);
    requestAnimationFrame(() => {
      bandRefs.current[band]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  const toggleActivityEvidence = (id: string) => {
    setExpandedActivityIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const tabHasItems =
    tab === "needs-you"
      ? waitingSection != null || nonEmptyBands.length > 0
      : tab !== "done"
        ? flatRows.length > 0
        : doneProjection.entries.length > 0 ||
          doneProjection.activity.length > 0 ||
          doneProjection.filteredOutUnattributedActivityCount > 0;

  const emptyMessage = viewFiltered
    ? gt`No items match these filters.`
    : sourceFilter !== "all"
      ? gt`No items from ${{ source: sourceFilterLabel }} here.`
      : tab === "needs-you"
        ? gt`Nothing needs you right now. Add what you need to follow up on.`
        : tab === "in-progress"
          ? gt`Nothing in progress right now. Start an agent or mark an item In progress.`
          : tab === "waiting"
            ? gt`Nothing waiting on others.`
            : tab === "snoozed"
              ? gt`Nothing snoozed right now.`
              : tab === "all-open"
                ? gt`Nothing open right now.`
                : gt`Nothing completed in the last 7 days.`;

  const renderOpenCompactRow = (item: OpenItem, doneEntry?: DoneItemEntry, worker?: string) => {
    const itemEnvId = resolveEnvironmentId(item);
    const subject = openItemDisplayTitle(item);
    const title = worker ? subject.slice(worker.length).trim() : subject;
    const key = openItemSelectionKey(itemEnvId, item.id);
    const isSelected = key === selectedKey;
    const isDone = item.status === "done";
    const change = changeOf(item);
    const snoozed = isOpenItemSnoozed(item, now);
    const preview =
      !worker && !isDone && !item.checklist && !item.inProgressAt && !snoozed
        ? openItemPreview(item, getFormattingLocale())
        : null;
    const inProgress = isOpenItemInProgress(item, now);
    const rowWorkStatus = inProgress ? workStatusOf(item) : null;
    const canWrite = actions.canWriteItem ? actions.canWriteItem(item.id) : actions.canWrite;
    const sourceKind = item.source?.kind ?? null;
    const showQuickActions =
      canWrite &&
      selection === null &&
      (isDone ||
        !item.archivedAt ||
        (itemEnvId && monitoringFeatureEnvironmentIds.includes(itemEnvId)));
    const snoozeOpen = snoozeMenuTarget?.kind === "row" && snoozeMenuTarget.key === key;
    const sourceLabel = !item.source
      ? gt`T3 agent`
      : item.source.kind === "custom"
        ? item.source.label
        : OPEN_ITEM_SOURCE_NAMES[item.source.kind];

    const runQuickRemoval = (mutation: () => Promise<boolean>) => {
      const token = isSelected ? onBeforeRemoveSelected(key) : null;
      void mutation().then((ok) => {
        if (token !== null) onAfterRemoveSelected(key, ok, token);
      });
    };

    return (
      <li
        key={key}
        data-open-item-key={key}
        className={cn(
          "group grid min-w-0 grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center px-2.5 transition-colors first:rounded-t-md last:rounded-b-md",
          isSelected ? "rounded-md bg-accent" : "hover:rounded-md hover:bg-accent/60",
        )}
      >
        {selection?.canSelect(item) ? (
          <Checkbox
            className="me-1.5"
            aria-label={gt`Select ${{ title: item.title }}`}
            disabled={selection.busy}
            checked={selection.checked(item)}
            onCheckedChange={() => selection.toggle(item)}
          />
        ) : null}
        <button
          ref={(element) => registerRowButton(key, element)}
          type="button"
          data-open-item-row=""
          aria-current={isSelected ? "true" : undefined}
          onClick={() => onSelect(key, true)}
          className={cn(
            "col-start-2 col-end-5 row-start-1 grid min-w-0 cursor-pointer grid-cols-subgrid items-start gap-x-2.5 gap-y-0.5 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
            worker ? "py-1.5" : "py-2.5",
          )}
        >
          {worker && item.source?.kind === "jira" ? (
            <span className="row-span-2 self-center text-xs text-muted-foreground tabular-nums">
              {item.source?.conversationKey}
            </span>
          ) : (
            <OpenItemSourceIcon
              source={sourceKind}
              className={cn(
                "row-span-2 mt-0.5 size-4",
                isSelected ? "text-foreground" : "text-muted-foreground",
              )}
            />
          )}
          <span className="flex min-w-0 items-center gap-1.5">
            {worker && <span className="sr-only">{worker}</span>}
            {worker && change && (
              <span className="size-1.5 shrink-0 rounded-full bg-primary">
                <span className="sr-only">{change === "new" ? gt`New` : gt`Changed`}</span>
              </span>
            )}
            {isDone ? (
              <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
            ) : null}
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-sm leading-snug",
                isDone
                  ? "text-muted-foreground"
                  : isSelected
                    ? "font-medium text-foreground"
                    : "text-foreground",
              )}
            >
              {title}
            </span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {!worker && change !== null ? (
              <span className="size-1.5 shrink-0 rounded-full bg-primary">
                <span className="sr-only">{change === "new" ? gt`New` : gt`Changed`}</span>
              </span>
            ) : null}
            {!worker && <span className="max-w-[50%] shrink-0 truncate">{sourceLabel}</span>}
            {!worker && item.source?.kind === "jira" && title !== item.title && (
              <span className="max-w-1/3 shrink-0 truncate">{item.source.conversationKey}</span>
            )}
            {item.dueAt !== null && !isDone ? <OpenItemDueBadge item={item} now={now} /> : null}
            {preview ? (
              <>
                <span aria-hidden className="opacity-50">
                  /
                </span>
                <span aria-hidden className="min-w-0 truncate">
                  {preview}
                </span>
              </>
            ) : null}
            {item.checklist ? <OpenItemChecklistProgress checklist={item.checklist} /> : null}
            {rowWorkStatus !== null ? <OpenItemWorkStatusBadge status={rowWorkStatus} /> : null}
            {sourceKind === "custom" && !isDone && !inProgress && !snoozed ? (
              <PendingImportBadge item={item} environmentId={itemEnvId} />
            ) : null}
            {item.direction === "maybe" && !isDone ? (
              <Badge size="sm" variant="warning" className="shrink-0">
                <EyeIcon aria-hidden />
                {gt`Needs review`}
              </Badge>
            ) : null}
            {snoozed ? <OpenItemDeferralBadge item={item} /> : null}
          </span>
          <span
            className={cn(
              "col-start-3 row-span-2 row-start-1 self-center justify-self-end whitespace-nowrap text-2xs text-muted-foreground tabular-nums",
              showQuickActions &&
                (snoozeOpen
                  ? "pointer-fine:opacity-0"
                  : "pointer-fine:group-hover:opacity-0 pointer-fine:group-has-[:focus-visible]:opacity-0"),
            )}
          >
            {isDone && doneEntry
              ? doneEntry.closedBy === "agent"
                ? gt`Closed by agent · ${{ day: formatHistoryDay(doneEntry.closedAt) }}`
                : gt`Done · ${{ day: formatHistoryDay(doneEntry.closedAt) }}`
              : inProgress && item.inProgressAt != null
                ? gt`Started ${{ time: formatRelativeTimeLabel(item.inProgressAt, messages, now.getTime()) }}`
                : formatRelativeTimeLabel(
                    item.attentionAt ?? item.createdAt,
                    messages,
                    now.getTime(),
                  )}
          </span>
        </button>

        {showQuickActions ? (
          <div
            className={cn(
              "col-start-5 row-start-1 flex items-center justify-self-end gap-1 ps-1.5 pointer-fine:col-start-4",
              !snoozeOpen &&
                "pointer-fine:pointer-events-none pointer-fine:opacity-0 pointer-fine:group-hover:pointer-events-auto pointer-fine:group-hover:opacity-100 pointer-fine:group-has-[:focus-visible]:pointer-events-auto pointer-fine:group-has-[:focus-visible]:opacity-100",
            )}
          >
            {isDone ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Reopen`}
                title={gt`Reopen`}
                onClick={() =>
                  runQuickRemoval(() => actions.update({ id: item.id, status: "open" }))
                }
              >
                <RotateCcwIcon aria-hidden />
              </Button>
            ) : item.archivedAt ? (
              <OpenItemRestoreButton item={item} actions={actions} iconOnly />
            ) : snoozed ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Wake`}
                title={gt`Wake`}
                onClick={() =>
                  runQuickRemoval(() => actions.update({ id: item.id, snoozedUntil: null }))
                }
              >
                <BellRingIcon aria-hidden />
              </Button>
            ) : (
              <>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Done`}
                  title={gt`Done`}
                  onClick={() =>
                    runQuickRemoval(() => actions.update({ id: item.id, status: "done" }))
                  }
                >
                  <CheckIcon aria-hidden />
                </Button>
                <OpenItemSnoozeMenu
                  iconOnly
                  environmentId={itemEnvId}
                  open={snoozeOpen}
                  onOpenChange={(open) =>
                    onSnoozeMenuTargetChange(open ? { kind: "row", key } : null)
                  }
                  onSnooze={(snoozedUntil) =>
                    runQuickRemoval(() => actions.update({ id: item.id, snoozedUntil }))
                  }
                />
              </>
            )}
          </div>
        ) : null}
      </li>
    );
  };

  const renderRow = ({ worker, items }: OpenItemRow) => {
    const first = items[0];
    if (!worker || items.length === 1) return renderOpenCompactRow(first);
    return (
      <li key={openItemSelectionKey(resolveEnvironmentId(first), first.id)} className="py-1.5">
        <div role="group" aria-label={worker}>
          <div className="flex min-w-0 items-center gap-2 px-2.5 py-1 text-sm font-medium">
            <OpenItemSourceIcon source="jira" className="size-4 shrink-0" />
            <span className="truncate">{worker}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{gt`${{ count: items.length }} alerts`}</span>
          </div>
          <ul className="ms-4 border-s border-border/60 ps-1">
            {items.map((item) => renderOpenCompactRow(item, undefined, worker))}
          </ul>
        </div>
      </li>
    );
  };

  const kindLabels: Record<OpenItemTransition["kind"], string> = {
    closed: gt`Done`,
    reopened: gt`Reopened`,
    dismissed: gt`Dismissed`,
  };

  return (
    <div
      className={cn(
        "grid min-w-0 flex-1 grid-cols-1 [@media(min-height:28rem)]:min-h-0 [@media(min-height:28rem)]:overflow-hidden",
        !detailHidden &&
          selectedItem !== null &&
          "@min-[42rem]/open-items:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]",
      )}
      onKeyDown={onListKeyDown}
    >
      <div
        className={cn(
          "min-h-0 min-w-0 flex-col",
          detailOpen ? "hidden @min-[42rem]/open-items:flex" : "flex",
        )}
      >
        <div
          ref={queueScrollRef}
          className="min-w-0 flex-1 px-3 py-2.5 [@media(min-height:28rem)]:min-h-0 [@media(min-height:28rem)]:overflow-y-auto"
        >
          {overview && <div className="px-2 pb-2">{overview}</div>}
          {waitingSection}
          {tab === "needs-you" &&
          pagination.totalPages > 1 &&
          sections.length > 1 &&
          !sections.some(({ band }) => band === "recent" || band === "unread") ? (
            <div className="mb-1 flex flex-wrap items-center gap-1 px-2 text-xs">
              <span className="text-muted-foreground">{gt`Jump:`}</span>
              {sections.map(({ band, count }) => {
                return (
                  <Button
                    key={band}
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => jumpToBand(band)}
                  >
                    <span>{bandLabels[band]}</span>
                    <span className="text-muted-foreground tabular-nums">{count}</span>
                  </Button>
                );
              })}
            </div>
          ) : null}

          {emptyState ??
            (!tabHasItems ? (
              <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-muted-foreground text-sm">
                <p>{emptyMessage}</p>
                {viewFiltered || sourceFilter !== "all" ? (
                  <Button type="button" size="xs" variant="outline" onClick={onResetSourceFilter}>
                    {viewFiltered ? gt`Reset filters` : gt`Show all sources`}
                  </Button>
                ) : null}
              </div>
            ) : tab === "needs-you" ? (
              <div className="space-y-3">
                {nonEmptyBands.map(({ band, rows, count }) => {
                  const collapsed = collapsedBands.has(band);
                  return (
                    <section
                      key={band}
                      ref={(element) => {
                        bandRefs.current[band] = element;
                      }}
                      aria-label={bandLabels[band]}
                    >
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        onClick={() => onToggleBand(band)}
                        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left font-medium text-xs text-muted-foreground hover:text-foreground"
                      >
                        {collapsed ? (
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3.5 text-muted-foreground"
                          />
                        ) : (
                          <ChevronDownIcon aria-hidden className="size-3.5 text-muted-foreground" />
                        )}
                        <span>{bandLabels[band]}</span>
                        <span className="tabular-nums">{count}</span>
                      </button>
                      {!collapsed ? (
                        <ul className="divide-y divide-border/45">{rows.map(renderRow)}</ul>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            ) : tab !== "done" ? (
              <ul className="divide-y divide-border/45">{flatRows.map(renderRow)}</ul>
            ) : (
              <div className="grid grid-cols-1 gap-3">
                {doneProjection.entries.length > 0 ? (
                  <ul className="divide-y divide-border/45">
                    {doneProjection.entries.map((entry) => renderOpenCompactRow(entry.item, entry))}
                  </ul>
                ) : null}

                {doneProjection.activity.length > 0 ||
                doneProjection.filteredOutUnattributedActivityCount > 0 ? (
                  <section aria-label={gt`Activity`} className="mt-3 border-t border-border/60">
                    <button
                      type="button"
                      aria-expanded={activityOpen}
                      onClick={() => setActivityOpen((open) => !open)}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left font-medium text-muted-foreground text-xs transition-colors hover:bg-accent/25"
                    >
                      {activityOpen ? (
                        <ChevronDownIcon aria-hidden className="size-3.5" />
                      ) : (
                        <ChevronRightIcon aria-hidden className="size-3.5" />
                      )}
                      <span>{gt`Activity`}</span>
                      <Badge size="sm" variant="outline">
                        <span className="tabular-nums">{doneProjection.activity.length}</span>
                      </Badge>
                      <span className="ml-auto text-muted-foreground/80">
                        {gt`Reopened, dismissed & older closes`}
                      </span>
                    </button>
                    {activityOpen ? (
                      <div className="border-t border-border/50">
                        {doneProjection.activity.length > 0 ? (
                          <ul className="grid divide-y divide-border/45">
                            {doneProjection.activity.map((transition) => {
                              const closedByAgent =
                                transition.kind === "closed" && transition.closedBy === "agent";
                              const evidence = transition.evidence?.trim() ?? "";
                              const hasEvidence = evidence.length > 0;
                              const activityKey = JSON.stringify([
                                resolveTransitionEnvironmentId(transition),
                                transition.id,
                              ]);
                              const expanded = expandedActivityIds.has(activityKey);
                              const statusSummary = `${closedByAgent ? gt`Closed by agent` : kindLabels[transition.kind]} · ${formatHistoryDay(transition.createdAt)}`;
                              return (
                                <li key={activityKey} className="grid gap-1.5 px-3 py-2 text-xs">
                                  <div className="flex min-w-0 items-center gap-2">
                                    {transition.kind === "closed" ? (
                                      <CheckIcon
                                        aria-hidden
                                        className="size-3.5 shrink-0 text-success-foreground"
                                      />
                                    ) : transition.kind === "reopened" ? (
                                      <RotateCcwIcon
                                        aria-hidden
                                        className="size-3.5 shrink-0 text-info-foreground"
                                      />
                                    ) : (
                                      <XIcon
                                        aria-hidden
                                        className="size-3.5 shrink-0 text-muted-foreground"
                                      />
                                    )}
                                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                                      {transition.title}
                                    </span>
                                    {closedByAgent ? (
                                      <Badge size="sm" variant="info" className="shrink-0">
                                        <BotIcon aria-hidden />
                                        {statusSummary}
                                      </Badge>
                                    ) : (
                                      <span className="shrink-0 text-muted-foreground">
                                        {statusSummary}
                                      </span>
                                    )}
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
                                        {gt`Evidence: "${{ quote: evidence }}"`}
                                      </span>
                                      <InlineButton
                                        tone="muted"
                                        aria-expanded={expanded}
                                        onClick={() => toggleActivityEvidence(activityKey)}
                                      >
                                        {expanded ? gt`Collapse` : gt`Expand`}
                                      </InlineButton>
                                    </div>
                                  ) : null}
                                </li>
                              );
                            })}
                          </ul>
                        ) : null}
                        {doneProjection.filteredOutUnattributedActivityCount > 0 ? (
                          <p className="border-t border-border/45 px-3 py-2 text-muted-foreground text-xs">
                            {gt`History entries without a linked item are shown under All.`}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </section>
                ) : null}
              </div>
            ))}
        </div>
        {pagination.totalPages > 1 ? (
          <nav
            aria-label={gt`Pagination`}
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-2 text-xs text-muted-foreground"
          >
            <span className="tabular-nums">
              {gt`Showing ${{ start: pagination.startIndex + 1 }}–${{ end: pagination.endIndex }} of ${{ total: pagination.totalItems }}`}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={pagination.page <= 1}
                onClick={() => {
                  focusQueueAfterPageChangeRef.current = true;
                  onPageChange(pagination.page - 1);
                }}
              >
                <ChevronLeftIcon aria-hidden />
                {gt`Previous`}
              </Button>
              <span className="px-1 tabular-nums">
                {gt`${{ page: pagination.page }} / ${{ totalPages: pagination.totalPages }}`}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={pagination.page >= pagination.totalPages}
                onClick={() => {
                  focusQueueAfterPageChangeRef.current = true;
                  onPageChange(pagination.page + 1);
                }}
              >
                {gt`Next`}
                <ChevronRightIcon aria-hidden />
              </Button>
            </div>
          </nav>
        ) : null}
        {capture}
      </div>
      {!detailHidden && selectedItem !== null ? (
        <div
          ref={detailScrollRef}
          className={cn(
            "min-w-0 [@media(min-height:28rem)]:min-h-0 [@media(min-height:28rem)]:overflow-y-auto @min-[42rem]/open-items:border-s @min-[42rem]/open-items:border-border",
            !detailOpen && "hidden @min-[42rem]/open-items:block",
          )}
        >
          <div ref={detailContainerRef} data-open-item-detail-key={selectedKey ?? ""}>
            <OpenItemDetailPane
              key={selectedKey}
              item={selectedItem}
              onReview={onReview}
              inboxItems={inboxItems}
              checklistTemplates={checklistTemplates}
              monitoringHealth={
                selectedEnvironmentId &&
                monitoringFeatureEnvironmentIds.includes(selectedEnvironmentId)
                  ? (sourceHealthByEnvironment.get(selectedEnvironmentId) ?? [])
                  : undefined
              }
              itemKey={selectedKey}
              environmentId={selectedEnvironmentId}
              now={now}
              actions={actions}
              edit={edit}
              setEdit={setEdit}
              priority={selectedPriority}
              isManualPriority={selectedIsManualPriority}
              onSetPriority={onSetPriority}
              doneMeta={selectedDoneMeta}
              workStatus={selectedWorkStatus}
              snoozeMenuOpen={snoozeMenuTarget?.kind === "detail"}
              onSnoozeMenuOpenChange={(open) =>
                onSnoozeMenuTargetChange(open ? { kind: "detail" } : null)
              }
              onBack={detailOpen ? onBackToList : undefined}
              onBeforeRemoveSelected={onBeforeRemoveSelected}
              onAfterRemoveSelected={onAfterRemoveSelected}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
