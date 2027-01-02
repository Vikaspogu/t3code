import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { parseInlineMarkdown } from "@t3tools/client-runtime/composer-editor/rich-text";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  openItemWorkEvidence,
  openItemWorkRef,
} from "@t3tools/client-runtime/state/open-item-evidence";
import {
  agentsWaiting,
  inboxAttention,
  openItemNeedsWorkReview,
  type InboxBand,
  isOpenItemInProgress,
  nextThreadWake,
  openItemChecklistProgress,
  openItemDailyBriefing,
  openItemDueState,
  openItemReminder,
  openItemDueAtFromLocalDate,
  openItemLinkHost,
  openItemWatchSources,
  openItemWorkNeedsAttention,
  openItemWorkStatus,
  openItemWorkStatusLabel,
  type OpenItemWorkStatus,
  openItemSourceKey,
} from "@t3tools/client-runtime/state/open-items";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { canExpandAgentRequest } from "@t3tools/client-runtime/state/thread-requests";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  customOpenItemKey,
  isOpenItemActionProviderReady,
  OPEN_ITEM_ARCHIVE_UNTIL,
  type OpenItemsPreferences,
  OPEN_ITEM_SOURCE_LABELS,
  openItemActionUrl,
  openItemPdfReceipt,
  openItemSourceActions,
  OpenItemsSourceKind,
  ThreadId,
  scheduledTaskOpenItemsSources,
  type EnvironmentId,
  type OpenItem,
  type OpenItemActionRequest,
  type OpenItemChecklistTemplate,
  type OpenItemSourceAction,
  type OpenItemSourceHealth,
  type OpenItemTransition,
  type OpenItemUpdateInput,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { use, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Linking, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import type { AppBarMenu, AppBarAction } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import { buildModelOptions, resolveNewTaskModelSelection } from "../../lib/modelOptions";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "../home/home-route-visibility";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { formatNextScheduledTaskRun } from "../settings/scheduledTaskPresentation";
import { openSettings } from "../settings/settings-navigation";
import { CustomSnoozeSheet } from "../threads/CustomSnoozeSheet";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import {
  nextOpenItemsPriorityWake,
  openItemSections,
  openItemSourceUrl,
  openItemsThisWeek,
  type OpenItemsSourceTask,
} from "./open-items-environments";
import {
  openItemsAtom,
  openItemsScopeAtom,
  openItemsEnvironmentIdsAtom,
  openItemsSourceTasksAtom,
} from "./open-items-state";
import { OpenItemSourceMark } from "./OpenItemSourceMark";
import { OpenItemAgentReply } from "./OpenItemAgentReply";
import { OpenItemScanDetails } from "./OpenItemScanDetails";
import { ChecklistEditor, ItemChecklist } from "./OpenItemChecklist";
import { OpenItemMonitoring } from "./OpenItemMonitoring";
import { OpenItemCapture, OpenItemSearch, OpenItemRelated } from "./OpenItemTools";
import { useInboxFilters } from "./useInboxFilters";
import { useOpenItemsClock } from "./useOpenItemsClock";

// Product names stay untranslated.
const SOURCE_LABEL = {
  ...OPEN_ITEM_SOURCE_LABELS,
  t3: "T3",
};
const SOURCE_FILTERS = ["all", ...OpenItemsSourceKind.literals, "t3"] as const;
type SourceFilter = ReturnType<typeof openItemSourceKey> | "all";

function useOpenItemsActions() {
  const registry = use(RegistryContext);
  const ids = useAtomValue(openItemsEnvironmentIdsAtom);
  const isCurrent = () => registry.get(openItemsEnvironmentIdsAtom) === ids;
  const open = useOpenLinkedThread();
  const openThread: typeof open = (target) => {
    if (isCurrent()) open(target);
  };
  return { isCurrent, openThread };
}

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    Dialog.alert(title, String(squashAtomCommandFailure(result)));
  }
}

function itemSourceLabel(item: OpenItem) {
  return item.source?.kind === "custom"
    ? item.source.label
    : SOURCE_LABEL[item.source?.kind ?? "t3"];
}

function ItemSection({
  title,
  count,
  source,
  initiallyCollapsed = false,
  children,
}: {
  readonly title: string;
  readonly count?: number;
  readonly source?: string | undefined;
  readonly initiallyCollapsed?: boolean;
  readonly children: ReactNode;
}) {
  const locale = useFormattingLocale();
  const [expanded, setExpanded] = useState(!initiallyCollapsed);
  return (
    <View>
      <RowPressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="min-h-[44px] flex-row items-center gap-2 android:min-h-[48px]"
      >
        <Text textRole="label" className="shrink font-t3-medium text-foreground-secondary">
          {title}
        </Text>
        {count !== undefined ? (
          <Text textRole="caption" className="text-foreground-muted">
            {count.toLocaleString(locale)}
          </Text>
        ) : null}
        {source ? (
          <Text textRole="caption" numberOfLines={1} className="max-w-[40%] text-foreground-muted">
            {source}
          </Text>
        ) : null}
        <View className="h-px flex-1 bg-border" />
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-icon-muted"
        />
      </RowPressable>
      {expanded ? children : null}
    </View>
  );
}

function CompactRow({
  title,
  source,
  sourceLabel,
  time,
  status,
  onPress,
  completion,
}: {
  readonly title: string;
  readonly source?: OpenItem["source"];
  readonly sourceLabel: string | null;
  readonly time: ReactNode;
  readonly status: ReactNode;
  readonly onPress: () => void;
  readonly completion?: ReactNode;
}) {
  return (
    <View className="flex-row items-center gap-1.5">
      <RowPressable
        accessibilityRole="button"
        onPress={onPress}
        className="min-h-14 min-w-0 flex-1 flex-row items-start gap-2.5 rounded-lg py-2"
      >
        <OpenItemSourceMark source={source} />
        <View className="min-w-0 flex-1 gap-1">
          <Text textRole="body" numberOfLines={2}>
            {title}
          </Text>
          <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
            {sourceLabel ? (
              <Text
                textRole="caption"
                className="max-w-[45%] text-foreground-secondary"
                numberOfLines={1}
              >
                {sourceLabel}
              </Text>
            ) : null}
            <Text textRole="caption" className="text-foreground-muted">
              {time}
            </Text>
            {status}
          </View>
        </View>
        {completion ? null : (
          <View className="self-center pl-1">
            <SymbolView name="chevron.right" size={16} tintColorClassName="accent-chevron" />
          </View>
        )}
      </RowPressable>
      {completion}
    </View>
  );
}

function WorkStatusLabel({ status }: { readonly status: OpenItemWorkStatus | null }) {
  const m = useMessages();
  if (status === null) return null;
  const tone =
    status === "failed"
      ? "text-danger-foreground"
      : openItemWorkNeedsAttention(status)
        ? "text-warning-foreground"
        : status === "working"
          ? "text-adaptive-sky-800-300"
          : "text-primary-text";
  return (
    <Text textRole="caption" className={tone}>
      {openItemWorkStatusLabel(status, m)}
    </Text>
  );
}

