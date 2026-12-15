import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  agentsWaiting,
  nextThreadWake,
  openItemDueState,
  openItemLinkHost,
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
  OPEN_ITEM_SOURCE_LABELS,
  OpenItemsSourceKind,
  ThreadId,
  scheduledTaskOpenItemsSources,
  type EnvironmentId,
  type OpenItem,
  type OpenItemTransition,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { use, useRef, useState } from "react";
import { Linking, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useThreadShells, useVisibleThreadShells } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { useOpenItemsClock } from "./useOpenItemsClock";

// Product names stay untranslated.
const SOURCE_LABEL = {
  ...OPEN_ITEM_SOURCE_LABELS,
  t3: "T3",
};
const SOURCE_FILTERS = ["all", ...OpenItemsSourceKind.literals, "t3"] as const;
type SourceFilter = ReturnType<typeof openItemSourceKey> | "all";

type Variant = "page" | "sheet";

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

function SourceBadge({ source }: { readonly source: string }) {
  return (
    <Text
      textRole="caption"
      className="rounded-full bg-subtle px-2 py-0.5 font-t3-medium text-foreground-secondary"
    >
      {source}
    </Text>
  );
}

function WorkStatusBadge({ status }: { readonly status: OpenItemWorkStatus | null }) {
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
            : gt`Agent finished`;
  const toneClassName =
    status === "needs_approval" || status === "needs_input"
      ? "bg-warning/20 text-warning-foreground"
      : status === "failed"
        ? "bg-danger/15 text-danger-foreground"
        : "bg-subtle text-foreground";
  return (
    <Text textRole="caption" className={`rounded-full px-2 py-0.5 font-t3-medium ${toneClassName}`}>
      {label}
    </Text>
  );
}
function OpenItemRow({
  item,
  environmentId,
  inProgress,
  workStatus,
  needsReview,
  overdue,
  dueLabel,
  snoozedUntilLabel,
  busy,
  onUpdate,
  onDismiss,
  isCurrent,
  onOpenThread,
  onOpenWorkThread,
}: {
  readonly item: OpenItem;
  readonly environmentId: EnvironmentId;
  readonly inProgress: boolean;
  readonly workStatus: OpenItemWorkStatus | null;
  readonly needsReview: boolean;
  readonly overdue: boolean;
  readonly dueLabel: string | null;
  readonly snoozedUntilLabel: string | null;
  readonly busy: boolean;
  readonly onUpdate: (patch: {
    status?: OpenItem["status"];
    snoozedUntil?: string | null;
    direction?: OpenItem["direction"];
    inProgress?: boolean;
  }) => void;
  readonly onDismiss: () => void;
  readonly isCurrent: () => boolean;
  readonly onOpenThread: (() => void) | null;
  readonly onOpenWorkThread: (() => void) | null;
}) {
  const gt = useGT();
  const canUpdate = useAtomValue(serverEnvironment.updateOpenItem.permissionAtom(environmentId));
  const canDismiss = useAtomValue(serverEnvironment.deleteOpenItem.permissionAtom(environmentId));
  const done = item.status === "done";
  const source =
    item.source?.kind === "custom" ? item.source.label : SOURCE_LABEL[item.source?.kind ?? "t3"];
  const sourceUrl = openItemSourceUrl(item);
  const linkHost = openItemLinkHost(item);
  const snooze = () => {
    const preset = resolveSnoozePreset({ kind: "at", day: "tomorrow", time: "09:00" }, new Date());
    if (preset !== null) onUpdate({ snoozedUntil: preset.snoozedUntil });
  };

  return (
    <View>
      <View className="flex-row flex-wrap items-center gap-2 px-4 pt-3">
        <SourceBadge source={source} />
        {inProgress ? <WorkStatusBadge status={workStatus} /> : null}
        {linkHost !== null ? (
          <Text textRole="caption" className="text-foreground-muted">
            {linkHost}
          </Text>
        ) : null}
        {needsReview ? (
          <Text textRole="caption" className="text-warning-foreground">
            {gt`Needs review`}
          </Text>
        ) : null}
        <Text textRole="caption" className="text-foreground-muted">
          <RelativeTime timestamp={item.createdAt} />
        </Text>
      </View>
      {onOpenThread === null ? (
        <ListRowLayout label={item.title} />
      ) : (
        <ListRow label={item.title} onPress={onOpenThread} />
      )}
      {item.source ? (
        <Text textRole="footnote" className="px-4 pb-2 text-foreground-muted">
          {item.source.excerpt}
        </Text>
      ) : null}
      {dueLabel !== null || snoozedUntilLabel !== null ? (
        <View className="flex-row flex-wrap items-center gap-2 px-4 pb-3">
          {dueLabel !== null ? (
            <Text
              textRole="footnote"
              className={
                overdue
                  ? "rounded-full bg-danger/15 px-2.5 py-1 text-danger-foreground"
                  : "text-foreground-muted"
              }
            >
              {dueLabel}
            </Text>
          ) : null}
          {snoozedUntilLabel !== null ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {snoozedUntilLabel}
            </Text>
          ) : null}
        </View>
      ) : null}
      <View className="flex-row flex-wrap gap-2 px-4 pb-3">
        {canUpdate ? (
          <>
            <Button
              size="compact"
              label={done ? gt`Reopen` : gt({ context: "button, mark an open item as done" })`Done`}
              disabled={busy}
              onPress={() => onUpdate({ status: done ? "open" : "done" })}
            />
            {done ? null : snoozedUntilLabel !== null ? (
              <Button
                size="compact"
                tone="text"
                label={gt({ context: "button, end an open item's snooze" })`Wake`}
                disabled={busy}
                onPress={() => onUpdate({ snoozedUntil: null })}
              />
            ) : (
              <Button size="compact" label={gt`Snooze`} disabled={busy} onPress={snooze} />
            )}
            {!done && snoozedUntilLabel === null && !inProgress ? (
              <Button
                size="compact"
                tone="text"
                label={gt`In progress`}
                disabled={busy}
                onPress={() => onUpdate({ inProgress: true })}
              />
            ) : null}
            {!done && inProgress ? (
              <>
                <Button
                  size="compact"
                  tone="text"
                  label={gt`Move to Needs you`}
                  disabled={busy}
                  onPress={() => onUpdate({ direction: "needs_me", inProgress: false })}
                />
                <Button
                  size="compact"
                  tone="text"
                  label={gt`Waiting on others`}
                  disabled={busy}
                  onPress={() => onUpdate({ direction: "waiting_on_other", inProgress: false })}
                />
              </>
            ) : null}
            {needsReview && !done && !inProgress ? (
              <Button
                size="compact"
                tone="text"
                label={gt`Move to Needs you`}
                disabled={busy}
                onPress={() => onUpdate({ direction: "needs_me", inProgress: false })}
              />
            ) : null}
          </>
        ) : null}
        {onOpenWorkThread !== null ? (
          <Button
            size="compact"
            tone="text"
            label={gt`Open work thread`}
            onPress={onOpenWorkThread}
          />
        ) : null}
        {canDismiss ? (
          <Button
            size="compact"
            tone="text"
            label={gt({ context: "button, remove an open item from the list" })`Dismiss`}
            disabled={busy}
            onPress={onDismiss}
          />
        ) : null}
        {sourceUrl !== null ? (
          <Button
            size="compact"
            tone="text"
            label={gt`Open in ${{ source }}`}
            onPress={() => {
              if (!isCurrent()) return;
              void Linking.openURL(sourceUrl).catch(() => {
                if (isCurrent()) Dialog.alert(gt`Could not open link`, sourceUrl);
              });
            }}
          />
        ) : null}
      </View>
    </View>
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

function SourcesSection() {
  const gt = useGT();
  const navigation = useNavigation();
  const sources = useAtomValue(openItemsSourceTasksAtom);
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

  return (
    <ListSection title={gt`Sources`}>
      {sources.length === 0 ? (
        <Text textRole="footnote" className="px-4 py-3 text-foreground-muted">
          {gt`No sources. Turn on Send to Open items in a scheduled task.`}
        </Text>
      ) : (
        sources.map((source, index) => (
          <View
            key={`${source.environmentId}:${source.task.id}`}
            className={index > 0 ? "border-t border-border" : undefined}
          >
            <SourceHealthRow source={source} onOpenThread={openThread} />
          </View>
        ))
      )}
      <View className="flex-row flex-wrap gap-2 border-t border-border px-4 py-3">
        <Button
          size="compact"
          label={gt`Refresh`}
          disabled={refreshing || enabledSources.length === 0}
          onPress={() => void refresh()}
        />
        <Button
          size="compact"
          tone="text"
          label={gt`Settings`}
          onPress={() => openSettings(navigation, "SettingsScheduledTasks")}
        />
      </View>
    </ListSection>
  );
}

function ThisWeekSection({
  transitions,
  items,
  environmentIdOf,
  onReopen,
  now,
}: {
  readonly transitions: ReadonlyArray<OpenItemTransition>;
  readonly items: ReadonlyArray<OpenItem>;
  readonly environmentIdOf: (item: OpenItem) => EnvironmentId;
  readonly onReopen: (item: OpenItem) => void;
  readonly now: Date;
}) {
  const gt = useGT();
  const history = openItemsThisWeek(transitions, now);
  // Done today already offers Reopen; older closes are only reachable here.
  const reopenable = new Map<string, OpenItem>(
    items.filter((item) => item.status === "done").map((item) => [item.id, item]),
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
          key={transition.id}
          className={index > 0 ? "gap-0.5 border-t border-border px-4 py-3" : "gap-0.5 px-4 py-3"}
        >
          <Text className="text-foreground" numberOfLines={2}>
            {transition.title}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {kindLabel[transition.kind]} <RelativeTime timestamp={transition.createdAt} />
          </Text>
          {transition.kind === "closed"
            ? (() => {
                const item = reopenable.get(transition.itemId);
                if (item === undefined) return null;
                reopenable.delete(transition.itemId);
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

function OpenItemsBody({ variant }: { readonly variant: Variant }) {
  const gt = useGT();
  const navigation = useNavigation();
  const registry = use(RegistryContext);
  const scope = useAtomValue(openItemsScopeAtom);
  const ids = useAtomValue(openItemsEnvironmentIdsAtom);
  if (scope.status === "loading") {
    return <Text className="px-4 text-foreground-muted">{gt`Loading open items…`}</Text>;
  }
  if (ids.length === 0) {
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
  return <OpenItemsList key={JSON.stringify(ids)} variant={variant} />;
}

function OpenItemsList({ variant }: { readonly variant: Variant }) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const { isCurrent, openThread } = useOpenItemsActions();
  const locale = useFormattingLocale();
  const formatTime = useMessageTimeFormatter();
  const { items, transitions, environmentIdByItem, isPending, failure } =
    useAtomValue(openItemsAtom);
  const environmentIds = useAtomValue(openItemsEnvironmentIdsAtom);
  const sourceTasks = useAtomValue(openItemsSourceTasksAtom);
  const threads = useVisibleThreadShells().filter((thread) =>
    environmentIds.includes(thread.environmentId),
  );
  const allThreads = useThreadShells().filter((thread) =>
    environmentIds.includes(thread.environmentId),
  );
  const now = useOpenItemsClock(items, (clock) => nextThreadWake(threads, clock));
  const [selected, setFilter] = useState<SourceFilter>("all");
  const customLabels = new Map<SourceFilter, string>();
  for (const item of items) {
    if (item.source?.kind === "custom")
      customLabels.set(openItemSourceKey(item), item.source.label);
  }
  for (const entry of sourceTasks) {
    for (const source of entry.task.openItemsCustomSources ?? [])
      customLabels.set(customOpenItemKey(source.id), source.label);
  }
  const filter = selected.startsWith("custom:") && !customLabels.has(selected) ? "all" : selected;
  const visibleItems =
    variant === "page" && filter !== "all"
      ? items.filter((item) => openItemSourceKey(item) === filter)
      : items;
  const threadsByKey = new Map(
    allThreads.map((thread) => [scopedThreadKey(thread.environmentId, thread.id), thread] as const),
  );
  const workThreadFor = (item: OpenItem) => {
    if (item.workThreadId == null) return undefined;
    const environmentId = environmentIdByItem.get(item);
    if (environmentId === undefined) return undefined;
    return threadsByKey.get(scopedThreadKey(environmentId, item.workThreadId));
  };
  const workStatusOf = (item: OpenItem) => openItemWorkStatus(workThreadFor(item));
  const groups = openItemSections(visibleItems, now, { workStatusOf });
  const visibleInProgressThreadKeys = new Set<string>();
  for (const item of groups.inProgress) {
    const workThread = workThreadFor(item);
    if (workThread !== undefined) {
      visibleInProgressThreadKeys.add(scopedThreadKey(workThread.environmentId, workThread.id));
    }
  }
  const allWaiting = agentsWaiting(threads, now);
  const waiting = (
    variant === "sheet" || filter === "all" || filter === "t3" ? allWaiting : []
  ).filter(
    ({ thread }) =>
      !visibleInProgressThreadKeys.has(scopedThreadKey(thread.environmentId, thread.id)),
  );
  const sections = [
    { key: "needs-me", title: gt`Needs you`, items: groups.needsMe },
    { key: "in-progress", title: gt`In progress`, items: groups.inProgress },
    { key: "waiting", title: gt`Waiting on others`, items: groups.waitingOnOther },
    { key: "later", title: gt({ context: "snoozed open items" })`Later`, items: groups.later },
    ...(variant === "page"
      ? [{ key: "done-today", title: gt`Done today`, items: groups.doneToday }]
      : []),
  ];
  const formatCount = (count: number) => count.toLocaleString(locale);
  const formatDate = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });

  const update = useAtomCommand(serverEnvironment.updateOpenItem, { reportFailure: false });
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
    <>
      {variant === "page" ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View className="flex-row gap-2">
            {SOURCE_FILTERS.filter((value) => {
              if (value === "all" || value === filter) return true;
              if (value === "t3") {
                return (
                  allWaiting.length > 0 || items.some((item) => openItemSourceKey(item) === "t3")
                );
              }
              return (
                items.some((item) => openItemSourceKey(item) === value) ||
                sourceTasks.some((entry) =>
                  scheduledTaskOpenItemsSources(entry.task).includes(value),
                )
              );
            }).map((value) => (
              <Chip
                key={value}
                size="small"
                label={value === "all" ? gt`All` : SOURCE_LABEL[value]}
                selected={filter === value}
                onPress={() => setFilter(value)}
              />
            ))}
          </View>
          {Array.from(customLabels, ([key, label]) => (
            <Chip
              key={key}
              size="small"
              label={label}
              selected={filter === key}
              onPress={() => setFilter(key)}
            />
          ))}
        </ScrollView>
      ) : null}
      {waiting.length > 0 ? (
        <ListSection
          title={gt`Agents waiting`}
          trailing={
            <Text className="px-4 text-foreground-muted">{formatCount(waiting.length)}</Text>
          }
        >
          {waiting.map(({ thread, reason }) => (
            <ListRow
              key={scopedThreadKey(thread.environmentId, thread.id)}
              label={thread.title}
              description={reason === "approval" ? gt`Needs approval` : gt`Needs an answer`}
              onPress={() =>
                openThread({ environmentId: thread.environmentId, threadId: thread.id })
              }
            />
          ))}
        </ListSection>
      ) : null}
      {sections.map((section) =>
        section.items.length === 0 ? null : (
          <ListSection
            key={section.key}
            title={section.title}
            trailing={
              <Text className="px-4 text-foreground-muted">
                {formatCount(section.items.length)}
              </Text>
            }
          >
            {section.items.map((item, index) => {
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
                <View key={itemKey} className={index > 0 ? "border-t border-border" : undefined}>
                  <OpenItemRow
                    item={item}
                    environmentId={environmentId}
                    isCurrent={isCurrent}
                    inProgress={section.key === "in-progress"}
                    workStatus={openItemWorkStatus(workThread)}
                    needsReview={groups.needsReview.has(item)}
                    busy={busyKeys.has(itemKey)}
                    onUpdate={(patch) =>
                      void run(
                        itemKey,
                        () => update({ environmentId, input: { id: item.id, ...patch } }),
                        (value) => {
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
                      snoozedUntil === null
                        ? null
                        : gt`Until ${{ time: formatTime(snoozedUntil, now.getTime()) }}`
                    }
                    onOpenThread={
                      threadId === null ? null : () => openThread({ environmentId, threadId })
                    }
                    onOpenWorkThread={
                      workThread === undefined
                        ? null
                        : () =>
                            openThread({
                              environmentId: workThread.environmentId,
                              threadId: workThread.id,
                            })
                    }
                  />
                </View>
              );
            })}
          </ListSection>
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
          title={gt`Nothing open`}
          detail={gt`Items that need follow-up appear here.`}
        />
      ) : null}
      {variant === "sheet" ? (
        <Button
          tone="secondary"
          label={gt`See all open items`}
          onPress={() => navigation.dispatch(StackActions.replace("OpenItems"))}
        />
      ) : (
        <ThisWeekSection
          transitions={transitions}
          items={items}
          environmentIdOf={(item) => environmentIdByItem.get(item)!}
          onReopen={(item) => {
            const environmentId = environmentIdByItem.get(item)!;
            void run(`${environmentId}:${item.id}`, () =>
              update({ environmentId, input: { id: item.id, status: "open" } }),
            );
          }}
          now={now}
        />
      )}
      <SourcesSection />
    </>
  );
}

export function OpenItemsRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  return (
    <View className="flex-1 bg-screen">
      <AppBar title={gt`Open items`} onBack={() => navigation.goBack()} />
      <ScreenContent surface="screen">
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 px-4 pt-3"
          contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        >
          <OpenItemsBody variant="page" />
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

export function OpenItemsSheet() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Open items`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 px-4 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          <OpenItemsBody variant="sheet" />
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
