import { msg, plural, part as gtPart } from "gt-react-native";
import { nextThreadWake } from "@t3tools/client-runtime/state/open-items";
import {
  canSnooze,
  effectiveSnoozed,
  hasQueuedTurnStart,
  pickSnoozePreset,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
  snoozeWakeLabel,
  threadWokeAt,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  summarizeStatuses,
  type PinnedSummaryStatus,
} from "@t3tools/client-runtime/state/pinned-summary";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import {
  attachedHermesHomes,
  conversationActivity,
  conversationHomeKey,
  groupConversationsByHome,
  type ConversationLens,
  type HermesConversationHome,
} from "@t3tools/client-runtime/state/conversation-organization";
import {
  filterSearchableThreads,
  threadSearchMatchKey,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { createInboxReturnTracker } from "@t3tools/client-runtime/state/thread-inbox";
import {
  buildProjectFolderSections,
  createMemoizedSettledThreadSorter,
  deriveThreadListShelves,
  filterVisibleThreadListThreads,
  partitionThreadList,
  projectFolderListItemsAreEqual,
  resolveThreadListSection,
  searchThreadList,
  spliceProjectFolderListItems,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListV2ProjectFolder,
  type ThreadListV2ProjectFolderListItem,
  type ThreadListV2ProjectFolderMoreListItem,
  type ThreadListV2ProjectFolders,
  type ThreadListV2Variant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  sortActiveThreadsByOrderKey,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  isListedThreadLineage,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import type { MenuAction } from "@react-native-menu/menu";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { relativeTime } from "../../lib/time";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { m, type MessageResolver } from "../../i18n/messages";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListV2ProviderStack(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<ThreadListProvider> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread).flatMap((instanceId) => {
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    return provider === undefined ? [] : [provider];
  });
  const currentInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  return stack.at(-1)?.instanceId === currentInstanceId ? stack : [];
}

export type ThreadListV2Status = ThreadListStatus;
export type ThreadListV2SwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListV2SnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

export function resolveThreadListV2SnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, presetOptions(settings), resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListV2SnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
}):
  | { readonly _tag: "selected"; readonly preset: SnoozePreset }
  | { readonly _tag: "expired" }
  | { readonly _tag: "not-snooze" } {
  if (!input.event.startsWith("snooze:")) return { _tag: "not-snooze" };
  const preset = pickSnoozePreset({
    shown: input.displayedPresets,
    id: input.event.slice("snooze:".length),
    now: input.now,
    ...presetOptions(input.presets),
    resolve: m,
  });
  return preset ? { _tag: "selected", preset } : { _tag: "expired" };
}

export function resolveThreadListV2SwipeActions(input: {
  readonly variant: ThreadListV2Variant;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
  readonly settled?: boolean;
}): {
  readonly primary: Exclude<ThreadListV2SwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
} {
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null };
  }
  const isSettled = input.settled ?? input.variant === "slim";
  const primary = input.settlementSupported ? (isSettled ? "unsettle" : "settle") : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
  };
}

// Nested keeps iOS menus short: UIKit scrolls a taller menu, and that scroll
// cancels press-drag-release selection.
export function layoutThreadListV2RowMenuActions(
  input: {
    readonly nested: boolean;
    readonly direct: readonly MenuAction[];
    readonly reorder: readonly MenuAction[];
    readonly pin: readonly MenuAction[];
    readonly secondary: readonly MenuAction[];
  },
  resolve: MessageResolver = m,
): MenuAction[] {
  if (!input.nested) {
    return [...input.direct, ...input.reorder, ...input.pin, ...input.secondary];
  }
  return [
    ...input.direct,
    ...input.pin,
    {
      id: "more",
      title: resolve(msg({ context: "menu that holds more thread actions" })`More`),
      image: "ellipsis.circle",
      subactions: [
        ...(input.reorder.length > 1
          ? [
              {
                id: "arrange-menu",
                title: resolve(msg({ context: "submenu for reordering threads" })`Arrange`),
                image: "arrow.up.arrow.down",
                subactions: [...input.reorder],
              },
            ]
          : input.reorder),
        ...input.secondary,
      ],
    },
  ];
}

export function resolveThreadListV2SnoozeGateExpiryMs(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "latestRun"
    | "latestUserMessageAt"
    | "runtime"
  >,
  options: { readonly now: string },
): number | null {
  if (thread.hasPendingApprovals) return null;
  if (thread.pendingSubagentRequest != null) return null;
  if (!hasQueuedTurnStart(thread, options)) return null;
  const messageAtMs = Date.parse(thread.latestUserMessageAt ?? "");
  if (Number.isNaN(messageAtMs)) return null;
  return messageAtMs + QUEUED_TURN_START_GRACE_MS;
}

/** The earliest `snoozedUntil` strictly after `nowMs`, in epoch ms. */
export function nextSnoozeWakeAfter(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
  nowMs: number,
): number | null {
  const next = nextThreadWake(threads, new Date(nowMs));
  return next === Infinity ? null : next;
}

// Outside search, the clock only changes list membership/order at snooze deadlines.
export function threadListV2LayoutTime(input: {
  readonly threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>;
  readonly now: string;
  readonly searchQuery: string;
}) {
  if (input.searchQuery !== "") return input.now;
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) return input.now;
  let previousWakeAt: number | undefined;
  let nextWakeAt: number | undefined;
  for (const thread of input.threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAt = Date.parse(thread.snoozedUntil);
    if (!Number.isFinite(wakeAt)) continue;
    if (wakeAt <= nowMs) previousWakeAt = Math.max(previousWakeAt ?? wakeAt, wakeAt);
    else nextWakeAt = Math.min(nextWakeAt ?? wakeAt, wakeAt);
  }
  return new Date(previousWakeAt ?? (nextWakeAt === undefined ? 0 : nextWakeAt - 1)).toISOString();
}

export const THREAD_LIST_V2_SETTLED_INITIAL_COUNT = THREAD_LIST_SETTLED_INITIAL_COUNT;
export const THREAD_LIST_V2_SETTLED_PAGE_COUNT = THREAD_LIST_SETTLED_PAGE_COUNT;

