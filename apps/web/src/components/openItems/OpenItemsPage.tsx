import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agentsWaiting,
  isOpenItemInProgress,
  openItemDueAtFromLocalDate,
  parseOpenItemCapture,
  openItemsWeek,
  openItemWorkNeedsAttention,
  openItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import {
  type EnvironmentId,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  type OpenItem,
  type OpenItemDirection,
  type OpenItemRepeat,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BarChart3Icon,
  ChevronDownIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  HelpCircleIcon,
  FolderIcon,
  ListFilterIcon,
  PanelRightIcon,
  PlusIcon,
  ServerIcon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import { type FormEvent, useRef, useState } from "react";

import { OpenItemCommitment } from "./OpenItemCommitment";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { cn } from "~/lib/utils";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useOpenItemPreferences } from "../../state/openItemsPreferences";
import { useOpenItemReviews } from "../../state/openItemsSeen";
import {
  useProjects,
  useQuietThreadShell,
  useThreadShells,
  useVisibleThreadShells,
} from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import {
  useOpenItemActions,
  useOpenItems,
  useOpenItemsClock,
  useOpenItemsSourceHealthClock,
} from "../../state/openItems";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Kbd } from "../ui/kbd";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  buildDoneItemsProjection,
  filterOpenItemsBySource,
  groupNeedsYouByPriority,
  groupOpenItemsBoard,
  OPEN_ITEMS_PAGE_SIZE,
  OPEN_ITEM_PRIORITY_ORDER,
  sourceLabels,
  type OpenItemBand,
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