function AgentRequestRow({
  thread,
  status,
  sourceLabel,
  isCurrent,
  onOpen,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly status: OpenItemWorkStatus;
  readonly sourceLabel: string;
  readonly isCurrent: () => boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [sending, setSending] = useState(false);
  const canExpand = canExpandAgentRequest(thread);
  return (
    <>
      <CompactRow
        title={thread.title}
        sourceLabel={sourceLabel}
        time={
          <RelativeTime
            timestamp={thread.pendingUserInputAt ?? thread.pendingApprovalAt ?? thread.updatedAt}
          />
        }
        status={<WorkStatusLabel status={status} />}
        onPress={canExpand ? () => setExpanded(true) : onOpen}
      />
      {expanded && canExpand ? (
        <Sheet
          title={thread.title}
          expandedOnly
          onClose={() => setExpanded(false)}
          dismissDisabled={sending}
        >
          <SheetScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-4 px-5 pt-4"
          >
            <WorkStatusLabel status={status} />
            <OpenItemAgentReply thread={thread} isCurrent={isCurrent} onSending={setSending} />
            <Button
              label={gt`Open thread`}
              icon="text.bubble"
              fullWidth
              disabled={sending}
              onPress={() => {
                setExpanded(false);
                onOpen();
              }}
            />
          </SheetScrollView>
        </Sheet>
      ) : null}
    </>
  );
}

function reviewLineText(line: string) {
  return parseInlineMarkdown(line)
    .map((span) => span.text)
    .join("");
}

function WorkReview({
  item,
  target,
  thread,
  excerpt,
  onOpen,
}: {
  readonly item: OpenItem;
  readonly target: ScopedThreadRef;
  readonly thread: EnvironmentThreadShell;
  readonly excerpt: string | null;
  readonly onOpen: (url: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const turns = useAtomValue(environmentThreadDetails.visibleTurnItemsAtom(target));
  const { headline, action, findings, links } = openItemWorkEvidence(
    item,
    target,
    thread,
    turns,
    m,
  );
  return (
    <View className="w-full gap-2">
      <Text selectable textRole="headline">
        {reviewLineText(headline) || gt`Open the work thread to review the agent’s response.`}
      </Text>
      {action ? (
        <Text selectable textRole="body">
          {reviewLineText(action)}
        </Text>
      ) : null}
      {links.length > 0 ? (
        <ListSection>
          {links.map((link) => (
            <ListActionRow
              key={link.url}
              icon="arrow.up.right"
              label={link.label}
              description={[link.status, new URL(link.url).host].filter(Boolean).join(" / ")}
              onPress={() => onOpen(link.url)}
            />
          ))}
        </ListSection>
      ) : null}
      {findings && findings !== headline ? (
        <ItemSection title={gt`Full findings`} initiallyCollapsed>
          <Text selectable textRole="body">
            {findings}
          </Text>
        </ItemSection>
      ) : null}
      {excerpt ? (
        <ItemSection title={gt`Original details`} initiallyCollapsed>
          <Text selectable textRole="footnote" className="text-foreground-secondary">
            {excerpt}
          </Text>
        </ItemSection>
      ) : null}
    </View>
  );
}

function SourceWorkActions({
  item,
  environmentId,
  actions,
  sourceRevision,
  busy,
  onStart,
  onOpenWork,
}: {
  readonly item: OpenItem;
  readonly environmentId: EnvironmentId;
  readonly actions: readonly Extract<OpenItemSourceAction, { kind: "work" }>[];
  readonly sourceRevision: number;
  readonly busy: boolean;
  readonly onStart: (request: OpenItemActionRequest) => Promise<void>;
  readonly onOpenWork: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const work = useEnvironmentQuery(
    actions.length > 0 || item.workRevision != null
      ? serverEnvironment.openItemWork({
          environmentId,
          input: {
            id: item.id,
            revision: item.workRevision ? `${item.updatedAt}/${item.workRevision}` : item.updatedAt,
          },
        })
      : null,
  );
  const state = work.successResult?.value;
  if (state?.status === "open_thread") {
    return (
      <ListActionRow
        label={gt`Open work thread`}
        icon="text.bubble"
        disabled={busy}
        onPress={() => onOpenWork(state.threadId)}
      />
    );
  }
  const denied = managedRuntimeModeDenial(config?.managedPolicy, "approval-required", resolve);
  if (work.error || state?.status === "recovery_needed" || item.workRevision != null) {
    return (
      <ListActionRow
        label={gt`Check again`}
        description={work.error ?? gt`Start not confirmed`}
        onPress={work.refresh}
        disabled={busy || work.isPending}
      />
    );
  }
  return actions.map((action) => {
    const instanceId = action.providerInstanceId;
    const selection =
      instanceId === undefined
        ? scheduledTaskDefaultModel(config, null)
        : resolveNewTaskModelSelection({
            draftSelection: null,
            projectDefaultSelection: null,
            stickySelection: null,
            modelOptions: buildModelOptions(config, null, instanceId, null).filter(
              (option) => option.selection.instanceId === instanceId && !option.isLegacy,
            ),
          });
    const available = !denied && state?.status === "available" && state.sourceActions === true;
    const ready =
      selection &&
      isOpenItemActionProviderReady(
        action,
        selection.instanceId,
        config?.providers ?? [],
        selection.model,
      );
    const description = !available
      ? (denied ?? gt`Unavailable`)
      : !ready || !selection
        ? gt`Provider unavailable`
        : gt`Supervised action with ${{ agent: selection.instanceId }}`;
    return (
      <ListActionRow
        key={action.id}
        label={action.label}
        icon="text.bubble"
        loading={work.isPending}
        disabled={busy || !available || !ready}
        description={description}
        onPress={() => {
          if (busy || !available || !ready || !selection) return;
          void Dialog.confirm({
            title: action.label,
            message: `${description}\n\n${action.instruction}`,
            confirmText: gt`Run now`,
            onConfirm: () => {
              void onStart({
                id: action.id,
                sourceRevision,
                itemUpdatedAt: item.updatedAt,
                modelSelection: selection,
              }).finally(work.refresh);
            },
          });
        }}
      />
    );
  });
}

function SnoozeOptions({
  onSelect,
  onCustom,
  onCancel,
}: {
  readonly onSelect: (value: string) => void;
  readonly onCustom: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const [shown, setShown] = useState(() => resolveSnoozePresets(new Date(), { locale }, resolve));
  return (
    <ListSection title={gt`Snooze until`}>
      {shown
        .filter((option) => option.id !== "indefinite")
        .map((option) => (
          <ListActionRow
            key={option.id}
            label={option.label}
            description={option.whenLabel}
            icon="clock"
            onPress={() => {
              const now = new Date();
              const choice = pickSnoozePreset({ shown, id: option.id, now });
              if (choice) onSelect(choice.snoozedUntil);
              else setShown(resolveSnoozePresets(now, { locale }, resolve));
            }}
          />
        ))}
      <ListActionRow
        label={gt`Choose date and time`}
        icon="calendar.badge.clock"
        onPress={onCustom}
      />
      <ListActionRow label={gt`Cancel`} icon="xmark" onPress={onCancel} />
    </ListSection>
  );
}

type Priority = OpenItemsPreferences["priorities"][number]["priority"];

function OpenItemRow({
  item,
  environmentId,
  sourceTasks,
  monitoringEnabled,
  checklistTemplates,
  formatTime,
  onStartAction,
  inProgress,
  workStatus,
  workThread,
  needsReview,
  reviewLabel,
  priority,
  onPriority,
  hideSource,
  onReviewed,
  relatedItems,
  overdue,
  dueLabel,
  snoozedUntilLabel,
  busy: updating,
  onUpdate,
  onDismiss,
  isCurrent,
  onOpenThread,
  onOpenWorkThread,
  workDescription,
}: {
  readonly item: OpenItem;
  readonly environmentId: EnvironmentId;
  readonly sourceTasks: readonly OpenItemsSourceTask[];
  readonly monitoringEnabled: boolean;
  readonly checklistTemplates: readonly OpenItemChecklistTemplate[] | undefined;
  readonly formatTime: ReturnType<typeof useMessageTimeFormatter>;
  readonly onStartAction: (request: OpenItemActionRequest) => Promise<void>;
  readonly inProgress: boolean;
  readonly workStatus: OpenItemWorkStatus | null;
  readonly workThread: EnvironmentThreadShell | undefined;
  readonly needsReview: boolean;
  readonly reviewLabel: string | null;
  readonly priority: ReturnType<ReturnType<typeof useInboxFilters>["priorityFor"]> | undefined;
  readonly onPriority: ((value: Priority | null) => void) | undefined;
  readonly hideSource: boolean;
  readonly onReviewed: () => void;
  readonly relatedItems: (() => readonly OpenItem[]) | null;
  readonly overdue: boolean;
  readonly dueLabel: string | null;
  readonly snoozedUntilLabel: string | null;
  readonly busy: boolean;
  readonly onUpdate: (patch: Omit<OpenItemUpdateInput, "id">, onSuccess?: () => void) => void;
  readonly onDismiss: () => void;
  readonly isCurrent: () => boolean;
  readonly onOpenThread: (() => void) | null;
  readonly onOpenWorkThread: (threadId: ThreadId) => void;
  readonly workDescription: string | undefined;
}) {
  const gt = useGT();
  const [sending, setSending] = useState(false);
  const busy = updating || sending;
  const canStart = useAtomValue(serverEnvironment.startOpenItemWork.permissionAtom(environmentId));
  const canUpdate = useAtomValue(serverEnvironment.updateOpenItem.permissionAtom(environmentId));
  const canDismiss = useAtomValue(serverEnvironment.deleteOpenItem.permissionAtom(environmentId));
  const done = item.status === "done";
  const time =
    done && item.closedAt ? (
      <>
        {gt({ context: "open item history entry" })`Closed`}{" "}
        <RelativeTime timestamp={item.closedAt} />
      </>
    ) : (
      <RelativeTime timestamp={item.createdAt} />
    );
  const canMonitor = monitoringEnabled && canUpdate && !done && item.inProgressAt == null;
  const archived = item.archivedAt != null || item.snoozedUntil === OPEN_ITEM_ARCHIVE_UNTIL;
  const source = itemSourceLabel(item);
  // The native title bar is one line. Keep longer subjects readable before opening More.
  const longTitle = item.title.length > 32 || item.title.includes("\n");
  const sourceUrl = openItemSourceUrl(item);
  const linkHost = openItemLinkHost(item);
  const [showMore, setShowMore] = useState(false);
  const [snooze, setSnooze] = useState<"presets" | "custom" | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const review = workStatus === "finished" ? openItemWorkRef(item, environmentId) : null;
  const [editingChecklist, setEditingChecklist] = useState<{
    item: OpenItem;
    steps: readonly string[];
  } | null>(null);
  const canEditChecklist = checklistTemplates !== undefined && canUpdate && !done;
  const progress = item.checklist ? openItemChecklistProgress(item.checklist) : null;
  const closeDetails = () => {
    setShowDetails(false);
    setShowMore(false);
    setSnooze(null);
    setEditingChecklist(null);
    if (isCurrent()) onReviewed();
  };
  const saveSnooze = (snoozedUntil: string) => {
    if (!isCurrent() || !canUpdate || busy || done) return;
    onUpdate({ snoozedUntil, expectedUpdatedAt: item.updatedAt }, closeDetails);
  };
  const task = showDetails
    ? sourceTasks.find(
        (entry) =>
          entry.environmentId === environmentId &&
          !entry.stale &&
          entry.task.id === item.source?.scheduledTaskId,
      )?.task
    : undefined;
  const configured = task ? openItemSourceActions(item, task) : [];
  const watchSources =
    showDetails && (canMonitor || item.watch)
      ? openItemWatchSources(
          item,
          sourceTasks
            .filter((entry) => entry.environmentId === environmentId && !entry.stale)
            .map((entry) => entry.task),
        )
      : [];
  const activeSource = item.watch
    ? watchSources.find(
        (entry) =>
          entry.scheduledTaskId === item.watch?.scheduledTaskId &&
          entry.sourceKey === item.watch.sourceKey,
      )
    : item.source && item.source.kind !== "custom"
      ? watchSources[0]
      : undefined;
  const workActions =
    snoozedUntilLabel === null ? configured.filter((action) => action.kind === "work") : [];
  const pdf =
    item.source && workActions.some((action) => action.recordGuard === "gmail-pdf")
      ? openItemPdfReceipt(item.source)
      : null;
  const reminder = openItemReminder(pdf ? null : item.source);
  const suggestedDueAt =
    reminder.deadline && !item.dueAt && !item.repeat
      ? openItemDueAtFromLocalDate(reminder.deadline)
      : null;
  const excerpt = pdf
    ? gt`Gmail PDF received ${{ time: formatTime(pdf.received) }} (part ${{ part: pdf.part }}).`
    : reminder.text;
  const doneLabel = done
    ? gt`Reopen`
    : review
      ? gt`Done in T3`
      : gt({ context: "button, mark an open item as done" })`Done`;
  const toggleDone = () => onUpdate({ status: done ? "open" : "done" });
  const openSource = (url: string) => {
    void Linking.openURL(url).catch(() => {
      if (isCurrent()) Dialog.alert(gt`Could not open link`, url);
    });
  };
  const priorityLabels = { now: gt`Now`, today: gt`Today`, low: gt`Can wait` };
  const status = (
    <>
      {priority?.showLabel &&
      (priority.priority === "now" ||
        priority.priority === "today" ||
        priority.priority === "low") ? (
        <Text textRole="caption" className="text-primary-text">
          {priorityLabels[priority.priority]}
        </Text>
      ) : null}
      <WorkStatusLabel status={workStatus} />
      {progress ? (
        <Text textRole="caption" className="text-foreground-muted">
          {gt`Checklist ${{ completed: progress.completed }}/${{ total: progress.total }}`}
        </Text>
      ) : null}
      {needsReview ? (
        <Text textRole="caption" className="text-warning-foreground">{gt`Needs review`}</Text>
      ) : null}
      {dueLabel !== null ? (
        <Text
          textRole="caption"
          className={overdue ? "text-danger-foreground" : "text-foreground-muted"}
        >
          {dueLabel}
        </Text>
      ) : null}
      {snoozedUntilLabel !== null ? (
        <Text textRole="caption" className="text-foreground-muted">
          {snoozedUntilLabel}
        </Text>
      ) : null}
      {item.checkBackAt ? (
        <Text textRole="caption" className="text-foreground-muted">
          {gt`Check back ${{ time: formatTime(item.checkBackAt) }}`}
        </Text>
      ) : null}
      {item.watch ? (
        <Text textRole="caption" className="text-foreground-muted">{gt`Watching`}</Text>
      ) : null}
    </>
  );
  const renderActions = () => {
    const actions: (ComponentProps<typeof ListActionRow> & { id: string })[] = [];
    const secondary: typeof actions = [];
    const workThreadId = item.workThreadId;
    if (workThreadId != null) {
      actions.push({
        id: "work-thread",
        label:
          workThread && canExpandAgentRequest(workThread) ? gt`Open thread` : gt`Open work thread`,
        icon: "text.bubble",
        description:
          workStatus === "finished"
            ? [gt`Agent finished`, workDescription].filter(Boolean).join(" / ")
            : workDescription,
        onPress: () => onOpenWorkThread(workThreadId),
      });
    }
    let includesSource = false;
    for (const action of configured) {
      const url = openItemActionUrl(item, action);
      if (!url) continue;
      if (url === sourceUrl) includesSource = true;
      actions.push({
        id: `link:${action.id}`,
        label: action.label,
        icon: "arrow.up.right",
        description: new URL(url).host,
        onPress: () => openSource(url),
      });
    }
    if (sourceUrl && !includesSource) {
      actions.push({
        id: "source",
        label: gt`Open in ${{ source }}`,
        icon: "arrow.up.right",
        description: linkHost ?? undefined,
        onPress: () => openSource(sourceUrl),
      });
    }
    const hasPrimaryLink = actions.length > 0;
    secondary.push(...actions.splice(1));
    const primaryWorkCount = hasPrimaryLink ? 0 : 1;
    const availableWork = canStart ? workActions : [];
    const visibleWork = showMore ? availableWork : availableWork.slice(0, primaryWorkCount);
    const inspectWork = visibleWork.length > 0 || (item.workRevision != null && !workThreadId);
    if (canUpdate) {
      actions.push({
        id: "completion",
        label: doneLabel,
        ...(review && !done ? { description: gt`Done only closes this item in T3.` } : {}),
        icon: done ? "arrow.uturn.backward" : "checkmark.circle",
        onPress: toggleDone,
      });
    }
    if (canUpdate && !done) {
      if (!archived) {
        actions.push(
          snoozedUntilLabel !== null
            ? {
                id: "wake",
                label: gt({ context: "button, end an open item's snooze" })`Wake`,
                icon: "clock",
                onPress: () => onUpdate({ snoozedUntil: null }),
              }
            : {
                id: "snooze",
                label: gt`Snooze`,
                icon: "clock",
                onPress: () => setSnooze("presets"),
              },
        );
      }
      if (canMonitor && (archived || activeSource)) {
        secondary.push({
          id: "archive",
          label: archived ? gt`Restore` : gt`Archive until activity`,
          icon: archived ? "arrow.uturn.backward" : "archivebox",
          onPress: () => onUpdate({ expectedUpdatedAt: item.updatedAt, archived: !archived }),
        });
      }
      if (snoozedUntilLabel === null && !inProgress) {
        secondary.push({
          id: "in-progress",
          label: gt`In progress`,
          icon: "circle.dashed",
          onPress: () => onUpdate({ inProgress: true }),
        });
      }
      if (inProgress || needsReview) {
        secondary.push({
          id: "needs-me",
          label: gt`Move to Needs you`,
          icon: "bell.badge",
          onPress: () => onUpdate({ direction: "needs_me", inProgress: false }),
        });
      }
      if (inProgress) {
        secondary.push({
          id: "waiting",
          label: gt`Waiting on others`,
          icon: "person.2",
          onPress: () => onUpdate({ direction: "waiting_on_other", inProgress: false }),
        });
      }
    }
    if (onOpenThread) {
      secondary.push({
        id: "thread",
        label: gt`Open thread`,
        icon: "text.bubble",
        onPress: onOpenThread,
      });
    }
    if (canDismiss) {
      secondary.push({
        id: "dismiss",
        label: gt({ context: "button, remove an open item from the list" })`Dismiss`,
        icon: "trash",
        tone: "danger",
        onPress: () =>
          Dialog.confirm({
            title: gt`Dismiss this item?`,
            message: item.title,
            confirmText: gt`Dismiss`,
            destructive: true,
            onConfirm: () => {
              if (!isCurrent() || busy) return;
              closeDetails();
              onDismiss();
            },
          }),
      });
    }
    const hasMore =
      secondary.length > 0 ||
      availableWork.length > primaryWorkCount ||
      (canEditChecklist && !item.checklist) ||
      canMonitor ||
      (relatedItems && canUpdate && !done);
    if (actions.length === 0 && !inspectWork && !hasMore) return null;
    const row = ({ id, onPress, ...action }: (typeof actions)[number]) => (
      <ListActionRow
        key={id}
        {...action}
        disabled={busy}
        onPress={() => {
          if (busy || !isCurrent()) return;
          if (id !== "snooze" && id !== "dismiss") closeDetails();
          onPress();
        }}
      />
    );
    const work = inspectWork ? (
      <SourceWorkActions
        item={item}
        environmentId={environmentId}
        actions={visibleWork}
        sourceRevision={task?.openItemsCustomRevision ?? 0}
        busy={busy}
        onOpenWork={(threadId) => {
          if (!busy && isCurrent()) {
            closeDetails();
            onOpenWorkThread(threadId);
          }
        }}
        onStart={async (request) => {
          if (!busy && isCurrent()) {
            closeDetails();
            await onStartAction(request);
          }
        }}
      />
    ) : null;
    return (
      <ListSection>
        {!hasPrimaryLink ? work : null}
        {actions.map(row)}
        {hasMore ? (
          <ListActionRow
            label={showMore ? gt`Show less` : gt`More`}
            icon={showMore ? "chevron.up" : "ellipsis"}
            onPress={() => setShowMore(!showMore)}
          />
        ) : null}
        {hasPrimaryLink ? work : null}
        {showMore ? secondary.map(row) : null}
      </ListSection>
    );
  };
  return (
    <>
      <CompactRow
        title={item.title}
        source={item.source}
        sourceLabel={hideSource ? null : source}
        time={time}
        status={
          <>
            {reviewLabel ? (
              <Text
                accessibilityLabel={reviewLabel}
                textRole="caption"
                className="text-primary-text"
              >
                {reviewLabel === gt`New` ? "●" : reviewLabel}
              </Text>
            ) : null}
            {status}
          </>
        }
        onPress={() => setShowDetails(true)}
        completion={
          canUpdate ? (
            <RowPressable
              accessibilityRole="checkbox"
              accessibilityLabel={`${doneLabel}, ${item.title}`}
              accessibilityState={{ checked: done, disabled: busy, busy }}
              disabled={busy}
              className="-mr-3 size-[44px] items-center justify-center rounded-full android:size-[48px]"
              onPress={toggleDone}
            >
              <SymbolView
                name={done ? "checkmark.circle" : "circle"}
                size={22}
                tintColorClassName={done ? "accent-adaptive-emerald-800-300" : "accent-icon-muted"}
              />
            </RowPressable>
          ) : null
        }
      />
      {snooze === "custom" ? (
        <CustomSnoozeSheet onClose={() => setSnooze(null)} onSnooze={saveSnooze} />
      ) : showDetails ? (
        <Sheet
          title={item.title}
          expandedOnly
          onClose={closeDetails}
          dismissDisabled={sending || (!!editingChecklist && canEditChecklist)}
        >
          <SheetScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-4 px-5 pt-4"
          >
            <View className="flex-row flex-wrap items-center gap-2">
              <View className="w-full flex-row items-baseline gap-3">
                <Text textRole="footnote" className="min-w-0 flex-1 font-t3-medium">
                  {source}
                </Text>
                {reviewLabel ? (
                  <Text textRole="caption" className="text-primary-text">
                    {reviewLabel}
                  </Text>
                ) : null}
                <Text textRole="caption" className="text-foreground-muted">
                  {time}
                </Text>
              </View>
              {longTitle || showMore || !canUpdate ? (
                <Text selectable textRole="headline" className="w-full">
                  {item.title}
                </Text>
              ) : null}
              {status}
              {item.watch ? (
                <Text selectable textRole="footnote" className="w-full">
                  {activeSource?.label ?? gt`Unavailable`} / {item.watch.condition}
                </Text>
              ) : null}
              {item.attentionAt || item.attentionEvidence ? (
                <Text selectable textRole="footnote" className="w-full text-primary-text">
                  {item.attentionEvidence ?? gt`Check-back due`}
                </Text>
              ) : null}
              {review && workThread ? (
                <WorkReview
                  item={item}
                  target={review}
                  thread={workThread}
                  excerpt={excerpt}
                  onOpen={(url) => {
                    if (!busy && isCurrent()) openSource(url);
                  }}
                />
              ) : excerpt ? (
                <Text selectable textRole="footnote" className="w-full text-foreground-secondary">
                  {excerpt}
                </Text>
              ) : null}
              {reminder.deadline ? (
                <Text
                  textRole="footnote"
                  className="w-full"
                >{gt`Source deadline ${{ date: reminder.deadline }}`}</Text>
              ) : null}
              {suggestedDueAt && canUpdate && !done && !archived ? (
                <Button
                  size="compact"
                  label={gt`Use as due date`}
                  disabled={busy}
                  onPress={() => {
                    if (isCurrent() && !busy)
                      onUpdate({ dueAt: suggestedDueAt, expectedUpdatedAt: item.updatedAt });
                  }}
                />
              ) : null}
            </View>
            {!snooze && !editingChecklist && workThread && canExpandAgentRequest(workThread) ? (
              <OpenItemAgentReply
                thread={workThread}
                isCurrent={isCurrent}
                onSending={setSending}
              />
            ) : null}
            {onPriority && priority && !snooze && !editingChecklist ? (
              <View className="gap-2">
                <Text textRole="footnote" className="text-foreground-muted">{gt`Priority`}</Text>
                <View className="flex-row flex-wrap gap-2">
                  {(["now", "today", "low"] as const).map((value) => (
                    <Chip
                      key={value}
                      label={priorityLabels[value]}
                      size="large"
                      selected={priority.priority === value}
                      onPress={() =>
                        onPriority(priority.isManual && priority.priority === value ? null : value)
                      }
                    />
                  ))}
                  {priority.isManual ? (
                    <Chip label={gt`Auto`} size="large" onPress={() => onPriority(null)} />
                  ) : null}
                </View>
              </View>
            ) : null}
            {snooze === "presets" ? (
              <SnoozeOptions
                onSelect={saveSnooze}
                onCustom={() => setSnooze("custom")}
                onCancel={() => setSnooze(null)}
              />
            ) : editingChecklist && canEditChecklist ? (
              <ChecklistEditor
                original={editingChecklist.item}
                initialSteps={editingChecklist.steps}
                templates={checklistTemplates}
                stale={editingChecklist.item.updatedAt !== item.updatedAt}
                busy={busy}
                onSave={(checklist) =>
                  onUpdate({ checklist, expectedUpdatedAt: editingChecklist.item.updatedAt }, () =>
                    setEditingChecklist(null),
                  )
                }
                onCancel={() => setEditingChecklist(null)}
              />
            ) : (
              <>
                {renderActions()}
                {item.checklist || showMore ? (
                  <ItemChecklist
                    checklist={item.checklist}
                    suggestions={
                      snoozedUntilLabel === null
                        ? configured.filter((action) => action.kind === "checklist")
                        : []
                    }
                    busy={busy}
                    {...(canEditChecklist
                      ? {
                          onEdit: (steps) => setEditingChecklist({ item, steps }),
                          onChange: (checklist) =>
                            onUpdate({ checklist, expectedUpdatedAt: item.updatedAt }),
                        }
                      : {})}
                  />
                ) : null}
                {canMonitor && (showMore || item.watch || item.checkBackAt) ? (
                  <OpenItemMonitoring
                    item={item}
                    sources={watchSources}
                    busy={busy}
                    onUpdate={onUpdate}
                  />
                ) : null}
                {relatedItems ? (
                  <OpenItemRelated
                    item={item}
                    items={relatedItems()}
                    busy={busy}
                    onUpdate={showMore && canUpdate && !done ? onUpdate : null}
                  />
                ) : null}
              </>
            )}
          </SheetScrollView>
        </Sheet>
      ) : null}
    </>
  );
}

function SourceHealthRow({
  source,
  onOpenThread,
}: {
  readonly source: OpenItemsSourceTask;
  readonly onOpenThread: ReturnType<typeof useOpenLinkedThread>;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { task, environmentId } = source;
  const { isCurrent } = useOpenItemsActions();
  const canRun = useAtomValue(serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId));
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run",
    reportFailure: false,
  });
  const [starting, setStarting] = useState(false);
  const scan = async () => {
    if (!isCurrent() || source.stale || !canRun || starting) return;
    setStarting(true);
    const result = await runNow({ environmentId, input: { id: task.id } });
    setStarting(false);
    if (isCurrent()) reportFailure(gt`Could not start scan`, result);
  };
  const visible = useHomeRouteVisible();
  const now = useNowMinuteMs(visible && task.enabled && task.nextRunAt !== null);
  const threadId = task.threadId === null ? null : ThreadId.make(task.threadId);
  const status = !task.enabled
    ? gt`Off`
    : task.blockedByPolicy !== undefined
      ? gt`Blocked: ${{ reason: task.blockedByPolicy }}`
      : task.lastRunStatus === "running"
        ? gt`Syncing…`
        : task.lastRunStatus === "failed"
          ? gt`Last run failed`
          : task.lastRunStatus === "never"
            ? gt`Not run yet`
            : null;
  const unhealthy = task.enabled && (task.lastRunStatus === "failed" || task.blockedByPolicy);
  return (
    <View className="gap-1 px-4 py-3">
      <Text className="text-foreground" numberOfLines={1}>
        {task.title}
      </Text>
      <Text
        textRole="footnote"
        className={unhealthy ? "text-danger-foreground" : "text-foreground-muted"}
      >
        {status ?? gt`Last run`}
        {status === null && task.lastRunAt !== null ? (
          <>
            {" "}
            <RelativeTime timestamp={task.lastRunAt} />
          </>
        ) : null}
        {task.enabled && task.nextRunAt !== null
          ? ` · ${formatNextScheduledTaskRun(task.nextRunAt, now, resolve)}`
          : null}
      </Text>
      {task.lastRunStatus === "failed" && task.lastRunError !== null ? (
        <Text textRole="footnote" className="text-foreground-muted" numberOfLines={3}>
          {task.lastRunError}
        </Text>
      ) : null}
      {unhealthy ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`Check that the source CLIs are installed and signed in.`}
        </Text>
      ) : null}
      <View className="-mx-4">
        {task.enabled && canRun ? (
          <ListActionRow
            icon="play"
            label={gt`Run scan now`}
            disabled={
              starting || source.stale || task.lastRunStatus === "running" || !!task.blockedByPolicy
            }
            onPress={() => void scan()}
          />
        ) : null}
        {threadId !== null ? (
          <ListActionRow
            icon="text.bubble"
            label={gt`Open thread`}
            onPress={() => onOpenThread({ environmentId, threadId })}
          />
        ) : null}
      </View>
    </View>
  );
}

function SourcesSection({
  sources,
  health,
  onRecover,
}: {
  readonly sources: readonly OpenItemsSourceTask[];
  readonly health: readonly OpenItemSourceHealth[] | undefined;
  readonly onRecover: ((title: string) => void) | undefined;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { isCurrent, openThread } = useOpenItemsActions();
  const registry = use(RegistryContext);
  const refresh = () => {
    if (!isCurrent()) return;
    for (const environmentId of new Set(sources.map((source) => source.environmentId))) {
      registry.refresh(serverEnvironment.openItemsLive({ environmentId, input: {} }));
      registry.refresh(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }));
    }
  };

  const openTasks = () => openSettings(navigation, "SettingsScheduledTasks");
  if (sources.length === 0) {
    return (
      <ListSection>
        <ListRow
          label={gt`Scheduled tasks`}
          description={gt`No sources. Turn on Send to Open items in a scheduled task.`}
          onPress={openTasks}
        />
      </ListSection>
    );
  }
  return (
    <ListSection>
      {sources.map((source, index) => (
        <View
          key={`${source.environmentId}:${source.task.id}`}
          className={index > 0 ? "border-t border-border-subtle" : undefined}
        >
          <SourceHealthRow source={source} onOpenThread={openThread} />
          {health && !source.stale && source.task.enabled ? (
            <OpenItemScanDetails task={source.task} health={health} onRecover={onRecover} />
          ) : null}
        </View>
      ))}
      <View className="flex-row border-t border-border-subtle">
        <View className="flex-1">
          <ListActionRow icon="arrow.clockwise" label={gt`Refresh`} onPress={refresh} />
        </View>
        <View className="flex-1">
          <ListActionRow icon="gearshape" label={gt`Settings`} onPress={openTasks} />
        </View>
      </View>
    </ListSection>
  );
}