export { hasUnseenCompletion as threadHasUnseenCompletion };

export type ThreadListV2ShelfDot = "attention" | "failed" | "unread" | "working";

/** The dot on a collapsed shelf header: the most urgent state among its hidden threads. */
export function resolveThreadListV2ShelfDot(
  threads: ReadonlyArray<
    Pick<
      EnvironmentThreadShell,
      | "hasPendingApprovals"
      | "hasPendingUserInput"
      | "pendingSubagentRequest"
      | "pendingGuestMessageCount"
      | "runtime"
      | "blockedOnThreadWait"
      | "latestRun"
      | "lastVisitedAt"
      | "connectionPhase"
      | "pendingBackgroundTasks"
    >
  >,
): ThreadListV2ShelfDot | null {
  const statuses = threads.map(resolveThreadListV2Status);
  if (
    statuses.some(
      (status) =>
        status === "approval" || status === "input" || status === "request" || status === "limited",
    )
  ) {
    return "attention";
  }
  if (statuses.includes("failed")) return "failed";
  // Rows show Done only for ready threads, so the dot follows the same rule.
  if (threads.some((thread, index) => statuses[index] === "ready" && hasUnseenCompletion(thread))) {
    return "unread";
  }
  if (statuses.includes("working") || statuses.includes("preparing")) return "working";
  return null;
}

