import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import {
  agentsWaiting,
  isOpenItemInProgress,
  nextThreadWake,
  openItemChecklistProgress,
  openItemDailyBriefing,
  openItemDueState,
  openItemLinkHost,
  openItemWatchSources,
  openItemWorkStatus,
  type OpenItemWorkStatus,
  openItemSourceKey,
} from "@t3tools/client-runtime/state/open-items";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { resolveSnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import {
  customOpenItemKey,
  isOpenItemActionProviderReady,
  OPEN_ITEM_ARCHIVE_UNTIL,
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
import { buildModelOptions, resolveNewTaskModelSelection } from "../../lib/modelOptions";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "../home/home-route-visibility";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { scheduledTaskDefaultModel } from "../settings/scheduledTaskDraft";
import { openSettings } from "../settings/settings-navigation";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import {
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

function ItemSection({
  title,
  count,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly children: ReactNode;
}) {
  const locale = useFormattingLocale();
  const [expanded, setExpanded] = useState(true);
  return (
    <View>
      <RowPressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="min-h-11 flex-row items-center gap-2"
      >
        <Text textRole="label" className="shrink font-t3-medium text-foreground-secondary">
          {title}
        </Text>
        <Text textRole="caption" className="text-foreground-muted">
          {count.toLocaleString(locale)}
        </Text>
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
  timestamp,
  status,
  onPress,
  completion,
}: {
  readonly title: string;
  readonly source?: OpenItem["source"];
  readonly sourceLabel: string;
  readonly timestamp: string;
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
            <Text
              textRole="caption"
              className="max-w-[45%] text-foreground-secondary"
              numberOfLines={1}
            >
              {sourceLabel}
            </Text>
            <View className="size-0.5 rounded-full bg-foreground-muted" />
            <Text textRole="caption" className="text-foreground-muted">
              <RelativeTime timestamp={timestamp} />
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
  const gt = useGT();
  if (status === null) return null;
  const label =
    status === "needs_approval"
      ? gt`Needs approval`
      : status === "needs_input"
        ? gt`Needs answer`
        : status === "failed"
          ? gt`Agent failed`
          : status === "working"
            ? gt`Agent working`
            : status === "needs_check"
              ? gt`Check progress`
              : gt`Ready for review`;
  const tone =
    status === "needs_approval" || status === "needs_input" || status === "needs_check"
      ? "text-warning-foreground"
      : status === "failed"
        ? "text-danger-foreground"
        : status === "working"
          ? "text-adaptive-sky-800-300"
          : "text-primary-text";
  return (
    <Text textRole="caption" className={tone}>
      {label}
    </Text>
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
  const canStart = useAtomValue(serverEnvironment.startOpenItemWork.permissionAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const work = useEnvironmentQuery(
    canStart || item.workRevision != null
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
  if (!canStart) return null;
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
    return (
      <ListActionRow
        key={action.id}
        label={action.label}
        icon="text.bubble"
        loading={work.isPending}
        disabled={busy || !available || !ready}
        description={
          !available
            ? (denied ?? gt`Unavailable`)
            : !ready || !selection
              ? gt`Provider unavailable`
              : `${gt`Supervised action with ${{ agent: selection.instanceId }}`}\n${action.instruction}`
        }
        onPress={() => {
          if (!busy && available && ready && selection) {
            void onStart({
              id: action.id,
              sourceRevision,
              itemUpdatedAt: item.updatedAt,
              modelSelection: selection,
            }).finally(work.refresh);
          }
        }}
      />
    );
  });
}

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
  needsReview,
  reviewLabel,
  onReviewed,
  relatedItems,
  overdue,
  dueLabel,
  snoozedUntilLabel,
  busy,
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
  readonly needsReview: boolean;
  readonly reviewLabel: string | null;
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
  const canUpdate = useAtomValue(serverEnvironment.updateOpenItem.permissionAtom(environmentId));
  const canDismiss = useAtomValue(serverEnvironment.deleteOpenItem.permissionAtom(environmentId));
  const done = item.status === "done";
  const canMonitor = monitoringEnabled && canUpdate && !done && item.inProgressAt == null;
  const archived = item.archivedAt != null || item.snoozedUntil === OPEN_ITEM_ARCHIVE_UNTIL;
  const source =
    item.source?.kind === "custom" ? item.source.label : SOURCE_LABEL[item.source?.kind ?? "t3"];
  const sourceUrl = openItemSourceUrl(item);
  const linkHost = openItemLinkHost(item);
  const snooze = () => {
    const preset = resolveSnoozePreset({ kind: "at", day: "tomorrow", time: "09:00" }, new Date());
    if (preset !== null) onUpdate({ snoozedUntil: preset.snoozedUntil });
  };

  const [showDetails, setShowDetails] = useState(false);
  const [editingChecklist, setEditingChecklist] = useState<OpenItem | null>(null);
  const canEditChecklist = checklistTemplates !== undefined && canUpdate && !done;
  const progress = item.checklist ? openItemChecklistProgress(item.checklist) : null;
  const closeDetails = () => {
    setShowDetails(false);
    setEditingChecklist(null);
    if (isCurrent()) onReviewed();
  };
  const task = showDetails
    ? sourceTasks.find(
        (entry) =>
          entry.environmentId === environmentId && entry.task.id === item.source?.scheduledTaskId,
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
  const inspectWork =
    workActions.length > 0 || (item.workRevision != null && item.workThreadId == null);
  const pdf =
    item.source && workActions.some((action) => action.recordGuard === "gmail-pdf")
      ? openItemPdfReceipt(item.source)
      : null;
  const excerpt = pdf
    ? gt`Gmail PDF received ${{ time: formatTime(pdf.received) }} (part ${{ part: pdf.part }}).`
    : item.source?.excerpt;
  const doneLabel = done ? gt`Reopen` : gt({ context: "button, mark an open item as done" })`Done`;
  const toggleDone = () => onUpdate({ status: done ? "open" : "done" });
  const openSource = (url: string) => {
    void Linking.openURL(url).catch(() => {
      if (isCurrent()) Dialog.alert(gt`Could not open link`, url);
    });
  };
  const status = (
    <>
      {reviewLabel ? (
        <Text textRole="caption" className="text-primary-text">
          {reviewLabel}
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
    const workThreadId = item.workThreadId;
    if (workThreadId != null) {
      actions.push({
        id: "work-thread",
        label: gt`Open work thread`,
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
    if (canUpdate) {
      actions.push({
        id: "completion",
        label: doneLabel,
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
            : { id: "snooze", label: gt`Snooze`, icon: "clock", onPress: snooze },
        );
      }
      if (canMonitor && (archived || activeSource)) {
        actions.push({
          id: "archive",
          label: archived ? gt`Restore` : gt`Archive until activity`,
          icon: archived ? "arrow.uturn.backward" : "archivebox",
          onPress: () => onUpdate({ expectedUpdatedAt: item.updatedAt, archived: !archived }),
        });
      }
      if (snoozedUntilLabel === null && !inProgress) {
        actions.push({
          id: "in-progress",
          label: gt`In progress`,
          icon: "circle.dashed",
          onPress: () => onUpdate({ inProgress: true }),
        });
      }
      if (inProgress || needsReview) {
        actions.push({
          id: "needs-me",
          label: gt`Move to Needs you`,
          icon: "bell.badge",
          onPress: () => onUpdate({ direction: "needs_me", inProgress: false }),
        });
      }
      if (inProgress) {
        actions.push({
          id: "waiting",
          label: gt`Waiting on others`,
          icon: "person.2",
          onPress: () => onUpdate({ direction: "waiting_on_other", inProgress: false }),
        });
      }
    }
    if (onOpenThread) {
      actions.push({
        id: "thread",
        label: gt`Open thread`,
        icon: "text.bubble",
        onPress: onOpenThread,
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
    if (canDismiss) {
      actions.push({
        id: "dismiss",
        label: gt({ context: "button, remove an open item from the list" })`Dismiss`,
        icon: "trash",
        tone: "danger",
        onPress: onDismiss,
      });
    }
    if (actions.length === 0 && !inspectWork) return null;
    return (
      <ListSection>
        {inspectWork ? (
          <SourceWorkActions
            item={item}
            environmentId={environmentId}
            actions={workActions}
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
        ) : null}
        {actions.map(({ id, onPress, ...action }) => (
          <ListActionRow
            key={id}
            {...action}
            disabled={busy}
            onPress={() => {
              closeDetails();
              if (!busy && isCurrent()) onPress();
            }}
          />
        ))}
      </ListSection>
    );
  };
  return (
    <>
      <CompactRow
        title={item.title}
        source={item.source}
        sourceLabel={source}
        timestamp={item.createdAt}
        status={status}
        onPress={() => setShowDetails(true)}
        completion={
          canUpdate ? (
            <RowPressable
              accessibilityRole="checkbox"
              accessibilityLabel={`${doneLabel}, ${item.title}`}
              accessibilityState={{ checked: done, disabled: busy, busy }}
              disabled={busy}
              className="-mr-3 size-12 items-center justify-center rounded-full"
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
      {showDetails ? (
        <Sheet
          title={source}
          onClose={closeDetails}
          dismissDisabled={!!editingChecklist && canEditChecklist}
        >
          <SheetScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-4 px-5 pt-4"
          >
            <View className="flex-row flex-wrap items-center gap-2">
              <View className="w-full flex-row items-baseline gap-3">
                <Text
                  selectable
                  accessibilityRole="header"
                  textRole="headline"
                  className="min-w-0 flex-1 font-t3-medium"
                >
                  {item.title}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  <RelativeTime timestamp={item.createdAt} />
                </Text>
              </View>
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
              {excerpt ? (
                <Text selectable textRole="footnote" className="w-full text-foreground-secondary">
                  {excerpt}
                </Text>
              ) : null}
            </View>
            {editingChecklist && canEditChecklist ? (
              <ChecklistEditor
                original={editingChecklist}
                templates={checklistTemplates}
                stale={editingChecklist.updatedAt !== item.updatedAt}
                busy={busy}
                onSave={(checklist) =>
                  onUpdate({ checklist, expectedUpdatedAt: editingChecklist.updatedAt }, () =>
                    setEditingChecklist(null),
                  )
                }
                onCancel={() => setEditingChecklist(null)}
              />
            ) : (
              <>
                {renderActions()}
                <ItemChecklist
                  checklist={item.checklist}
                  busy={busy}
                  {...(canEditChecklist
                    ? {
                        onEdit: () => setEditingChecklist(item),
                        onChange: (checklist) =>
                          onUpdate({ checklist, expectedUpdatedAt: item.updatedAt }),
                      }
                    : {})}
                />
                {canMonitor ? (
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
                    onUpdate={canUpdate && !done ? onUpdate : null}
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
  const { task } = source;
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
        {task.enabled && task.nextRunAt !== null ? (
          <>
            {" · "}
            {gt`Next run`} <RelativeTime timestamp={task.nextRunAt} />
          </>
        ) : null}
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
      {threadId !== null ? (
        <View className="flex-row">
          <Button
            size="compact"
            tone="text"
            label={gt`Open thread`}
            onPress={() => onOpenThread({ environmentId: source.environmentId, threadId })}
          />
        </View>
      ) : null}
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
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run",
    reportFailure: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const enabledSources = sources.filter((source) => source.task.enabled);
  const refresh = async () => {
    if (!isCurrent()) return;
    setRefreshing(true);
    const results = await Promise.all(
      enabledSources.map((source) =>
        runNow({ environmentId: source.environmentId, input: { id: source.task.id } }),
      ),
    );
    setRefreshing(false);
    if (!isCurrent()) return;
    for (const result of results) reportFailure(gt`Could not refresh open items`, result);
  };

  const openTasks = () => openSettings(navigation, "SettingsScheduledTasks");
  if (sources.length === 0) {
    return (
      <ListSection title={gt`Sources`}>
        <ListRow
          label={gt`Scheduled tasks`}
          description={gt`No sources. Turn on Send to Open items in a scheduled task.`}
          onPress={openTasks}
        />
      </ListSection>
    );
  }
  return (
    <ListSection title={gt`Sources`}>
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
      <View className="flex-row flex-wrap gap-2 border-t border-border-subtle px-4 py-3">
        <Button
          size="compact"
          label={gt`Refresh`}
          disabled={refreshing || enabledSources.length === 0}
          onPress={() => void refresh()}
        />
        <Button size="compact" tone="text" label={gt`Settings`} onPress={openTasks} />
      </View>
    </ListSection>
  );
}

function ThisWeekSection({
  transitions,
  items,
  environmentIdOf,
  transitionEnvironmentIdOf,
  onReopen,
  now,
}: {
  readonly transitions: ReadonlyArray<OpenItemTransition>;
  readonly items: ReadonlyArray<OpenItem>;
  readonly environmentIdOf: (item: OpenItem) => EnvironmentId;
  readonly transitionEnvironmentIdOf: (transition: OpenItemTransition) => EnvironmentId;
  readonly onReopen: (item: OpenItem) => void;
  readonly now: Date;
}) {
  const gt = useGT();
  const history = openItemsThisWeek(transitions, now);
  // Done today already offers Reopen; older closes are only reachable here.
  const reopenable = new Map<string, OpenItem>(
    items
      .filter((item) => item.status === "done")
      .map((item) => [JSON.stringify([environmentIdOf(item), item.id]), item]),
  );
  if (history.length === 0) return null;
  const kindLabel = {
    closed: gt({ context: "open item history entry" })`Closed`,
    reopened: gt({ context: "open item history entry" })`Reopened`,
    dismissed: gt({ context: "open item history entry" })`Dismissed`,
  };
  return (
    <ListSection title={gt`This week`}>
      {history.map((transition, index) => (
        <View
          key={JSON.stringify([transitionEnvironmentIdOf(transition), transition.id])}
          className={
            index > 0 ? "gap-1 border-t border-border-subtle px-4 py-3" : "gap-1 px-4 py-3"
          }
        >
          <Text className="text-foreground" numberOfLines={2}>
            {transition.title}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {kindLabel[transition.kind]} <RelativeTime timestamp={transition.createdAt} />
          </Text>
          {transition.kind === "closed"
            ? (() => {
                const key = JSON.stringify([
                  transitionEnvironmentIdOf(transition),
                  transition.itemId,
                ]);
                const item = reopenable.get(key);
                if (item === undefined) return null;
                reopenable.delete(key);
                return (
                  <HistoryReopenButton
                    environmentId={environmentIdOf(item)}
                    onPress={() => onReopen(item)}
                  />
                );
              })()
            : null}
        </View>
      ))}
    </ListSection>
  );
}

function HistoryReopenButton({
  environmentId,
  onPress,
}: {
  readonly environmentId: EnvironmentId;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const canUpdate = useAtomValue(serverEnvironment.updateOpenItem.permissionAtom(environmentId));
  if (!canUpdate) return null;
  return (
    <View className="flex-row pt-1">
      <Button size="compact" label={gt`Reopen`} onPress={onPress} />
    </View>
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
  const now = useOpenItemsClock(items, (clock) => nextThreadWake(threads, clock));
  const inbox = useInboxFilters(environmentIds, items, environmentIdByItem, now);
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
  const brief = showBriefing
    ? openItemDailyBriefing(visibleItems, now, { workStatusOf, changeOf: inbox.review })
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
        { key: "needs-me", title: gt`Needs you`, items: groups.needsMe },
        { key: "in-progress", title: gt`In progress`, items: groups.inProgress },
        { key: "waiting", title: gt`Waiting on others`, items: groups.waitingOnOther },
        { key: "later", title: gt({ context: "snoozed open items" })`Later`, items: groups.later },
        { key: "done-today", title: gt`Done today`, items: groups.doneToday },
      ];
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
          <Chip label={inbox.hostLabel} selected trailingIcon="xmark" onPress={inbox.clearHost} />
        </View>
      ) : null}
      {showBriefing ? (
        <View className="self-start pt-2">
          <Chip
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
            label={activeFilter}
            selected
            trailingIcon="xmark"
            accessibilityLabel={`${gt`Clear filter`}, ${activeFilter}`}
            onPress={inbox.reset}
          />
        </View>
      ) : null}
      {waiting.length > 0 ? (
        <ItemSection title={gt`Agents waiting`} count={waiting.length}>
          {waiting.map(({ thread, reason }) => (
            <CompactRow
              key={scopedThreadKey(thread.environmentId, thread.id)}
              title={thread.title}
              sourceLabel={SOURCE_LABEL.t3}
              timestamp={thread.pendingUserInputAt ?? thread.pendingApprovalAt ?? thread.updatedAt}
              status={
                <Text textRole="caption" className="text-warning-foreground">
                  {reason === "approval" ? gt`Needs approval` : gt`Needs an answer`}
                </Text>
              }
              onPress={() =>
                openThread({ environmentId: thread.environmentId, threadId: thread.id })
              }
            />
          ))}
        </ItemSection>
      ) : null}
      {sections.map((section) =>
        section.items.length === 0 ? null : (
          <ItemSection key={section.key} title={section.title} count={section.items.length}>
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
                  needsReview={groups.needsReview.has(item)}
                  reviewLabel={inbox.reviewLabel(item)}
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
        ),
      )}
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
          title={showBriefing ? gt`Nothing in today’s briefing` : gt`Nothing open`}
          detail={gt`Items that need follow-up appear here.`}
        />
      ) : null}
      {!activeFilter && !showBriefing ? (
        <ThisWeekSection
          transitions={
            selected === null
              ? transitions
              : transitions.filter((entry) => environmentIdByTransition.get(entry) === selected)
          }
          items={scoped}
          environmentIdOf={(item) => environmentIdByItem.get(item)!}
          transitionEnvironmentIdOf={(entry) => environmentIdByTransition.get(entry)!}
          onReopen={(item) => {
            const environmentId = environmentIdByItem.get(item)!;
            void run(`${environmentId}:${item.id}`, () =>
              update({ environmentId, input: { id: item.id, status: "open" } }),
            );
          }}
          now={now}
        />
      ) : null}
      <SourcesSection
        sources={sourceTasks}
        health={enhanced ? (sourceHealthByEnvironment.get(selected) ?? []) : undefined}
        onRecover={
          enhanced && canAdd ? (title) => setTool({ environmentId: selected, title }) : undefined
        }
      />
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
