import {
  agentsWaiting,
  isOpenItemInProgress,
  isOpenItemSnoozed,
  openItemsWeek,
  openItemWorkNeedsAttention,
} from "@t3tools/client-runtime/state/open-items";
import { type EnvironmentId, type OpenItem, type ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BarChart3Icon,
  ChevronDownIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  HelpCircleIcon,
  ListFilterIcon,
  PanelRightIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { OpenItemAddForm } from "./OpenItemAddForm";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { cn } from "~/lib/utils";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useOpenItemPreferences } from "../../state/openItemsPreferences";
import { lookupOpenItemsLastSeenAt, useOpenItemReviews } from "../../state/openItemsSeen";
import { useThreadShells, useVisibleThreadShells } from "../../state/entities";
import {
  useOpenItemActions,
  useOpenItems,
  useOpenItemsClock,
  useOpenItemsSourceHealthClock,
} from "../../state/openItems";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Kbd } from "../ui/kbd";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  buildDoneItemsProjection,
  filterOpenItemsBySource,
  groupOpenItemsBoard,
  OPEN_ITEMS_PAGE_SIZE,
  inboxAttention,
  openItemWorkStatusLookup,
  openItemRows,
  type OpenItemRow,
  newestRequestFirst,
  sourceLabels,
  type InboxBand,
  type OpenItemPriority,
  openItemSelectionKey,
  openItemsFilterOrigins,
  classifyOpenItemPriority,
  type OpenItemsSourceFilter,
  type OpenItemsPageSlice,
  paginateOpenItems,
  pickNextSelectionKey,
  resolveOpenItemPriority,
  setOpenItemPriorityOverride,
  summarizeFailingSources,
} from "./openItemsBoard.logic";
import {
  formatRetryDuration,
  type OpenItemActions,
  OpenItemsOverview,
  OpenItemsSectionHeader,
  OpenItemSourceIcon,
  OpenItemsSourceHealth,
  OpenItemThreadLink,
  type OpenItemTitleEdit,
} from "./OpenItemsShared";
import { OpenItemSearch } from "./OpenItemSearch";
import { OpenItemBriefing } from "./OpenItemBriefing";
import { OpenItemRules } from "./OpenItemRules";
import { useOpenItemSelection } from "./OpenItemSelection";
import { DEFAULT_INBOX_FILTERS, type InboxFilters, OpenItemViews } from "./OpenItemViews";
import {
  type OpenItemSnoozeMenuTarget,
  type OpenItemsTab,
  OpenItemsWorkbench,
} from "./OpenItemsWorkbench";

const TAB_ORDER: ReadonlyArray<OpenItemsTab> = [
  "needs-you",
  "all-open",
  "in-progress",
  "waiting",
  "snoozed",
  "done",
];

interface RemovalIntent {
  readonly token: number;
  readonly key: string;
  readonly previousOrder: ReadonlyArray<string>;
  readonly confirmed: boolean;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (
    target.closest(
      "input, textarea, select, [contenteditable='true'], [data-open-item-checklist-editor]",
    )
  )
    return true;
  if (target.closest("[role='menu'], [role='dialog']:not([data-app-modal]), [role='alertdialog']"))
    return true;
  return false;
}

interface OpenItemsPageProps {
  readonly briefing?: string | undefined;
  readonly draftThreadId: ThreadId | null;
  readonly focusItem?: string | undefined;
  readonly initialTab?: OpenItemsTab | undefined;
  readonly onClearUrlTab?: (() => void) | undefined;
}

export function OpenItemsPage(props: OpenItemsPageProps) {
  const openItems = useOpenItems();
  // A draft, editor or Slack dialog must never follow the user to another server.
  return (
    <OpenItemsBoard
      key={JSON.stringify([openItems.environmentId, openItems.environmentIds])}
      {...props}
      openItems={openItems}
      draftThreadId={openItems.canLinkPrimaryThread ? props.draftThreadId : null}
    />
  );
}