function ActivitySection({
  activity,
  environmentIdByTransition,
}: {
  readonly activity: readonly OpenItemTransition[];
  readonly environmentIdByTransition: ReadonlyMap<OpenItemTransition, EnvironmentId>;
}) {
  const gt = useGT();
  const kinds = {
    closed: { label: gt({ context: "open item history entry" })`Closed`, icon: "checkmark.circle" },
    reopened: {
      label: gt({ context: "open item history entry" })`Reopened`,
      icon: "arrow.uturn.backward",
    },
    dismissed: { label: gt({ context: "open item history entry" })`Dismissed`, icon: "trash" },
  } as const;
  return (
    <ItemSection title={gt`Activity`} count={activity.length} initiallyCollapsed>
      {activity.map((entry) => (
        <View
          key={JSON.stringify([environmentIdByTransition.get(entry), entry.id])}
          accessible
          accessibilityRole="text"
          className="min-h-14 flex-row items-start gap-2.5 py-2"
        >
          <View aria-hidden className="mt-0.5 size-6 shrink-0 items-center justify-center">
            <SymbolView
              name={kinds[entry.kind].icon}
              size={16}
              tintColorClassName="accent-icon-muted"
            />
          </View>
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="body">{entry.title}</Text>
            <Text textRole="caption" className="text-foreground-muted">
              {kinds[entry.kind].label} <RelativeTime timestamp={entry.createdAt} />
            </Text>
          </View>
        </View>
      ))}
    </ItemSection>
  );
}

