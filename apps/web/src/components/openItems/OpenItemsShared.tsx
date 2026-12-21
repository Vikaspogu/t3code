import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  openItemWorkEvidence,
  openItemWorkRef,
} from "@t3tools/client-runtime/state/open-item-evidence";
import {
  openItemDueAtFromLocalDate,
  openItemDueState,
  openItemWorkNeedsAttention,
  openItemWorkStatusLabel,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { localSnoozeDate as localDate } from "@t3tools/client-runtime/state/thread-settled";
import {
  type EnvironmentId,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  type OpenItem,
  type OpenItemRepeat,
  type OpenItemSourceHealth,
  type OpenItemsSlackSocketStatus,
  customOpenItemKey,
  openItemSourceRefKey,
  type OpenItemsSourceKind,
  type OpenItemsCustomSource,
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
  ArchiveIcon,
  ArchiveRestoreIcon,
  BotIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  EyeIcon,
  HourglassIcon,
  HelpCircleIcon,
  PlugIcon,
  RadioIcon,
  RefreshCwIcon,
  Settings2Icon,
  ShieldAlertIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useGT, useMessages } from "gt-react";
import {
  type Dispatch,
  type ReactNode,
  type Ref,
  type SetStateAction,
  useContext,
  useState,
} from "react";

import { GitHubIcon, GitLabIcon, JiraIcon, OutlookIcon, SlackIcon } from "~/components/Icons";
import { cn } from "~/lib/utils";

import { createMarkdownRenderer } from "../chat/markdownRenderer";
import { markdownPlainText } from "../chat/timelineMinimapItems";
import { getFormattingLocale } from "../../i18n/runtime";
import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShell, useThreadVisibleTurnItems } from "../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironmentIdentities } from "../../state/environments";
import {
  type useOpenItemActions,
  useOpenItemsSourceHealthClock,
  useOpenItemsTargetGuard,
} from "../../state/openItems";
import { scheduledTasksListAtom } from "../../state/scheduledTasks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { pickSnoozePreset, resolveSnoozePresets } from "../Sidebar.snooze";
import { scheduledRelativeLabel } from "../settings/scheduledTasksSettings.logic";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { OpenItemCommitment } from "./OpenItemCommitment";
import { OpenItemsSlackSocketSection } from "./OpenItemsSlackSocketCard";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  describeOpenItemSourceHealth,
  type inboxAttention,
  openItemDeadline,
  OPEN_ITEM_SOURCE_NAMES,
  retryDurationParts,
} from "./openItemsBoard.logic";

const NO_TASKS: ReadonlyArray<ScheduledTask> = [];

export type OpenItemActions = ReturnType<typeof useOpenItemActions>;

type OpenItemsSectionTone = "urgent" | "active" | "neutral" | "muted";

export type OpenItemTitleEdit = {
  readonly itemKey: string;
  readonly title?: string;
  readonly dueDate?: string;
  readonly repeat?: OpenItemRepeat | null;
  readonly counterparty?: string;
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

export function OpenItemsOverview({
  inbox,
  inList = false,
}: {
  readonly inList?: boolean;
  readonly inbox: ReturnType<typeof inboxAttention>;
}) {
  const gt = useGT();
  const counts = [
    [inbox.unseenCount, inList ? gt`New` : gt`Since your last visit`],
    [inbox.ready, gt`Ready for review`],
    [inbox.overdue, gt`Overdue`],
    [inbox.decisions, gt`Needs a decision`],
    [inbox.unread, gt`Still unread`],
    [inbox.earlierInPriorityBands, gt`Earlier`],
  ] as const;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {inbox.unseenCount === 0 && (
        <span className="basis-full">{gt`No new requests since your last visit.`}</span>
      )}
      {counts.map(([count, label]) =>
        count > 0 ? (
          <span className="whitespace-nowrap" key={label}>
            {label} <span className="font-medium tabular-nums text-foreground">{count}</span>
          </span>
        ) : null,
      )}
    </div>
  );
}

