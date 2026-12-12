import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  openItemDueState,
  openItemLinkHost,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  type OpenItem,
  type OpenItemSourceHealth,
  type OpenItemsSlackSocketStatus,
  type OpenItemsSourceKind,
  type ScheduledTask,
  type ScheduledTaskId,
  scheduledTaskOpenItemsSources,
  scheduledTaskUsesSlackSocket,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useNavigate } from "@tanstack/react-router";
import {
  ActivityIcon,
  AlertCircleIcon,
  BellRingIcon,
  BotIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  ClockIcon,
  ExternalLinkIcon,
  EyeIcon,
  GitBranchIcon,
  HashIcon,
  HelpCircleIcon,
  MailIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RadioIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  Settings2Icon,
  ShieldAlertIcon,
  TicketIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import {
  type CSSProperties,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useState,
} from "react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { cn } from "~/lib/utils";

import { getFormattingLocale } from "../../i18n/runtime";
import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShell } from "../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironmentIdentities } from "../../state/environments";
import { type useOpenItemActions, useOpenItemsSourceHealthClock } from "../../state/openItems";
import { scheduledTasksListAtom } from "../../state/scheduledTasks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { pickSnoozePreset, resolveSnoozePresets } from "../Sidebar.snooze";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { OpenItemsSlackSocketSection } from "./OpenItemsSlackSocketCard";
import { OpenItemPopoverWorkButton } from "./OpenItemWorkAction";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  describeOpenItemSourceHealth,
  OPEN_ITEM_SOURCE_NAMES,
  retryDurationParts,
} from "./openItemsBoard.logic";

const NO_TASKS: ReadonlyArray<ScheduledTask> = [];

export type OpenItemActions = ReturnType<typeof useOpenItemActions>;

export const OPEN_ITEM_SOURCE_COLORS: Record<OpenItemsSourceKind, string> = {
  outlook: "#3b82f6",
  slack: "#a855f7",
  jira: "#14b8a6",
  github: "#64748b",
  gitlab: "#f97316",
};

type OpenItemsSectionTone = "urgent" | "active" | "neutral" | "muted";

export type OpenItemTitleEdit = {
  readonly id: OpenItem["id"];
  readonly title: string;
  readonly saving: boolean;
  // Each opened editor gets its own session, so a late save can only close the editor that sent it.
  readonly session: symbol;
};

export function formatRetryDuration(retryInMs: number, gt: ReturnType<typeof useGT>): string {
  const durationParts = retryDurationParts(retryInMs);
  if (durationParts.kind === "minutes") {
    return gt({ context: "minutes, abbreviated" })`${{ count: durationParts.minutes }}m`;
  }
  if (durationParts.kind === "hours") {
    return gt({ context: "hours, abbreviated" })`${{ count: durationParts.hours }}h`;
  }
  return gt({
    context: "hours and minutes, abbreviated",
  })`${{ hours: durationParts.hours }}h ${{ minutes: durationParts.minutes }}m`;
}

export function OpenItemSourceIcon({
  source,
  className,
}: {
  readonly source: OpenItemsSourceKind | null;
  readonly className?: string;
}) {
  if (source === null) return <BotIcon aria-hidden className={className} />;
  if (source === "slack") return <HashIcon aria-hidden className={className} />;
  if (source === "jira") return <TicketIcon aria-hidden className={className} />;
  if (source === "outlook") return <MailIcon aria-hidden className={className} />;
  if (source === "github") return <CircleDotIcon aria-hidden className={className} />;
  return <GitBranchIcon aria-hidden className={className} />;
}

export function OpenItemsSectionHeader({
  title,
  count,
  tone = "neutral",
  heading = "h2",
  icon,
  trailing,
}: {
  readonly title: string;
  readonly count?: number;
  readonly tone?: OpenItemsSectionTone;
  readonly heading?: "h2" | "h3";
  readonly icon?: ReactNode;
  readonly trailing?: ReactNode;
}) {
  const Heading = heading;
  return (
    <Heading className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
      {icon !== undefined ? (
        <span
          aria-hidden
          className={cn(
            "inline-flex shrink-0 items-center [&_svg]:size-3.5",
            tone === "urgent"
              ? "text-destructive-foreground"
              : tone === "active"
                ? "text-info-foreground"
                : "text-muted-foreground",
          )}
        >
          {icon}
        </span>
      ) : (
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            tone === "urgent"
              ? "bg-destructive"
              : tone === "active"
                ? "bg-info"
                : tone === "neutral"
                  ? "bg-muted-foreground/55"
                  : "bg-muted-foreground/35",
          )}
        />
      )}
      <span>{title}</span>
      {count !== undefined ? (
        <Badge
          size="sm"
          variant={
            tone === "urgent"
              ? "error"
              : tone === "active"
                ? "info"
                : tone === "neutral"
                  ? "secondary"
                  : "outline"
          }
        >
          <span className="tabular-nums">{count}</span>
        </Badge>
      ) : null}
      {trailing}
    </Heading>
  );
}