function OpenItemsUnavailable() {
  const gt = useGT();
  const navigation = useNavigation();
  const registry = use(RegistryContext);
  const scope = useAtomValue(openItemsScopeAtom);
  if (scope.status === "loading") {
    return <Text className="px-4 text-foreground-muted">{gt`Loading open items…`}</Text>;
  }
  return (
    <EmptyState
      variant="plain"
      title={gt`Open items unavailable`}
      detail={
        scope.status === "unavailable"
          ? gt`Could not load the Open items preference.`
          : gt`Reconnect or choose an environment with Open items enabled.`
      }
      actionLabel={scope.status === "unavailable" ? gt`Retry` : gt`Environments`}
      onAction={() =>
        scope.status === "unavailable"
          ? registry.refresh(scope.retry)
          : openSettings(navigation, "SettingsEnvironments")
      }
    />
  );
}

function OpenItemsList({ headerTrailing }: { readonly headerTrailing?: ReactNode }) {
  const gt = useGT();
  const resolve = useMessages();
  const { isCurrent, openThread } = useOpenItemsActions();
  const locale = useFormattingLocale();
  const formatTime = useMessageTimeFormatter();
  const visible = useHomeRouteVisible();
  const {
    items,
    transitions,
    environmentIdByItem,
    environmentIdByTransition,
    preferenceEnvironments,
    inboxEnvironments,
    monitoringEnvironments,
    checklistTemplates,
    sourceHealthByEnvironment,
    isPending,
    failure,
  } = useAtomValueWhileVisible(openItemsAtom, visible);
  const environmentIds = useAtomValue(openItemsEnvironmentIdsAtom);
  const allSources = useAtomValueWhileVisible(openItemsSourceTasksAtom, visible);
  const threads = useAtomValueWhileVisible(
    environmentThreadShells.visibleThreadShellsAtom,
    visible,
  ).filter((thread) => environmentIds.includes(thread.environmentId));
  const allThreads = useAtomValueWhileVisible(
    environmentThreadShells.threadShellsAtom,
    visible,
  ).filter((thread) => environmentIds.includes(thread.environmentId));
  const preferences = useAtomValueWhileVisible(
    serverEnvironment.openItemsPreferencesAcross(JSON.stringify(preferenceEnvironments)),
    visible,
  );
  const now = useOpenItemsClock(items, (clock) =>
    Math.min(nextThreadWake(threads, clock), nextOpenItemsPriorityWake(preferences, clock)),
  );
  const inbox = useInboxFilters(environmentIds, items, environmentIdByItem, now, preferences);
  const { selected, source: filter, filtered: visibleItems, scoped } = inbox;
  const sourceTasks =
    selected === null ? allSources : allSources.filter((entry) => entry.environmentId === selected);
  const [tool, setTool] = useState<
    "search" | { environmentId: EnvironmentId; title?: string } | null
  >(null);
  const [briefingHost, setBriefingHost] = useState<EnvironmentId | null>(null);
  const canAdd = useAtomValue(
    serverEnvironment.addOpenItem.permissionAtom(selected ?? environmentIds[0]!),
  );
  const canLookup = useAtomValue(
    serverEnvironment.lookupOpenItems.permissionAtom(selected ?? environmentIds[0]!),
  );
  const actions: AppBarAction[] = [];
  const enhanced = selected !== null && inboxEnvironments.has(selected);
  const showBriefing = enhanced && briefingHost === selected;
  if (enhanced) {
    actions.push({
      accessibilityLabel: gt`Daily briefing`,
      icon: "sun.max",
      selected: showBriefing,
      onPress: () => setBriefingHost(showBriefing ? null : selected),
    });
    actions.push({
      accessibilityLabel: gt`Search`,
      icon: "magnifyingglass",
      onPress: () => setTool("search"),
    });
    if (canAdd)
      actions.push({
        accessibilityLabel: gt`Add item`,
        icon: "plus",
        onPress: () => setTool({ environmentId: selected }),
      });
  }
  const customLabels = new Map<SourceFilter, string>();
  for (const item of scoped) {
    if (item.source?.kind === "custom")
      customLabels.set(openItemSourceKey(item), item.source.label);
  }
  for (const entry of sourceTasks) {
    for (const source of entry.task.openItemsCustomSources ?? [])
      customLabels.set(customOpenItemKey(source.id), source.label);
  }
  const threadsByKey = new Map(
    allThreads.map((thread) => [scopedThreadKey(thread.environmentId, thread.id), thread] as const),
  );
  const workThreadFor = (item: OpenItem) => {
    if (item.workThreadId == null) return undefined;
    const environmentId = environmentIdByItem.get(item);
    if (environmentId === undefined) return undefined;
    return threadsByKey.get(scopedThreadKey(environmentId, item.workThreadId));
  };
  const workStatusOf = (item: OpenItem) =>
    openItemWorkStatus(workThreadFor(item), item.workThreadId != null || item.workRevision != null);
  const groups = openItemSections(visibleItems, now, { workStatusOf });
  const priorities = new Map(groups.needsMe.map((item) => [item, inbox.priorityFor(item)]));
  const resolveEnvironmentId = (item: OpenItem) => environmentIdByItem.get(item) ?? null;
  const visibleInProgressThreadKeys = new Set<string>();
  for (const item of groups.inProgress) {
    const workThread = workThreadFor(item);
    if (workThread !== undefined) {
      visibleInProgressThreadKeys.add(scopedThreadKey(workThread.environmentId, workThread.id));
    }
  }
  const allWaiting =
    selected === null
      ? agentsWaiting(threads, now)
      : agentsWaiting(threads, now).filter(({ thread }) => thread.environmentId === selected);
  const waiting = (
    !inbox.filterLabel && (filter === "all" || filter === "t3") ? allWaiting : []
  ).filter(
    ({ thread }) =>
      !visibleInProgressThreadKeys.has(scopedThreadKey(thread.environmentId, thread.id)),
  );
  const attention = inboxAttention(
    {
      needsYou: groups.needsMe,
      inProgress: groups.inProgress,
    },
    now,
    {
      overrides: inbox.overrides,
      rules: inbox.rules,
      resolveEnvironmentId,
      workStatusOf,
      waiting: allWaiting,
      lastSeen: () => null,
      changeOf: inbox.review,
    },
  );
  const activeInProgress = groups.inProgress.filter(
    (item) => !openItemNeedsWorkReview(workStatusOf(item)),
  );
  const attentionTitles: Partial<Record<InboxBand, string>> = {
    decisions: gt`Decisions & reviews`,
    unread: gt`Still unread`,
    earlier: gt`Earlier`,
  };
  const brief = showBriefing
    ? openItemDailyBriefing(visibleItems, now, {
        workStatusOf,
        changeOf: inbox.review,
        priorityOf: (item) => priorities.get(item)?.priority ?? null,
      })
    : null;
  const sourceFilters = SOURCE_FILTERS.filter((value) => {
    if (value === "all" || value === filter) return true;
    if (value === "t3") {
      return allWaiting.length > 0 || scoped.some((item) => openItemSourceKey(item) === "t3");
    }
    return (
      scoped.some((item) => openItemSourceKey(item) === value) ||
      sourceTasks.some((entry) => scheduledTaskOpenItemsSources(entry.task).includes(value))
    );
  });
  const filterItem = (id: SourceFilter, title: string) => ({
    id,
    title,
    selected: filter === id,
    onPress: () => inbox.setSource(id),
  });
  const filters = [
    ...sourceFilters.map((id) => filterItem(id, id === "all" ? gt`All` : SOURCE_LABEL[id])),
    ...Array.from(customLabels, ([id, title]) => filterItem(id, title)),
  ];
  const activeFilter =
    inbox.viewName ??
    [
      inbox.filterLabel,
      filter === "all"
        ? null
        : (filters.find((option) => option.selected)?.title ?? gt`Unavailable`),
    ]
      .filter(Boolean)
      .join(" / ");
  const week =
    !activeFilter && !showBriefing
      ? openItemsThisWeek(
          {
            items: scoped,
            transitions:
              selected === null
                ? transitions
                : transitions.filter((entry) => environmentIdByTransition.get(entry) === selected),
            environmentIdByItem,
            environmentIdByTransition,
          },
          now,
        )
      : null;
  const sections = brief
    ? [
        { key: "priorities", title: gt`Today’s priorities`, items: brief.priorities },
        { key: "agents", title: gt`Agent decisions`, items: brief.agents },
        { key: "commitments", title: gt`Upcoming commitments`, items: brief.commitments },
        { key: "waiting", title: gt`Waiting on others`, items: brief.waiting },
        { key: "changed", title: gt`New and changed`, items: brief.changed },
        { key: "completed", title: gt`Completed yesterday`, items: brief.completed },
      ]
    : [
        ...attention.sections.map(({ band, items: bandItems }) => ({
          key: band,
          title: attentionTitles[band] ?? gt`Needs you`,
          items: bandItems,
        })),
        { key: "in-progress", title: gt`In progress`, items: activeInProgress },
        { key: "waiting", title: gt`Waiting on others`, items: groups.waitingOnOther },
        { key: "later", title: gt({ context: "snoozed open items" })`Later`, items: groups.later },
        inbox.tab === "done"
          ? {
              key: "done",
              title: gt`Done`,
              items: [...visibleItems].sort(
                (a, b) => Date.parse(b.closedAt!) - Date.parse(a.closedAt!),
              ),
            }
          : { key: "done-today", title: gt`Done today`, items: groups.doneToday },
        { key: "this-week", title: gt`This week`, items: week?.earlier ?? [] },
      ];
  const filterMenu: AppBarMenu = {
    title: gt`Filters`,
    icon: activeFilter ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease",
    items: [...inbox.menu, ...filters],
  };
  const formatDate = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });

  const update = useAtomCommand(serverEnvironment.updateOpenItem, { reportFailure: false });
  const startWork = useAtomCommand(serverEnvironment.startOpenItemWork, { reportFailure: false });
  const dismiss = useAtomCommand(serverEnvironment.deleteOpenItem, { reportFailure: false });
  // Keyed by environment + item, so a row moving to another section keeps its in-flight state.
  const pendingKeys = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const run = async (
    key: string,
    action: () => Promise<AtomCommandResult<unknown, unknown>>,
    onSuccess?: (value: unknown) => void,
  ) => {
    if (!isCurrent() || pendingKeys.current.has(key)) return;
    pendingKeys.current.add(key);
    setBusyKeys(new Set(pendingKeys.current));
    const result = await action();
    pendingKeys.current.delete(key);
    setBusyKeys(new Set(pendingKeys.current));
    if (!isCurrent()) return;
    if (result._tag === "Success") {
      onSuccess?.(result.value);
    } else {
      reportFailure(gt`Could not update open item`, result);
    }
  };

  return (
    <OpenItemsPage headerTrailing={headerTrailing} filterMenu={filterMenu} actions={actions}>
      {inbox.saveSheet}
      {[...preferences.values()].some((state) => state.failed) ? (
        <Text
          accessibilityRole="alert"
          className="px-4 text-danger-foreground"
        >{gt`Could not load inbox preferences.`}</Text>
      ) : null}
      {visible && enhanced && canAdd && tool !== "search" && tool?.environmentId === selected ? (
        <OpenItemCapture
          key={selected}
          environmentId={selected}
          environmentLabel={inbox.hostLabel!}
          initialTitle={tool.title}
          onClose={() => setTool(null)}
          isCurrent={isCurrent}
        />
      ) : null}
      {visible && enhanced && tool === "search" ? (
        <OpenItemSearch
          key={JSON.stringify([selected, canLookup])}
          environmentId={selected}
          canLookup={canLookup}
          isPending={(item) => busyKeys.has(`${selected}:${item.id}`)}
          onReopen={(item) =>
            void run(`${selected}:${item.id}`, () =>
              update({
                environmentId: selected,
                input: { id: item.id, status: "open", expectedUpdatedAt: item.updatedAt },
              }),
            )
          }
          environmentLabel={inbox.hostLabel!}
          onClose={() => setTool(null)}
          isCurrent={isCurrent}
        />
      ) : null}
      {environmentIds.length > 1 && inbox.hostLabel ? (
        <View className="self-start pt-2">
          <Chip
            size="large"
            label={inbox.hostLabel}
            selected
            trailingIcon="xmark"
            onPress={inbox.clearHost}
          />
        </View>
      ) : null}
      {showBriefing ? (
        <View className="self-start pt-2">
          <Chip
            size="large"
            label={gt`Daily briefing`}
            selected
            trailingIcon="xmark"
            onPress={() => setBriefingHost(null)}
          />
        </View>
      ) : null}
      {activeFilter ? (
        <View className="self-start pt-2">
          <Chip
            size="large"
            label={activeFilter}
            selected
            trailingIcon="xmark"
            accessibilityLabel={`${gt`Clear filter`}, ${activeFilter}`}
            onPress={inbox.reset}
          />
        </View>
      ) : null}
      {waiting.length > 0 ? (
        <ItemSection title={gt`Agent requests`} count={waiting.length}>
          {waiting.map(({ thread, status }) => (
            <AgentRequestRow
              key={scopedThreadKey(thread.environmentId, thread.id)}
              thread={thread}
              status={status}
              sourceLabel={
                selected === null ? inbox.hostName(thread.environmentId) : SOURCE_LABEL.t3
              }
              isCurrent={isCurrent}
              onOpen={() =>
                openThread({ environmentId: thread.environmentId, threadId: thread.id })
              }
            />
          ))}
        </ItemSection>
      ) : null}
      {sections.map((section) => {
        const first = section.items[0];
        if (!first) return null;
        const sharedSource =
          section.items.length > 1 &&
          section.items.every(
            (item) =>
              environmentIdByItem.get(item) === environmentIdByItem.get(first) &&
              openItemSourceKey(item) === openItemSourceKey(first),
          );
        return (
          <ItemSection
            key={section.key === "earlier" && activeFilter ? "earlier:filtered" : section.key}
            initiallyCollapsed={
              (section.key === "earlier" && !activeFilter) ||
              section.key === "changed" ||
              section.key === "completed" ||
              section.key === "this-week"
            }
            title={section.title}
            count={section.items.length}
            source={sharedSource ? itemSourceLabel(first) : undefined}
          >
            {section.items.map((item) => {
              const environmentId = environmentIdByItem.get(item)!;
              const threadId = item.threadId;
              const workThread = workThreadFor(item);
              const overdue = openItemDueState(item, now) === "overdue";
              const date =
                item.status === "done" || item.dueAt === null
                  ? null
                  : formatDate.format(Date.parse(item.dueAt));
              const snoozedUntil = section.key === "later" ? item.snoozedUntil : null;
              const itemKey = `${environmentId}:${item.id}`;
              return (
                <OpenItemRow
                  key={itemKey}
                  item={item}
                  environmentId={environmentId}
                  sourceTasks={sourceTasks}
                  monitoringEnabled={monitoringEnvironments.has(environmentId)}
                  checklistTemplates={checklistTemplates.get(environmentId)}
                  formatTime={formatTime}
                  onStartAction={(action) =>
                    run(itemKey, () => startWork({ environmentId, input: { id: item.id, action } }))
                  }
                  isCurrent={isCurrent}
                  inProgress={isOpenItemInProgress(item, now)}
                  workStatus={workStatusOf(item)}
                  workThread={workThread}
                  needsReview={groups.needsReview.has(item)}
                  reviewLabel={inbox.reviewLabel(item)}
                  priority={preferences.has(environmentId) ? priorities.get(item) : undefined}
                  onPriority={
                    preferences.get(environmentId)?.writable
                      ? (priority) => {
                          if (isCurrent())
                            void inbox.change(environmentId, {
                              kind: "priority",
                              id: item.id,
                              priority,
                            });
                        }
                      : undefined
                  }
                  hideSource={sharedSource}
                  onReviewed={() => inbox.markReviewed(item)}
                  relatedItems={
                    inboxEnvironments.has(environmentId)
                      ? () =>
                          scoped.filter((other) => environmentIdByItem.get(other) === environmentId)
                      : null
                  }
                  busy={busyKeys.has(itemKey)}
                  onUpdate={(patch, onSuccess) =>
                    void run(
                      itemKey,
                      () => update({ environmentId, input: { id: item.id, ...patch } }),
                      (value) => {
                        onSuccess?.();
                        if (
                          patch.inProgress === true &&
                          typeof value === "object" &&
                          value !== null &&
                          "item" in value &&
                          (value as { readonly item: OpenItem }).item.inProgressAt == null
                        ) {
                          Dialog.alert(
                            gt`Could not update open item`,
                            gt`Update this server to use In progress.`,
                          );
                        }
                      },
                    )
                  }
                  onDismiss={() =>
                    void run(itemKey, () => dismiss({ environmentId, input: { id: item.id } }))
                  }
                  overdue={overdue}
                  dueLabel={
                    date === null ? null : overdue ? gt`Overdue ${{ date }}` : gt`Due ${{ date }}`
                  }
                  snoozedUntilLabel={
                    item.archivedAt || snoozedUntil === OPEN_ITEM_ARCHIVE_UNTIL
                      ? gt`Archived`
                      : snoozedUntil === null
                        ? null
                        : gt`Until ${{ time: formatTime(snoozedUntil, now.getTime()) }}`
                  }
                  onOpenThread={
                    threadId === null ? null : () => openThread({ environmentId, threadId })
                  }
                  onOpenWorkThread={(threadId) => openThread({ environmentId, threadId })}
                  workDescription={
                    workThread
                      ? [workThread.title, formatTime(workThread.updatedAt)].join(" / ")
                      : undefined
                  }
                />
              );
            })}
          </ItemSection>
        );
      })}
      {failure !== null ? (
        <Text accessibilityRole="alert" className="px-4 text-danger-foreground">
          {formatEnvironmentQueryError(failure, resolve)}
        </Text>
      ) : null}
      {isPending ? (
        <Text className="px-4 text-foreground-muted">{gt`Loading open items…`}</Text>
      ) : failure === null &&
        waiting.length === 0 &&
        sections.every((section) => section.items.length === 0) ? (
        <EmptyState
          variant="plain"
          title={
            activeFilter
              ? gt`No items match these filters`
              : showBriefing
                ? gt`Nothing in today’s briefing`
                : gt`Nothing open`
          }
          detail={activeFilter ? undefined : gt`Items that need follow-up appear here.`}
        />
      ) : null}
      {week && week.activity.length > 0 ? (
        <ActivitySection
          activity={week.activity}
          environmentIdByTransition={environmentIdByTransition}
        />
      ) : null}
      <ItemSection title={gt`Sources`}>
        <SourcesSection
          sources={sourceTasks}
          health={enhanced ? (sourceHealthByEnvironment.get(selected) ?? []) : undefined}
          onRecover={
            enhanced && canAdd ? (title) => setTool({ environmentId: selected, title }) : undefined
          }
        />
      </ItemSection>
    </OpenItemsPage>
  );
}

