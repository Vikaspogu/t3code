import {
  isOpenItemInProgress,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItem, OpenItemTransition } from "@t3tools/contracts";
import {
  BellRingIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  EyeIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { type Dispatch, type RefObject, type SetStateAction, useRef, useState } from "react";

import { cn } from "~/lib/utils";

import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  type DoneItemEntry,
  type DoneItemsProjection,
  isOpenItemUnseen,
  OPEN_ITEM_PRIORITY_ORDER,
  OPEN_ITEM_SOURCE_NAMES,
  type OpenItemPriority,
  type OpenItemsPageSlice,
  openItemSelectionKey,
  type OpenItemsSourceFilter,
  type PriorityGroupedNeedsYou,
} from "./openItemsBoard.logic";
import { OpenItemDetailPane } from "./OpenItemDetailPane";
import {
  formatHistoryDay,
  formatWhen,
  OPEN_ITEM_SOURCE_COLORS,
  type OpenItemActions,
  OpenItemDueBadge,
  OpenItemSnoozeMenu,
  OpenItemSourceIcon,
  type OpenItemTitleEdit,
  OpenItemWorkStatusBadge,
} from "./OpenItemsShared";

export type OpenItemsTab = "needs-you" | "in-progress" | "waiting" | "done";
export type OpenItemSnoozeMenuTarget =
  | { readonly kind: "detail" }
  | { readonly kind: "row"; readonly key: string };