export function OpenItemWorkStatusBadge({
  status,
}: {
  readonly status: OpenItemWorkStatus | null | undefined;
}) {
  const gt = useGT();
  if (status == null) return null;
  if (status === "needs_approval") {
    return (
      <Badge size="sm" variant="warning" className="shrink-0">
        <ShieldAlertIcon aria-hidden />
        {gt`Needs approval`}
      </Badge>
    );
  }
  if (status === "needs_input") {
    return (
      <Badge size="sm" variant="warning" className="shrink-0">
        <HelpCircleIcon aria-hidden />
        {gt`Needs answer`}
      </Badge>
    );
  }
  if (status === "failed") {
    return (
      <Badge size="sm" variant="error" className="shrink-0">
        <AlertCircleIcon aria-hidden />
        {gt`Agent failed`}
      </Badge>
    );
  }
  if (status === "working") {
    return (
      <Badge size="sm" variant="info" className="shrink-0">
        <ActivityIcon aria-hidden />
        {gt`Agent working`}
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="success" className="shrink-0">
      <CheckCircle2Icon aria-hidden />
      {gt`Agent finished`}
    </Badge>
  );
}

const OPEN_ITEM_T3_AGENT_COLOR = "#8b5cf6";

export function OpenItemSourceBadge({ source }: { readonly source: OpenItemsSourceKind | null }) {
  const gt = useGT();
  const color = source === null ? OPEN_ITEM_T3_AGENT_COLOR : OPEN_ITEM_SOURCE_COLORS[source];
  return (
    <Badge
      size="sm"
      variant="label"
      className="shrink-0"
      style={{ "--label": color } as CSSProperties}
    >
      <OpenItemSourceIcon source={source} />
      {source === null ? gt`T3 agent` : OPEN_ITEM_SOURCE_NAMES[source]}
    </Badge>
  );
}

export function OpenItemDueBadge({ item, now }: { readonly item: OpenItem; readonly now: Date }) {
  const gt = useGT();
  const state = openItemDueState(item, now);
  const date = item.dueAt === null ? "" : formatDueDate(item.dueAt);
  return (
    <Badge
      size="sm"
      variant={state === "overdue" ? "error" : state === "due_soon" ? "warning" : "outline"}
    >
      <CalendarClockIcon aria-hidden />
      {state === "overdue" ? gt`Overdue ${{ date }}` : gt`Due ${{ date }}`}
    </Badge>
  );
}

export function OpenItemTitleEditor({
  item,
  edit,
  setEdit,
  onSave,
  saveOnBlur = true,
}: {
  readonly item: OpenItem;
  readonly edit: OpenItemTitleEdit;
  readonly setEdit: Dispatch<SetStateAction<OpenItemTitleEdit | null>>;
  readonly onSave: (title: string) => Promise<boolean>;
  readonly saveOnBlur?: boolean;
}) {
  const gt = useGT();
  const patch = (next: Partial<OpenItemTitleEdit> | null) =>
    setEdit((current) =>
      current?.session !== edit.session ? current : next === null ? null : { ...current, ...next },
    );
  const save = async () => {
    const trimmed = edit.title.trim();
    if (edit.saving) return;
    if (trimmed.length === 0 || trimmed === item.title) return patch(null);
    patch({ saving: true });
    patch((await onSave(trimmed)) ? null : { saving: false });
  };
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <div className="min-w-0 flex-1">
        <Input
          autoFocus
          size="sm"
          aria-label={gt`Open item title`}
          value={edit.title}
          maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
          readOnly={edit.saving}
          onChange={(event) => patch({ title: event.currentTarget.value })}
          onBlur={saveOnBlur ? () => void save() : undefined}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void save();
            }
            // Closing mid-save would let the late result close a reopened editor.
            if (event.key === "Escape" && !edit.saving) {
              event.preventDefault();
              patch(null);
            }
          }}
        />
      </div>
      {!saveOnBlur ? (
        <>
          <Button
            type="button"
            size="compact"
            variant="outline"
            disabled={edit.saving}
            onClick={() => void save()}
          >
            {gt`Save`}
          </Button>
          <Button
            type="button"
            size="compact"
            variant="ghost-muted"
            disabled={edit.saving}
            onClick={() => patch(null)}
          >
            {gt`Cancel`}
          </Button>
        </>
      ) : null}
    </div>
  );
}

export function OpenItemThreadLink({
  environmentId,
  threadId,
  label,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: OpenItem["threadId"] & string;
  readonly label?: string;
  readonly className?: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  if (thread === null) {
    if (label !== undefined) {
      return <span className={cn("min-w-0 truncate", className)}>{label}</span>;
    }
    return <span className="italic">{gt`Linked thread not found`}</span>;
  }
  return (
    <button
      type="button"
      className={cn(
        "min-w-0 truncate underline-offset-2 hover:text-foreground hover:underline",
        className,
      )}
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        })
      }
    >
      {label ?? thread.title}
    </button>
  );
}