export function resolveThreadListV2WokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  const wokeAtMs = Date.parse(wokeAt ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

export const resolveThreadListV2Status = resolveThreadListStatus;

function resolvePinnedSummaryStatus(
  thread: Parameters<typeof resolveThreadListV2Status>[0] &
    Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): PinnedSummaryStatus {
  const status = resolveThreadListV2Status(thread);
  if (status === "approval" || status === "input" || status === "request" || status === "limited") {
    return "attention";
  }
  if (status === "failed") return "failed";
  if (status === "ready" && hasUnseenCompletion(thread)) return "done";
  if (status === "working" || status === "preparing") return "working";
  return "idle";
}

export function threadListV2ShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = m,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

export function threadListV2RowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: ThreadListV2Variant;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = m,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListV2RowStatus(
  thread: Parameters<typeof resolveThreadListRowStatus>[0],
  options?: { readonly preserveFailedStatus?: boolean },
): ThreadListV2Status {
  if (options?.preserveFailedStatus === true) {
    const raw = resolveThreadListV2Status(thread);
    if (raw === "failed") return raw;
  }
  return resolveThreadListRowStatus(thread);
}

export function getThreadListV2OrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
}): EnvironmentThreadShell[] {
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const visible = filterVisibleThreadListThreads(input.threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const threads = visible.filter((thread) => {
    const snoozed =
      (input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true) &&
      effectiveSnoozed(thread, { now: input.now });
    const settled =
      (input.settlementEnvironmentIds?.has(thread.environmentId) ?? true) &&
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true;
    return (
      resolveThreadListSection({ snoozed, settled, pinned: thread.pinnedAt != null }) ===
      input.section
    );
  });
  const ordered =
    input.section === "pinned"
      ? sortPinnedThreadsByOrderKey(threads)
      : sortActiveThreadsByOrderKey(threads);
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  return applyPendingThreadOrder(ordered, input.section, pending);
}

function resolveThreadHermesHomeKey(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "providerInstanceId">,
  homes: ReadonlyArray<Pick<HermesConversationHome, "environmentId" | "instanceId">>,
): string | null {
  for (const home of homes) {
    if (
      home.environmentId === thread.environmentId &&
      home.instanceId === thread.providerInstanceId
    ) {
      return conversationHomeKey(home.environmentId, home.instanceId);
    }
  }
  return null;
}

export function groupThreadListV2ActiveByHome(
  ordered: readonly EnvironmentThreadShell[],
  homes: ReadonlyArray<Pick<HermesConversationHome, "environmentId" | "instanceId">> | undefined,
): EnvironmentThreadShell[][] {
  if (!homes || homes.length === 0) return [[...ordered]];
  const groups = new Map<string, EnvironmentThreadShell[]>();
  for (const thread of ordered) {
    const groupKey = resolveThreadHermesHomeKey(thread, homes) ?? "__idle__";
    const group = groups.get(groupKey);
    if (group) {
      group.push(thread);
    } else {
      groups.set(groupKey, [thread]);
    }
  }
  return [...groups.values()];
}

export function resolveThreadListV2HermesHomes(input: {
  readonly homes?:
    | ReadonlyArray<
        Pick<HermesConversationHome, "environmentId" | "instanceId"> &
          Partial<Pick<HermesConversationHome, "displayName" | "enabled">>
      >
    | undefined;
  readonly configs?:
    | ReadonlyMap<
        EnvironmentId,
        {
          readonly settings?: Pick<ServerSettings, "providerInstances"> | undefined;
          readonly providers?:
            | ReadonlyArray<{
                readonly instanceId: ProviderInstanceId;
                readonly driver?: string;
                readonly driverKind?: string;
                readonly displayName?: string;
                readonly enabled?: boolean;
              }>
            | undefined;
        }
      >
    | undefined;
  readonly providersByEnvironmentId?:
    | ReadonlyMap<
        EnvironmentId,
        ReadonlyArray<{
          readonly instanceId: ProviderInstanceId;
          readonly driver?: string;
          readonly driverKind?: string;
          readonly displayName?: string;
          readonly enabled?: boolean;
        }>
      >
    | undefined;
  readonly environmentIds?: Iterable<EnvironmentId> | undefined;
}): ReadonlyArray<HermesConversationHome> {
  const allowedEnvironmentIds = input.environmentIds ? new Set(input.environmentIds) : null;
  const byKey = new Map<string, HermesConversationHome>();
  const addHome = (home: HermesConversationHome) => {
    if (allowedEnvironmentIds !== null && !allowedEnvironmentIds.has(home.environmentId)) {
      return;
    }
    const key = conversationHomeKey(home.environmentId, home.instanceId);
    if (!byKey.has(key)) {
      byKey.set(key, home);
    }
  };
  for (const home of input.homes ?? []) {
    addHome({
      environmentId: home.environmentId,
      instanceId: home.instanceId,
      displayName: home.displayName ?? home.instanceId,
      enabled: home.enabled !== false,
    });
  }
  const orderedEnvironmentIds = allowedEnvironmentIds
    ? Array.from(allowedEnvironmentIds)
    : Array.from(
        new Set([
          ...(input.configs?.keys() ?? []),
          ...(input.providersByEnvironmentId?.keys() ?? []),
        ]),
      );
  for (const environmentId of orderedEnvironmentIds) {
    const config = input.configs?.get(environmentId);
    if (config?.settings?.providerInstances) {
      for (const home of attachedHermesHomes([[environmentId, config.settings]])) {
        addHome(home);
      }
      continue;
    }
    for (const provider of config?.providers ?? []) {
      if (provider.driver === "hermes" || provider.driverKind === "hermes") {
        addHome({
          environmentId,
          instanceId: provider.instanceId,
          displayName: provider.displayName ?? provider.instanceId,
          enabled: provider.enabled !== false,
        });
      }
    }
    for (const provider of input.providersByEnvironmentId?.get(environmentId) ?? []) {
      if (provider.driver === "hermes" || provider.driverKind === "hermes") {
        addHome({
          environmentId,
          instanceId: provider.instanceId,
          displayName: provider.displayName ?? provider.instanceId,
          enabled: provider.enabled !== false,
        });
      }
    }
  }
  return [...byKey.values()];
}

export function filterThreadListV2ActiveMoveOrder(input: {
  readonly ordered: readonly EnvironmentThreadShell[];
  readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "providerInstanceId">;
  readonly homes?: ReadonlyArray<Pick<HermesConversationHome, "environmentId" | "instanceId">>;
  readonly configs?:
    | ReadonlyMap<
        EnvironmentId,
        {
          readonly settings?: Pick<ServerSettings, "providerInstances"> | undefined;
          readonly providers?:
            | ReadonlyArray<{
                readonly instanceId: ProviderInstanceId;
                readonly driver?: string;
                readonly driverKind?: string;
                readonly displayName?: string;
                readonly enabled?: boolean;
              }>
            | undefined;
        }
      >
    | undefined;
  readonly providersByEnvironmentId?: ReadonlyMap<
    EnvironmentId,
    ReadonlyArray<{
      readonly instanceId: ProviderInstanceId;
      readonly driver?: string;
      readonly driverKind?: string;
      readonly displayName?: string;
      readonly enabled?: boolean;
    }>
  >;
  readonly pinnedStatusEnabled?: boolean;
}): EnvironmentThreadShell[] {
  if (input.pinnedStatusEnabled === false) return [...input.ordered];
  const homes = resolveThreadListV2HermesHomes({
    homes: input.homes,
    configs: input.configs,
    providersByEnvironmentId: input.providersByEnvironmentId,
  });
  const groups = groupThreadListV2ActiveByHome(input.ordered, homes);
  const targetHomeKey = homes.length > 0 ? resolveThreadHermesHomeKey(input.thread, homes) : null;
  return (
    groups.find(
      (group) =>
        group[0] !== undefined &&
        (homes.length > 0 ? resolveThreadHermesHomeKey(group[0], homes) : null) === targetHomeKey,
    ) ?? []
  );
}

export interface ThreadListV2Item {
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListV2Variant;
  readonly snoozed: boolean;
  readonly settled?: boolean;
  readonly pinned: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
  readonly preserveFailedStatus?: boolean;
  readonly compactPinnedPreview?: boolean;
  readonly outsideFilter?: boolean;
  readonly hermesHome?: boolean;
}

export interface ThreadListConversationFilter {
  readonly homes: readonly HermesConversationHome[];
  readonly lens: ConversationLens;
  readonly liveEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly collapsedHomeKeys?: ReadonlySet<string>;
}

export interface ThreadListV2HermesHomeLayout {
  readonly key: string;
  readonly home: HermesConversationHome;
  readonly collapsed: boolean;
  readonly loadedCount: number;
  readonly attentionCount: number;
  readonly unknownCount: number;
  readonly dot: ThreadListV2ShelfDot | null;
  readonly pendingTasks?: ReadonlyArray<PendingNewTask>;
  readonly startIndex: number;
  readonly endIndex: number;
}

function resolvePendingTaskProviderInstanceId(
  pendingTask: PendingNewTask,
): ProviderInstanceId | null {
  return pendingTask.kind === "draft"
    ? (pendingTask.draft.providerScope?.instanceId ??
        pendingTask.draft.modelSelection?.instanceId ??
        null)
    : (pendingTask.message.modelSelection?.instanceId ?? null);
}

export interface ThreadListV2Layout {
  readonly items: ThreadListV2Item[];
  readonly conversationCounts?: Readonly<
    Record<"all" | "needs-you" | "completed" | "running" | "unknown", number>
  >;
  readonly hermesHomes?: ReadonlyArray<ThreadListV2HermesHomeLayout>;
  readonly projectFolders?: ReadonlyArray<ThreadListV2ProjectFolder> | null;
  readonly hiddenSettledCount: number;
  /** The settled rows the shelf may list, before its visible limit. */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pinnedCount: number;
  /** Index of the first active item; the pinned shelf header precedes the pinned rows. */
  readonly pinnedShelfHeaderIndex: number | null;
  readonly workingCount: number;
  readonly workingShelfHeaderIndex: number | null;
  readonly snoozedCount: number;
  readonly snoozedShelfHeaderIndex: number | null;
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Dot on the header when the shelf is collapsed; null while expanded. */
  readonly pinnedShelfDot: ThreadListV2ShelfDot | null;
  readonly pinnedSummary: ReturnType<typeof summarizeStatuses> | null;
  readonly pinnedHiddenCount: number;
  readonly idleCount: number;
  readonly idleShelfDot: ThreadListV2ShelfDot | null;
  readonly workingShelfDot: ThreadListV2ShelfDot | null;
  readonly snoozedShelfDot: ThreadListV2ShelfDot | null;
  readonly settledShelfDot: ThreadListV2ShelfDot | null;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
}

export interface ThreadListV2ThreadListItem {
  readonly type: "v2-thread";
  readonly key: string;
  readonly item: ThreadListV2Item;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string | undefined;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly reorderSupported: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListV2PendingListItem {
  readonly type: "v2-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  readonly showPendingDivider: boolean;
  readonly outsideFilter?: boolean;
  readonly hermesHome?: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListV2PinnedShelfListItem {
  readonly type: "v2-pinned-shelf";
  readonly key: "v2-pinned-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
  readonly dot: ThreadListV2ShelfDot | null;
  readonly summary?: ReturnType<typeof summarizeStatuses> | null;
  readonly hiddenCount?: number;
}

export interface ThreadListV2HermesHomeListItem {
  readonly type: "v2-hermes-home";
  readonly key: `v2-hermes-home:${string}`;
  readonly homeKey: string;
  readonly home: HermesConversationHome;
  readonly collapsed: boolean;
  readonly loadedCount: number;
  readonly attentionCount: number;
  readonly unknownCount: number;
  readonly dot: ThreadListV2ShelfDot | null;
  readonly disabled: boolean;
}

export interface ThreadListV2IdleShelfListItem {
  readonly type: "v2-idle-shelf";
  readonly key: "v2-idle-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
  readonly dot: ThreadListV2ShelfDot | null;
}

export interface ThreadListV2WorkingShelfListItem {
  readonly type: "v2-working-shelf";
  readonly key: "v2-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
  readonly dot: ThreadListV2ShelfDot | null;
}

export interface ThreadListV2SnoozedShelfListItem {
  readonly type: "v2-snoozed-shelf";
  readonly key: "v2-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
  readonly dot: ThreadListV2ShelfDot | null;
}

export interface ThreadListV2SettledShelfListItem {
  readonly type: "v2-settled-shelf";
  readonly key: "v2-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
  readonly dot: ThreadListV2ShelfDot | null;
}

export type ThreadListV2ListItem =
  | ThreadListV2ThreadListItem
  | ThreadListV2PendingListItem
  | ThreadListV2PinnedShelfListItem
  | ThreadListV2HermesHomeListItem
  | ThreadListV2IdleShelfListItem
  | ThreadListV2ProjectFolderListItem
  | ThreadListV2ProjectFolderMoreListItem
  | ThreadListV2WorkingShelfListItem
  | ThreadListV2SnoozedShelfListItem
  | ThreadListV2SettledShelfListItem;

export function isThreadListV2ListItem(value: {
  readonly type: string;
}): value is ThreadListV2ListItem {
  return (
    value.type === "v2-thread" ||
    value.type === "v2-pending" ||
    value.type === "v2-pinned-shelf" ||
    value.type === "v2-hermes-home" ||
    value.type === "v2-idle-shelf" ||
    value.type === "v2-project-folder" ||
    value.type === "v2-project-folder-more" ||
    value.type === "v2-working-shelf" ||
    value.type === "v2-snoozed-shelf" ||
    value.type === "v2-settled-shelf"
  );
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListV2ListItemsAreEqual(
  previous: ThreadListV2ListItem,
  item: ThreadListV2ListItem,
): boolean {
  switch (item.type) {
    case "v2-thread":
      return (
        previous.type === "v2-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.settled === item.item.settled &&
        previous.item.pinned === item.item.pinned &&
        previous.item.compactPinnedPreview === item.item.compactPinnedPreview &&
        previous.item.preserveFailedStatus === item.item.preserveFailedStatus &&
        previous.item.outsideFilter === item.item.outsideFilter &&
        previous.item.hermesHome === item.item.hermesHome &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.snoozePresetMinute === item.snoozePresetMinute &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.reorderSupported === item.reorderSupported &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "v2-pending":
      return (
        previous.type === "v2-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.outsideFilter === item.outsideFilter &&
        previous.hermesHome === item.hermesHome &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "v2-pinned-shelf":
      return (
        previous.type === "v2-pinned-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled &&
        previous.hiddenCount === item.hiddenCount &&
        previous.dot === item.dot &&
        (previous.summary === item.summary ||
          (previous.summary != null &&
            item.summary != null &&
            previous.summary.attention === item.summary.attention &&
            previous.summary.failed === item.summary.failed &&
            previous.summary.done === item.summary.done &&
            previous.summary.working === item.summary.working))
      );
    case "v2-hermes-home":
      return (
        previous.type === "v2-hermes-home" &&
        previous.key === item.key &&
        previous.home.displayName === item.home.displayName &&
        previous.home.enabled === item.home.enabled &&
        previous.collapsed === item.collapsed &&
        previous.loadedCount === item.loadedCount &&
        previous.attentionCount === item.attentionCount &&
        previous.unknownCount === item.unknownCount &&
        previous.disabled === item.disabled &&
        previous.dot === item.dot
      );
    case "v2-idle-shelf":
      return (
        previous.type === "v2-idle-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled &&
        previous.dot === item.dot
      );
    case "v2-project-folder":
    case "v2-project-folder-more":
      return projectFolderListItemsAreEqual(previous, item);
    case "v2-working-shelf":
      return (
        previous.type === "v2-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled &&
        previous.dot === item.dot
      );
    case "v2-snoozed-shelf":
      return (
        previous.type === "v2-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled &&
        previous.dot === item.dot
      );
    case "v2-settled-shelf":
      return (
        previous.type === "v2-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled &&
        previous.dot === item.dot
      );
  }
}

function resolveThreadListV2ItemTimeLabel(
  item: ThreadListV2Item,
  showSnoozeWakeLabel: boolean,
  resolve: MessageResolver,
): string {
  const { thread, variant, snoozed } = item;
  if (showSnoozeWakeLabel) return "";
  if (
    variant !== "slim" &&
    (resolveThreadListV2RowStatus(thread) !== "ready" ||
      item.wokeAt !== null ||
      hasUnseenCompletion(thread))
  )
    return "";
  const settledTimestamp =
    variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

export function buildThreadListV2ListItems(input: {
  readonly items: ReadonlyArray<ThreadListV2Item>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly activePendingKey?: string | null;
  readonly selectedThreadKey?: string | null;
  readonly lens?: ConversationLens;
  readonly pinnedCount?: number;
  readonly pinnedShelfExpanded?: boolean;
  readonly pinnedShelfHeaderIndex?: number | null;
  readonly projectFolders?: ThreadListV2Layout["projectFolders"];
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly pinnedShelfDot?: ThreadListV2ShelfDot | null;
  readonly pinnedSummary?: ReturnType<typeof summarizeStatuses> | null;
  readonly pinnedHiddenCount?: number;
  readonly hermesHomes?: ReadonlyArray<ThreadListV2HermesHomeLayout>;
  readonly idleCount?: number;
  readonly idleShelfExpanded?: boolean;
  readonly idleShelfDot?: ThreadListV2ShelfDot | null;
  readonly workingShelfDot?: ThreadListV2ShelfDot | null;
  readonly snoozedShelfDot?: ThreadListV2ShelfDot | null;
  readonly settledShelfDot?: ThreadListV2ShelfDot | null;
  readonly snoozeLabelNow?: string;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly pinReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly workingShelfEnabled?: boolean;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly resolve?: MessageResolver;
}): ThreadListV2ListItem[] {
  const resolve = input.resolve ?? m;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const threadItems = input.items.map((item): ThreadListV2ListItem => {
    const snoozeWakeLabelText =
      item.snoozed && item.thread.snoozedUntil != null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    // Put the clock on items so recycler equality limits ticks to rows displaying snooze preset times.
    const snoozePresetMinute =
      !item.snoozed &&
      input.snoozeLabelNow !== undefined &&
      (input.snoozeEnvironmentIds?.has(item.thread.environmentId) ?? true) &&
      canSnooze(item.thread, { now: input.snoozeLabelNow })
        ? input.snoozeLabelNow
        : undefined;
    const move =
      item.variant === "card"
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    const reorderSupported =
      !item.snoozed &&
      (item.pinned
        ? input.pinReorderEnvironmentIds?.has(item.thread.environmentId) === true
        : input.workingShelfEnabled !== true &&
          input.activeReorderEnvironmentIds?.has(item.thread.environmentId) === true);
    return {
      type: "v2-thread",
      key: `v2-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      snoozePresetMinute,
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      reorderSupported,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const isFilteredLens = input.lens !== undefined && input.lens !== "all";
  const isActivePendingTask = (task: PendingNewTask) =>
    task.key === input.activePendingKey ||
    (task.kind === "pending" &&
      `${task.environmentId}:${task.message.threadId}` === (input.selectedThreadKey ?? null));
  const toPendingListItems = (
    tasks: ReadonlyArray<PendingNewTask>,
    outsideFilter = false,
    hermesHome = false,
  ): ThreadListV2ListItem[] =>
    tasks.map((pendingTask, index): ThreadListV2ListItem => ({
      type: "v2-pending",
      key: `v2-${pendingTask.key}`,
      pendingTask,
      showPendingDivider: !outsideFilter && index === 0,
      ...(outsideFilter && index === 0 ? { outsideFilter: true } : {}),
      ...(hermesHome ? { hermesHome: true } : {}),
      showTrailingDivider: false,
    }));
  const groupedPending =
    input.hermesHomes && input.hermesHomes.length > 0
      ? groupConversationsByHome(
          input.pendingTasks.map((pendingTask) => ({
            pendingTask,
            environmentId: pendingTask.environmentId,
            providerInstanceId:
              resolvePendingTaskProviderInstanceId(pendingTask) ?? ("" as ProviderInstanceId),
          })),
          input.hermesHomes.map((entry) => entry.home),
        )
      : null;
  const codingPendingItems = isFilteredLens
    ? []
    : toPendingListItems(
        groupedPending
          ? groupedPending.coding.map((entry) => entry.pendingTask)
          : input.pendingTasks,
      );
  const retainedPendingItems = isFilteredLens ? toPendingListItems(input.pendingTasks, true) : [];
  const pinnedCount = input.pinnedCount ?? 0;
  const pinnedShelfHeaderIndex = input.pinnedShelfHeaderIndex ?? null;
  const workingCount = input.workingCount ?? 0;
  const workingShelfHeaderIndex = input.workingShelfHeaderIndex ?? null;
  const snoozedCount = input.snoozedCount ?? 0;
  const snoozedShelfHeaderIndex = input.snoozedShelfHeaderIndex ?? null;
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const snoozedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const workingEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const activeEnd = workingShelfHeaderIndex ?? workingEnd;
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const result: ThreadListV2ListItem[] = [...codingPendingItems];
  if (pinnedShelfHeaderIndex !== null && pinnedCount > 0) {
    result.push({
      type: "v2-pinned-shelf",
      key: "v2-pinned-shelf",
      count: pinnedCount,
      expanded: input.pinnedShelfExpanded !== false,
      disabled: shelfDisabled,
      dot: input.pinnedShelfDot ?? null,
      summary: input.pinnedSummary ?? null,
      hiddenCount: input.pinnedHiddenCount ?? 0,
    });
    result.push(...threadItems.slice(0, pinnedShelfHeaderIndex));
  }
  for (const hermesHome of input.hermesHomes ?? []) {
    const allHomePending =
      groupedPending?.hermes
        .find(
          (entry) =>
            conversationHomeKey(entry.home.environmentId, entry.home.instanceId) === hermesHome.key,
        )
        ?.conversations.map((entry) => entry.pendingTask) ?? [];
    const visibleHomePending =
      hermesHome.pendingTasks ??
      (hermesHome.collapsed ? allHomePending.filter(isActivePendingTask) : allHomePending);
    const loadedCount =
      hermesHome.pendingTasks !== undefined
        ? hermesHome.loadedCount
        : hermesHome.loadedCount + allHomePending.length;
    result.push({
      type: "v2-hermes-home",
      key: `v2-hermes-home:${hermesHome.key}`,
      homeKey: hermesHome.key,
      home: hermesHome.home,
      collapsed: hermesHome.collapsed,
      loadedCount,
      attentionCount: hermesHome.attentionCount,
      unknownCount: hermesHome.unknownCount,
      dot: hermesHome.dot,
      disabled: shelfDisabled,
    });
    result.push(...toPendingListItems(visibleHomePending, false, true));
    result.push(...threadItems.slice(hermesHome.startIndex, hermesHome.endIndex));
  }
  const idleStart = input.hermesHomes?.at(-1)?.endIndex ?? pinnedShelfHeaderIndex ?? 0;
  const idleSlice = threadItems.slice(idleStart, activeEnd);
  if (input.projectFolders != null) {
    const shiftedFolders = input.projectFolders.map((folder) => ({
      ...folder,
      startIndex: folder.startIndex - idleStart,
    }));
    result.push(
      ...spliceProjectFolderListItems(idleSlice, idleSlice.length, shiftedFolders, shelfDisabled),
    );
  } else {
    const idleCount = input.idleCount ?? 0;
    if (idleCount > 0) {
      result.push({
        type: "v2-idle-shelf",
        key: "v2-idle-shelf",
        count: idleCount,
        expanded: input.idleShelfExpanded !== false,
        disabled: shelfDisabled,
        dot: input.idleShelfDot ?? null,
      });
    }
    result.push(...idleSlice);
  }
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "v2-working-shelf",
      key: "v2-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
      dot: input.workingShelfDot ?? null,
    });
    result.push(...threadItems.slice(workingShelfHeaderIndex, workingEnd));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "v2-snoozed-shelf",
      key: "v2-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
      dot: input.snoozedShelfDot ?? null,
    });
    result.push(...threadItems.slice(snoozedShelfHeaderIndex, snoozedEnd));
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "v2-settled-shelf",
      key: "v2-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
      dot: input.settledShelfDot ?? null,
    });
    result.push(...threadItems.slice(settledShelfHeaderIndex));
  }
  result.push(...retainedPendingItems);
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      (next?.type === "v2-thread" && !next.item.outsideFilter) ||
      (next?.type === "v2-pending" && !next.showPendingDivider && !next.outsideFilter);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

const sortSettledThreadsReusingLast = createMemoizedSettledThreadSorter<EnvironmentThreadShell>();

export function buildThreadListV2Items(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  readonly projectTitleByKey?: ReadonlyMap<string, string>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  readonly pinnedShelfExpanded?: boolean;
  readonly pinnedStatusEnabled?: boolean;
  readonly idleShelfExpanded?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly projectFolders?: ThreadListV2ProjectFolders | null;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Whether the shelf may list a settled row yet; older settled rows load in pages. */
  readonly isListedSettled?: (thread: EnvironmentThreadShell) => boolean;
  /** Settled threads in scope that are not local (older settled threads not loaded). */
  readonly unloadedSettledCount?: number;
  readonly conversation?: ThreadListConversationFilter;
  readonly pendingTasks?: ReadonlyArray<PendingNewTask>;
  readonly activePendingKey?: string | null;
}): ThreadListV2Layout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListV2OrderedSection({
            ...input,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const scopedProjectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const projectFolders = input.projectFolders ?? null;
  const workingShelfEnabled = input.workingShelfEnabled === true && projectFolders === null;
  const hasSearchQuery = foldSearchQuery(input.searchQuery).length > 0;
  const conversation = !hasSearchQuery ? input.conversation : undefined;
  const conversationCounts = conversation
    ? { all: 0, "needs-you": 0, completed: 0, running: 0, unknown: 0 }
    : undefined;
  const scopedPinned: EnvironmentThreadShell[] = [];
  let selectedOutsideLens: EnvironmentThreadShell | undefined;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const threadsForPartition =
    conversation && conversationCounts
      ? input.threads.filter((thread) => {
          if (
            thread.archivedAt !== null ||
            !isListedThreadLineage(thread.lineage) ||
            (input.environmentId !== null && thread.environmentId !== input.environmentId) ||
            (scopedProjectKeys !== null &&
              !scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`))
          ) {
            return false;
          }
          const selected = `${thread.environmentId}:${thread.id}` === input.selectedThreadKey;
          const supportsSettlement =
            input.settlementEnvironmentIds?.has(thread.environmentId) ?? true;
          const supportsSnooze = input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
          const isSnoozed = supportsSnooze && effectiveSnoozed(thread, { now });
          const hasQueuedMessages =
            queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) === true;
          const isSettled =
            !isSnoozed &&
            supportsSettlement &&
            thread.settledOverride === "settled" &&
            !hasQueuedMessages;
          if (!isSettled) {
            conversationCounts.all++;
          }
          if (!isSnoozed && !isSettled && thread.pinnedAt != null) {
            scopedPinned.push(thread);
          }
          const activity = conversationActivity(
            thread,
            conversation.liveEnvironmentIds.has(thread.environmentId),
          );
          const completed =
            activity === "idle" &&
            thread.latestRun?.status === "completed" &&
            hasUnseenCompletion(thread);
          const lensActivity = completed ? "completed" : activity;
          if (completed) conversationCounts.completed++;
          else if (activity !== "idle") conversationCounts[activity]++;
          if (conversation.lens === "all" || lensActivity === conversation.lens) {
            return true;
          }
          if (selected) {
            selectedOutsideLens = thread;
            return true;
          }
          return false;
        })
      : input.threads;
  const partition = partitionThreadList({
    threads: threadsForPartition,
    now,
    environmentId: input.environmentId,
    scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
    settlementEnvironmentIds: input.settlementEnvironmentIds,
    snoozeEnvironmentIds: input.snoozeEnvironmentIds,
    queuedThreadKeys,
    workingShelfEnabled,
    sortActiveBySend: projectFolders !== null,
    isWorking: input.isWorking,
    inboxReturnAt: input.inboxReturnAt,
    sortSettled: sortSettledThreadsReusingLast,
  });

  if (hasSearchQuery) {
    // Searching lists every match by rank across shelves, as the palette and
    // the web sidebar do, then threads listed for their messages in the
    // server's order. Each row keeps its shelf's look.
    const { titleMatches, contentMatches } = searchThreadList(
      filterSearchableThreads(partition.searchableThreads),
      input.searchQuery,
      input.matchedThreadKeys,
      Date.parse(now),
      {
        ...(input.projectTitleByKey === undefined
          ? {}
          : {
              projectTitleOf: (thread) =>
                input.projectTitleByKey?.get(`${thread.environmentId}:${thread.projectId}`) ?? null,
            }),
        ...(input.environmentLabelById === undefined
          ? {}
          : {
              environmentLabelOf: (thread) =>
                input.environmentLabelById?.get(thread.environmentId) ?? null,
            }),
      },
    );
    const contentOnlyThreadKeys = new Set(
      contentMatches.map((thread) =>
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
    );
    const slim = new Set([...partition.snoozedThreads, ...partition.settledThreads]);
    const snoozedThreads = new Set(partition.snoozedThreads);
    const pinnedThreads = new Set(partition.pinnedThreads);
    const results = [...titleMatches, ...contentMatches];
    return {
      ...(conversationCounts ? { conversationCounts } : {}),
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        pinned: pinnedThreads.has(thread),
        wokeAt: slim.has(thread) ? null : resolveThreadListV2WokeAt(thread, { now }),
        isLast: index === results.length - 1,
      })),
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      pinnedCount: 0,
      pinnedShelfHeaderIndex: null,
      pinnedShelfDot: null,
      pinnedSummary: null,
      pinnedHiddenCount: 0,
      idleCount: 0,
      idleShelfDot: null,
      workingShelfDot: null,
      snoozedShelfDot: null,
      settledShelfDot: null,
      workingCount: 0,
      workingShelfHeaderIndex: null,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  const orderedPinned = applyPendingThreadOrder(partition.pinnedThreads, "pinned", pending);
  const orderedActive =
    projectFolders !== null || workingShelfEnabled
      ? partition.activeThreads
      : applyPendingThreadOrder(partition.activeThreads, "active", pending);
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const shelves = deriveThreadListShelves({
    workingThreads: partition.workingThreads,
    snoozedThreads: partition.snoozedThreads,
    settledThreads: partition.settledThreads,
    workingShelfExpanded: input.workingShelfExpanded === true,
    snoozedShelfExpanded: input.snoozedShelfExpanded === true,
    settledShelfExpanded: input.settledShelfExpanded !== false,
    workingRouteThreadKey: selectedThreadKey,
    parkedRouteThreadKey: selectedThreadKey,
    settledLimit: input.settledLimit ?? Number.POSITIVE_INFINITY,
    isListedSettled: input.isListedSettled,
    unloadedSettledCount: input.unloadedSettledCount,
  });

  const items: ThreadListV2Item[] = [];
  const pinnedStatusCollapsed =
    input.pinnedShelfExpanded === false && input.pinnedStatusEnabled === true;
  const scopedOrderedPinned =
    conversation && conversation.lens !== "all"
      ? applyPendingThreadOrder(sortPinnedThreadsByOrderKey(scopedPinned), "pinned", pending)
      : orderedPinned;
  const pinnedPreview = pinnedStatusCollapsed
    ? (scopedOrderedPinned.find((thread) => resolvePinnedSummaryStatus(thread) === "attention") ??
      scopedOrderedPinned.find((thread) => resolvePinnedSummaryStatus(thread) === "failed"))
    : undefined;
  if (conversation && conversation.lens !== "all") {
    const slim = new Set([...partition.snoozedThreads, ...partition.settledThreads]);
    const snoozedThreads = new Set(partition.snoozedThreads);
    const settledThreads = new Set(partition.settledThreads);
    const pinnedThreads = new Set(partition.pinnedThreads);
    const ordered = [
      ...orderedPinned,
      ...orderedActive,
      ...partition.workingThreads,
      ...partition.snoozedThreads,
      ...partition.settledThreads,
    ];
    const results = [
      ...ordered.filter((thread) => thread !== selectedOutsideLens),
      ...(selectedOutsideLens ? [selectedOutsideLens] : []),
    ];
    return {
      ...(conversationCounts ? { conversationCounts } : {}),
      items: results.map((thread, index) => {
        const isPinnedPreview = pinnedStatusCollapsed && thread === pinnedPreview;
        return {
          thread,
          variant: "card",
          snoozed: snoozedThreads.has(thread),
          ...(settledThreads.has(thread) ? { settled: true } : {}),
          pinned: pinnedThreads.has(thread),
          ...(isPinnedPreview ? { compactPinnedPreview: true } : {}),
          ...(thread === selectedOutsideLens ? { outsideFilter: true } : {}),
          ...(isPinnedPreview && resolveThreadListV2Status(thread) === "failed"
            ? { preserveFailedStatus: true }
            : {}),
          wokeAt: slim.has(thread) ? null : resolveThreadListV2WokeAt(thread, { now }),
          isLast: index === results.length - 1,
        };
      }),
      projectFolders: null,
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      pinnedCount: 0,
      pinnedShelfHeaderIndex: null,
      pinnedShelfDot: null,
      pinnedSummary: null,
      pinnedHiddenCount: 0,
      idleCount: 0,
      idleShelfDot: null,
      workingShelfDot: null,
      snoozedShelfDot: null,
      settledShelfDot: null,
      workingCount: 0,
      workingShelfHeaderIndex: null,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
      contentOnlyThreadKeys: new Set<string>(),
    };
  }
  const visiblePinned =
    input.pinnedShelfExpanded !== false
      ? orderedPinned
      : [
          ...(pinnedPreview ? [pinnedPreview] : []),
          ...orderedPinned.filter(
            (thread) =>
              thread !== pinnedPreview &&
              `${thread.environmentId}:${thread.id}` === selectedThreadKey,
          ),
        ];
  const pinnedSummary = pinnedStatusCollapsed
    ? summarizeStatuses(orderedPinned.map(resolvePinnedSummaryStatus))
    : null;
  const pinnedHiddenCount = pinnedStatusCollapsed ? orderedPinned.length - visiblePinned.length : 0;
  // First active item index; the pinned rows always sit at the top of the list.
  const pinnedShelfHeaderIndex = orderedPinned.length > 0 ? visiblePinned.length : null;
  const notSelectedThread = (thread: EnvironmentThreadShell) =>
    `${thread.environmentId}:${thread.id}` !== selectedThreadKey;
  const hiddenShelfDot = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
    threads.length > 0 ? resolveThreadListV2ShelfDot(threads.filter(notSelectedThread)) : null;
  const pinnedShelfDot = input.pinnedShelfExpanded === false ? hiddenShelfDot(orderedPinned) : null;
  const workingShelfDot =
    input.workingShelfExpanded !== true ? hiddenShelfDot(partition.workingThreads) : null;
  const snoozedShelfDot =
    input.snoozedShelfExpanded !== true ? hiddenShelfDot(partition.snoozedThreads) : null;
  const settledShelfDot =
    input.settledShelfExpanded === false ? hiddenShelfDot(partition.settledThreads) : null;
  for (const thread of visiblePinned) {
    const isPinnedPreview = pinnedStatusCollapsed && thread === pinnedPreview;
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: true,
      ...(isPinnedPreview ? { compactPinnedPreview: true } : {}),
      ...(isPinnedPreview && resolveThreadListV2Status(thread) === "failed"
        ? { preserveFailedStatus: true }
        : {}),
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
    });
  }
  const renderedHomes = conversation
    ? conversation.homes.filter(
        (home) => input.environmentId === null || home.environmentId === input.environmentId,
      )
    : [];
  const groupedActive =
    renderedHomes.length > 0
      ? groupConversationsByHome(orderedActive, renderedHomes)
      : { coding: orderedActive, hermes: [] };
  const groupedPending =
    renderedHomes.length > 0 && input.pendingTasks !== undefined
      ? groupConversationsByHome(
          input.pendingTasks.map((pendingTask) => ({
            pendingTask,
            environmentId: pendingTask.environmentId,
            providerInstanceId:
              resolvePendingTaskProviderInstanceId(pendingTask) ?? ("" as ProviderInstanceId),
          })),
          renderedHomes,
        )
      : null;
  const hermesHomes: ThreadListV2HermesHomeLayout[] = [];
  for (const { home, conversations } of groupedActive.hermes) {
    const key = conversationHomeKey(home.environmentId, home.instanceId);
    const collapsed = conversation?.collapsedHomeKeys?.has(key) === true;
    const isLive = conversation?.liveEnvironmentIds.has(home.environmentId) === true;
    const homePendingTasks =
      groupedPending?.hermes
        .find(
          (entry) => conversationHomeKey(entry.home.environmentId, entry.home.instanceId) === key,
        )
        ?.conversations.map((entry) => entry.pendingTask) ?? [];
    const visiblePendingTasks = collapsed
      ? homePendingTasks.filter(
          (task) =>
            task.key === input.activePendingKey ||
            (task.kind === "pending" &&
              `${task.environmentId}:${task.message.threadId}` === selectedThreadKey),
        )
      : homePendingTasks;
    const visibleHermes = collapsed
      ? conversations.filter((t) => !notSelectedThread(t))
      : conversations;
    const startIndex = items.length;
    for (const thread of visibleHermes) {
      items.push({
        thread,
        variant: "card",
        snoozed: false,
        pinned: false,
        hermesHome: true,
        wokeAt: resolveThreadListV2WokeAt(thread, { now }),
        isLast: false,
      });
    }
    hermesHomes.push({
      key,
      home,
      collapsed,
      loadedCount: conversations.length + homePendingTasks.length,
      ...(input.pendingTasks !== undefined ? { pendingTasks: visiblePendingTasks } : {}),
      attentionCount: isLive
        ? conversations.filter((thread) => conversationActivity(thread, true) === "needs-you")
            .length
        : 0,
      unknownCount: isLive ? 0 : conversations.length,
      dot: collapsed ? hiddenShelfDot(conversations) : null,
      startIndex,
      endIndex: items.length,
    });
  }
  const orderedCodingActive = groupedActive.coding;
  const builtFolders =
    projectFolders === null
      ? null
      : buildProjectFolderSections({
          projectFolders,
          activeThreads: orderedCodingActive,
          startIndex: items.length,
          selectedThreadKey,
        });
  const visibleActive = builtFolders
    ? builtFolders.visibleThreads
    : input.idleShelfExpanded !== false
      ? orderedCodingActive
      : orderedCodingActive.filter((t) => !notSelectedThread(t));
  const idleShelfDot =
    builtFolders === null && input.idleShelfExpanded === false
      ? hiddenShelfDot(orderedCodingActive)
      : null;
  for (const thread of visibleActive) {
    items.push({
      thread,
      variant: builtFolders ? "folder" : "card",
      snoozed: false,
      pinned: false,
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
    });
  }
  const workingShelfHeaderIndex = shelves.workingCount > 0 ? items.length : null;
  for (const thread of shelves.visibleWorkingThreads) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
    });
  }
  const snoozedShelfHeaderIndex = shelves.snoozedCount > 0 ? items.length : null;
  for (const thread of shelves.visibleSnoozedThreads) {
    items.push({
      thread,
      variant: "slim",
      snoozed: true,
      pinned: false,
      wokeAt: null,
      isLast: false,
    });
  }
  const settledShelfHeaderIndex = shelves.settledCount > 0 ? items.length : null;
  for (const thread of shelves.renderedSettledThreads) {
    items.push({
      thread,
      variant: "slim",
      snoozed: false,
      settled: true,
      pinned: false,
      wokeAt: null,
      isLast: false,
    });
  }
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    ...(conversationCounts ? { conversationCounts } : {}),
    ...(hermesHomes.length > 0 ? { hermesHomes } : {}),
    projectFolders: builtFolders?.folders ?? null,
    hiddenSettledCount: shelves.hiddenSettledCount,
    listedSettledThreads: shelves.listedSettledThreads,
    pinnedCount: orderedPinned.length,
    pinnedShelfHeaderIndex,
    workingCount: shelves.workingCount,
    workingShelfHeaderIndex,
    snoozedCount: shelves.snoozedCount,
    snoozedShelfHeaderIndex,
    settledCount: shelves.settledCount,
    settledShelfHeaderIndex,
    pinnedShelfDot,
    pinnedSummary,
    pinnedHiddenCount,
    idleCount: orderedCodingActive.length,
    idleShelfDot,
    workingShelfDot,
    snoozedShelfDot,
    settledShelfDot,
    nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
    contentOnlyThreadKeys: new Set<string>(),
  };
}