export function OpenItemsWorkbench({
  tab,
  sourceFilter,
  needsYouByPriority,
  needsYouBandTotals,
  pagination,
  onPageChange,
  onJumpToBand,
  inProgressItems,
  workStatusOf,
  waitingItems,
  doneProjection,
  snoozedItems,
  selectedItem,
  selectedKey,
  selectedEnvironmentId,
  selectedPriority,
  selectedIsManualPriority,
  selectedDoneMeta,
  selectedWorkStatus,
  detailOpen,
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
  onBeforeRemoveSelected,
  onAfterRemoveSelected,
  registerRowButton,
  onListKeyDown,
  unseenBaselineByEnvironment,
}: {
  readonly tab: OpenItemsTab;
  readonly sourceFilter: OpenItemsSourceFilter;
  readonly needsYouByPriority: PriorityGroupedNeedsYou;
  readonly needsYouBandTotals: Readonly<Record<OpenItemPriority, number>>;
  readonly pagination: OpenItemsPageSlice<unknown>;
  readonly onPageChange: (page: number) => void;
  readonly onJumpToBand: (band: OpenItemPriority) => void;
  readonly inProgressItems: ReadonlyArray<OpenItem>;
  readonly workStatusOf: (item: OpenItem) => OpenItemWorkStatus | null;
  readonly waitingItems: ReadonlyArray<OpenItem>;
  readonly doneProjection: DoneItemsProjection;
  readonly snoozedItems: ReadonlyArray<OpenItem>;
  readonly selectedItem: OpenItem | null;
  readonly selectedKey: string | null;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedPriority: OpenItemPriority | null;
  readonly selectedIsManualPriority: boolean;
  readonly selectedDoneMeta: DoneItemEntry | null;
  readonly selectedWorkStatus: OpenItemWorkStatus | null;
  readonly detailOpen: boolean;
  readonly collapsedBands: ReadonlySet<OpenItemPriority>;
  readonly onToggleBand: (band: OpenItemPriority) => void;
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
  readonly onBeforeRemoveSelected: (key: string) => number;
  readonly onAfterRemoveSelected: (key: string, ok: boolean, token: number) => void;
  readonly registerRowButton: (key: string, element: HTMLButtonElement | null) => void;
  readonly onListKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  readonly unseenBaselineByEnvironment?: Readonly<Record<string, number>>;
}) {
  const gt = useGT();
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [expandedActivityIds, setExpandedActivityIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const bandRefs = useRef<Partial<Record<OpenItemPriority, HTMLElement | null>>>({});

  const priorityMeta: Record<
    OpenItemPriority,
    {
      readonly label: string;
      readonly dotClass: string;
      readonly badgeVariant: "error" | "warning" | "secondary";
    }
  > = {
    now: {
      label: gt({ context: "priority band, urgent" })`Now`,
      dotClass: "bg-destructive",
      badgeVariant: "error",
    },
    today: {
      label: gt({ context: "priority band, normal" })`Today`,
      dotClass: "bg-warning",
      badgeVariant: "warning",
    },
    low: {
      label: gt({ context: "priority band, low" })`Can wait`,
      dotClass: "bg-info",
      badgeVariant: "secondary",
    },
  };

  const nonEmptyBands = OPEN_ITEM_PRIORITY_ORDER.filter(
    (band) =>
      needsYouByPriority[band].length > 0 ||
      (collapsedBands.has(band) && needsYouBandTotals[band] > 0),
  );
  const jumpableBands = OPEN_ITEM_PRIORITY_ORDER.filter((band) => needsYouBandTotals[band] > 0);

  const jumpToBand = (band: OpenItemPriority) => {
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
      ? nonEmptyBands.length > 0
      : tab === "in-progress"
        ? inProgressItems.length > 0
        : tab === "waiting"
          ? waitingItems.length > 0
          : doneProjection.entries.length > 0 ||
            doneProjection.activity.length > 0 ||
            doneProjection.filteredOutUnattributedActivityCount > 0;

  const sourceFilterLabel =
    sourceFilter === "all"
      ? ""
      : sourceFilter === "t3"
        ? gt`T3 agent`
        : OPEN_ITEM_SOURCE_NAMES[sourceFilter];

  const emptyMessage =
    sourceFilter !== "all"
      ? gt`No items from ${{ source: sourceFilterLabel }} here.`
      : tab === "needs-you"
        ? gt`Nothing needs you right now. Add what you need to follow up on.`
        : tab === "in-progress"
          ? gt`Nothing in progress right now. Start an agent or mark an item In progress.`
          : tab === "waiting"
            ? gt`Nothing waiting on others.`
            : gt`Nothing completed in the last 7 days.`;

  const renderOpenCompactRow = (item: OpenItem, doneEntry?: DoneItemEntry) => {
    const itemEnvId = resolveEnvironmentId(item);
    const key = openItemSelectionKey(itemEnvId, item.id);
    const isSelected = key === selectedKey;
    const isDone = item.status === "done";
    const baselineMs =
      unseenBaselineByEnvironment !== undefined
        ? (unseenBaselineByEnvironment[itemEnvId ?? "__default__"] ?? null)
        : null;
    const isNew = isOpenItemUnseen(item, baselineMs, now);
    const snoozed = item.snoozedUntil !== null && Date.parse(item.snoozedUntil) > now.getTime();
    const inProgress = isOpenItemInProgress(item, now);
    const rowWorkStatus = inProgress ? workStatusOf(item) : null;
    const canWrite = actions.canWriteItem ? actions.canWriteItem(item.id) : actions.canWrite;
    const sourceKind = item.source?.kind ?? null;
    const sourceLabel = sourceKind === null ? gt`T3 agent` : OPEN_ITEM_SOURCE_NAMES[sourceKind];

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
          "group relative flex min-w-0 items-center gap-2 border-b border-border/45 px-3 py-2 transition-colors last:border-b-0",
          isSelected
            ? "bg-accent/55 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary"
            : "hover:bg-accent/25",
        )}
      >
        <button
          ref={(element) => registerRowButton(key, element)}
          type="button"
          aria-current={isSelected ? "true" : undefined}
          onClick={() => onSelect(key, true)}
          className="grid min-w-0 flex-1 grid-cols-1 gap-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {isDone ? (
              <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
            ) : null}
            <span
              className={cn(
                "min-w-0 flex-1 truncate font-medium text-sm leading-snug",
                isDone ? "text-muted-foreground line-through" : "text-foreground",
              )}
            >
              {item.title}
            </span>
            {isNew ? (
              <Badge size="sm" variant="info" className="shrink-0">
                {gt`New`}
              </Badge>
            ) : null}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
            <span className="inline-flex shrink-0 items-center gap-1">
              <span
                aria-hidden
                className="inline-flex shrink-0 items-center"
                style={
                  sourceKind !== null ? { color: OPEN_ITEM_SOURCE_COLORS[sourceKind] } : undefined
                }
              >
                <OpenItemSourceIcon source={sourceKind} className="size-3" />
              </span>
              <span>{sourceLabel}</span>
            </span>
            {isDone && doneEntry ? (
              <span className="shrink-0 tabular-nums">
                {doneEntry.closedBy === "agent"
                  ? gt`Closed by agent · ${{ day: formatHistoryDay(doneEntry.closedAt) }}`
                  : gt`Done · ${{ day: formatHistoryDay(doneEntry.closedAt) }}`}
              </span>
            ) : inProgress && item.inProgressAt != null ? (
              <span className="shrink-0 tabular-nums">
                {gt`Started ${{ time: formatRelativeTimeLabel(item.inProgressAt, now.getTime()) }}`}
              </span>
            ) : (
              <span className="shrink-0 tabular-nums">
                {formatRelativeTimeLabel(item.createdAt, now.getTime())}
              </span>
            )}
            {rowWorkStatus !== null ? <OpenItemWorkStatusBadge status={rowWorkStatus} /> : null}
            {item.direction === "maybe" && !isDone ? (
              <Badge size="sm" variant="warning" className="shrink-0">
                <EyeIcon aria-hidden />
                {gt`Needs review`}
              </Badge>
            ) : null}
            {item.dueAt !== null && !isDone ? <OpenItemDueBadge item={item} now={now} /> : null}
            {snoozed && item.snoozedUntil !== null ? (
              <Badge size="sm" variant="outline" className="shrink-0">
                <ClockIcon aria-hidden />
                {gt`Until ${{ time: formatWhen(item.snoozedUntil) }}`}
              </Badge>
            ) : null}
          </span>
        </button>

        {canWrite ? (
          <div
            className={cn(
              "flex shrink-0 items-center gap-1 transition-opacity",
              isSelected || (snoozeMenuTarget?.kind === "row" && snoozeMenuTarget.key === key)
                ? "opacity-100"
                : "opacity-100 @min-[42rem]/open-items:opacity-0 @min-[42rem]/open-items:group-hover:opacity-100 @min-[42rem]/open-items:group-focus-within:opacity-100",
            )}
          >
            {isDone ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  runQuickRemoval(() => actions.update({ id: item.id, status: "open" }))
                }
              >
                <RotateCcwIcon aria-hidden />
                {gt`Reopen`}
              </Button>
            ) : snoozed ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  runQuickRemoval(() => actions.update({ id: item.id, snoozedUntil: null }))
                }
              >
                <BellRingIcon aria-hidden />
                {gt`Wake`}
              </Button>
            ) : (
              <>
                <Button
                  size="xs"
                  variant="success-outline"
                  onClick={() =>
                    runQuickRemoval(() => actions.update({ id: item.id, status: "done" }))
                  }
                >
                  <CheckIcon aria-hidden />
                  {gt`Done`}
                </Button>
                <OpenItemSnoozeMenu
                  itemId={item.id}
                  environmentId={itemEnvId}
                  actions={actions}
                  open={snoozeMenuTarget?.kind === "row" && snoozeMenuTarget.key === key}
                  onOpenChange={(open) =>
                    onSnoozeMenuTargetChange(open ? { kind: "row", key } : null)
                  }
                  size="xs"
                  variant="warning-outline"
                  onSnoozeRequested={isSelected ? () => onBeforeRemoveSelected(key) : undefined}
                  onSnoozeSettled={
                    isSelected
                      ? (ok, token) => {
                          if (token !== undefined) {
                            onAfterRemoveSelected(key, ok, token);
                          }
                        }
                      : undefined
                  }
                />
              </>
            )}
          </div>
        ) : null}
      </li>
    );
  };

  const kindLabels: Record<OpenItemTransition["kind"], string> = {
    closed: gt`Done`,
    reopened: gt`Reopened`,
    dismissed: gt`Dismissed`,
  };

  return (
    <div className="grid min-w-0 grid-cols-1 gap-3">
      {tab === "needs-you" && jumpableBands.length > 1 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">{gt`Jump:`}</span>
          {jumpableBands.map((band) => {
            const meta = priorityMeta[band];
            return (
              <Button
                key={band}
                type="button"
                size="xs"
                variant="ghost-muted"
                onClick={() => jumpToBand(band)}
              >
                <span aria-hidden className={cn("size-1.5 rounded-full", meta.dotClass)} />
                <span>{meta.label}</span>
                <span className="text-muted-foreground tabular-nums">
                  {needsYouBandTotals[band]}
                </span>
              </Button>
            );
          })}
        </div>
      ) : null}

      {!tabHasItems && selectedItem === null ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-border/60 border-dashed px-4 py-8 text-center text-muted-foreground text-sm">
          <p>{emptyMessage}</p>
          {sourceFilter !== "all" ? (
            <Button type="button" size="xs" variant="outline" onClick={onResetSourceFilter}>
              {gt`Show all sources`}
            </Button>
          ) : null}
        </div>
      ) : (
        <div
          className="grid min-w-0 grid-cols-1 gap-3.5 @min-[42rem]/open-items:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] @min-[42rem]/open-items:items-start"
          onKeyDown={onListKeyDown}
        >
          <div
            className={cn("min-w-0", detailOpen ? "hidden @min-[42rem]/open-items:block" : "block")}
          >
            {!tabHasItems ? (
              <div className="flex flex-col items-center gap-2 rounded-xl border border-border/60 border-dashed px-4 py-8 text-center text-muted-foreground text-sm">
                <p>{emptyMessage}</p>
                {sourceFilter !== "all" ? (
                  <Button type="button" size="xs" variant="outline" onClick={onResetSourceFilter}>
                    {gt`Show all sources`}
                  </Button>
                ) : null}
              </div>
            ) : tab === "needs-you" ? (
              <div className="overflow-hidden rounded-xl border border-border/70 bg-card/30">
                {nonEmptyBands.map((band) => {
                  const items = needsYouByPriority[band];
                  const meta = priorityMeta[band];
                  const collapsed = collapsedBands.has(band);
                  return (
                    <section
                      key={band}
                      ref={(element) => {
                        bandRefs.current[band] = element;
                      }}
                      aria-label={meta.label}
                      className="border-b border-border/60 last:border-b-0"
                    >
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        onClick={() => onToggleBand(band)}
                        className="flex w-full items-center gap-2 bg-muted/25 px-3 py-2 text-left font-medium text-xs transition-colors hover:bg-muted/40"
                      >
                        {collapsed ? (
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3.5 text-muted-foreground"
                          />
                        ) : (
                          <ChevronDownIcon aria-hidden className="size-3.5 text-muted-foreground" />
                        )}
                        <span aria-hidden className={cn("size-1.5 rounded-full", meta.dotClass)} />
                        <span className="text-foreground">{meta.label}</span>
                        <Badge size="sm" variant={meta.badgeVariant}>
                          <span className="tabular-nums">{needsYouBandTotals[band]}</span>
                        </Badge>
                      </button>
                      {!collapsed ? (
                        <ul className="grid grid-cols-1">
                          {items.map((item) => renderOpenCompactRow(item))}
                        </ul>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            ) : tab === "in-progress" ? (
              <div className="overflow-hidden rounded-xl border border-border/70 bg-card/30">
                <ul className="grid grid-cols-1">
                  {inProgressItems.map((item) => renderOpenCompactRow(item))}
                </ul>
              </div>
            ) : tab === "waiting" ? (
              <div className="overflow-hidden rounded-xl border border-border/70 bg-card/30">
                <ul className="grid grid-cols-1">
                  {waitingItems.map((item) => renderOpenCompactRow(item))}
                </ul>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3">
                {doneProjection.entries.length > 0 ? (
                  <div className="overflow-hidden rounded-xl border border-border/70 bg-card/30">
                    <ul className="grid grid-cols-1">
                      {doneProjection.entries.map((entry) =>
                        renderOpenCompactRow(entry.item, entry),
                      )}
                    </ul>
                  </div>
                ) : null}

                {doneProjection.activity.length > 0 ||
                doneProjection.filteredOutUnattributedActivityCount > 0 ? (
                  <section
                    aria-label={gt`Activity`}
                    className="overflow-hidden rounded-xl border border-border/65 bg-card/25"
                  >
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
                              const expanded = expandedActivityIds.has(transition.id);
                              const statusSummary = `${closedByAgent ? gt`Closed by agent` : kindLabels[transition.kind]} · ${formatHistoryDay(transition.createdAt)}`;
                              return (
                                <li key={transition.id} className="grid gap-1.5 px-3 py-2 text-xs">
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
                                        onClick={() => toggleActivityEvidence(transition.id)}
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
            )}
            {pagination.totalPages > 1 ? (
              <nav
                aria-label={gt`Pagination`}
                className="mt-2.5 flex flex-wrap items-center justify-between gap-2 px-1 text-muted-foreground text-xs"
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
                    onClick={() => onPageChange(pagination.page - 1)}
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
                    onClick={() => onPageChange(pagination.page + 1)}
                  >
                    {gt`Next`}
                    <ChevronRightIcon aria-hidden />
                  </Button>
                </div>
              </nav>
            ) : null}
          </div>

          <div
            ref={detailContainerRef}
            data-open-item-detail-key={selectedKey ?? ""}
            className={cn(
              "min-w-0 @min-[42rem]/open-items:sticky @min-[42rem]/open-items:top-4",
              detailOpen ? "block" : "hidden @min-[42rem]/open-items:block",
            )}
          >
            <OpenItemDetailPane
              item={selectedItem}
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
      )}

      {snoozedItems.length > 0 ? (
        <section
          aria-label={gt`Snoozed`}
          className={cn(
            "overflow-hidden rounded-xl border border-border/65 bg-card/25",
            detailOpen && "hidden @min-[42rem]/open-items:block",
          )}
        >
          <button
            type="button"
            aria-expanded={snoozedOpen}
            onClick={() => setSnoozedOpen((open) => !open)}
            className="flex w-full items-center gap-2 px-3 py-2 text-left font-medium text-muted-foreground text-xs transition-colors hover:bg-accent/25"
          >
            {snoozedOpen ? (
              <ChevronDownIcon aria-hidden className="size-3.5" />
            ) : (
              <ChevronRightIcon aria-hidden className="size-3.5" />
            )}
            <ClockIcon aria-hidden className="size-3.5" />
            <span>{gt`Snoozed`}</span>
            <Badge size="sm" variant="outline">
              <span className="tabular-nums">{snoozedItems.length}</span>
            </Badge>
            <span className="ml-auto text-muted-foreground/80">
              {gt`Hidden from Needs you until wake time`}
            </span>
          </button>
          {snoozedOpen ? (
            <ul className="grid grid-cols-1 border-t border-border/50">
              {snoozedItems.map((item) => renderOpenCompactRow(item))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