export function OpenItemSnoozeMenu({
  itemId,
  environmentId,
  actions,
  open,
  onOpenChange,
  size = "compact",
  variant = "warning-outline",
  onSnoozeRequested,
  onSnoozeSettled,
}: {
  readonly itemId: OpenItem["id"];
  readonly environmentId: EnvironmentId | null;
  readonly actions: OpenItemActions;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly size?: "compact" | "xs" | "micro";
  readonly variant?: "ghost-muted" | "outline" | "warning-outline";
  readonly onSnoozeRequested?: (() => number | undefined) | undefined;
  readonly onSnoozeSettled?: ((ok: boolean, token?: number) => void) | undefined;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = open ?? internalOpen;
  const handleOpenChange = (next: boolean) => {
    if (onOpenChange) {
      onOpenChange(next);
    } else {
      setInternalOpen(next);
    }
  };
  const snoozePresets =
    isOpen && environmentId !== null
      ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
        resolveSnoozePresets(new Date(), timestampFormat, environmentId)
      : [];
  return (
    <Menu open={isOpen} onOpenChange={handleOpenChange}>
      <MenuTrigger render={<Button size={size} variant={variant} />}>
        <ClockIcon aria-hidden />
        {gt`Snooze`}
      </MenuTrigger>
      <MenuPopup align="end">
        {snoozePresets.map((preset) => (
          <MenuItem
            key={preset.id}
            onClick={() => {
              if (environmentId === null) return;
              const picked = pickSnoozePreset(
                snoozePresets,
                preset.id,
                timestampFormat,
                environmentId,
              );
              if (picked) {
                const token = onSnoozeRequested?.();
                void actions
                  .update({ id: itemId, snoozedUntil: picked.snoozedUntil })
                  .then((ok) => {
                    onSnoozeSettled?.(ok, token);
                  });
              }
            }}
          >
            {preset.label}
            <span className="ms-auto ps-4 text-muted-foreground text-xs">{preset.whenLabel}</span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

const failureMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const runScheduledTaskPermissionsAtom = environmentAtomList(
  "web-open-items-run-task-permissions",
  serverEnvironment.runScheduledTaskNow.permissionAtom,
);
const retryOpenItemSourcePermissionsAtom = environmentAtomList(
  "web-open-items-retry-source-permissions",
  serverEnvironment.retryOpenItemSource.permissionAtom,
);

interface OpenItemsSourceHealthProps {
  readonly environmentId: EnvironmentId | null;
  readonly environmentIds?: ReadonlyArray<EnvironmentId> | undefined;
  readonly sourceHealth: ReadonlyArray<OpenItemSourceHealth>;
  readonly sourceHealthByEnvironment?:
    | ReadonlyMap<EnvironmentId, ReadonlyArray<OpenItemSourceHealth>>
    | undefined;
  readonly slackSocketByEnvironment?:
    | ReadonlyMap<EnvironmentId, OpenItemsSlackSocketStatus>
    | undefined;
  readonly heading?: "h2" | "h3";
  readonly layout?: "page" | "popover";
  readonly onNavigate?: () => void;
  readonly headingRef?: RefObject<HTMLHeadingElement | null>;
  readonly compactCard?: boolean;
  readonly now?: Date;
}

export function OpenItemsSourceHealth(props: OpenItemsSourceHealthProps) {
  if (props.now !== undefined) {
    return <OpenItemsSourceHealthBody {...props} now={props.now} />;
  }
  return <OpenItemsSourceHealthWithClock {...props} />;
}

function OpenItemsSourceHealthWithClock(props: OpenItemsSourceHealthProps) {
  const now = useOpenItemsSourceHealthClock(props.sourceHealth);
  return <OpenItemsSourceHealthBody {...props} now={now} />;
}

function OpenItemsSourceHealthBody({
  environmentId,
  environmentIds,
  sourceHealth,
  sourceHealthByEnvironment,
  slackSocketByEnvironment,
  heading = "h3",
  layout = "page",
  onNavigate,
  headingRef,
  compactCard = false,
  now,
}: OpenItemsSourceHealthProps & { readonly now: Date }) {
  const gt = useGT();
  const navigate = useNavigate();
  const environments = useEnvironmentIdentities();
  const targetEnvironmentIds = environmentIds ?? (environmentId === null ? [] : [environmentId]);
  const targetKey = environmentIdsKey(targetEnvironmentIds);
  const queries = useAtomValue(scheduledTasksListAtom(targetKey));
  const runPermissions = useAtomValue(runScheduledTaskPermissionsAtom(targetKey));
  const retryPermissions = useAtomValue(retryOpenItemSourcePermissionsAtom(targetKey));
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "open items source refresh",
  });
  const retryCommand = useAtomCommand(serverEnvironment.retryOpenItemSource, {
    label: "open items source retry",
    reportFailure: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [retryingKeys, setRetryingKeys] = useState<ReadonlySet<string>>(() => new Set());
  if (targetEnvironmentIds.length === 0) return null;

  const entries: Array<{ readonly environmentId: EnvironmentId; readonly task: ScheduledTask }> =
    [];
  let anyLoaded = false;
  for (let index = 0; index < targetEnvironmentIds.length; index += 1) {
    const envId = targetEnvironmentIds[index]!;
    const query = queries[index];
    const taskList = query === undefined ? null : AsyncResult.getOrElse(query, () => null);
    if (taskList !== null) anyLoaded = true;
    for (const task of taskList?.tasks ?? NO_TASKS) {
      if (task.openItemsEnabled === true) entries.push({ environmentId: envId, task });
    }
  }

  const canRunByEnv = new Map(
    targetEnvironmentIds.map((id, index) => [id, runPermissions[index] === true]),
  );
  const canRetryByEnv = new Map(
    targetEnvironmentIds.map((id, index) => [id, retryPermissions[index] === true]),
  );
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  const showEnvironmentLabel = targetEnvironmentIds.length > 1;
  const runnable = entries.filter(
    ({ environmentId: envId, task }) =>
      task.enabled && task.lastRunStatus !== "running" && canRunByEnv.get(envId) === true,
  );
  const healthByKey = new Map<string, OpenItemSourceHealth>();
  if (sourceHealthByEnvironment !== undefined && sourceHealthByEnvironment.size > 0) {
    for (const [envId, list] of sourceHealthByEnvironment) {
      for (const entry of list) {
        healthByKey.set(`${envId}:${entry.scheduledTaskId}:${entry.source}`, entry);
      }
    }
  } else {
    for (const entry of sourceHealth) {
      healthByKey.set(`${entry.scheduledTaskId}:${entry.source}`, entry);
    }
  }
  const lookupHealth = (
    envId: EnvironmentId,
    scheduledTaskId: ScheduledTaskId,
    source: OpenItemsSourceKind,
  ) =>
    healthByKey.get(`${envId}:${scheduledTaskId}:${source}`) ??
    healthByKey.get(`${scheduledTaskId}:${source}`);

  const refresh = async () => {
    setRefreshing(true);
    const results = await Promise.all(
      runnable.map(({ environmentId: envId, task }) =>
        run({ environmentId: envId, input: { id: task.id } }),
      ),
    );
    setRefreshing(false);
    for (const result of results) {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) continue;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not refresh Open items`,
          description: failureMessage(squashAtomCommandFailure(result)),
        }),
      );
      return;
    }
  };
  const retrySource = async (
    envId: EnvironmentId,
    scheduledTaskId: ScheduledTaskId,
    source: OpenItemsSourceKind,
  ) => {
    const key = `${envId}:${scheduledTaskId}:${source}`;
    setRetryingKeys((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    const result = await retryCommand({
      environmentId: envId,
      input: { scheduledTaskId, source },
    });
    setRetryingKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not retry ${{ source: OPEN_ITEM_SOURCE_NAMES[source] }}`,
          description: failureMessage(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  const Heading = heading;
  const setupEnvironmentId = environmentId ?? targetEnvironmentIds[0] ?? null;
  return (
    <section
      aria-label={gt`Sources`}
      className={cn(
        "grid grid-cols-1 gap-2.5",
        compactCard
          ? "rounded-xl border border-border/65 bg-card/35 p-3.5"
          : cn("border-t border-border/60", layout === "popover" ? "pt-3" : "pt-5"),
      )}
    >
      <Heading
        ref={headingRef}
        tabIndex={headingRef ? -1 : undefined}
        className="flex items-center gap-2 font-medium text-muted-foreground text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <RadioIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span>{gt`Sources`}</span>
        {entries.length > 0 ? (
          <Button
            size="xs"
            variant="outline"
            className="ml-auto"
            disabled={refreshing || runnable.length === 0}
            onClick={() => void refresh()}
          >
            <RefreshCwIcon aria-hidden />
            {gt`Refresh`}
          </Button>
        ) : null}
      </Heading>
      <OpenItemsSlackSocketSection
        targetEnvironmentIds={targetEnvironmentIds}
        slackSocketByEnvironment={slackSocketByEnvironment}
        now={now}
        layout={layout}
        {...(onNavigate !== undefined ? { onNavigate } : {})}
      />
      {!anyLoaded ? null : entries.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 border-dashed px-3 py-2.5">
          <p className="text-muted-foreground text-xs">
            {gt`No sources. Turn on Send to Open items in a scheduled task.`}
          </p>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              onNavigate?.();
              void navigate({
                to: "/settings/scheduled-tasks",
                ...(setupEnvironmentId !== null
                  ? { search: { environmentId: setupEnvironmentId } }
                  : {}),
              });
            }}
          >
            <Settings2Icon aria-hidden />
            {gt`Set up source`}
          </Button>
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-2">
          {entries.map(({ environmentId: envId, task }) => {
            const sources = scheduledTaskOpenItemsSources(task);
            const envLabel = showEnvironmentLabel ? environmentLabelById.get(envId) : undefined;
            const canRetry = canRetryByEnv.get(envId) === true;
            const runScheduleText = (
              <>
                {task.lastRunAt === null
                  ? gt`Never run`
                  : gt`Last run ${{ time: formatRelativeTimeLabel(task.lastRunAt, now.getTime()) }}`}
                {task.enabled && task.nextRunAt
                  ? ` · ${gt`next ${{ time: formatRelativeTimeLabel(task.nextRunAt, now.getTime()) }}`}`
                  : null}
              </>
            );
            return (
              <li
                key={`${envId}:${task.id}`}
                className="grid grid-cols-1 gap-2 rounded-lg border border-border/65 bg-card/30 p-2.5 text-xs"
              >
                <div className="grid grid-cols-1 gap-0.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {task.threadId !== null ? (
                      <OpenItemThreadLink
                        environmentId={envId}
                        threadId={task.threadId}
                        label={task.title}
                        className="font-medium text-foreground"
                      />
                    ) : (
                      <span className="min-w-0 truncate font-medium text-foreground">
                        {task.title}
                      </span>
                    )}
                    {envLabel ? (
                      <Badge size="sm" variant="outline" className="shrink-0">
                        {envLabel}
                      </Badge>
                    ) : null}
                    {!task.enabled ? (
                      <Badge size="sm" variant="outline" className="shrink-0">
                        {gt`Paused`}
                      </Badge>
                    ) : null}
                    {task.lastRunStatus === "failed" ? (
                      <Badge size="sm" variant="error" className="shrink-0">
                        {gt`Failed`}
                      </Badge>
                    ) : task.enabled && task.lastRunStatus === "running" ? (
                      <Badge size="sm" variant="info" className="shrink-0">
                        {gt`Running`}
                      </Badge>
                    ) : null}
                    {layout === "page" ? (
                      <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                        {runScheduleText}
                      </span>
                    ) : null}
                  </div>
                  {layout === "popover" ? (
                    <span className="text-2xs text-muted-foreground tabular-nums">
                      {runScheduleText}
                    </span>
                  ) : null}
                </div>
                {task.lastRunStatus === "failed" ? (
                  <TaskFailureDiagnostics
                    error={
                      task.lastRunError ??
                      gt`Check that the source CLIs are installed and signed in.`
                    }
                    collapsible={layout === "page"}
                  />
                ) : null}
                <ul className="grid grid-cols-1 gap-1.5">
                  {sources.map((source) => {
                    const key = `${envId}:${task.id}:${source}`;
                    return (
                      <OpenItemSourceRow
                        key={source}
                        source={source}
                        health={lookupHealth(envId, task.id, source)}
                        now={now}
                        canRetry={canRetry}
                        isRetrying={retryingKeys.has(key)}
                        taskRunning={task.lastRunStatus === "running"}
                        collapsibleErrorDetail={layout === "page"}
                        onRetry={() => void retrySource(envId, task.id, source)}
                        slackLiveConnected={
                          task.enabled &&
                          source === "slack" &&
                          scheduledTaskUsesSlackSocket(task) &&
                          slackSocketByEnvironment?.get(envId)?.state === "connected"
                        }
                      />
                    );
                  })}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function TaskFailureDiagnostics({
  error,
  collapsible,
}: {
  readonly error: string;
  readonly collapsible: boolean;
}) {
  const gt = useGT();
  const [detailsOpen, setDetailsOpen] = useState(false);

  if (!collapsible) {
    return (
      <p className="rounded-md border border-destructive/25 bg-destructive/8 px-2.5 py-1.5 text-destructive-foreground">
        {error}
      </p>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-1">
      <div className="flex items-center">
        <InlineButton
          tone="muted"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((open) => !open)}
        >
          {detailsOpen ? (
            <ChevronDownIcon aria-hidden className="size-3" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-3" />
          )}
          {detailsOpen ? gt`Hide details` : gt`Diagnostics`}
        </InlineButton>
      </div>
      {detailsOpen ? (
        <p className="break-words rounded border border-destructive/25 bg-destructive/8 px-2.5 py-1.5 font-mono text-2xs leading-snug text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function OpenItemSourceRow({
  source,
  health,
  now,
  canRetry,
  isRetrying,
  taskRunning,
  collapsibleErrorDetail,
  onRetry,
  slackLiveConnected = false,
}: {
  readonly source: OpenItemsSourceKind;
  readonly health: OpenItemSourceHealth | undefined;
  readonly now: Date;
  readonly canRetry: boolean;
  readonly isRetrying: boolean;
  readonly taskRunning: boolean;
  readonly collapsibleErrorDetail: boolean;
  readonly onRetry: () => void;
  readonly slackLiveConnected?: boolean;
}) {
  const gt = useGT();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const summary = describeOpenItemSourceHealth(health, now);
  const sourceName = OPEN_ITEM_SOURCE_NAMES[source];

  let statusText: string;
  if (summary.state === "ok") {
    statusText = gt`last ok ${{ time: formatRelativeTimeLabel(summary.lastSuccessAt, now.getTime()) }}`;
  } else if (summary.state === "pending") {
    statusText = gt`Not checked yet`;
  } else if (summary.state === "ready") {
    statusText = gt`Ready to retry`;
  } else {
    const retryDuration =
      summary.retryInMs === null ? null : formatRetryDuration(summary.retryInMs, gt);
    const count = summary.consecutiveFailures;
    if (summary.failureKind === "auth_failed") {
      statusText =
        retryDuration !== null
          ? gt`auth failed ×${{ count }} · retry in ${{ duration: retryDuration }}`
          : gt`auth failed ×${{ count }}`;
    } else if (summary.failureKind === "rate_limited") {
      statusText =
        retryDuration !== null
          ? gt`rate limited ×${{ count }} · retry in ${{ duration: retryDuration }}`
          : gt`rate limited ×${{ count }}`;
    } else {
      statusText =
        retryDuration !== null
          ? gt`failed ×${{ count }} · retry in ${{ duration: retryDuration }}`
          : gt`failed ×${{ count }}`;
    }
  }

  const isRateLimited = summary.state === "error" && summary.failureKind === "rate_limited";

  return (
    <li
      className={cn(
        "grid grid-cols-1 gap-1",
        summary.state === "error"
          ? cn(
              "rounded-md border px-2.5 py-2",
              isRateLimited
                ? "border-warning/25 bg-warning/8"
                : "border-destructive/25 bg-destructive/8",
            )
          : "px-1 py-0.5",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {summary.state === "ok" ? (
          <span aria-hidden className="inline-flex size-3.5 shrink-0 items-center justify-center">
            <span className="size-1.5 rounded-full bg-success" />
          </span>
        ) : summary.state === "error" ? (
          <TriangleAlertIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0",
              isRateLimited ? "text-warning-foreground" : "text-destructive-foreground",
            )}
          />
        ) : (
          <span aria-hidden className="inline-flex size-3.5 shrink-0 items-center justify-center">
            <span className="size-1.5 rounded-full bg-muted-foreground/40" />
          </span>
        )}
        <span className="inline-flex w-18 shrink-0 items-center gap-1.5 font-medium text-foreground">
          <OpenItemSourceIcon source={source} className="size-3 shrink-0" />
          <span className="truncate">{sourceName}</span>
        </span>
        {summary.state === "ok" ? (
          <>
            <Badge size="sm" variant="success" className="shrink-0">
              {slackLiveConnected ? gt`Live` : gt`ok`}
            </Badge>
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="min-w-0 flex-1 truncate text-muted-foreground tabular-nums">
                    {statusText}
                  </span>
                }
              />
              <TooltipPopup>{statusText}</TooltipPopup>
            </Tooltip>
          </>
        ) : summary.state === "error" ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="min-w-0 flex-1">
                  <Badge
                    size="sm"
                    variant={isRateLimited ? "warning" : "error"}
                    className="max-w-full"
                  >
                    <span className="truncate">{statusText}</span>
                  </Badge>
                </span>
              }
            />
            <TooltipPopup>{statusText}</TooltipPopup>
          </Tooltip>
        ) : (
          <>
            {slackLiveConnected ? (
              <Badge size="sm" variant="success" className="shrink-0">
                {gt`Live`}
              </Badge>
            ) : null}
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {slackLiveConnected && summary.state === "pending"
                ? gt`Listening for Slack events`
                : statusText}
            </span>
          </>
        )}
        {summary.canRetry ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="xs"
                  variant={isRateLimited ? "warning-outline" : "destructive-outline"}
                  aria-label={gt`Retry ${{ source: sourceName }}`}
                  disabled={!canRetry || isRetrying || taskRunning}
                  onClick={onRetry}
                >
                  <RefreshCwIcon aria-hidden />
                  {gt`Retry`}
                </Button>
              }
            />
            <TooltipPopup>
              {gt`Clear backoff so ${{ source: sourceName }} runs on the next check`}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {summary.state === "error" && summary.errorDetail !== null ? (
        collapsibleErrorDetail ? (
          <div className="grid grid-cols-1 gap-1 pl-5.5">
            <div className="flex flex-wrap items-center gap-2">
              {summary.lastSuccessAt !== null ? (
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {gt`last ok ${{ time: formatRelativeTimeLabel(summary.lastSuccessAt, now.getTime()) }}`}
                </span>
              ) : null}
              <InlineButton
                tone="muted"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((open) => !open)}
              >
                {detailsOpen ? (
                  <ChevronDownIcon aria-hidden className="size-3" />
                ) : (
                  <ChevronRightIcon aria-hidden className="size-3" />
                )}
                {detailsOpen ? gt`Hide details` : gt`Diagnostics`}
              </InlineButton>
            </div>
            {detailsOpen ? (
              <p
                className={cn(
                  "break-words rounded border border-border/50 bg-background/60 px-2 py-1.5 font-mono text-2xs leading-snug",
                  isRateLimited ? "text-warning-foreground" : "text-destructive-foreground",
                )}
              >
                {summary.errorDetail}
              </p>
            ) : null}
          </div>
        ) : (
          <Tooltip>
            <TooltipTrigger
              render={
                <p
                  className={cn(
                    "line-clamp-2 break-words pl-5.5 text-2xs leading-snug",
                    isRateLimited ? "text-warning-foreground" : "text-destructive-foreground",
                  )}
                >
                  {`"${summary.errorDetail}"`}
                </p>
              }
            />
            <TooltipPopup>{summary.errorDetail}</TooltipPopup>
          </Tooltip>
        )
      ) : summary.state === "error" && summary.lastSuccessAt !== null ? (
        <p className="pl-5.5 text-2xs text-muted-foreground tabular-nums">
          {gt`last ok ${{ time: formatRelativeTimeLabel(summary.lastSuccessAt, now.getTime()) }}`}
        </p>
      ) : null}
      {!collapsibleErrorDetail &&
      summary.state === "error" &&
      summary.errorDetail !== null &&
      summary.lastSuccessAt !== null ? (
        <p className="pl-5.5 text-2xs text-muted-foreground tabular-nums">
          {gt`last ok ${{ time: formatRelativeTimeLabel(summary.lastSuccessAt, now.getTime()) }}`}
        </p>
      ) : null}
    </li>
  );
}

export function OpenItemRow({
  item,
  now,
  environmentId,
  actions,
  edit,
  setEdit,
  layout = "page",
  isNew = false,
  onViewDetail,
  onOpenWorkThread,
}: {
  readonly item: OpenItem;
  readonly now: Date;
  readonly environmentId: EnvironmentId | null;
  readonly actions: OpenItemActions;
  readonly edit: OpenItemTitleEdit | null;
  readonly setEdit: Dispatch<SetStateAction<OpenItemTitleEdit | null>>;
  readonly layout?: "page" | "popover";
  readonly isNew?: boolean;
  readonly onViewDetail?: (() => void) | undefined;
  readonly onOpenWorkThread?: () => void;
}) {
  const gt = useGT();
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const sourceName = item.source ? OPEN_ITEM_SOURCE_NAMES[item.source.kind] : null;
  const externalUrl = item.source?.url ?? null;
  const linkHost = openItemLinkHost(item);
  const externalExcerpt = item.source?.excerpt ?? null;
  const isDone = item.status === "done";
  const snoozed = item.snoozedUntil !== null && Date.parse(item.snoozedUntil) > now.getTime();
  const isNeedsAttention =
    !isDone && !snoozed && (item.direction === "needs_me" || item.direction === "maybe");
  const canWrite = actions.canWriteItem ? actions.canWriteItem(item.id) : actions.canWrite;

  const openExternal = () => {
    if (externalUrl === null) return;
    void openInSystemBrowser(externalUrl).catch(() => {
      toastManager.add(stackedThreadToast({ type: "error", title: gt`Could not open link` }));
    });
  };

  const rowButtonSize = layout === "popover" ? "xs" : "compact";
  const rowIconButtonSize = layout === "popover" ? "icon-xs" : "icon-sm";
  const actionControls = canWrite ? (
    <div className="flex shrink-0 items-center gap-1.5">
      {isDone ? (
        <Button
          size={rowButtonSize}
          variant="outline"
          onClick={() => void actions.update({ id: item.id, status: "open" })}
        >
          <RotateCcwIcon aria-hidden />
          {gt`Reopen`}
        </Button>
      ) : (
        <>
          {snoozed ? (
            <Button
              size={rowButtonSize}
              variant="outline"
              onClick={() => void actions.update({ id: item.id, snoozedUntil: null })}
            >
              <BellRingIcon aria-hidden />
              {gt`Wake`}
            </Button>
          ) : (
            <OpenItemSnoozeMenu
              itemId={item.id}
              environmentId={environmentId}
              actions={actions}
              size={rowButtonSize}
            />
          )}
          <Button
            size={rowButtonSize}
            variant="success-outline"
            onClick={() => void actions.update({ id: item.id, status: "done" })}
          >
            <CheckIcon aria-hidden />
            {gt`Done`}
          </Button>
          {layout === "page" ? (
            <Button
              size="compact"
              variant="destructive-outline"
              onClick={() => void actions.remove(item.id)}
            >
              <Trash2Icon aria-hidden />
              {gt`Dismiss`}
            </Button>
          ) : null}
        </>
      )}
      <Menu>
        <MenuTrigger
          render={
            <Button size={rowIconButtonSize} variant="outline" aria-label={gt`More actions`} />
          }
        >
          <MoreHorizontalIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          {onViewDetail ? (
            <MenuItem onClick={onViewDetail}>
              <EyeIcon aria-hidden />
              {gt`View item details`}
            </MenuItem>
          ) : null}
          <MenuItem
            onClick={() =>
              setEdit((current) =>
                current?.id === item.id
                  ? current
                  : { id: item.id, title: item.title, saving: false, session: Symbol("edit") },
              )
            }
          >
            <PencilIcon aria-hidden />
            {gt`Edit`}
          </MenuItem>
          {isDone ? null : (
            <MenuItem
              onClick={() =>
                void actions.update({
                  id: item.id,
                  direction: item.direction === "needs_me" ? "waiting_on_other" : "needs_me",
                })
              }
            >
              {item.direction === "needs_me"
                ? gt`Move to Waiting on others`
                : gt`Move to Needs you`}
            </MenuItem>
          )}
          {item.dueAt !== null && !isDone ? (
            <MenuItem onClick={() => void actions.update({ id: item.id, dueAt: null })}>
              {gt`Clear due date`}
            </MenuItem>
          ) : null}
          {layout === "popover" && !isDone ? (
            <MenuItem variant="destructive" onClick={() => void actions.remove(item.id)}>
              <Trash2Icon aria-hidden />
              {gt`Dismiss`}
            </MenuItem>
          ) : null}
        </MenuPopup>
      </Menu>
    </div>
  ) : null;

  return (
    <li
      className={cn(
        "grid min-w-0 grid-cols-1 gap-2 rounded-lg border transition-colors hover:bg-accent/30",
        layout === "popover" ? "p-3" : "px-3.5 py-3",
        isNeedsAttention
          ? "border-border/80 border-l-2 border-l-destructive/75 bg-card/50"
          : isDone
            ? "border-border/50 bg-card/20 opacity-80"
            : "border-border/65 bg-card/35",
      )}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="grid min-w-0 flex-1 basis-56 grid-cols-1 gap-1.5">
          {edit ? (
            <OpenItemTitleEditor
              item={item}
              edit={edit}
              setEdit={setEdit}
              onSave={(title) => actions.update({ id: item.id, title })}
            />
          ) : (
            <p
              className={cn(
                "line-clamp-2 min-w-0 break-words font-medium text-sm leading-snug",
                isDone ? "text-muted-foreground line-through" : "text-foreground",
              )}
            >
              {item.title}
            </p>
          )}
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
            {isNew ? (
              <Badge size="sm" variant="info" className="shrink-0">
                {gt`New`}
              </Badge>
            ) : null}
            <OpenItemSourceBadge source={item.source?.kind ?? null} />
            {linkHost !== null ? <span className="shrink-0">{linkHost}</span> : null}
            {item.direction === "maybe" && !isDone ? (
              <Badge size="sm" variant="warning" className="shrink-0">
                <EyeIcon aria-hidden />
                {gt`Needs review`}
              </Badge>
            ) : null}
            {isDone ? null : (
              <span className="shrink-0 tabular-nums">
                {formatRelativeTimeLabel(item.createdAt, now.getTime())}
              </span>
            )}
            {item.dueAt !== null && !isDone ? <OpenItemDueBadge item={item} now={now} /> : null}
            {snoozed && item.snoozedUntil !== null ? (
              <Badge size="sm" variant="outline" className="shrink-0">
                <ClockIcon aria-hidden />
                {gt`Until ${{ time: formatWhen(item.snoozedUntil) }}`}
              </Badge>
            ) : null}
            {item.threadId !== null && environmentId !== null ? (
              <OpenItemThreadLink environmentId={environmentId} threadId={item.threadId} />
            ) : null}
            {onOpenWorkThread && environmentId !== null && item.workRevision != null ? (
              <OpenItemPopoverWorkButton
                item={item}
                environmentId={environmentId}
                onNavigate={onOpenWorkThread}
              />
            ) : null}
          </div>
        </div>
        {layout === "page" ? actionControls : null}
      </div>
      {externalExcerpt !== null ? (
        <p className="line-clamp-2 min-w-0 break-words text-muted-foreground text-xs leading-relaxed">
          {externalExcerpt}
        </p>
      ) : null}
      {layout === "popover" ? (
        externalUrl !== null || actionControls !== null ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-t border-border/45 pt-2 text-xs">
            {externalUrl !== null ? (
              <Button size="xs" variant="outline" onClick={openExternal}>
                {gt`Open in ${{ source: sourceName ?? "" }}`}
                <ExternalLinkIcon aria-hidden />
              </Button>
            ) : null}
            {actionControls !== null ? <div className="ml-auto">{actionControls}</div> : null}
          </div>
        ) : null
      ) : externalUrl !== null ? (
        <div className="flex min-w-0 items-center text-xs">
          <Button size="compact" variant="outline" onClick={openExternal}>
            {gt`Open in ${{ source: sourceName ?? "" }}`}
            <ExternalLinkIcon aria-hidden />
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function formatDueDate(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), { month: "short", day: "numeric" }).format(
    new Date(iso),
  );
}

export function formatWhen(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

export function formatHistoryDay(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), { weekday: "short" }).format(new Date(iso));
}
