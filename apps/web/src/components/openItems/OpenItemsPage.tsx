import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agentsWaiting,
  isOpenItemInProgress,
  openItemDueAtFromLocalDate,
  openItemsWeek,
  openItemWorkNeedsAttention,
  openItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import {
  type EnvironmentId,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  type OpenItem,
  type OpenItemDirection,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { Schema } from "effect";
import {
  ArrowRightIcon,
  BarChart3Icon,
  CheckCircle2Icon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  HelpCircleIcon,
  HourglassIcon,
  InboxIcon,
  PlayCircleIcon,
  PlusIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { cn } from "~/lib/utils";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import {
  buildOpenItemsWatermarks,
  markOpenItemsSeenBatch,
  type OpenItemsLastSeenMap,
  readOpenItemsLastSeenMap,
} from "../../state/openItemsSeen";
import { useQuietThreadShell, useThreadShells, useVisibleThreadShells } from "../../state/entities";
import {
  useOpenItemActions,
  useOpenItems,
  useOpenItemsClock,
  useOpenItemsSourceHealthClock,
} from "../../state/openItems";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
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
  OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY,
  sourceLabels,
  type OpenItemPriority,
  type OpenItemPriorityOverrides,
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
import {
  type OpenItemSnoozeMenuTarget,
  type OpenItemsTab,
  OpenItemsWorkbench,
} from "./OpenItemsWorkbench";

const OpenItemPriorityOverridesSchema = Schema.Record(
  Schema.String,
  Schema.Struct({
    priority: Schema.Literals(["now", "today", "low"]),
    updatedAt: Schema.Number,
  }),
);

const EMPTY_PRIORITY_OVERRIDES: OpenItemPriorityOverrides = {};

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
  if (target.closest("input, textarea, select, [contenteditable='true']")) return true;
  if (target.closest("[role='menu'], [role='dialog'], [role='alertdialog']")) return true;
  return false;
}

interface OpenItemsPageProps {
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
    items,
    itemEnvironmentById,
    transitions,
    sourceHealth,
    sourceHealthByEnvironment,
    loadedEnvironmentIds,
    slackSocketByEnvironment,
    error,
    isPending,
  } = openItems;
  const scopeEnvironmentSet = new Set(scopeEnvironmentIds);
  const threads = useVisibleThreadShells(enabled).filter((thread) =>
    scopeEnvironmentSet.has(thread.environmentId),
  );
  const allThreads = useThreadShells(enabled).filter((thread) =>
    scopeEnvironmentSet.has(thread.environmentId),
  );
  const [priorityOverrides, setPriorityOverrides] = useLocalStorage<
    OpenItemPriorityOverrides,
    OpenItemPriorityOverrides
  >(
    OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY,
    EMPTY_PRIORITY_OVERRIDES,
    OpenItemPriorityOverridesSchema,
  );
  const now = useOpenItemsClock(items, threads, priorityOverrides);
  const sourceHealthNow = useOpenItemsSourceHealthClock(sourceHealth);
  const actions = useOpenItemActions(environmentId, itemEnvironmentById, scopeEnvironmentIds);
  const [visitBaselineMap] = useState<OpenItemsLastSeenMap>(() => readOpenItemsLastSeenMap());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advance per-environment localStorage seen watermarks while /open-items is visible
  useEffect(() => {
    if (loadedEnvironmentIds.length === 0) return;
    const markIfVisible = () => {
      if (document.visibilityState === "hidden" || !document.hasFocus()) return;
      markOpenItemsSeenBatch(
        buildOpenItemsWatermarks(
          items,
          loadedEnvironmentIds,
          (item) => itemEnvironmentById?.get(item.id as OpenItem["id"]) ?? environmentId,
        ),
      );
    };
    markIfVisible();
    window.addEventListener("focus", markIfVisible);
    document.addEventListener("visibilitychange", markIfVisible);
    return () => {
      window.removeEventListener("focus", markIfVisible);
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [items, loadedEnvironmentIds, itemEnvironmentById, environmentId]);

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
  const [collapsedBands, setCollapsedBands] = useState<ReadonlySet<OpenItemPriority>>(
    () => new Set(),
  );
  const [snoozeMenuTarget, setSnoozeMenuTarget] = useState<OpenItemSnoozeMenuTarget | null>(null);
  const [edit, setEdit] = useState<OpenItemTitleEdit | null>(null);
  const [removalIntent, setRemovalIntent] = useState<RemovalIntent | null>(null);

  const [addOpen, setAddOpen] = useState(draftThreadId !== null);
  const [seenDraftThreadId, setSeenDraftThreadId] = useState<ThreadId | null>(draftThreadId);
  if (draftThreadId !== seenDraftThreadId) {
    setSeenDraftThreadId(draftThreadId);
    if (draftThreadId !== null) setAddOpen(true);
  }

  const sourcesHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const detailContainerRef = useRef<HTMLDivElement | null>(null);
  const rowButtonsRef = useRef(new Map<string, HTMLButtonElement>());
  const tabButtonsRef = useRef<Partial<Record<OpenItemsTab, HTMLButtonElement | null>>>({});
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

  const resolveEnvironmentId = (item: OpenItem): EnvironmentId | null =>
    itemEnvironmentById?.get(item.id) ?? environmentId;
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
    if (item.workThreadId == null) return null;
    const itemEnvId = resolveEnvironmentId(item);
    if (itemEnvId === null) return null;
    return openItemWorkStatus(threadByScopedId.get(`${itemEnvId}:${item.workThreadId}`));
  };

  const origins = openItemsFilterOrigins(items, sourceHealth);
  const labels = sourceLabels(items, sourceHealth);
  const effectiveFilter =
    sourceFilter === "all" || origins.includes(sourceFilter) ? sourceFilter : "all";
  const filteredItems = filterOpenItemsBySource(items, effectiveFilter);
  const board = groupOpenItemsBoard(filteredItems, now, { workStatusOf });
  const inProgressHasAttention = board.inProgress.some((item) =>
    openItemWorkNeedsAttention(workStatusOf(item)),
  );
  const rawWaitingThreads =
    effectiveFilter === "all" || effectiveFilter === "t3" ? agentsWaiting(threads, now) : [];
  const needsYouByPriority = groupNeedsYouByPriority(
    board.needsYou,
    now,
    priorityOverrides,
    resolveEnvironmentId,
  );
  const doneProjection = buildDoneItemsProjection({
    items,
    transitions,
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
    low: needsYouPage.items.filter((entry) => entry.band === "low").map((entry) => entry.item),
  };
  const needsYouBandTotals = {
    now: needsYouByPriority.now.length,
    today: needsYouByPriority.today.length,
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

  const visibleKeys = visibleItems.map((item) =>
    openItemSelectionKey(resolveEnvironmentId(item), item.id),
  );
  const visibleKeySet = new Set(visibleKeys);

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
  if (
    selectedKey !== null &&
    ((selectedKey === focusItem && allVisibleKeySet.has(selectedKey) && removalIntent === null) ||
      visibleKeySet.has(selectedKey) ||
      snoozedKeySet.has(selectedKey))
  ) {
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
  const selectedDoneMeta =
    effectiveSelectedKey === null ? null : (doneEntryByKey.get(effectiveSelectedKey) ?? null);
  const selectedWorkStatus =
    selectedItem !== null && isOpenItemInProgress(selectedItem, now)
      ? workStatusOf(selectedItem)
      : null;
  const selectedPriorityInfo =
    selectedItem !== null && effectiveSelectedKey !== null
      ? resolveOpenItemPriority(selectedItem, now, priorityOverrides[effectiveSelectedKey])
      : null;

  const isEmpty =
    !isPending &&
    error === null &&
    items.length === 0 &&
    transitions.length === 0 &&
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
    pendingRemovalsRef.current.clear();
    navigationVersionRef.current += 1;
    clearUrlTab();
    setPage(nextPage);
    setSelectedKey(null);
    setDetailOpen(false);
    setSnoozeMenuTarget(null);
    setRemovalIntent(null);
  };

  const handleJumpToBand = (band: OpenItemPriority) => {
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
      tabButtonsRef.current[activeTab]?.focus();
    });
  };

  const handleSelectItem = (key: string, openDetail: boolean) => {
    pendingRemovalsRef.current.clear();
    navigationVersionRef.current += 1;
    setSelectedKey(key);
    setDetailOpen(openDetail);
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
    const nextOverrides = setOpenItemPriorityOverride(priorityOverrides, key, priority, Date.now());
    const targetItem = allInspectableByKey.get(key) ?? null;
    const destinationBand =
      priority ?? (targetItem !== null ? classifyOpenItemPriority(targetItem, now) : null);
    const nextCollapsed = new Set(collapsedBands);
    if (destinationBand !== null && nextCollapsed.has(destinationBand)) {
      nextCollapsed.delete(destinationBand);
      setCollapsedBands(nextCollapsed);
    }
    setSelectedKey(key);
    setPriorityOverrides(nextOverrides);
    if (activeTab === "needs-you") {
      const nextGrouped = groupNeedsYouByPriority(
        board.needsYou,
        now,
        nextOverrides,
        resolveEnvironmentId,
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

  const handleToggleBand = (band: OpenItemPriority) => {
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

  const handleExpandBand = (band: OpenItemPriority) => {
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
    if (
      event.key === "Escape" &&
      detailOpen &&
      !(
        event.target instanceof HTMLElement &&
        event.target.closest("[role='menu'], [role='dialog']") !== null
      )
    ) {
      const backButton =
        detailContainerRef.current?.querySelector<HTMLButtonElement>("[data-open-item-back]");
      if (backButton && backButton.getClientRects().length > 0) {
        event.preventDefault();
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

  const scrollToSources = () => {
    const heading = sourcesHeadingRef.current;
    if (heading === null) return;
    heading.scrollIntoView({ behavior: "smooth", block: "nearest" });
    heading.focus({ preventScroll: true });
  };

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

  return (
    <SidebarInset
      {...workspaceAreaProps("open-items", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Open items breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, personal list of things to follow up on">Open items</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>

        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer
            width="expanded"
            className="@container/open-items min-h-full gap-4"
          >
            {unavailable ? (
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
            ) : !enabled && isPending ? (
              <Empty>{gt`Loading open items…`}</Empty>
            ) : !enabled ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{gt`Open items is off`}</EmptyTitle>
                  <EmptyDescription>
                    {gt`Turn on Open items in Settings to track what needs you.`}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                <div className="grid min-w-0 grid-cols-1 gap-4 @min-[42rem]/open-items:grid-cols-2 @min-[42rem]/open-items:items-stretch">
                  {items.length > 0 || transitions.length > 0 ? (
                    <OpenItemsWeekSummary
                      items={items}
                      now={now}
                      onViewDone={() => {
                        setSourceFilter("all");
                        selectTab("done");
                        requestAnimationFrame(() => {
                          const doneTab = tabButtonsRef.current.done;
                          if (!doneTab) return;
                          doneTab.scrollIntoView({ behavior: "smooth", block: "nearest" });
                          doneTab.focus();
                        });
                      }}
                    />
                  ) : null}

                  <div
                    className={
                      items.length === 0 && transitions.length === 0
                        ? "@min-[42rem]/open-items:col-span-2"
                        : undefined
                    }
                  >
                    <OpenItemsSourceHealth
                      environmentId={environmentId}
                      environmentIds={scopeEnvironmentIds}
                      sourceHealth={sourceHealth}
                      sourceHealthByEnvironment={sourceHealthByEnvironment}
                      slackSocketByEnvironment={slackSocketByEnvironment}
                      heading="h2"
                      headingRef={sourcesHeadingRef}
                      compactCard
                      now={sourceHealthNow}
                    />
                  </div>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <div
                    role="tablist"
                    aria-label={gt`Item status`}
                    onKeyDown={handleTabListKeyDown}
                    className="inline-flex min-w-0 flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-card/45 p-1"
                  >
                    {TAB_ORDER.map((tabId) => {
                      const selected = activeTab === tabId;
                      const meta = tabLabels[tabId];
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
                            "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 font-medium text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            selected
                              ? "bg-background text-foreground shadow-xs dark:bg-accent"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {tabId === "needs-you" ? (
                            <InboxIcon aria-hidden className="size-3.5 shrink-0" />
                          ) : tabId === "in-progress" ? (
                            <PlayCircleIcon
                              aria-hidden
                              className={cn(
                                "size-3.5 shrink-0",
                                inProgressHasAttention
                                  ? "text-warning-foreground"
                                  : meta.count > 0
                                    ? "text-info-foreground"
                                    : undefined,
                              )}
                            />
                          ) : tabId === "waiting" ? (
                            <HourglassIcon aria-hidden className="size-3.5 shrink-0" />
                          ) : (
                            <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0" />
                          )}
                          {tabId === "in-progress" && inProgressHasAttention ? (
                            <span
                              aria-hidden
                              className="size-1.5 shrink-0 rounded-full bg-warning"
                            />
                          ) : null}
                          <span>{meta.label}</span>
                          <Badge
                            size="sm"
                            variant={
                              tabId === "needs-you" && meta.count > 0
                                ? "error"
                                : tabId === "in-progress" && inProgressHasAttention
                                  ? "warning"
                                  : tabId === "in-progress" && meta.count > 0
                                    ? "info"
                                    : tabId === "waiting" && meta.count > 0
                                      ? "warning"
                                      : tabId === "done" && meta.count > 0
                                        ? "success"
                                        : selected
                                          ? "secondary"
                                          : "outline"
                            }
                          >
                            <span className="tabular-nums">{meta.count}</span>
                          </Badge>
                        </button>
                      );
                    })}
                  </div>

                  <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
                    {sourceAlertLabel !== null ? (
                      <Button
                        type="button"
                        size="compact"
                        variant="warning-outline"
                        onClick={scrollToSources}
                      >
                        <TriangleAlertIcon aria-hidden />
                        <span className="truncate">{sourceAlertLabel}</span>
                      </Button>
                    ) : null}

                    {actions.canWrite && environmentId !== null ? (
                      <Button
                        type="button"
                        size="compact"
                        variant={addOpen ? "outline" : "default"}
                        aria-expanded={addOpen}
                        onClick={() => setAddOpen((open) => !open)}
                      >
                        {addOpen ? <XIcon aria-hidden /> : <PlusIcon aria-hidden />}
                        {addOpen ? gt`Close` : gt`Add item`}
                      </Button>
                    ) : null}
                  </div>
                </div>

                {actions.canWrite && environmentId !== null ? (
                  <div hidden={!addOpen}>
                    <OpenItemAddForm
                      key={draftThreadId ?? "manual"}
                      environmentId={environmentId}
                      draftThreadId={draftThreadId}
                      actions={actions}
                    />
                  </div>
                ) : null}

                {origins.length > 1 || effectiveFilter !== "all" ? (
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="text-muted-foreground text-xs">{gt`Filter`}</span>
                    <ToggleGroup
                      aria-label={gt`Filter by source`}
                      variant="segmented"
                      value={[effectiveFilter]}
                      onValueChange={(next) => {
                        const value = next[0] as OpenItemsSourceFilter | undefined;
                        pendingRemovalsRef.current.clear();
                        navigationVersionRef.current += 1;
                        clearUrlTab();
                        setSourceFilter(value ?? "all");
                        setPage(1);
                        setSelectedKey(null);
                        setDetailOpen(false);
                        setRemovalIntent(null);
                      }}
                    >
                      <Toggle value="all">{gt`All`}</Toggle>
                      {origins.map((origin) => (
                        <Toggle key={origin} value={origin}>
                          <OpenItemSourceIcon
                            source={origin === "t3" ? null : origin}
                            className="size-3 shrink-0"
                          />
                          {origin === "t3" ? gt`T3 agent` : labels[origin]}
                        </Toggle>
                      ))}
                    </ToggleGroup>
                    <span className="ml-auto hidden text-muted-foreground/80 text-xs @min-[48rem]/open-items:inline">
                      {gt`Keys: ↑/↓ navigate · e done · s snooze · 1–3 priority`}
                    </span>
                  </div>
                ) : null}

                {error !== null ? (
                  <div
                    role="alert"
                    className="rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-destructive-foreground text-sm"
                  >
                    {error}
                  </div>
                ) : null}

                {waitingThreads.length > 0 ? (
                  <section
                    aria-label={gt`Agents waiting`}
                    className="grid grid-cols-1 gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3.5 py-2.5"
                  >
                    <OpenItemsSectionHeader
                      title={gt`Agents waiting`}
                      count={waitingThreads.length}
                      tone="urgent"
                    />
                    <ul className="grid grid-cols-1 gap-1.5">
                      {waitingThreads.map(({ thread, reason }) => (
                        <li
                          key={`${thread.environmentId}:${thread.id}`}
                          className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border/60 bg-background/60 px-3 py-1.5 text-xs"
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
                          <span className="shrink-0 text-muted-foreground tabular-nums">
                            {formatRelativeTimeLabel(thread.updatedAt, now.getTime())}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}

                {isPending && items.length === 0 ? (
                  <div className="rounded-xl border border-border/60 bg-card/20 px-4 py-8 text-center text-muted-foreground text-sm">
                    {gt`Loading open items…`}
                  </div>
                ) : isEmpty ? (
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>{gt`Nothing open right now.`}</EmptyTitle>
                      <EmptyDescription>
                        {gt`Add what you need to follow up on, or connect a scheduled source above.`}
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                ) : (
                  <div
                    id={`open-items-panel-${activeTab}`}
                    role="tabpanel"
                    aria-labelledby={`open-items-tab-${activeTab}`}
                  >
                    <OpenItemsWorkbench
                      tab={activeTab}
                      sourceFilter={effectiveFilter}
                      sourceFilterLabel={
                        effectiveFilter === "t3" ? gt`T3 agent` : (labels[effectiveFilter] ?? "")
                      }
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
                      selectedItem={selectedItem}
                      selectedKey={effectiveSelectedKey}
                      selectedEnvironmentId={selectedEnvironmentId}
                      selectedPriority={selectedPriorityInfo?.priority ?? null}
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
                        pendingRemovalsRef.current.clear();
                        navigationVersionRef.current += 1;
                        setSourceFilter("all");
                        setPage(1);
                        setSelectedKey(null);
                        setDetailOpen(false);
                        setRemovalIntent(null);
                      }}
                      now={now}
                      actions={actions}
                      edit={edit}
                      setEdit={setEdit}
                      snoozeMenuTarget={snoozeMenuTarget}
                      onSnoozeMenuTargetChange={setSnoozeMenuTarget}
                      detailContainerRef={detailContainerRef}
                      resolveEnvironmentId={resolveEnvironmentId}
                      onBeforeRemoveSelected={handleBeforeRemoveSelected}
                      onAfterRemoveSelected={handleAfterRemoveSelected}
                      registerRowButton={registerRowButton}
                      onListKeyDown={handleListKeyDown}
                      unseenBaselineByEnvironment={visitBaselineMap}
                    />
                  </div>
                )}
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
    <section
      aria-label={gt`Last 7 days`}
      className="flex h-full flex-col gap-3 rounded-xl border border-border/65 bg-card/35 p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
          <BarChart3Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{gt`Last 7 days`}</span>
        </h2>
        <Button size="xs" variant="outline" onClick={() => copyToClipboard(markdown, undefined)}>
          {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          {isCopied ? gt`Copied` : gt`Copy as Markdown`}
        </Button>
      </div>
      <dl className="grid grid-cols-3 gap-2">
        {tiles.map((tile) => {
          const active = tile.items.length > 0;
          return (
            <div
              key={tile.key}
              className={cn(
                "grid gap-1 rounded-lg border px-2.5 py-2 transition-colors",
                tile.key === "needs-me" && active
                  ? "border-destructive/25 bg-destructive/6"
                  : tile.key === "closed" && active
                    ? "border-success/25 bg-success/6"
                    : tile.key === "waiting" && active
                      ? "border-warning/25 bg-warning/6"
                      : "border-border/60 bg-background/60",
              )}
            >
              <dt className="flex items-center gap-1 truncate font-medium text-2xs text-muted-foreground">
                {tile.key === "closed" ? (
                  <CheckCircle2Icon
                    aria-hidden
                    className={cn(
                      "size-3 shrink-0",
                      active ? "text-success-foreground" : "text-muted-foreground/70",
                    )}
                  />
                ) : tile.key === "needs-me" ? (
                  <InboxIcon
                    aria-hidden
                    className={cn(
                      "size-3 shrink-0",
                      active ? "text-destructive-foreground" : "text-muted-foreground/70",
                    )}
                  />
                ) : (
                  <HourglassIcon
                    aria-hidden
                    className={cn(
                      "size-3 shrink-0",
                      active ? "text-warning-foreground" : "text-muted-foreground/70",
                    )}
                  />
                )}
                <span className="truncate">{tile.label}</span>
              </dt>
              <dd
                className={cn(
                  "font-semibold text-xl tabular-nums tracking-tight",
                  tile.key === "needs-me" && active
                    ? "text-destructive-foreground"
                    : tile.key === "closed" && active
                      ? "text-success-foreground"
                      : tile.key === "waiting" && active
                        ? "text-warning-foreground"
                        : "text-foreground",
                )}
              >
                {tile.items.length}
              </dd>
            </div>
          );
        })}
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
          <Button size="xs" variant="ghost-muted" onClick={onViewDone}>
            {gt`View in Done`}
            <ArrowRightIcon aria-hidden />
          </Button>
        </div>
      ) : null}
    </section>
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
      onSubmit={(event) => void submit(event)}
      className="grid grid-cols-1 gap-2.5 rounded-xl border border-border/70 bg-card/45 p-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-48 flex-1">
          <Input
            autoFocus
            size="sm"
            aria-label={gt`New open item`}
            placeholder={gt`Add an open item`}
            value={title}
            maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
            readOnly={pending}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </div>
        <div className="w-40 shrink-0">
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
        <Button
          type="submit"
          size="sm"
          disabled={pending || dueDateInvalid || title.trim().length === 0}
        >
          <PlusIcon aria-hidden />
          {gt`Add`}
        </Button>
      </div>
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
        {threadId !== null ? (
          <span className="flex min-w-0 items-center gap-1">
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
          </span>
        ) : null}
      </div>
    </form>
  );
}