const TAB_ORDER: ReadonlyArray<OpenItemsTab> = ["needs-you", "in-progress", "waiting", "done"];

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
  const { changeOf, markReviewed } = useOpenItemReviews(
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
  const [collapsedBands, setCollapsedBands] = useState<ReadonlySet<OpenItemBand>>(() => new Set());
  const [snoozeMenuTarget, setSnoozeMenuTarget] = useState<OpenItemSnoozeMenuTarget | null>(null);
  const [edit, setEdit] = useState<OpenItemTitleEdit | null>(null);
  const [removalIntent, setRemovalIntent] = useState<RemovalIntent | null>(null);

  const captureHost = draftThreadId === null ? filters.environmentId : null;
  const canCapture =
    actions.canWrite && (captureHost === null || actions.addEnvironmentIds.includes(captureHost));
  const [addOpen, setAddOpen] = useState(draftThreadId !== null);
  const [seenDraftThreadId, setSeenDraftThreadId] = useState<ThreadId | null>(draftThreadId);
  if (draftThreadId !== seenDraftThreadId) {
    setSeenDraftThreadId(draftThreadId);
    if (draftThreadId !== null) setAddOpen(true);
  }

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
      : focusedItem !== undefined && isOpenItemInProgress(focusedItem, now)
        ? "in-progress"
        : focusedItem?.direction === "waiting_on_other"
          ? "waiting"
          : (initialTab ?? "needs-you"));

  const threadByScopedId = new Map(
    allThreads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread] as const),
  );
  const workStatusOf = (item: OpenItem) => {
    const itemEnvId = resolveEnvironmentId(item);
    const thread =
      item.workThreadId && itemEnvId
        ? threadByScopedId.get(`${itemEnvId}:${item.workThreadId}`)
        : undefined;
    return openItemWorkStatus(thread, item.workThreadId != null);
  };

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
  const needsYouByPriority = groupNeedsYouByPriority(
    board.needsYou,
    now,
    priorityOverrides,
    resolveEnvironmentId,
    rules,
  );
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

  // Exclude collapsed priority bands before paginating so hidden rows never consume page slots.
  const visibleNeedsYouEntries = OPEN_ITEM_PRIORITY_ORDER.flatMap((band) =>
    collapsedBands.has(band) ? [] : needsYouByPriority[band].map((item) => ({ band, item })),
  );
  const needsYouPage = paginateOpenItems(visibleNeedsYouEntries, page);
  const pagedNeedsYouByPriority = {
    now: needsYouPage.items.filter((entry) => entry.band === "now").map((entry) => entry.item),
    today: needsYouPage.items.filter((entry) => entry.band === "today").map((entry) => entry.item),
    upcoming: needsYouPage.items
      .filter((entry) => entry.band === "upcoming")
      .map((entry) => entry.item),
    undated: needsYouPage.items
      .filter((entry) => entry.band === "undated")
      .map((entry) => entry.item),
    low: needsYouPage.items.filter((entry) => entry.band === "low").map((entry) => entry.item),
  };
  const needsYouBandTotals = {
    now: needsYouByPriority.now.length,
    today: needsYouByPriority.today.length,
    upcoming: needsYouByPriority.upcoming.length,
    undated: needsYouByPriority.undated.length,
    low: needsYouByPriority.low.length,
  };
  const inProgressPage = paginateOpenItems(board.inProgress, page);
  const waitingPage = paginateOpenItems(board.waiting, page);
  const donePage = paginateOpenItems(doneProjection.entries, page);
  const pagedDoneProjection = {
    ...doneProjection,
    entries: donePage.items,
  };
  const visibleInProgressThreadKeys =
    activeTab === "in-progress"
      ? new Set(
          inProgressPage.items.flatMap((item) => {
            if (item.workThreadId == null) return [];
            const itemEnvId = resolveEnvironmentId(item);
            if (itemEnvId === null) return [];
            return threadByScopedId.has(`${itemEnvId}:${item.workThreadId}`)
              ? [`${itemEnvId}:${item.workThreadId}`]
              : [];
          }),
        )
      : new Set<string>();
  const waitingThreads = rawWaitingThreads.filter(
    ({ thread }) => !visibleInProgressThreadKeys.has(`${thread.environmentId}:${thread.id}`),
  );
  const activePagination: OpenItemsPageSlice<unknown> =
    activeTab === "needs-you"
      ? needsYouPage
      : activeTab === "in-progress"
        ? inProgressPage
        : activeTab === "waiting"
          ? waitingPage
          : donePage;

  const allVisibleItems: OpenItem[] =
    activeTab === "needs-you"
      ? visibleNeedsYouEntries.map((entry) => entry.item)
      : activeTab === "in-progress"
        ? [...board.inProgress]
        : activeTab === "waiting"
          ? [...board.waiting]
          : doneProjection.entries.map((entry) => entry.item);

  const allVisibleKeys = allVisibleItems.map((item) =>
    openItemSelectionKey(resolveEnvironmentId(item), item.id),
  );
  const allVisibleKeySet = new Set(allVisibleKeys);

  // Visible order in the active tab excludes collapsed priority bands and matches the active page.
  const visibleItems: OpenItem[] =
    activeTab === "needs-you"
      ? needsYouPage.items.map((entry) => entry.item)
      : activeTab === "in-progress"
        ? [...inProgressPage.items]
        : activeTab === "waiting"
          ? [...waitingPage.items]
          : donePage.items.map((entry) => entry.item);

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
  if (selectedKey === focusItem && removalIntent === null && !visibleKeySet.has(selectedKey)) {
    const index = allVisibleKeys.indexOf(selectedKey);
    if (index >= 0) setPage(Math.floor(index / OPEN_ITEMS_PAGE_SIZE) + 1);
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
  const snoozedKeySet = new Set(
    board.later.map((item) => openItemSelectionKey(resolveEnvironmentId(item), item.id)),
  );
  let effectiveSelectedKey: string | null = null;
  if (selectedKey !== null && (visibleKeySet.has(selectedKey) || snoozedKeySet.has(selectedKey))) {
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

  const handleJumpToBand = (band: OpenItemBand) => {
    let offset = 0;
    for (const candidate of OPEN_ITEM_PRIORITY_ORDER) {
      if (candidate === band) break;
      if (!collapsedBands.has(candidate)) {
        offset += needsYouByPriority[candidate].length;
      }
    }
    const targetPage = Math.floor(offset / OPEN_ITEMS_PAGE_SIZE) + 1;
    handleExpandBand(band);
    if (targetPage !== needsYouPage.page) {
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
    if (target && openDetail && filters.changes === "all" && changeOf(target))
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
    const nextTotalPages = Math.max(1, Math.ceil(remainingAllKeys.length / OPEN_ITEMS_PAGE_SIZE));
    const nextKeyIndex = nextKey === null ? -1 : remainingAllKeys.indexOf(nextKey);
    const nextPage =
      nextKeyIndex >= 0
        ? Math.floor(nextKeyIndex / OPEN_ITEMS_PAGE_SIZE) + 1
        : Math.min(activePagination.page, nextTotalPages);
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
    setPage(nextPage);
    setSelectedKey((current) => (current === key ? nextKey : current));
    if (nextKey === null) {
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
    const destinationBand = priority ?? priorityFor(targetItem, nextOverrides).priority;
    const nextCollapsed = new Set(collapsedBands);
    if (destinationBand !== null && nextCollapsed.has(destinationBand)) {
      nextCollapsed.delete(destinationBand);
      setCollapsedBands(nextCollapsed);
    }
    setSelectedKey(key);
    preferences.setPriority(targetItem, priority, updatedAt);
    if (activeTab === "needs-you") {
      const nextGrouped = groupNeedsYouByPriority(
        board.needsYou,
        now,
        nextOverrides,
        resolveEnvironmentId,
        rules,
      );
      const nextKeys = OPEN_ITEM_PRIORITY_ORDER.flatMap((band) =>
        nextCollapsed.has(band)
          ? []
          : nextGrouped[band].map((item) =>
              openItemSelectionKey(resolveEnvironmentId(item), item.id),
            ),
      );
      const nextIndex = nextKeys.indexOf(key);
      if (nextIndex >= 0) {
        const targetPage = Math.floor(nextIndex / OPEN_ITEMS_PAGE_SIZE) + 1;
        if (targetPage !== needsYouPage.page) {
          setPage(targetPage);
        }
      }
    }
    focusRow(key);
  };

  const handleToggleBand = (band: OpenItemBand) => {
    bulk.cancel();
    const nextCollapsed = new Set(collapsedBands);
    if (nextCollapsed.has(band)) {
      nextCollapsed.delete(band);
    } else {
      nextCollapsed.add(band);
    }
    setCollapsedBands(nextCollapsed);
    if (activeTab === "needs-you") {
      const remainingCount = OPEN_ITEM_PRIORITY_ORDER.reduce(
        (sum, candidate) =>
          sum + (nextCollapsed.has(candidate) ? 0 : needsYouByPriority[candidate].length),
        0,
      );
      const maxPage = Math.max(1, Math.ceil(remainingCount / OPEN_ITEMS_PAGE_SIZE));
      setPage((current) => Math.min(current, maxPage));
    }
  };

  const handleExpandBand = (band: OpenItemBand) => {
    setCollapsedBands((current) => {
      if (!current.has(band)) return current;
      const next = new Set(current);
      next.delete(band);
      return next;
    });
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
        const nextPage = Math.floor(nextIndex / OPEN_ITEMS_PAGE_SIZE) + 1;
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
        const nextPage = Math.floor(nextIndex / OPEN_ITEMS_PAGE_SIZE) + 1;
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
    "needs-you": { label: gt`Needs you`, count: board.needsYou.length },
    "in-progress": { label: gt`In progress`, count: board.inProgress.length },
    waiting: { label: gt`Waiting on others`, count: board.waiting.length },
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
                {formatRelativeTimeLabel(thread.updatedAt, now.getTime())}
              </span>
            </li>
          ))}
        </ul>
      </section>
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
                  priorityOf={(item) => priorityFor(item).priority}
                  waitingAgents={agentRequests.map(({ thread }) => thread)}
                  onOpenAgent={(thread) =>
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(
                        scopeThreadRef(thread.environmentId, thread.id),
                      ),
                    })
                  }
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
                    items={items}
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
                {canCapture && environmentId !== null ? (
                  <Button
                    type="button"
                    size="compact"
                    variant={addOpen ? "secondary" : "outline"}
                    aria-label={addOpen ? gt`Cancel` : gt`Add item`}
                    aria-expanded={addOpen}
                    onClick={() => setAddOpen((open) => !open)}
                  >
                    {addOpen ? <XIcon aria-hidden /> : <PlusIcon aria-hidden />}
                    <span className="hidden @min-[22rem]/header:inline">
                      {addOpen ? gt`Cancel` : gt`Add item`}
                    </span>
                  </Button>
                ) : null}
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
                className="-mb-px hidden min-w-0 flex-1 items-center gap-5 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden @min-[42rem]/open-items:flex"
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
              <div className="me-auto flex h-10 min-w-0 items-center @min-[42rem]/open-items:hidden">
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
                    groups.needsYou.length || groups.later.length
                      ? "needs-you"
                      : groups.inProgress.length
                        ? "in-progress"
                        : groups.waiting.length
                          ? "waiting"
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
              {canCapture && environmentId !== null ? (
                <div hidden={!addOpen} className="shrink-0 border-b bg-muted/20 px-5 py-3">
                  <OpenItemAddForm
                    key={JSON.stringify([draftThreadId, captureHost])}
                    environmentId={captureHost ?? environmentId}
                    draftThreadId={draftThreadId}
                    inboxFeatureEnvironmentIds={openItems.inboxFeatureEnvironmentIds ?? []}
                    now={now}
                    actions={
                      captureHost === null
                        ? actions
                        : { ...actions, addEnvironmentIds: [captureHost] }
                    }
                  />
                </div>
              ) : null}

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
              ) : isEmpty ? (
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
              ) : (
                <div
                  id={`open-items-panel-${activeTab}`}
                  role="tabpanel"
                  className="flex min-w-0 flex-1 flex-col [@media(min-height:28rem)]:min-h-0 [@media(min-height:28rem)]:overflow-hidden"
                  aria-labelledby={`open-items-tab-${activeTab}`}
                >
                  <OpenItemsWorkbench
                    tab={activeTab}
                    sourceFilter={effectiveFilter}
                    sourceFilterLabel={filterLabel ?? ""}
                    viewFiltered={hasItemFilters || filters.environmentId !== null}
                    detailHidden={detailHidden}
                    needsYouByPriority={pagedNeedsYouByPriority}
                    needsYouBandTotals={needsYouBandTotals}
                    inProgressItems={inProgressPage.items}
                    workStatusOf={workStatusOf}
                    waitingItems={waitingPage.items}
                    doneProjection={pagedDoneProjection}
                    pagination={activePagination}
                    onPageChange={handlePageChange}
                    onJumpToBand={handleJumpToBand}
                    snoozedItems={board.later}
                    monitoringFeatureEnvironmentIds={
                      openItems.monitoringFeatureEnvironmentIds ?? []
                    }
                    sourceHealthByEnvironment={sourceHealthByEnvironment}
                    checklistTemplates={checklistTemplates}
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
  now,
  onViewDone,
}: {
  readonly items: ReadonlyArray<OpenItem>;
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
    { key: "needs-me", label: gt`Still need you`, items: week.needsMe },
    { key: "waiting", label: gt`Waiting on others`, items: week.waitingOnOther },
  ];
  if (tiles.every((tile) => tile.items.length === 0) && week.openLongest.length === 0) return null;
  const markdown = [
    `## ${gt`Last 7 days`}`,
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
                <dt className="text-muted-foreground">{tile.label}</dt>
                <dd className="font-medium tabular-nums">{tile.items.length}</dd>
              </div>
            ))}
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