export function OpenItemSourceIcon({
  source,
  className,
}: {
  readonly source: OpenItemsSourceKind | "custom" | `custom:${string}` | null;
  readonly className?: string;
}) {
  if (source === null) return <BotIcon aria-hidden className={className} />;
  if (source === "slack") return <SlackIcon aria-hidden className={className} />;
  if (source === "jira")
    return <JiraIcon aria-hidden className={className} fill="var(--color-info)" />;
  if (source === "outlook") return <OutlookIcon aria-hidden className={className} />;
  if (source === "github") return <GitHubIcon aria-hidden className={className} />;
  if (source === "gitlab") return <GitLabIcon aria-hidden className={className} />;
  return <PlugIcon aria-hidden className={className} />;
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

const findingsRenderer = createMarkdownRenderer({
  markdown: {
    math: false,
    breaks: true,
    escapeHtml: true,
    insights: false,
    extensions: { inert: true },
  },
  components: {},
  urlTransform: () => "",
});

export function OpenItemWorkFindings({
  item,
  environmentId,
  compact = false,
  onOpenLink,
}: {
  readonly item: OpenItem;
  readonly environmentId: EnvironmentId | null;
  readonly compact?: boolean;
  readonly onOpenLink?: (url: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const ref = openItemWorkRef(item, environmentId);
  const thread = useQuietThreadShell(ref);
  const turns = useThreadVisibleTurnItems(thread?.latestRun?.status === "completed" ? ref : null);
  const { headline, action, findings, links } = openItemWorkEvidence(item, ref, thread, turns, m);
  const summary = markdownPlainText(headline);
  const question = markdownPlainText(action);
  return (
    <div
      className={cn(
        "grid min-w-0 grid-cols-1 gap-1.5 leading-relaxed wrap-anywhere",
        compact ? "text-xs" : "text-sm",
      )}
    >
      {question && <p className={cn("font-medium", compact && "line-clamp-3")}>{question}</p>}
      <p
        className={cn(
          question || !summary ? "text-muted-foreground" : "font-medium",
          compact && "line-clamp-3",
        )}
      >
        {summary || gt`Open the work thread to review the agent’s response.`}
      </p>
      {compact ? (
        links.length > 0 && (
          <p className="line-clamp-2 text-muted-foreground">
            {links
              .map(({ label, status }) => [label, status].filter(Boolean).join(" "))
              .join("  /  ")}
          </p>
        )
      ) : (
        <>
          {links.map(({ label, url, status }) => (
            <div key={url} className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs">
              <InlineButton className="max-w-full" onClick={() => onOpenLink?.(url)} title={url}>
                <span className="truncate">{label}</span>
                <ExternalLinkIcon className="size-3 shrink-0" aria-hidden />
              </InlineButton>
              {status && <span className="text-muted-foreground">{status}</span>}
            </div>
          ))}
          {findings && findings !== headline && (
            <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
              <summary className="cursor-pointer text-muted-foreground">{gt`Full findings`}</summary>
              {expanded && (
                <div className="chat-markdown mt-2 min-w-0 overflow-x-auto">
                  {findingsRenderer.element(findingsRenderer.parse(findings))}
                </div>
              )}
            </details>
          )}
        </>
      )}
    </div>
  );
}

const workStatusIcons = {
  needs_approval: ShieldAlertIcon,
  needs_input: HelpCircleIcon,
  needs_action: AlertCircleIcon,
  blocked: HelpCircleIcon,
  reply_requested: HelpCircleIcon,
  failed: AlertCircleIcon,
  working: ActivityIcon,
  waiting_on_other: HourglassIcon,
  needs_check: AlertCircleIcon,
  finished: EyeIcon,
};

export function OpenItemWorkStatusLabel({ status }: { readonly status: OpenItemWorkStatus }) {
  const m = useMessages();
  const Icon = workStatusIcons[status];
  return (
    <>
      <Icon aria-hidden />
      {openItemWorkStatusLabel(status, m)}
    </>
  );
}

export function OpenItemWorkStatusBadge({
  status,
}: {
  readonly status: OpenItemWorkStatus | null | undefined;
}) {
  if (status == null) return null;
  return (
    <Badge
      size="sm"
      variant={
        status === "failed" ? "error" : openItemWorkNeedsAttention(status) ? "warning" : "info"
      }
    >
      <OpenItemWorkStatusLabel status={status} />
    </Badge>
  );
}

export function OpenItemDueBadge({ item, now }: { readonly item: OpenItem; readonly now: Date }) {
  const gt = useGT();
  const state = openItemDueState(item, now);
  const date = openItemDeadline(item, getFormattingLocale());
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
  inputRef,
  item,
  edit,
  setEdit,
  onSave,
  saveOnBlur = true,
  allowCommitment = false,
}: {
  readonly item: OpenItem;
  readonly inputRef?: Ref<HTMLTextAreaElement>;
  readonly edit: OpenItemTitleEdit;
  readonly setEdit: Dispatch<SetStateAction<OpenItemTitleEdit | null>>;
  readonly onSave: OpenItemActions["update"];
  readonly saveOnBlur?: boolean;
  readonly allowCommitment?: boolean;
}) {
  const gt = useGT();
  const patch = (next: Partial<OpenItemTitleEdit> | null) =>
    setEdit((current) =>
      current?.session !== edit.session ? current : next === null ? null : { ...current, ...next },
    );
  const title = edit.title ?? item.title;
  const currentDate = item.dueAt === null ? "" : localDate(new Date(item.dueAt));
  const dueDate = edit.dueDate ?? currentDate;
  const dateChanged = item.status === "open" && dueDate !== currentDate;
  const dueAt = dueDate === "" ? null : openItemDueAtFromLocalDate(dueDate);
  const repeat = edit.repeat === undefined ? (item.repeat ?? null) : edit.repeat;
  const person = edit.counterparty ?? item.counterparty ?? "";
  const personChanged = person.trim() !== (item.counterparty ?? "");
  const invalidDate =
    (dateChanged && dueDate !== "" && dueAt === null) || (repeat !== null && !dueAt);
  const save = async () => {
    const trimmed = title.trim();
    if (edit.saving || invalidDate) return;
    if (
      trimmed.length === 0 ||
      (trimmed === item.title && !dateChanged && !personChanged && edit.repeat === undefined)
    )
      return patch(null);
    patch({ saving: true });
    const saved = await onSave({
      id: item.id,
      ...(trimmed !== item.title ? { title: trimmed } : {}),
      ...(dateChanged ? { dueAt } : {}),
      ...(personChanged ? { counterparty: person.trim() || null } : {}),
      ...(edit.repeat !== undefined ? { repeat } : {}),
    });
    patch(saved ? null : { saving: false });
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Textarea
        ref={inputRef}
        autoFocus
        size="sm"
        rows={2}
        aria-label={gt`Open item title`}
        value={title}
        maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
        readOnly={edit.saving}
        onChange={(event) => patch({ title: event.currentTarget.value })}
        onBlur={saveOnBlur ? () => void save() : undefined}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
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
      {!saveOnBlur ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {item.status === "open" ? (
            <div className="w-36">
              <Input
                size="sm"
                type="date"
                aria-label={gt`Due date`}
                aria-invalid={invalidDate}
                value={dueDate}
                readOnly={edit.saving}
                onChange={(event) => patch({ dueDate: event.currentTarget.value })}
              />
            </div>
          ) : null}
          {allowCommitment && item.status === "open" ? (
            <OpenItemCommitment
              counterparty={person}
              repeat={repeat}
              disabled={edit.saving}
              canRepeat={!item.source}
              onCounterparty={(counterparty) => patch({ counterparty })}
              onRepeat={(next) => patch({ repeat: next })}
            />
          ) : null}
          {repeat && !dueAt ? (
            <span className="text-destructive">{gt`Choose a due date to repeat this item.`}</span>
          ) : null}
          <Button
            type="button"
            size="compact"
            variant="outline"
            disabled={edit.saving || invalidDate}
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
        </div>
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
        "min-w-0 truncate text-left underline-offset-2 hover:text-foreground hover:underline",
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

export function OpenItemDeferralBadge({ item }: { readonly item: OpenItem }) {
  const gt = useGT();
  if (!item.snoozedUntil) return null;
  return (
    <Badge size="sm" variant="outline" className="shrink-0">
      {item.archivedAt ? (
        <>
          <ArchiveIcon aria-hidden />
          {gt`Archived`}
        </>
      ) : (
        <>
          <ClockIcon aria-hidden />
          {gt`Until ${{ time: formatWhen(item.snoozedUntil) }}`}
        </>
      )}
    </Badge>
  );
}

export function OpenItemRestoreButton({
  item,
  actions,
  iconOnly = false,
}: {
  readonly item: OpenItem;
  readonly actions: OpenItemActions;
  readonly iconOnly?: boolean;
}) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const restore = async () => {
    if (pending) return;
    setPending(true);
    await actions.update({ id: item.id, expectedUpdatedAt: item.updatedAt, archived: false });
    setPending(false);
  };
  return (
    <Button
      type="button"
      size={iconOnly ? "icon-xs" : "compact"}
      variant={iconOnly ? "ghost-muted" : "outline"}
      aria-label={gt`Restore`}
      title={gt`Restore`}
      disabled={pending}
      onClick={() => void restore()}
    >
      <ArchiveRestoreIcon aria-hidden />
      {iconOnly ? null : gt`Restore`}
    </Button>
  );
}

export function OpenItemSnoozeMenu({
  environmentId,
  open,
  onOpenChange,
  iconOnly = false,
  onSnooze,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly iconOnly?: boolean;
  readonly onSnooze: (snoozedUntil: string) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const snoozePresets =
    open && environmentId !== null
      ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
        resolveSnoozePresets(new Date(), timestampFormat, environmentId)
      : [];
  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      <MenuTrigger
        render={
          <Button
            size={iconOnly ? "icon-xs" : "compact"}
            variant={iconOnly ? "ghost-muted" : "outline"}
          />
        }
        aria-label={gt`Snooze`}
        title={gt`Snooze`}
      >
        <ClockIcon aria-hidden />
        {iconOnly ? null : gt`Snooze`}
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
              if (picked) onSnooze(picked.snoozedUntil);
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

const upsertScheduledTaskPermissionsAtom = environmentAtomList(
  "web-open-items-upsert-task-permissions",
  serverEnvironment.upsertScheduledTask.permissionAtom,
);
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
  readonly headerAlert?: string | null;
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
  headerAlert,
  now,
}: OpenItemsSourceHealthProps & { readonly now: Date }) {
  const gt = useGT();
  const navigate = useNavigate();
  const environments = useEnvironmentIdentities();
  const targetEnvironmentIds = environmentIds ?? (environmentId === null ? [] : [environmentId]);
  const targetKey = environmentIdsKey(targetEnvironmentIds);
  const isCurrent = useOpenItemsTargetGuard(targetKey);
  const queries = useAtomValue(scheduledTasksListAtom(targetKey));
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const upsertPermissions = useAtomValue(upsertScheduledTaskPermissionsAtom(targetKey));
  const runPermissions = useAtomValue(runScheduledTaskPermissionsAtom(targetKey));
  const retryPermissions = useAtomValue(retryOpenItemSourcePermissionsAtom(targetKey));
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "open items source refresh",
  });
  const retryCommand = useAtomCommand(serverEnvironment.retryOpenItemSource, {
    label: "open items source retry",
    reportFailure: false,
  });
  const registry = useContext(RegistryContext);
  const resolve = useMessages();
  const [scanning, setScanning] = useState(false);
  const [retryingKeys, setRetryingKeys] = useState<ReadonlySet<string>>(() => new Set());
  if (targetEnvironmentIds.length === 0) return null;

  const entries: Array<{ readonly environmentId: EnvironmentId; readonly task: ScheduledTask }> =
    [];
  const editableEnvironmentIds: EnvironmentId[] = [];
  let anyLoaded = false;
  for (let index = 0; index < targetEnvironmentIds.length; index += 1) {
    const envId = targetEnvironmentIds[index]!;
    const query = queries[index];
    const taskList = query === undefined ? null : AsyncResult.getOrElse(query, () => null);
    if (taskList !== null) {
      anyLoaded = true;
      if (upsertPermissions[index] === true) editableEnvironmentIds.push(envId);
    }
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
  const showEnvironmentLabel = targetEnvironmentIds.length > 1;
  const identities = environments.map((environment) => ({ ...environment, displayUrl: null }));
  const environmentLabel = (envId: EnvironmentId) => {
    const identity = identities.find((environment) => environment.environmentId === envId);
    return identity ? settingsScopeEnvironmentLabel(identity, identities) : envId;
  };
  const healthByKey = new Map<string, OpenItemSourceHealth>();
  if (sourceHealthByEnvironment !== undefined && sourceHealthByEnvironment.size > 0) {
    for (const [envId, list] of sourceHealthByEnvironment) {
      for (const entry of list) {
        healthByKey.set(`${envId}:${entry.scheduledTaskId}:${openItemSourceRefKey(entry)}`, entry);
      }
    }
  } else {
    for (const entry of sourceHealth) {
      healthByKey.set(`${entry.scheduledTaskId}:${openItemSourceRefKey(entry)}`, entry);
    }
  }
  const lookupHealth = (envId: EnvironmentId, scheduledTaskId: ScheduledTaskId, source: string) =>
    healthByKey.get(`${envId}:${scheduledTaskId}:${source}`) ??
    healthByKey.get(`${scheduledTaskId}:${source}`);

  const refresh = () => {
    if (!isCurrent()) return;
    for (const environmentId of targetEnvironmentIds) {
      registry.refresh(serverEnvironment.openItemsLive({ environmentId, input: {} }));
      registry.refresh(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }));
    }
  };
  const scan = async (environmentId: EnvironmentId, task: ScheduledTask) => {
    if (!isCurrent() || scanning) return;
    setScanning(true);
    const result = await run({ environmentId, input: { id: task.id } });
    setScanning(false);
    if (isCurrent() && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not start scan`,
          description: failureMessage(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  const retrySource = async (
    envId: EnvironmentId,
    scheduledTaskId: ScheduledTaskId,
    source: OpenItemsSourceKind | OpenItemsCustomSource,
  ) => {
    if (!isCurrent()) return;
    const key = `${envId}:${scheduledTaskId}:${sourceKey(source)}`;
    setRetryingKeys((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    const result = await retryCommand({
      environmentId: envId,
      input:
        typeof source === "string"
          ? { scheduledTaskId, source }
          : { scheduledTaskId, source: "custom", sourceId: source.id },
    });
    if (!isCurrent()) return;
    setRetryingKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not retry ${{ source: sourceTitle(source) }}`,
          description: failureMessage(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  const Heading = heading;
  const openSourceEditor = (envId: EnvironmentId, taskId?: ScheduledTaskId) => {
    if (!isCurrent() || !editableEnvironmentIds.includes(envId)) return;
    onNavigate?.();
    void navigate({
      to: "/settings/scheduled-tasks",
      search:
        taskId === undefined
          ? { environmentId: envId, setupOpenItems: true }
          : { environmentId: envId, taskId },
    });
  };
  const content = (
    <section
      aria-label={gt`Sources`}
      className={cn(
        "grid grid-cols-1 gap-2.5",
        headerAlert === undefined &&
          (layout === "popover"
            ? "border-t border-border/60 pt-3"
            : "border-t border-border/60 pt-5"),
      )}
    >
      <Heading className="flex items-center gap-2 font-medium text-muted-foreground text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <RadioIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span>{gt`Sources`}</span>
        {entries.length > 0 ? (
          <Button size="xs" variant="outline" className="ml-auto" onClick={refresh}>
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
          <p className="text-muted-foreground text-xs">{gt`No sources yet.`}</p>
          {editableEnvironmentIds.length === 0 ? null : showEnvironmentLabel ? (
            <Menu key={targetKey}>
              <MenuTrigger render={<Button size="xs" variant="outline" />}>
                <Settings2Icon aria-hidden />
                {gt`Set up sources`}
                <ChevronDownIcon aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end">
                {editableEnvironmentIds.map((envId) => (
                  <MenuItem key={envId} onClick={() => openSourceEditor(envId)}>
                    {environmentLabel(envId)}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          ) : (
            <Button
              size="xs"
              variant="outline"
              onClick={() => openSourceEditor(editableEnvironmentIds[0]!)}
            >
              <Settings2Icon aria-hidden />
              {gt`Set up sources`}
            </Button>
          )}
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-2">
          {entries.map(({ environmentId: envId, task }) => {
            const sources = [
              ...scheduledTaskOpenItemsSources(task),
              ...(task.openItemsCustomSources ?? []),
            ];
            const envLabel = showEnvironmentLabel ? environmentLabel(envId) : undefined;
            const canRetry = canRetryByEnv.get(envId) === true;
            const next = task.enabled ? task.nextRunAt : null;
            const nextRun = !next
              ? null
              : Date.parse(next) <= now.getTime()
                ? gt`Next run due`
                : gt`Next run ${{
                    time:
                      Date.parse(next) - now.getTime() >= 24 * 60 * 60 * 1_000
                        ? formatUpcomingTimestamp(
                            next,
                            timestampFormat,
                            now.getTime(),
                            undefined,
                            resolve,
                          )
                        : scheduledRelativeLabel(next, now.getTime(), resolve),
                  }}`;
            const runScheduleText = (
              <>
                {task.lastRunAt === null
                  ? gt`Never run`
                  : gt`Last run ${{ time: formatRelativeTimeLabel(task.lastRunAt, resolve, now.getTime()) }}`}
                {nextRun && ` · ${nextRun}`}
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
                  </div>
                  <span className="text-2xs text-muted-foreground tabular-nums">
                    {runScheduleText}
                  </span>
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
                <ul className="divide-y divide-border/45 overflow-hidden rounded-md border border-border/50 bg-background/40">
                  {sources.map((source) => {
                    const key = `${envId}:${task.id}:${sourceKey(source)}`;
                    return (
                      <OpenItemSourceRow
                        key={key}
                        source={source}
                        health={lookupHealth(envId, task.id, sourceKey(source))}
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
                <div className="flex flex-wrap items-center gap-2">
                  {canRunByEnv.get(envId) && task.enabled ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={
                        scanning || task.lastRunStatus === "running" || !!task.blockedByPolicy
                      }
                      onClick={() => void scan(envId, task)}
                    >
                      {gt`Run scan now`}
                    </Button>
                  ) : null}
                  {editableEnvironmentIds.includes(envId) ? (
                    <Button
                      size="xs"
                      variant="outline"
                      className="justify-self-start"
                      onClick={() => openSourceEditor(envId, task.id)}
                    >
                      <Settings2Icon aria-hidden />
                      {gt`Manage sources`}
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
  if (headerAlert === undefined) return content;

  const failed =
    entries.some(({ task }) => task.lastRunStatus === "failed") ||
    targetEnvironmentIds.some((id) => {
      const state = slackSocketByEnvironment?.get(id)?.state;
      return state === "error" || state === "auth_failed";
    });
  const alert = headerAlert ?? (failed ? gt`Failed` : null);
  const task = entries.length === 1 ? entries[0]?.task : null;
  const status =
    alert ??
    (entries.some(({ task }) => !task.enabled)
      ? gt`Paused`
      : entries.some(({ task }) => task.lastRunStatus === "running")
        ? gt`Running`
        : task?.lastRunAt
          ? gt`Last run ${{ time: formatRelativeTimeLabel(task.lastRunAt, resolve, now.getTime()) }}`
          : gt`Sources`);

  return (
    <Popover>
      <PopoverTrigger
        render={<Button size="compact" variant={alert ? "ghost-warning" : "ghost-muted"} />}
        aria-label={status === gt`Sources` ? status : `${gt`Sources`}: ${status}`}
        title={status}
      >
        {alert ? <TriangleAlertIcon aria-hidden /> : <RadioIcon aria-hidden />}
        <span className="hidden max-w-56 truncate @min-[36rem]/header:inline">{status}</span>
        <ChevronDownIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup align="end" width="lg" aria-label={gt`Sources`}>
        {content}
      </PopoverPopup>
    </Popover>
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

function sourceKey(source: OpenItemsSourceKind | OpenItemsCustomSource) {
  return typeof source === "string" ? source : customOpenItemKey(source.id);
}

function sourceTitle(source: OpenItemsSourceKind | OpenItemsCustomSource) {
  return typeof source === "string" ? OPEN_ITEM_SOURCE_NAMES[source] : source.label;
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
  readonly source: OpenItemsSourceKind | OpenItemsCustomSource;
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
  const messages = useMessages();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const summary = describeOpenItemSourceHealth(health, now);
  const sourceName = sourceTitle(source);

  let statusText: string;
  if (summary.state === "ok") {
    statusText = gt`last ok ${{ time: formatRelativeTimeLabel(summary.lastSuccessAt, messages, now.getTime()) }}`;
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
        "grid grid-cols-1 gap-1 px-2.5 py-1.5",
        summary.state === "error" && (isRateLimited ? "bg-warning/8" : "bg-destructive/8"),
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
          <OpenItemSourceIcon
            source={typeof source === "string" ? source : "custom"}
            className="size-3 shrink-0"
          />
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
                  <span className="min-w-0 flex-1 truncate text-right text-muted-foreground tabular-nums">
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
            <span className="min-w-0 flex-1 truncate text-right text-muted-foreground tabular-nums">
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
                  {gt`last ok ${{ time: formatRelativeTimeLabel(summary.lastSuccessAt, messages, now.getTime()) }}`}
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
          {gt`last ok ${{ time: formatRelativeTimeLabel(summary.lastSuccessAt, messages, now.getTime()) }}`}
        </p>
      ) : null}
      {!collapsibleErrorDetail &&
      summary.state === "error" &&
      summary.errorDetail !== null &&
      summary.lastSuccessAt !== null ? (
        <p className="pl-5.5 text-2xs text-muted-foreground tabular-nums">
          {gt`last ok ${{ time: formatRelativeTimeLabel(summary.lastSuccessAt, messages, now.getTime()) }}`}
        </p>
      ) : null}
    </li>
  );
}

function formatWhen(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

export function formatHistoryDay(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), { weekday: "short" }).format(new Date(iso));
}