function OpenItemsBoard({
  briefing,
  draftThreadId,
  focusItem,
  initialTab,
  onClearUrlTab,
  openItems,
}: OpenItemsPageProps & { readonly openItems: ReturnType<typeof useOpenItems> }) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const {
    environmentId,
    environmentIds: scopeEnvironmentIds,
    enabled,
    unavailable,
    items: allItems,
    itemEnvironmentById,
    transitions: allTransitions,
    sourceHealth: allSourceHealth,
    sourceHealthByEnvironment,
    loadedEnvironmentIds,
    slackSocketByEnvironment,
    error,
    isPending,
  } = openItems;
  const [filters, setFilters] = useState<InboxFilters>(DEFAULT_INBOX_FILTERS);
  const hosts = filters.environmentId === null ? scopeEnvironmentIds : [filters.environmentId];
  const scopeEnvironmentSet = new Set(hosts);
  const featureHosts = (openItems.inboxFeatureEnvironmentIds ?? []).filter((id) =>
    scopeEnvironmentSet.has(id),
  );
  const resolveEnvironmentId = (item: OpenItem): EnvironmentId | null =>
    openItems.itemEnvironmentByObject?.get(item) ??
    itemEnvironmentById?.get(item.id) ??
    environmentId;
  const resolveTransitionEnvironmentId = (entry: (typeof allTransitions)[number]) =>
    openItems.transitionEnvironmentByObject?.get(entry) ?? environmentId;
  const items =
    filters.environmentId === null
      ? allItems
      : allItems.filter((item) => resolveEnvironmentId(item) === filters.environmentId);
  const transitions =
    filters.environmentId === null
      ? allTransitions
      : allTransitions.filter(
          (entry) => resolveTransitionEnvironmentId(entry) === filters.environmentId,
        );
  const sourceHealth =
    filters.environmentId === null
      ? allSourceHealth
      : (sourceHealthByEnvironment.get(filters.environmentId) ?? []);
  const threads = useVisibleThreadShells(enabled).filter((thread) =>
    scopeEnvironmentSet.has(thread.environmentId),
  );
  const allThreads = useThreadShells(enabled).filter((thread) =>
    scopeEnvironmentSet.has(thread.environmentId),
  );
  const preferences = useOpenItemPreferences(
    openItems.preferenceEnvironmentIds,
    allItems,
    resolveEnvironmentId,
  );
  const { overrides: priorityOverrides, rules } = preferences;
  const now = useOpenItemsClock(items, threads, priorityOverrides);
  const priorityFor = (item: OpenItem, overrides = priorityOverrides) => {
    const owner = resolveEnvironmentId(item);
    return resolveOpenItemPriority(
      item,
      now,
      overrides[openItemSelectionKey(owner, item.id)],
      rules,
      owner,
    );
  };
  const sourceHealthNow = useOpenItemsSourceHealthClock(sourceHealth);
  const { baseline, changeOf, markReviewed } = useOpenItemReviews(
    items,
    loadedEnvironmentIds.filter((id) => scopeEnvironmentSet.has(id)),
    resolveEnvironmentId,
    now,
    preferences,
  );
  const mutations = useOpenItemActions(environmentId, itemEnvironmentById, scopeEnvironmentIds);
  const actions: OpenItemActions = {
    ...mutations,
    update: (input, onSuccess) =>
      mutations.update(input, (updated) => {
        if (
          input.title !== undefined ||
          input.dueAt !== undefined ||
          input.repeat !== undefined ||
          input.counterparty !== undefined ||
          input.checkBackAt !== undefined ||
          input.watch !== undefined ||
          input.checklist !== undefined ||
          input.archived !== undefined
        ) {
          markReviewed([updated]);
        }
        onSuccess?.(updated);
      }),
  };

  const [tabState, setTabState] = useState<{
    readonly syncedInitialTab: OpenItemsTab | undefined;
    readonly explicitTab: OpenItemsTab | null;
    readonly pendingUrlClear: boolean;
  }>({
    syncedInitialTab: initialTab,
    explicitTab: null,
    pendingUrlClear: false,
  });
  const [sourceFilter, setSourceFilter] = useState<OpenItemsSourceFilter>("all");
  const [page, setPage] = useState(1);
  const routeTabChanged = tabState.syncedInitialTab !== initialTab;
  if (routeTabChanged) {
    if (tabState.pendingUrlClear && initialTab === undefined) {
      setTabState({
        syncedInitialTab: undefined,
        explicitTab: tabState.explicitTab,
        pendingUrlClear: false,
      });
    } else {
      setTabState({
        syncedInitialTab: initialTab,
        explicitTab: null,
        pendingUrlClear: false,
      });
      if (sourceFilter !== "all") setSourceFilter("all");
      if (page !== 1) setPage(1);
    }
  }
  const explicitTab = routeTabChanged
    ? tabState.pendingUrlClear && initialTab === undefined
      ? tabState.explicitTab
      : null
    : tabState.explicitTab;
  const [selectedKey, setSelectedKey] = useState<string | null>(focusItem ?? null);
  const [detailOpen, setDetailOpen] = useState(focusItem !== undefined);
  const [collapsedOverride, setCollapsedBands] = useState<ReadonlySet<InboxBand>>();
  const [snoozeMenuTarget, setSnoozeMenuTarget] = useState<OpenItemSnoozeMenuTarget | null>(null);
  const [edit, setEdit] = useState<OpenItemTitleEdit | null>(null);
  const [removalIntent, setRemovalIntent] = useState<RemovalIntent | null>(null);

  const captureHost = draftThreadId === null ? filters.environmentId : null;
  const canCapture =
    actions.canWrite && (captureHost === null || actions.addEnvironmentIds.includes(captureHost));
  const [detailHidden, setDetailHidden] = useState(false);
  const detailContainerRef = useRef<HTMLDivElement | null>(null);
  const rowButtonsRef = useRef(new Map<string, HTMLButtonElement>());
  const tabButtonsRef = useRef<Partial<Record<OpenItemsTab, HTMLButtonElement | null>>>({});
  const statusMenuRef = useRef<HTMLButtonElement | null>(null);
  const visibleTabControl = (tab: OpenItemsTab) =>
    statusMenuRef.current?.getClientRects().length
      ? statusMenuRef.current
      : tabButtonsRef.current[tab];
  const removalTokenRef = useRef(0);
  const pendingRemovalsRef = useRef(
    new Map<
      number,
      {
        readonly token: number;
        readonly navVersion: number;
        readonly key: string;
        readonly element: Element | null;
        readonly inDetail: boolean;
      }
    >(),
  );
  const navigationVersionRef = useRef(0);

  const focusedItem =
    focusItem === undefined
      ? undefined
      : items.find(
          (item) => openItemSelectionKey(resolveEnvironmentId(item), item.id) === focusItem,
        );
  const activeTab =
    explicitTab ??
    (focusedItem?.status === "done"
      ? "done"
      : focusedItem && isOpenItemSnoozed(focusedItem, now)
        ? "snoozed"
        : focusedItem !== undefined && isOpenItemInProgress(focusedItem, now)
          ? "in-progress"
          : focusedItem?.direction === "waiting_on_other"
            ? "waiting"
            : (initialTab ?? "needs-you"));

  const workStatusOf = openItemWorkStatusLookup(allThreads, resolveEnvironmentId);

  const origins = openItemsFilterOrigins(items, sourceHealth);
  const labels = sourceLabels(items, sourceHealth);
  const effectiveFilter =
    sourceFilter === "all" || origins.includes(sourceFilter) ? sourceFilter : "all";
  const hasItemFilters = filters.deadline !== "all" || filters.changes !== "all";
  const matchesView = (item: OpenItem, view: InboxFilters) =>
    (view.deadline === "all" || classifyOpenItemPriority(item, now) === view.deadline) &&
    (view.changes === "all" || changeOf(item) === view.changes);
  const viewItems = hasItemFilters ? items.filter((item) => matchesView(item, filters)) : items;
  const viewKeys = hasItemFilters
    ? new Set(viewItems.map((item) => openItemSelectionKey(resolveEnvironmentId(item), item.id)))
    : null;
  const filteredItems = filterOpenItemsBySource(viewItems, effectiveFilter);
  const board = groupOpenItemsBoard(filteredItems, now, { workStatusOf });
  const inProgressHasAttention = board.inProgress.some((item) =>
    openItemWorkNeedsAttention(workStatusOf(item)),
  );
  const agentRequests = agentsWaiting(threads, now);
  const rawWaitingThreads =
    !hasItemFilters && (effectiveFilter === "all" || effectiveFilter === "t3") ? agentRequests : [];
  const getInbox = (
    overrides = priorityOverrides,
    scopedBoard = board,
    waiting = rawWaitingThreads,
  ) =>
    inboxAttention(scopedBoard, now, {
      legacyPriorities: openItems.preferenceEnvironmentIds.length === 0,
      overrides,
      rules,
      resolveEnvironmentId,
      workStatusOf,
      waiting,
      lastSeen: (item) => lookupOpenItemsLastSeenAt(baseline, resolveEnvironmentId(item)),
      changeOf,
    });
  const inbox = getInbox();
  const collapsedBands =
    collapsedOverride ??
    new Set<InboxBand>(focusedItem && inbox.earlier.includes(focusedItem) ? [] : ["earlier"]);
  const sections =
    activeTab !== "needs-you"
      ? []
      : inbox.sections.map(({ band, items }) => ({
          band,
          count: items.length,
          rows: openItemRows(items, now, resolveEnvironmentId, band),
        }));
  const doneProjection = buildDoneItemsProjection({
    items: viewItems,
    transitions:
      viewKeys === null
        ? transitions
        : transitions.filter((entry) =>
            viewKeys.has(openItemSelectionKey(resolveTransitionEnvironmentId(entry), entry.itemId)),
          ),
    resolveTransitionEnvironmentId,
    now,
    sourceFilter: effectiveFilter,
    resolveEnvironmentId,
  });
  const failingSources = summarizeFailingSources(sourceHealth, sourceHealthNow);

  const flatItems =
    activeTab === "in-progress"
      ? board.inProgress
      : activeTab === "waiting"
        ? board.waiting
        : activeTab === "snoozed"
          ? board.later
          : activeTab === "all-open"
            ? [...board.needsYou, ...board.inProgress, ...board.waiting, ...board.later].sort(
                newestRequestFirst,
              )
            : [];
  // Page by row so a worker and all its tickets stay together. Selection and counts use tickets.
  const rows: readonly OpenItemRow[] =
    activeTab === "needs-you"
      ? sections.flatMap(({ band, rows }) => (collapsedBands.has(band) ? [] : rows))
      : activeTab === "done"
        ? doneProjection.entries.map(({ item }) => ({ worker: null, items: [item] }))
        : openItemRows(flatItems, now, resolveEnvironmentId);
  const rowPage = paginateOpenItems(rows, page);
  const visibleItems = rowPage.items.flatMap((row) => row.items);
  const pagedSections = sections.map(({ band, count }) => ({
    band,
    count,
    rows: rowPage.items.filter((row) => row.band === band),
  }));
  const pagedDoneProjection = {
    ...doneProjection,
    entries: doneProjection.entries.slice(rowPage.startIndex, rowPage.endIndex),
  };
  const rowKeys = rows.map((row) =>
    row.items.map((item) => openItemSelectionKey(resolveEnvironmentId(item), item.id)),
  );
  const allVisibleKeys = rowKeys.flat();
  const allVisibleKeySet = new Set(allVisibleKeys);
  const startIndex = rowKeys.slice(0, rowPage.startIndex).reduce((n, keys) => n + keys.length, 0);
  const activePagination: OpenItemsPageSlice<unknown> = {
    ...rowPage,
    startIndex,
    endIndex: startIndex + visibleItems.length,
    totalItems: allVisibleKeys.length,
  };
  const pageOfKey = (key: string) => {
    const index = rowKeys.findIndex((row) => row.includes(key));
    return index === -1 ? null : Math.floor(index / OPEN_ITEMS_PAGE_SIZE) + 1;
  };
  const visibleInProgressThreadKeys = new Set(
    visibleItems.flatMap((item) =>
      isOpenItemInProgress(item, now) && item.workThreadId
        ? [`${resolveEnvironmentId(item)}:${item.workThreadId}`]
        : [],
    ),
  );
  const waitingThreads = rawWaitingThreads.filter(
    ({ thread }) => !visibleInProgressThreadKeys.has(`${thread.environmentId}:${thread.id}`),
  );
  const bulk = useOpenItemSelection(
    hosts.length === 1 && featureHosts.length === 1 ? featureHosts[0] : undefined,
    visibleItems,
    itemEnvironmentById,
    actions,
  );
  const unreviewed = visibleItems.filter(
    (item) => preferences.canEdit(resolveEnvironmentId(item)) && changeOf(item) !== null,
  );
  const visibleKeys = visibleItems.map((item) =>
    openItemSelectionKey(resolveEnvironmentId(item), item.id),
  );
  const visibleKeySet = new Set(visibleKeys);
  // Closing the first alert can move its sibling to another page when the group dissolves.
  const followSelection = removalIntent ? removalIntent.confirmed : selectedKey === focusItem;
  if (followSelection && selectedKey !== null && !visibleKeySet.has(selectedKey)) {
    const targetPage = pageOfKey(selectedKey);
    if (targetPage !== null) setPage(targetPage);
  }

  const allInspectableByKey = new Map<string, OpenItem>();
  for (const item of [...board.needsYou, ...board.inProgress, ...board.waiting, ...board.later]) {
    allInspectableByKey.set(openItemSelectionKey(resolveEnvironmentId(item), item.id), item);
  }
  for (const entry of doneProjection.entries) {
    allInspectableByKey.set(entry.key, entry.item);
  }
  const doneEntryByKey = new Map(doneProjection.entries.map((entry) => [entry.key, entry]));

  // Pure render-time resolution of selection: never copies derived state back in an effect.
  let effectiveSelectedKey: string | null = null;
  if (selectedKey !== null && visibleKeySet.has(selectedKey)) {
    effectiveSelectedKey = selectedKey;
  } else if (removalIntent !== null && removalIntent.confirmed) {
    effectiveSelectedKey = pickNextSelectionKey(
      removalIntent.previousOrder,
      removalIntent.key,
      visibleKeys,
    );
  } else {
    effectiveSelectedKey = visibleKeys[0] ?? null;
  }

  const effectiveDetailOpen =
    detailOpen && effectiveSelectedKey !== null && allInspectableByKey.has(effectiveSelectedKey);
  const selectedItem =
    effectiveSelectedKey === null ? null : (allInspectableByKey.get(effectiveSelectedKey) ?? null);
  const selectedEnvironmentId = selectedItem === null ? null : resolveEnvironmentId(selectedItem);
  const checklistTemplates =
    selectedEnvironmentId === null
      ? undefined
      : openItems.checklistTemplatesByEnvironment?.get(selectedEnvironmentId);
  const inboxItems =
    selectedEnvironmentId !== null &&
    selectedItem !== null &&
    featureHosts.includes(selectedEnvironmentId) &&
    itemEnvironmentById.get(selectedItem.id) === selectedEnvironmentId
      ? items.filter(
          (item) =>
            resolveEnvironmentId(item) === selectedEnvironmentId &&
            itemEnvironmentById.get(item.id) === selectedEnvironmentId,
        )
      : undefined;
  const selectedDoneMeta =
    effectiveSelectedKey === null ? null : (doneEntryByKey.get(effectiveSelectedKey) ?? null);
  const selectedWorkStatus =
    selectedItem !== null && isOpenItemInProgress(selectedItem, now)
      ? workStatusOf(selectedItem)
      : null;
  const selectedPriorityInfo =
    selectedItem !== null && effectiveSelectedKey !== null ? priorityFor(selectedItem) : null;

  const isEmpty =
    !isPending &&
    error === null &&
    allItems.length === 0 &&
    allTransitions.length === 0 &&
    waitingThreads.length === 0;

  const registerRowButton = (key: string, element: HTMLButtonElement | null) => {
    if (element === null) {
      rowButtonsRef.current.delete(key);
    } else {
      rowButtonsRef.current.set(key, element);
    }
  };

  const focusRow = (key: string | null) => {
    if (key === null) return;
    requestAnimationFrame(() => {
      rowButtonsRef.current.get(key)?.focus();
    });
  };

  const selectTab = (nextTab: OpenItemsTab) => {
    bulk.cancel();
    pendingRemovalsRef.current.clear();
    navigationVersionRef.current += 1;
    setTabState({
      syncedInitialTab: initialTab,
      explicitTab: nextTab,
      pendingUrlClear: initialTab !== undefined,
    });
    if (initialTab !== undefined) onClearUrlTab?.();
    setPage(1);
    setSelectedKey(null);
    setDetailOpen(false);
    setSnoozeMenuTarget(null);
    setRemovalIntent(null);
  };

  const clearUrlTab = () => {
    if (initialTab === undefined) return;
    setTabState({
      syncedInitialTab: initialTab,
      explicitTab: activeTab,
      pendingUrlClear: true,
    });
    onClearUrlTab?.();
  };

  const handlePageChange = (nextPage: number) => {
    bulk.cancel();
    pendingRemovalsRef.current.clear();
    navigationVersionRef.current += 1;
    clearUrlTab();
    setPage(nextPage);
    setSelectedKey(null);
    setDetailOpen(false);
    setSnoozeMenuTarget(null);
    setRemovalIntent(null);
  };

  const handleJumpToBand = (band: InboxBand) => {
    let offset = 0;
    for (const { band: candidate, rows } of sections) {
      if (candidate === band) break;
      if (!collapsedBands.has(candidate)) {
        offset += rows.length;
      }
    }
    const targetPage = Math.floor(offset / OPEN_ITEMS_PAGE_SIZE) + 1;
    handleExpandBand(band);
    if (targetPage !== rowPage.page) {
      handlePageChange(targetPage);
    }
  };

  const isTypingElement = (element: Element | null): boolean =>
    element instanceof HTMLElement &&
    (element.isContentEditable ||
      element.closest("input, textarea, select, [contenteditable='true']") !== null);

  const shouldRestoreFocusAfterRemoval = (
    expectedDetailKey: string | null,
    initiator: Element | null,
    initiatorWasInDetail: boolean,
  ) => {
    const active = document.activeElement;
    if (isTypingElement(active) && active !== initiator) {
      return false;
    }
    if (active === null || active === document.body || active === document.documentElement) {
      return true;
    }
    if (initiator !== null && active === initiator) {
      return true;
    }
    if (
      initiatorWasInDetail &&
      detailContainerRef.current !== null &&
      detailContainerRef.current.contains(active) &&
      (expectedDetailKey === null ||
        detailContainerRef.current.dataset.openItemDetailKey === expectedDetailKey)
    ) {
      return true;
    }
    return false;
  };

  const focusVisibleAfterRemoval = (
    nextKey: string | null,
    expectedNavVersion: number,
    initiator: Element | null,
    initiatorWasInDetail: boolean,
  ) => {
    if (navigationVersionRef.current !== expectedNavVersion) return;
    if (!shouldRestoreFocusAfterRemoval(null, initiator, initiatorWasInDetail)) return;
    requestAnimationFrame(() => {
      if (navigationVersionRef.current !== expectedNavVersion) return;
      if (!shouldRestoreFocusAfterRemoval(nextKey, initiator, initiatorWasInDetail)) return;
      if (nextKey !== null) {
        const row = rowButtonsRef.current.get(nextKey);
        if (row && row.getClientRects().length > 0) {
          row.focus();
          return;
        }
        const backButton =
          detailContainerRef.current?.querySelector<HTMLButtonElement>("[data-open-item-back]");
        if (backButton && backButton.getClientRects().length > 0) {
          backButton.focus();
          return;
        }
      }
      visibleTabControl(activeTab)?.focus();
    });
  };

  const handleSelectItem = (key: string, openDetail: boolean) => {
    const target = allInspectableByKey.get(key);
    // Moving a just-opened unread row to the collapsed Earlier section would close its details.
    const inUnread =
      target &&
      activeTab === "needs-you" &&
      inbox.sections.some(({ band, items }) => band === "unread" && items.includes(target));
    if (target && openDetail && !inUnread && filters.changes === "all" && changeOf(target))
      markReviewed([target]);
    pendingRemovalsRef.current.clear();
    navigationVersionRef.current += 1;
    setSelectedKey(key);
    setDetailOpen(openDetail);
    if (openDetail) setDetailHidden(false);
    setSnoozeMenuTarget(null);
    setRemovalIntent(null);
    if (openDetail) {
      requestAnimationFrame(() => {
        const backButton =
          detailContainerRef.current?.querySelector<HTMLButtonElement>("[data-open-item-back]");
        if (backButton && backButton.getClientRects().length > 0) {
          backButton.focus();
        }
      });
    }
  };

  const handleBackToList = () => {
    pendingRemovalsRef.current.clear();
    navigationVersionRef.current += 1;
    const keyToFocus = effectiveSelectedKey;
    setDetailOpen(false);
    setSnoozeMenuTarget(null);
    focusRow(keyToFocus);
  };

  const handleBeforeRemoveSelected = (key: string): number => {
    if (key === focusItem && explicitTab === null) {
      setTabState({
        syncedInitialTab: initialTab,
        explicitTab: activeTab,
        pendingUrlClear: false,
      });
    }
    const token = ++removalTokenRef.current;
    setSnoozeMenuTarget(null);
    const active = document.activeElement;
    const inDetail =
      active !== null &&
      ((detailContainerRef.current !== null && detailContainerRef.current.contains(active)) ||
        active.closest("[role='menu']") !== null);
    pendingRemovalsRef.current.set(token, {
      token,
      navVersion: navigationVersionRef.current,
      key,
      element: active,
      inDetail,
    });
    setRemovalIntent((current) =>
      current?.key === key && current.confirmed
        ? current
        : { token, key, previousOrder: allVisibleKeys, confirmed: false },
    );
    return token;
  };

  const handleAfterRemoveSelected = (key: string, ok: boolean, token: number) => {
    const record = pendingRemovalsRef.current.get(token) ?? null;
    pendingRemovalsRef.current.delete(token);
    if (!ok) {
      const hasOtherPendingForKey = [...pendingRemovalsRef.current.values()].some(
        (entry) => entry.key === key,
      );
      if (!hasOtherPendingForKey) {
        setRemovalIntent((current) =>
          current?.key === key && !current.confirmed ? null : current,
        );
      }
      return;
    }
    const remainingAllKeys = allVisibleKeys.filter((entry) => entry !== key);
    const nextKey = pickNextSelectionKey(allVisibleKeys, key, remainingAllKeys);
    const staleNavigation =
      record === null || record.key !== key || navigationVersionRef.current !== record.navVersion;
    if (staleNavigation) {
      return;
    }
    let focusElement = record.element;
    let focusInDetail = record.inDetail;
    for (const [pendingToken, entry] of pendingRemovalsRef.current) {
      if (entry.key === key) {
        if (pendingToken > token) {
          focusElement = entry.element;
          focusInDetail = focusInDetail || entry.inDetail;
        }
        pendingRemovalsRef.current.delete(pendingToken);
      }
    }
    setRemovalIntent((current) => ({
      token,
      key,
      previousOrder: current?.key === key ? current.previousOrder : allVisibleKeys,
      confirmed: true,
    }));
    setSelectedKey((current) => (current === null || current === key ? nextKey : current));
    if (nextKey === null) {
      setPage(1);
      setDetailOpen(false);
    }
    focusVisibleAfterRemoval(nextKey, record.navVersion, focusElement, focusInDetail);
  };

  const handleSetPriority = (priority: OpenItemPriority | null, targetKey?: string) => {
    const key = targetKey ?? effectiveSelectedKey;
    if (key === null) return;
    if (key !== effectiveSelectedKey) {
      pendingRemovalsRef.current.clear();
      navigationVersionRef.current += 1;
    }
    const targetItem = allInspectableByKey.get(key);
    if (!targetItem || !preferences.canEdit(resolveEnvironmentId(targetItem))) return;
    const updatedAt = now.getTime();
    const nextOverrides = setOpenItemPriorityOverride(priorityOverrides, key, priority, updatedAt);
    setSelectedKey(key);
    preferences.setPriority(targetItem, priority, updatedAt);
    if (activeTab === "needs-you") {
      const nextGrouped = getInbox(nextOverrides).sections;
      const destination = nextGrouped.find(({ items }) => items.includes(targetItem));
      if (destination) handleExpandBand(destination.band);
      const nextRows = nextGrouped.flatMap(({ band, items }) =>
        band !== destination?.band && collapsedBands.has(band)
          ? []
          : openItemRows(items, now, resolveEnvironmentId),
      );
      const nextIndex = nextRows.findIndex((row) => row.items.includes(targetItem));
      if (nextIndex >= 0) setPage(Math.floor(nextIndex / OPEN_ITEMS_PAGE_SIZE) + 1);
    }
    focusRow(key);
  };

  const handleToggleBand = (band: InboxBand) => {
    bulk.cancel();
    const nextCollapsed = new Set(collapsedBands);
    if (nextCollapsed.has(band)) {
      nextCollapsed.delete(band);
    } else {
      nextCollapsed.add(band);
    }
    setCollapsedBands(nextCollapsed);
    if (activeTab === "needs-you") {
      const remainingCount = sections.reduce(
        (sum, { band, rows }) => sum + (nextCollapsed.has(band) ? 0 : rows.length),
        0,
      );
      const maxPage = Math.max(1, Math.ceil(remainingCount / OPEN_ITEMS_PAGE_SIZE));
      setPage((current) => Math.min(current, maxPage));
    }
  };

  const handleExpandBand = (band: InboxBand) => {
    if (!collapsedBands.has(band)) return;
    const next = new Set(collapsedBands);
    next.delete(band);
    setCollapsedBands(next);
  };

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      isEditableKeyboardTarget(event.target)
    ) {
      return;
    }
    if (event.key === "Escape" && bulk.rowSelection !== null) {
      event.preventDefault();
      event.stopPropagation();
      bulk.cancel();
      return;
    }
    if (event.key === "Escape" && detailOpen) {
      const backButton =
        detailContainerRef.current?.querySelector<HTMLButtonElement>("[data-open-item-back]");
      if (backButton && backButton.getClientRects().length > 0) {
        event.preventDefault();
        event.stopPropagation();
        handleBackToList();
        return;
      }
    }

    const focusedRowKey =
      event.target instanceof HTMLElement
        ? (event.target.closest<HTMLElement>("[data-open-item-key]")?.dataset.openItemKey ?? null)
        : null;
    const actionKey =
      focusedRowKey !== null && allInspectableByKey.has(focusedRowKey)
        ? focusedRowKey
        : effectiveSelectedKey;

    if (event.key === "ArrowDown" || event.key === "j") {
      if (allVisibleKeys.length === 0) return;
      event.preventDefault();
      const anchorKey =
        focusedRowKey !== null && allVisibleKeySet.has(focusedRowKey)
          ? focusedRowKey
          : effectiveSelectedKey;
      const currentIndex = anchorKey === null ? -1 : allVisibleKeys.indexOf(anchorKey);
      const nextIndex = Math.min(allVisibleKeys.length - 1, currentIndex + 1);
      const nextKey = allVisibleKeys[nextIndex] ?? null;
      if (nextKey !== null) {
        const nextPage = pageOfKey(nextKey) ?? 1;
        if (nextPage !== activePagination.page) {
          bulk.cancel();
          clearUrlTab();
          setPage(nextPage);
        }
        if (nextKey !== effectiveSelectedKey) {
          pendingRemovalsRef.current.clear();
          navigationVersionRef.current += 1;
          setSelectedKey(nextKey);
          setSnoozeMenuTarget(null);
          setRemovalIntent(null);
        }
        if (nextKey !== effectiveSelectedKey || focusedRowKey !== null) {
          focusRow(nextKey);
        }
      }
      return;
    }

    if (event.key === "ArrowUp" || event.key === "k") {
      if (allVisibleKeys.length === 0) return;
      event.preventDefault();
      const anchorKey =
        focusedRowKey !== null && allVisibleKeySet.has(focusedRowKey)
          ? focusedRowKey
          : effectiveSelectedKey;
      const currentIndex = anchorKey === null ? 0 : allVisibleKeys.indexOf(anchorKey);
      const nextIndex = Math.max(0, currentIndex - 1);
      const nextKey = allVisibleKeys[nextIndex] ?? null;
      if (nextKey !== null) {
        const nextPage = pageOfKey(nextKey) ?? 1;
        if (nextPage !== activePagination.page) {
          bulk.cancel();
          clearUrlTab();
          setPage(nextPage);
        }
        if (nextKey !== effectiveSelectedKey) {
          pendingRemovalsRef.current.clear();
          navigationVersionRef.current += 1;
          setSelectedKey(nextKey);
          setSnoozeMenuTarget(null);
          setRemovalIntent(null);
        }
        if (nextKey !== effectiveSelectedKey || focusedRowKey !== null) {
          focusRow(nextKey);
        }
      }
      return;
    }

    const inDetailPane =
      event.target instanceof Node &&
      detailContainerRef.current !== null &&
      detailContainerRef.current.contains(event.target);
    if (focusedRowKey === null && !inDetailPane) return;

    const actionItem = actionKey === null ? null : (allInspectableByKey.get(actionKey) ?? null);
    if (actionItem === null || actionKey === null) return;
    const isDone = actionItem.status === "done";
    const snoozed =
      actionItem.snoozedUntil !== null && Date.parse(actionItem.snoozedUntil) > now.getTime();
    const canWrite = actions.canWriteItem ? actions.canWriteItem(actionItem.id) : actions.canWrite;

    if (event.repeat) return;
    if (bulk.handleKey(event.key, actionItem)) {
      event.preventDefault();
      return;
    }
    if (event.key === "r" && changeOf(actionItem)) {
      event.preventDefault();
      markReviewed([actionItem]);
      return;
    }

    if (event.key === "e" && !isDone && canWrite) {
      event.preventDefault();
      const initiator = document.activeElement;
      const nextFocusKey = pickNextSelectionKey(
        visibleKeys,
        actionKey,
        visibleKeys.filter((entry) => entry !== actionKey),
      );
      const targetsSelected = actionKey === effectiveSelectedKey;
      let nonSelectedNavVersion: number | null = null;
      let token: number;
      if (targetsSelected) {
        token = handleBeforeRemoveSelected(actionKey);
      } else {
        token = ++removalTokenRef.current;
        setSnoozeMenuTarget(null);
        nonSelectedNavVersion = navigationVersionRef.current;
        pendingRemovalsRef.current.set(token, {
          token,
          navVersion: nonSelectedNavVersion,
          key: actionKey,
          element: initiator,
          inDetail: inDetailPane,
        });
      }
      void actions.update({ id: actionItem.id, status: "done" }).then((ok) => {
        if (targetsSelected) {
          handleAfterRemoveSelected(actionKey, ok, token);
        } else {
          const record = pendingRemovalsRef.current.get(token) ?? null;
          pendingRemovalsRef.current.delete(token);
          if (
            nonSelectedNavVersion !== null &&
            record !== null &&
            record.key === actionKey &&
            record.navVersion === nonSelectedNavVersion
          ) {
            if (ok) {
              for (const [pendingToken, entry] of pendingRemovalsRef.current) {
                if (entry.key === actionKey) {
                  pendingRemovalsRef.current.delete(pendingToken);
                }
              }
              focusVisibleAfterRemoval(
                nextFocusKey,
                nonSelectedNavVersion,
                initiator,
                inDetailPane,
              );
            }
          }
        }
      });
      return;
    }

    if (event.key === "s" && !isDone && !snoozed && canWrite) {
      event.preventDefault();
      const detailVisible =
        detailContainerRef.current !== null &&
        detailContainerRef.current.getClientRects().length > 0;
      if (detailVisible && actionKey === effectiveSelectedKey) {
        setSnoozeMenuTarget({ kind: "detail" });
      } else {
        setSnoozeMenuTarget({ kind: "row", key: actionKey });
      }
      return;
    }

    if (
      activeTab === "needs-you" &&
      !isDone &&
      !snoozed &&
      (event.key === "1" || event.key === "2" || event.key === "3")
    ) {
      event.preventDefault();
      const targetPriority: OpenItemPriority =
        event.key === "1" ? "now" : event.key === "2" ? "today" : "low";
      handleSetPriority(targetPriority, actionKey);
    }
  };

  const handleTabListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = TAB_ORDER.indexOf(activeTab);
    let nextTab: OpenItemsTab | undefined;
    if (event.key === "ArrowRight") {
      nextTab = TAB_ORDER[(currentIndex + 1) % TAB_ORDER.length];
    } else if (event.key === "ArrowLeft") {
      nextTab = TAB_ORDER[(currentIndex - 1 + TAB_ORDER.length) % TAB_ORDER.length];
    } else if (event.key === "Home") {
      nextTab = TAB_ORDER[0];
    } else if (event.key === "End") {
      nextTab = TAB_ORDER[TAB_ORDER.length - 1];
    }
    if (nextTab !== undefined) {
      event.preventDefault();
      selectTab(nextTab);
      tabButtonsRef.current[nextTab]?.focus();
    }
  };

  const changeSource = (value: OpenItemsSourceFilter) => {
    bulk.cancel();
    pendingRemovalsRef.current.clear();
    navigationVersionRef.current += 1;
    clearUrlTab();
    setSourceFilter(value);
    setPage(1);
    setSelectedKey(null);
    setDetailOpen(false);
    setSnoozeMenuTarget(null);
    setRemovalIntent(null);
  };
  const filterLabel =
    effectiveFilter === "all"
      ? gt`All sources`
      : effectiveFilter === "t3"
        ? gt`T3 agent`
        : labels[effectiveFilter];

  const sourceAlertLabel = (() => {
    if (failingSources.length === 0) return null;
    if (failingSources.length > 1) {
      return gt`${{ count: failingSources.length }} sources failing`;
    }
    const failing = failingSources[0]!;
    const sourceName = labels[failing.source];
    if (failing.retryInMs !== null) {
      const duration = formatRetryDuration(failing.retryInMs, gt);
      return gt`${{ source: sourceName }} may be missing items · retry in ${{ duration }}`;
    }
    return gt`${{ source: sourceName }} may be missing items`;
  })();

  const tabLabels: Record<OpenItemsTab, { readonly label: string; readonly count: number }> = {
    "needs-you": {
      label: gt`Inbox`,
      count: inbox.count,
    },
    "all-open": {
      label: gt`All open`,
      count:
        board.needsYou.length + board.inProgress.length + board.waiting.length + board.later.length,
    },
    snoozed: {
      label: board.later.some((item) => item.archivedAt != null)
        ? gt({ context: "section for snoozed and archived items" })`Later`
        : gt`Snoozed`,
      count: board.later.length,
    },
    "in-progress": { label: gt`In progress`, count: board.inProgress.length },
    waiting: { label: gt`Waiting`, count: board.waiting.length },
    done: { label: gt`Done`, count: doneProjection.entries.length },
  };
  const renderTabLabel = (tab: OpenItemsTab, isMenuTrigger = false) => {
    const showAttention = inProgressHasAttention && (isMenuTrigger || tab === "in-progress");
    return (
      <>
        {showAttention ? (
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
        ) : null}
        <span className="truncate">{tabLabels[tab].label}</span>
        <Badge size="sm" variant="secondary">
          <span className="tabular-nums">{tabLabels[tab].count}</span>
        </Badge>
        {showAttention ? (
          <span className="sr-only">
            {tab !== "in-progress" ? `${gt`In progress`}: ` : null}
            {gt`Needs attention`}
          </span>
        ) : null}
      </>
    );
  };

  const waitingSection =
    waitingThreads.length > 0 ? (
      <section
        aria-label={gt`Agents waiting`}
        className="mb-2.5 grid grid-cols-1 gap-1.5 rounded-lg border border-warning/25 bg-warning-surface/50 px-3 py-2"
      >
        <OpenItemsSectionHeader
          title={gt`Agents waiting`}
          count={waitingThreads.length}
          tone="urgent"
        />
        <ul className="grid grid-cols-1 gap-0.5">
          {waitingThreads.map(({ thread, reason }) => (
            <li
              key={`${thread.environmentId}:${thread.id}`}
              className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-accent/50"
            >
              <OpenItemThreadLink
                environmentId={thread.environmentId}
                threadId={thread.id}
                label={thread.title}
                className="min-w-0 flex-1 font-medium text-foreground text-sm"
              />
              <Badge size="sm" variant="error" className="shrink-0">
                {reason === "approval" ? (
                  <ShieldAlertIcon aria-hidden />
                ) : (
                  <HelpCircleIcon aria-hidden />
                )}
                {reason === "approval" ? gt`Needs approval` : gt`Needs an answer`}
              </Badge>
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                {formatRelativeTimeLabel(thread.updatedAt, messages, now.getTime())}
              </span>
            </li>
          ))}
        </ul>
      </section>
    ) : null;

  const emptyState = isEmpty ? (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{gt`Nothing open right now.`}</EmptyTitle>
          <EmptyDescription>
            {gt`Add what you need to follow up on, or connect a scheduled source above.`}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  ) : null;
  const capture =
    canCapture && environmentId !== null ? (
      <div className="shrink-0 px-3 pb-3 pt-1">
        <OpenItemAddForm
          key={JSON.stringify([draftThreadId, captureHost])}
          environmentId={captureHost ?? environmentId}
          draftThreadId={draftThreadId}
          inboxFeatureEnvironmentIds={openItems.inboxFeatureEnvironmentIds ?? []}
          now={now}
          actions={
            captureHost === null ? actions : { ...actions, addEnvironmentIds: [captureHost] }
          }
        />
      </div>
    ) : null;

  return (
    <AppRouteModal label={gt`Open items`}>
      <div
        {...workspaceAreaProps("open-items", 1)}
        className="@container/open-items flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground"
      >
        <header className="@container/header flex min-h-12 shrink-0 items-center gap-1.5 border-b ps-5 pe-2">
          <WorkspaceBreadcrumb ariaLabel={gt`Open items breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, personal list of things to follow up on">Open items</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="ms-auto flex shrink-0 items-center gap-1">
            {enabled && !unavailable ? (
              <>
                <OpenItemBriefing
                  key={briefing}
                  briefing={briefing}
                  environmentIds={hosts.filter((id) => loadedEnvironmentIds.includes(id))}
                  items={items}
                  resolveEnvironmentId={resolveEnvironmentId}
                  sourceHealthByEnvironment={sourceHealthByEnvironment}
                  now={now}
                  actions={actions}
                  workStatusOf={workStatusOf}
                  changeOf={changeOf}
                  renderOverview={(owner, hostItems, close) => (
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b pb-3">
                      <OpenItemsOverview
                        inbox={getInbox(
                          priorityOverrides,
                          groupOpenItemsBoard(hostItems, now, { workStatusOf }),
                          agentRequests.filter(({ thread }) => thread.environmentId === owner),
                        )}
                      />
                      <Button
                        size="compact"
                        onClick={() => {
                          close();
                          setFilters({ ...DEFAULT_INBOX_FILTERS, environmentId: owner });
                          setSourceFilter("all");
                          selectTab("needs-you");
                        }}
                      >
                        {gt`Open full inbox`}
                        <ArrowRightIcon aria-hidden />
                      </Button>
                    </div>
                  )}
                  onOpenItem={(item) => {
                    const owner = resolveEnvironmentId(item);
                    if (owner)
                      void navigate({
                        to: "/open-items",
                        search: { focusItem: openItemSelectionKey(owner, item.id) },
                      });
                  }}
                  renderRules={(owner, hostItems) => (
                    <OpenItemRules
                      key={owner}
                      environmentId={owner}
                      items={hostItems}
                      now={now}
                      overrides={priorityOverrides}
                      rules={preferences.editableRules(owner)}
                      synced={preferences.synced.has(owner)}
                      canEdit={preferences.canEdit(owner)}
                      saveRules={(next) => preferences.saveRules(owner, next)}
                    />
                  )}
                />
                {items.length > 0 || transitions.length > 0 ? (
                  <OpenItemsWeekSummary
                    items={filteredItems}
                    attention={[
                      ...inbox.requests,
                      ...rawWaitingThreads.map(({ thread }) => thread),
                    ]}
                    earlier={inbox.earlier}
                    waiting={board.waiting}
                    allOpen={tabLabels["all-open"].count}
                    now={now}
                    onViewDone={() => {
                      setSourceFilter("all");
                      selectTab("done");
                      requestAnimationFrame(() => {
                        const doneTab = visibleTabControl("done");
                        if (!doneTab) return;
                        doneTab.scrollIntoView({ behavior: "smooth", block: "nearest" });
                        doneTab.focus();
                      });
                    }}
                  />
                ) : null}
                <OpenItemsSourceHealth
                  environmentId={environmentId}
                  environmentIds={hosts}
                  sourceHealth={sourceHealth}
                  sourceHealthByEnvironment={sourceHealthByEnvironment}
                  slackSocketByEnvironment={slackSocketByEnvironment}
                  heading="h2"
                  headerAlert={sourceAlertLabel}
                  now={sourceHealthNow}
                />
              </>
            ) : null}
            <AppRouteModalClose />
          </div>
        </header>

        {unavailable ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{gt`Open items is unavailable`}</EmptyTitle>
                <EmptyDescription>
                  {gt`Check your connection or review your Open items settings.`}
                </EmptyDescription>
              </EmptyHeader>
              <Button
                variant="outline"
                onClick={() => void navigate({ to: "/settings/general", hash: "open-items" })}
              >
                {gt`Open settings`}
              </Button>
            </Empty>
          </div>
        ) : !enabled && isPending ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <Empty>{gt`Loading open items…`}</Empty>
          </div>
        ) : !enabled ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{gt`Open items is off`}</EmptyTitle>
                <EmptyDescription>
                  {gt`Turn on Open items in Settings to track what needs you.`}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <>
            <div className="flex min-h-10 shrink-0 items-center gap-2 border-b px-5">
              <div
                role="tablist"
                aria-label={gt`Item status`}
                onKeyDown={handleTabListKeyDown}
                className="-mb-px hidden min-w-0 flex-1 items-center gap-5 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden @min-[56rem]/open-items:flex"
              >
                {TAB_ORDER.map((tabId) => {
                  const selected = activeTab === tabId;
                  return (
                    <button
                      key={tabId}
                      ref={(element) => {
                        tabButtonsRef.current[tabId] = element;
                      }}
                      id={`open-items-tab-${tabId}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={`open-items-panel-${tabId}`}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => selectTab(tabId)}
                      className={cn(
                        "inline-flex h-10 shrink-0 items-center gap-1.5 border-b-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                        selected
                          ? "border-primary font-medium text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {renderTabLabel(tabId)}
                    </button>
                  );
                })}
              </div>
              <div className="me-auto flex h-10 min-w-0 items-center @min-[56rem]/open-items:hidden">
                <Menu>
                  <MenuTrigger
                    ref={statusMenuRef}
                    render={<Button size="compact" variant="ghost" />}
                  >
                    <span className="sr-only">{gt`Item status`}: </span>
                    {renderTabLabel(activeTab, true)}
                    <ChevronDownIcon aria-hidden />
                  </MenuTrigger>
                  <MenuPopup align="start">
                    <MenuRadioGroup value={activeTab} onValueChange={selectTab}>
                      {TAB_ORDER.map((tabId) => (
                        <MenuRadioItem key={tabId} value={tabId} closeOnClick>
                          <span className="flex min-w-0 items-center gap-1.5">
                            {renderTabLabel(tabId)}
                          </span>
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuPopup>
                </Menu>
              </div>

              <OpenItemSearch environmentIds={featureHosts} />
              {bulk.trigger}
              <OpenItemViews
                preferences={preferences}
                environmentIds={scopeEnvironmentIds}
                filters={filters}
                source={effectiveFilter}
                origins={origins}
                tab={activeTab}
                onReview={unreviewed.length > 0 ? () => markReviewed(unreviewed) : undefined}
                onChange={(next, origin, tab) => {
                  setFilters(next);
                  setSourceFilter(origin);
                  if (tab !== "all") {
                    selectTab(tab);
                    return;
                  }
                  // Mobile views can span several tabs. Open the first one with results.
                  const matches = filterOpenItemsBySource(items, origin).filter((item) =>
                    matchesView(item, next),
                  );
                  const groups = groupOpenItemsBoard(matches, now);
                  selectTab(
                    groups.needsYou.length
                      ? "needs-you"
                      : groups.inProgress.length
                        ? "in-progress"
                        : groups.waiting.length
                          ? "waiting"
                          : groups.later.length
                            ? "snoozed"
                            : matches.some((item) => item.status === "done")
                              ? "done"
                              : "needs-you",
                  );
                }}
              />
              {origins.length > 1 || effectiveFilter !== "all" ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="compact"
                        variant={effectiveFilter === "all" ? "ghost-muted" : "outline"}
                      />
                    }
                    aria-label={`${gt`Filter by source`}: ${filterLabel}`}
                    title={filterLabel}
                  >
                    <ListFilterIcon aria-hidden />
                    <span className="hidden max-w-36 truncate @min-[36rem]/open-items:block">
                      {filterLabel}
                    </span>
                    <ChevronDownIcon aria-hidden />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuRadioGroup value={effectiveFilter} onValueChange={changeSource}>
                      <MenuRadioItem value="all" closeOnClick>{gt`All sources`}</MenuRadioItem>
                      {origins.map((origin) => (
                        <MenuRadioItem key={origin} value={origin} closeOnClick>
                          <span className="flex min-w-0 items-center gap-2">
                            <OpenItemSourceIcon source={origin === "t3" ? null : origin} />
                            <span className="truncate">
                              {origin === "t3" ? gt`T3 agent` : labels[origin]}
                            </span>
                          </span>
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuPopup>
                </Menu>
              ) : null}
              {selectedItem !== null ? (
                <div className="hidden border-s border-border ps-2 @min-[42rem]/open-items:block">
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Item details`}
                    aria-pressed={!detailHidden}
                    onClick={() => {
                      setDetailHidden(!detailHidden);
                      setDetailOpen(false);
                      setSnoozeMenuTarget(null);
                    }}
                  >
                    <PanelRightIcon aria-hidden />
                  </Button>
                </div>
              ) : null}
            </div>

            {bulk.toolbar}
            <div
              data-open-items-scroll-body=""
              className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto [@media(min-height:28rem)]:overflow-hidden"
            >
              {error !== null || [...preferences.synced.values()].some((state) => state.failed) ? (
                <div
                  role="alert"
                  className="shrink-0 border-b border-destructive/25 bg-error-surface px-5 py-2.5 text-destructive-foreground text-sm"
                >
                  {error ?? gt`Could not load inbox preferences.`}
                </div>
              ) : null}

              {isPending && items.length === 0 ? (
                <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-3">
                  {waitingSection}
                  <div className="flex flex-1 items-center justify-center p-6 text-center text-muted-foreground text-sm">
                    {gt`Loading open items…`}
                  </div>
                </div>
              ) : (
                <div
                  id={`open-items-panel-${activeTab}`}
                  role="tabpanel"
                  className="flex min-w-0 flex-1 flex-col [@media(min-height:28rem)]:min-h-0 [@media(min-height:28rem)]:overflow-hidden"
                  aria-labelledby={`open-items-tab-${activeTab}`}
                >
                  <OpenItemsWorkbench
                    overview={
                      activeTab === "needs-you" &&
                      !isPending &&
                      !isEmpty &&
                      !hasItemFilters &&
                      effectiveFilter === "all" ? (
                        <OpenItemsOverview inbox={inbox} inList />
                      ) : null
                    }
                    capture={capture}
                    emptyState={emptyState}
                    tab={activeTab}
                    sourceFilter={effectiveFilter}
                    sourceFilterLabel={filterLabel ?? ""}
                    viewFiltered={hasItemFilters || filters.environmentId !== null}
                    detailHidden={detailHidden}
                    sections={pagedSections}
                    flatRows={rowPage.items}
                    workStatusOf={workStatusOf}
                    doneProjection={pagedDoneProjection}
                    pagination={activePagination}
                    onPageChange={handlePageChange}
                    onJumpToBand={handleJumpToBand}
                    monitoringFeatureEnvironmentIds={
                      openItems.monitoringFeatureEnvironmentIds ?? []
                    }
                    sourceHealthByEnvironment={sourceHealthByEnvironment}
                    checklistTemplates={checklistTemplates}
                    onReview={
                      selectedItem && unreviewed.includes(selectedItem)
                        ? () => markReviewed([selectedItem])
                        : undefined
                    }
                    selectedItem={selectedItem}
                    selectedKey={effectiveSelectedKey}
                    selectedEnvironmentId={selectedEnvironmentId}
                    selectedPriority={
                      selectedItem && preferences.canEdit(resolveEnvironmentId(selectedItem))
                        ? (selectedPriorityInfo?.priority ?? null)
                        : null
                    }
                    selectedIsManualPriority={selectedPriorityInfo?.isManual ?? false}
                    selectedDoneMeta={selectedDoneMeta}
                    selectedWorkStatus={selectedWorkStatus}
                    detailOpen={effectiveDetailOpen}
                    collapsedBands={collapsedBands}
                    onToggleBand={handleToggleBand}
                    onSelect={handleSelectItem}
                    onBackToList={handleBackToList}
                    onSetPriority={handleSetPriority}
                    onResetSourceFilter={() => {
                      setFilters(DEFAULT_INBOX_FILTERS);
                      changeSource("all");
                    }}
                    now={now}
                    actions={actions}
                    edit={edit}
                    setEdit={setEdit}
                    snoozeMenuTarget={snoozeMenuTarget}
                    onSnoozeMenuTargetChange={setSnoozeMenuTarget}
                    detailContainerRef={detailContainerRef}
                    resolveEnvironmentId={resolveEnvironmentId}
                    resolveTransitionEnvironmentId={resolveTransitionEnvironmentId}
                    onBeforeRemoveSelected={handleBeforeRemoveSelected}
                    onAfterRemoveSelected={handleAfterRemoveSelected}
                    registerRowButton={registerRowButton}
                    onListKeyDown={handleListKeyDown}
                    inboxItems={inboxItems}
                    selection={bulk.rowSelection}
                    changeOf={changeOf}
                    waitingSection={waitingSection}
                  />
                  <footer className="hidden shrink-0 items-center gap-3.5 border-t px-5 py-2 text-muted-foreground text-xs @min-[48rem]/open-items:flex">
                    <span className="inline-flex items-center gap-1">
                      <Kbd>↑</Kbd>
                      <Kbd>↓</Kbd>
                      <span>{gt`Navigate`}</span>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Kbd>e</Kbd>
                      <span>{gt`Done`}</span>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Kbd>s</Kbd>
                      <span>{gt`Snooze`}</span>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Kbd>x</Kbd>
                      <span>{gt`Select`}</span>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Kbd>r</Kbd>
                      <span>{gt`Reviewed`}</span>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Kbd>1–3</Kbd>
                      <span>{gt`Priority`}</span>
                    </span>
                    <span className="ms-auto inline-flex items-center gap-1">
                      <Kbd>Esc</Kbd>
                      <span>{gt`Close`}</span>
                    </span>
                  </footer>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </AppRouteModal>
  );
}

function OpenItemsWeekSummary({
  items,
  attention,
  earlier,
  waiting,
  allOpen,
  now,
  onViewDone,
}: {
  readonly items: ReadonlyArray<OpenItem>;
  readonly attention: ReadonlyArray<Pick<OpenItem, "title">>;
  readonly earlier: readonly OpenItem[];
  readonly waiting: readonly OpenItem[];
  readonly allOpen: number;
  readonly now: Date;
  readonly onViewDone: () => void;
}) {
  const gt = useGT();
  const week = openItemsWeek(items, now);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () =>
      toastManager.add(stackedThreadToast({ type: "error", title: gt`Could not copy Markdown` })),
  });
  const tiles = [
    { key: "closed", label: gt`Closed`, items: week.closed },
    { key: "inbox", label: gt`Inbox`, items: attention },
    { key: "earlier", label: gt`Earlier`, items: earlier },
    { key: "waiting", label: gt`Waiting on others`, items: waiting },
  ];
  if (tiles.every((tile) => tile.items.length === 0) && week.openLongest.length === 0) return null;
  const markdown = [
    `## ${gt`Last 7 days`}`,
    "",
    `${gt`All open`} (${allOpen})`,
    ...[...tiles, { key: "longest", label: gt`Open the longest`, items: week.openLongest }].flatMap(
      (tile) =>
        tile.items.length === 0
          ? []
          : [
              "",
              `### ${tile.label} (${tile.items.length})`,
              ...tile.items.map((item) => `- ${item.title}`),
            ],
    ),
  ].join("\n");

  const longestList = week.openLongest.map((item) => item.title).join(", ");

  return (
    <Popover>
      <PopoverTrigger
        render={<Button size="compact" variant="ghost-muted" />}
        title={gt`Last 7 days`}
      >
        <BarChart3Icon aria-hidden />
        <span className="sr-only @min-[42rem]/header:not-sr-only">{gt`${{ count: week.closed.length }} closed in 7 days`}</span>
      </PopoverTrigger>
      <PopoverPopup width="lg" align="end" aria-label={gt`Last 7 days`}>
        <section aria-label={gt`Last 7 days`} className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
              <BarChart3Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span>{gt`Last 7 days`}</span>
            </h2>
            <Button
              size="xs"
              variant="outline"
              onClick={() => copyToClipboard(markdown, undefined)}
            >
              {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              {isCopied ? gt`Copied` : gt`Copy as Markdown`}
            </Button>
          </div>
          <dl className="divide-y divide-border/50 rounded-lg border border-border/60 bg-card/30 text-sm">
            {tiles.map((tile) => (
              <div key={tile.key} className="flex items-center justify-between gap-3 px-3 py-2">
                <dt className="flex flex-wrap items-baseline gap-x-2 text-muted-foreground">
                  <span>{tile.label}</span>
                  {tile.key === "inbox" && <span className="text-xs">{gt`Needs attention`}</span>}
                </dt>
                <dd className="font-medium tabular-nums">{tile.items.length}</dd>
              </div>
            ))}
            <div className="flex items-center justify-between gap-3 px-3 py-2 font-medium">
              <dt>{gt`All open`}</dt>
              <dd className="tabular-nums">{allOpen}</dd>
            </div>
          </dl>
          {week.openLongest.length > 0 ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <p className="flex items-center gap-1.5 truncate rounded-md bg-muted/40 px-2.5 py-1.5 text-muted-foreground text-xs">
                    <ClockIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                    <span className="truncate">{gt`Open the longest: ${{ items: longestList }}`}</span>
                  </p>
                }
              />
              <TooltipPopup>{longestList}</TooltipPopup>
            </Tooltip>
          ) : null}
          {week.closed.length > 0 ? (
            <div className="mt-auto flex items-center justify-end">
              <PopoverClose
                render={<Button size="xs" variant="ghost-muted" />}
                onClick={onViewDone}
              >
                {gt`View in Done`}
                <ArrowRightIcon aria-hidden />
              </PopoverClose>
            </div>
          ) : null}
        </section>
      </PopoverPopup>
    </Popover>
  );
}