function OpenItemAddForm({
  now,
  inboxFeatureEnvironmentIds,
  environmentId,
  draftThreadId,
  actions,
}: {
  readonly now: Date;
  readonly inboxFeatureEnvironmentIds: readonly EnvironmentId[];
  readonly environmentId: EnvironmentId;
  readonly draftThreadId: ThreadId | null;
  readonly actions: OpenItemActions;
}) {
  const gt = useGT();
  const router = useRouter();
  const hosts = useEnvironmentIdentities().map((entry) => ({ ...entry, displayUrl: null }));
  const allProjects = useProjects();
  const writableEnvironmentIds = actions.addEnvironmentIds;
  const draftThread = useQuietThreadShell(
    draftThreadId === null ? null : scopeThreadRef(environmentId, draftThreadId),
  );
  const [typedTitle, setTitle] = useState<string | null>(null);
  const title = typedTitle ?? draftThread?.title ?? "";
  const [direction, setDirection] = useState<OpenItemDirection>("needs_me");
  const [dueDate, setDueDate] = useState("");
  const [repeat, setRepeat] = useState<OpenItemRepeat | null>(null);
  const [person, setPerson] = useState("");
  const [threadId, setThreadId] = useState(draftThreadId);
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | null | undefined>(
    undefined,
  );
  const [pending, setPending] = useState(false);
  // React clears this ref on unmount, so a late add cannot clear the URL of a draft opened later.
  const form = useRef<HTMLFormElement>(null);

  const activeProjectsFor = (envId: EnvironmentId) =>
    allProjects.filter(
      (project) =>
        project.environmentId === envId && project.archivedAt == null && !project.isScratch,
    );
  const preferredEnvironmentId = writableEnvironmentIds.includes(environmentId)
    ? environmentId
    : (writableEnvironmentIds[0] ?? environmentId);
  const defaultEnvironmentId =
    threadId !== null
      ? environmentId
      : activeProjectsFor(preferredEnvironmentId).length > 0
        ? preferredEnvironmentId
        : (writableEnvironmentIds.find((id) => activeProjectsFor(id).length > 0) ??
          preferredEnvironmentId);
  const targetEnvironmentId =
    threadId !== null ? environmentId : (selectedEnvironmentId ?? defaultEnvironmentId);
  const canWriteTarget = writableEnvironmentIds.includes(targetEnvironmentId);
  const canPickEnvironment =
    threadId === null &&
    (writableEnvironmentIds.length > 1 || (selectedEnvironmentId !== null && !canWriteTarget));
  const targetHost = hosts.find((entry) => entry.environmentId === targetEnvironmentId);
  const targetHostLabel = targetHost
    ? settingsScopeEnvironmentLabel(targetHost, hosts)
    : targetEnvironmentId;
  const targetProjects = activeProjectsFor(targetEnvironmentId);
  const defaultProjectId =
    threadId !== null &&
    draftThread?.projectId != null &&
    targetProjects.some((entry) => entry.id === draftThread.projectId)
      ? draftThread.projectId
      : null;
  const projectId =
    selectedProjectId === undefined
      ? defaultProjectId
      : targetProjects.some((entry) => entry.id === selectedProjectId)
        ? selectedProjectId
        : null;
  const selectedProject = targetProjects.find((entry) => entry.id === projectId) ?? null;

  const dueAt = dueDate === "" ? null : openItemDueAtFromLocalDate(dueDate);
  const supported = inboxFeatureEnvironmentIds.includes(targetEnvironmentId);
  const dueDateInvalid = (dueDate !== "" || (supported && repeat !== null)) && dueAt === null;
  const suggestion = supported && typedTitle ? parseOpenItemCapture(typedTitle, now) : null;

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = title.trim();
    if (trimmed.length === 0 || pending || dueDateInvalid || !canWriteTarget) return;
    setPending(true);
    const added = await actions.add(
      {
        title: trimmed,
        ...(supported && person.trim() ? { counterparty: person.trim() } : {}),
        ...(supported && repeat ? { repeat } : {}),
        direction,
        dueAt,
        threadId,
        ...(projectId !== null ? { projectId } : {}),
      },
      targetEnvironmentId,
    );
    setPending(false);
    if (!added || !form.current) return;
    setTitle("");
    setDueDate("");
    setPerson("");
    setRepeat(null);
    setThreadId(null);
    setSelectedProjectId(undefined);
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
    <form ref={form} onSubmit={(event) => void submit(event)} className="grid grid-cols-1 gap-2.5">
      <Textarea
        autoFocus
        size="sm"
        rows={2}
        aria-label={gt`New open item`}
        placeholder={gt`Add an open item`}
        value={title}
        maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
        readOnly={pending}
        onChange={(event) => {
          setSelectedEnvironmentId(targetEnvironmentId);
          setTitle(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      {suggestion ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Button
            size="compact"
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setTitle(suggestion.title);
              if (suggestion.direction) setDirection(suggestion.direction);
              if (suggestion.counterparty) setPerson(suggestion.counterparty);
              if (suggestion.dueDate) setDueDate(suggestion.dueDate);
              if (suggestion.frequency)
                setRepeat({
                  frequency: suggestion.frequency,
                  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                });
            }}
          >{gt`Use suggested details`}</Button>
          <span className="min-w-0 truncate text-muted-foreground">
            {[suggestion.title, suggestion.dueDate, suggestion.counterparty]
              .filter(Boolean)
              .join(" / ")}
          </span>
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground text-xs">
        <ToggleGroup
          aria-label={gt`Who owes the next step`}
          variant="segmented"
          value={[direction]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "needs_me" || value === "waiting_on_other") setDirection(value);
          }}
        >
          <Toggle value="needs_me">{gt`Needs you`}</Toggle>
          <Toggle value="waiting_on_other">{gt`Waiting on others`}</Toggle>
        </ToggleGroup>
        {canPickEnvironment ? (
          <div className="w-40 shrink-0">
            <Select
              disabled={pending}
              value={targetEnvironmentId}
              onValueChange={(value) => {
                const match = writableEnvironmentIds.find((id) => id === value);
                if (match !== undefined) {
                  if (match !== targetEnvironmentId) {
                    setPerson("");
                    setRepeat(null);
                  }
                  setSelectedEnvironmentId(match);
                  setSelectedProjectId(null);
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Machine`} className="w-full">
                <ServerIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <SelectValue>{targetHostLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="start">
                {writableEnvironmentIds.map((envId) => {
                  const entry = hosts.find((host) => host.environmentId === envId);
                  const label = entry ? settingsScopeEnvironmentLabel(entry, hosts) : envId;
                  return (
                    <SelectItem key={envId} value={envId}>
                      {label}
                    </SelectItem>
                  );
                })}
              </SelectPopup>
            </Select>
          </div>
        ) : hosts.length > 1 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="inline-flex max-w-44 items-center gap-1.5 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs text-muted-foreground">
                  <ServerIcon aria-hidden className="size-3 shrink-0" />
                  <span className="truncate">{targetHostLabel}</span>
                </span>
              }
            />
            <TooltipPopup>{gt`Machine: ${{ machine: targetHostLabel }}`}</TooltipPopup>
          </Tooltip>
        ) : null}
        <div className="w-44 shrink-0">
          <Select
            disabled={pending || targetProjects.length === 0}
            value={projectId ?? ""}
            onValueChange={(value) => {
              setSelectedEnvironmentId(targetEnvironmentId);
              setSelectedProjectId(targetProjects.find((entry) => entry.id === value)?.id ?? null);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Project`} className="w-full">
              <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <SelectValue>{selectedProject?.title ?? gt`No project`}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start">
              <SelectItem value="">{gt`No project`}</SelectItem>
              {targetProjects.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {entry.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="w-36 shrink-0">
          <Input
            size="sm"
            type="date"
            aria-label={gt`Due date`}
            aria-invalid={dueDateInvalid}
            value={dueDate}
            readOnly={pending}
            onChange={(event) => setDueDate(event.currentTarget.value)}
          />
        </div>
        {supported ? (
          <OpenItemCommitment
            counterparty={person}
            repeat={repeat}
            canRepeat
            disabled={pending}
            onCounterparty={setPerson}
            onRepeat={setRepeat}
          />
        ) : null}
        {supported && repeat && !dueAt ? (
          <span className="text-destructive">{gt`Choose a due date to repeat this item.`}</span>
        ) : null}
        <div className="ms-auto shrink-0">
          <Button
            type="submit"
            size="sm"
            disabled={pending || dueDateInvalid || !canWriteTarget || title.trim().length === 0}
          >
            <PlusIcon aria-hidden />
            {gt`Add`}
          </Button>
        </div>
      </div>
      {threadId !== null ? (
        <div className="flex min-w-0 items-center gap-1 text-muted-foreground text-xs">
          <span className="truncate">
            {gt`Linked to ${{ title: draftThread?.title ?? gt`thread` }}`}
          </span>
          <Button
            type="button"
            size="compact"
            variant="ghost"
            disabled={pending}
            onClick={() => setThreadId(null)}
          >
            {gt`Unlink`}
          </Button>
        </div>
      ) : null}
    </form>
  );
}