export function OpenItemsRouteScreen({ headerTrailing }: { readonly headerTrailing?: ReactNode }) {
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const ids = useAtomValue(openItemsEnvironmentIdsAtom);
  if (!headerOnly && ids.length > 0) {
    return <OpenItemsList key={JSON.stringify(ids)} headerTrailing={headerTrailing} />;
  }
  return (
    <OpenItemsPage headerTrailing={headerTrailing} headerOnly={headerOnly}>
      <OpenItemsUnavailable />
    </OpenItemsPage>
  );
}

function OpenItemsPage({
  headerOnly,
  headerTrailing,
  filterMenu,
  actions,
  children,
}: {
  readonly headerOnly?: boolean;
  readonly headerTrailing?: ReactNode;
  readonly filterMenu?: AppBarMenu | undefined;
  readonly actions?: readonly AppBarAction[];
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen
      title={gt`Open items`}
      workspaceRoot
      trailing={headerTrailing}
      actions={actions}
      menus={filterMenu ? [filterMenu] : undefined}
    >
      {headerOnly ? null : (
        <View className="flex-1 bg-screen" style={{ paddingBottom: insets.bottom }}>
          <ScreenScrollView
            contentInsetAdjustmentBehavior="automatic"
            showsVerticalScrollIndicator={false}
            className="flex-1"
            contentContainerClassName="px-5 pt-1 pb-5"
          >
            <View className="w-full max-w-[720px] gap-2 self-center">{children}</View>
          </ScreenScrollView>
        </View>
      )}
    </SettingsScreen>
  );
}
