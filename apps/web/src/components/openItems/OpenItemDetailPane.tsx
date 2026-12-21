import {
  openItemEvidenceUrl,
  openItemWorkRef,
} from "@t3tools/client-runtime/state/open-item-evidence";
import {
  isOpenItemInProgress,
  openItemReminder,
  openItemDueAtFromLocalDate,
  openItemLinkHost,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import {
  openItemActionUrl,
  type EnvironmentId,
  type OpenItem,
  type OpenItemChecklistTemplate,
  type OpenItemId,
  type OpenItemSourceHealth,
} from "@t3tools/contracts";
import {
  ArrowLeftIcon,
  BellRingIcon,
  BellPlusIcon,
  LinkIcon,
  ListChecksIcon,
  BotIcon,
  CalendarX2Icon,
  CheckIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  EyeIcon,
  HourglassIcon,
  InboxIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlayIcon,
  RotateCcwIcon,
  FolderIcon,
  ServerIcon,
  Trash2Icon,
} from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { type Dispatch, type ReactNode, type SetStateAction, useRef, useState } from "react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { cn } from "~/lib/utils";

import { getFormattingLocale } from "../../i18n/runtime";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  type DoneItemEntry,
  openItemDisplayTitle,
  openItemDisplayExcerpt,
  OPEN_ITEM_SOURCE_NAMES,
  type OpenItemBand,
  type OpenItemPriority,
} from "./openItemsBoard.logic";
import {
  formatHistoryDay,
  type OpenItemActions,
  OpenItemDeferralBadge,
  OpenItemDueBadge,
  OpenItemRestoreButton,
  OpenItemSnoozeMenu,
  OpenItemSourceIcon,
  OpenItemThreadLink,
  type OpenItemTitleEdit,
  OpenItemTitleEditor,
  OpenItemWorkFindings,
  OpenItemWorkStatusLabel,
} from "./OpenItemsShared";
import { useRepeatLabels } from "./OpenItemCommitment";
import { LinkedAgentReply } from "./OpenItemAgentRequest";
import { OpenItemChecklistPanel } from "./OpenItemChecklistPanel";
import { OpenItemFollowUp } from "./OpenItemFollowUp";
import { OpenItemRelationships } from "./OpenItemRelationships";
import { OpenItemWorkAction } from "./OpenItemWorkAction";
import { useOpenItemSourceActions } from "./useOpenItemSourceActions";

export function OpenItemDetailPane({
  item,
  itemKey,
  inboxItems,
  monitoringHealth,
  checklistTemplates,
  environmentId,
  now,
  actions,
  edit,
  setEdit,
  priority,
  isManualPriority,
  onSetPriority,
  onReview,
  doneMeta,
  workStatus,
  snoozeMenuOpen,
  onSnoozeMenuOpenChange,
  onBack,
  onBeforeRemoveSelected,
  onAfterRemoveSelected,
}: {
  readonly item: OpenItem | null;
  readonly itemKey: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly now: Date;
  readonly actions: OpenItemActions;
  readonly edit: OpenItemTitleEdit | null;
  readonly setEdit: Dispatch<SetStateAction<OpenItemTitleEdit | null>>;
  readonly priority: OpenItemBand | null;
  readonly inboxItems?: readonly OpenItem[] | undefined;
  readonly monitoringHealth: readonly OpenItemSourceHealth[] | undefined;
  readonly checklistTemplates: readonly OpenItemChecklistTemplate[] | undefined;
  readonly isManualPriority: boolean;
  readonly onReview?: (() => void) | undefined;
  readonly onSetPriority: (priority: OpenItemPriority | null) => void;
  readonly doneMeta: DoneItemEntry | null;
  readonly workStatus?: OpenItemWorkStatus | null | undefined;
  readonly snoozeMenuOpen: boolean;
  readonly onSnoozeMenuOpenChange: (open: boolean) => void;
  readonly onBack?: (() => void) | undefined;
  readonly onBeforeRemoveSelected: (key: string) => number;
  readonly onAfterRemoveSelected: (key: string, ok: boolean, token: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const repeatLabels = useRepeatLabels();
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const hosts = useEnvironmentIdentities().map((entry) => ({ ...entry, displayUrl: null }));
  const allProjects = useProjects();
  const [pendingProjectItemIds, setPendingProjectItemIds] = useState<ReadonlySet<OpenItemId>>(
    () => new Set(),
  );
  const sourceActions = useOpenItemSourceActions(item, environmentId);
  const requestThread = useQuietThreadShell(
    workStatus && workStatus !== "finished" ? openItemWorkRef(item, environmentId) : null,
  );
  const moreRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const [panel, setPanel] = useState<"link" | "follow-up" | null>(null);
  const [editingSteps, setEditingSteps] = useState<readonly string[] | null>(null);

  if (item === null || itemKey === null) {
    return (
      <div className="flex min-h-48 items-center justify-center p-6 text-center text-muted-foreground text-sm">
        {gt`Select an item to inspect details and actions.`}
      </div>
    );
  }

  const sourceName =
    item.source?.kind === "custom"
      ? item.source.label
      : item.source
        ? OPEN_ITEM_SOURCE_NAMES[item.source.kind]
        : null;
  const externalUrl = openItemEvidenceUrl(item.source?.url);
  const linkHost = openItemLinkHost(item);
  const pdf = sourceActions.pdfReceipt;
  const reminder = openItemReminder(pdf ? null : item.source);
  const title = openItemDisplayTitle(item);
  const suggestedDueAt =
    reminder.deadline && !item.dueAt && !item.repeat
      ? openItemDueAtFromLocalDate(reminder.deadline)
      : null;
  const externalExcerpt = pdf
    ? gt`Gmail PDF received ${{ time: formatDateTimeTimestamp(pdf.received, "locale") }} (part ${{ part: pdf.part }}).`
    : openItemDisplayExcerpt(item, reminder.text, getFormattingLocale());
  const originalTitle = title !== item.title ? item.title : null;
  const originalExcerpt = pdf ? externalExcerpt : reminder.text;
  const inProgress = isOpenItemInProgress(item, now);
  const showFindings = workStatus === "finished" && inProgress;
  const showOriginalExcerpt =
    showFindings || doneMeta?.evidence || originalExcerpt !== externalExcerpt;
  const links = sourceActions.actions.flatMap((action) => {
    const url = openItemActionUrl(item, action);
    return url ? [{ label: action.label, url, id: `link:${action.id}` }] : [];
  });
  if (externalUrl && !links.some((link) => link.url === externalUrl)) {
    links.push({
      id: "source",
      label:
        item.source?.kind === "slack"
          ? gt`Open Slack thread`
          : gt`Open in ${{ source: sourceName ?? "" }}`,
      url: externalUrl,
    });
  }
  const isDone = item.status === "done";
  const snoozed = item.snoozedUntil !== null && Date.parse(item.snoozedUntil) > now.getTime();
  const isNeedsYouOpen =
    !isDone &&
    !snoozed &&
    !inProgress &&
    (item.direction === "needs_me" || item.direction === "maybe");
  const canWrite = actions.canWriteItem ? actions.canWriteItem(item.id) : actions.canWrite;
  const itemEdit = canWrite && edit?.itemKey === itemKey ? edit : null;
  const host =
    environmentId === null
      ? undefined
      : hosts.find((entry) => entry.environmentId === environmentId);
  const hostLabel =
    environmentId === null
      ? null
      : host
        ? settingsScopeEnvironmentLabel(host, hosts)
        : environmentId;
  const environmentProjects =
    environmentId === null
      ? []
      : allProjects.filter(
          (project) =>
            project.environmentId === environmentId &&
            project.archivedAt == null &&
            !project.isScratch,
        );
  const attachedProject =
    item.projectId != null && environmentId !== null
      ? (allProjects.find(
          (project) => project.environmentId === environmentId && project.id === item.projectId,
        ) ?? null)
      : null;

  const openLink = (url: string | null) => {
    if (url === null) return;
    void openInSystemBrowser(url).catch(() => {
      toastManager.add(stackedThreadToast({ type: "error", title: gt`Could not open link` }));
    });
  };

  const runRemovalMutation = (mutation: () => Promise<boolean>, clearEditDraft = false) => {
    const token = onBeforeRemoveSelected(itemKey);
    if (clearEditDraft) {
      setEdit((current) => (current?.itemKey === itemKey ? null : current));
    }
    void mutation().then((ok) => {
      onAfterRemoveSelected(itemKey, ok, token);
    });
  };

  const startEdit = () =>
    setEdit((current) =>
      current?.itemKey === itemKey ? current : { itemKey, saving: false, session: Symbol("edit") },
    );

  const moveTo = (direction: "needs_me" | "waiting_on_other") => {
    const update = () => actions.update({ id: item.id, direction, inProgress: false });
    if (item.direction === "maybe" && !inProgress && direction === "needs_me") {
      void update();
    } else {
      runRemovalMutation(update);
    }
  };
  const dismiss = () => runRemovalMutation(() => actions.remove(item.id), true);
  const source = (
    <>
      <OpenItemSourceIcon source={item.source?.kind ?? null} className="size-3.5 shrink-0" />
      <span className="truncate">{sourceName ?? gt`T3 agent`}</span>
      {item.source?.kind === "jira" && title !== item.title && !showFindings && (
        <span className="max-w-1/3 truncate">{item.source.conversationKey}</span>
      )}
      {linkHost !== null ? <span className="truncate">{linkHost}</span> : null}
    </>
  );

  const renderActions = (primaryWork: ReactNode, moreWork: ReactNode) => {
    const primaryLink = primaryWork ? null : links[0];
    const otherLinks = primaryLink ? links.slice(1) : links;
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 empty:hidden">
        {primaryWork}
        {primaryLink ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="compact"
                  className="max-w-full"
                  onClick={() => openLink(primaryLink.url)}
                >
                  <span className="truncate">{primaryLink.label}</span>
                  <ExternalLinkIcon aria-hidden />
                </Button>
              }
            />
            <TooltipPopup>{URL.parse(primaryLink.url)?.host}</TooltipPopup>
          </Tooltip>
        ) : null}
        {canWrite ? (
          isDone ? (
            <Button
              size="compact"
              variant="outline"
              onClick={() =>
                runRemovalMutation(() => actions.update({ id: item.id, status: "open" }))
              }
            >
              <RotateCcwIcon aria-hidden />
              {gt`Reopen`}
            </Button>
          ) : (
            <>
              <Button
                size="compact"
                variant="outline"
                onClick={() =>
                  runRemovalMutation(() => actions.update({ id: item.id, status: "done" }))
                }
              >
                <CheckIcon aria-hidden />
                {showFindings ? gt`Done in T3` : gt`Done`}
              </Button>
              {item.archivedAt ? (
                monitoringHealth ? (
                  <OpenItemRestoreButton key={`restore:${itemKey}`} item={item} actions={actions} />
                ) : null
              ) : snoozed ? (
                <Button
                  size="compact"
                  variant="outline"
                  onClick={() => void actions.update({ id: item.id, snoozedUntil: null })}
                >
                  <BellRingIcon aria-hidden />
                  {gt`Wake`}
                </Button>
              ) : (
                <OpenItemSnoozeMenu
                  environmentId={environmentId}
                  open={snoozeMenuOpen}
                  onOpenChange={onSnoozeMenuOpenChange}
                  onSnooze={(snoozedUntil) =>
                    runRemovalMutation(() => actions.update({ id: item.id, snoozedUntil }))
                  }
                />
              )}
            </>
          )
        ) : null}

        {canWrite || otherLinks.length > 0 || moreWork ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  ref={moreRef}
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={gt`More actions`}
                />
              }
            >
              <MoreHorizontalIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end" className="max-w-80" finalFocus={() => titleRef.current ?? true}>
              {otherLinks.map((link) => (
                <MenuItem key={link.id} onClick={() => openLink(link.url)}>
                  <ExternalLinkIcon aria-hidden />
                  <span className="truncate">{link.label}</span>
                </MenuItem>
              ))}
              {moreWork}
              {canWrite ? (
                <>
                  {moreWork || otherLinks.length > 0 ? <MenuSeparator /> : null}
                  {!isDone && !inProgress && monitoringHealth && environmentId ? (
                    <MenuItem onClick={() => setPanel("follow-up")}>
                      <BellPlusIcon aria-hidden />
                      {gt({
                        context: "verb, schedule a reminder or watch for a change",
                      })`Follow up`}
                    </MenuItem>
                  ) : null}
                  {!isDone &&
                  checklistTemplates &&
                  environmentId &&
                  !item.checklist &&
                  !editingSteps ? (
                    <>
                      {!snoozed
                        ? sourceActions.actions.map((action) =>
                            action.kind === "checklist" ? (
                              <MenuItem
                                key={action.id}
                                onClick={() => setEditingSteps(action.steps)}
                              >
                                <ListChecksIcon aria-hidden />
                                <span className="truncate">{action.label}</span>
                              </MenuItem>
                            ) : null,
                          )
                        : null}
                      <MenuItem onClick={() => setEditingSteps([])}>
                        <ListChecksIcon aria-hidden />
                        {gt`Add checklist`}
                      </MenuItem>
                    </>
                  ) : null}
                  {inboxItems && inboxItems.length > 1 ? (
                    <MenuItem onClick={() => setPanel("link")}>
                      <LinkIcon aria-hidden />
                      {gt`Link item`}
                    </MenuItem>
                  ) : null}
                  <MenuItem onClick={startEdit}>
                    <PencilIcon aria-hidden />
                    {gt`Edit`}
                  </MenuItem>
                  {item.dueAt !== null && !isDone && !item.repeat ? (
                    <MenuItem onClick={() => void actions.update({ id: item.id, dueAt: null })}>
                      <CalendarX2Icon aria-hidden />
                      {gt`Clear due date`}
                    </MenuItem>
                  ) : null}
                  {!isDone ? (
                    <>
                      <MenuSeparator />
                      <MenuItem variant="destructive" onClick={dismiss}>
                        <Trash2Icon aria-hidden />
                        {gt`Dismiss`}
                      </MenuItem>
                    </>
                  ) : null}
                </>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
    );
  };

  return (
    <aside
      aria-label={gt`Item details`}
      className="@container/detail grid min-w-0 grid-cols-1 content-start gap-3.5 px-5 py-4"
    >
      {onBack ? (
        <div className="@min-[42rem]/open-items:hidden">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            data-open-item-back=""
            onClick={onBack}
          >
            <ArrowLeftIcon aria-hidden />
            {gt({ context: "navigation, return to list" })`Back`}
          </Button>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground text-xs">
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">{source}</span>
        {isDone && item.closedAt !== null ? (
          <span className="shrink-0 tabular-nums">
            {gt`Done · ${{ day: formatHistoryDay(item.closedAt) }}`}
          </span>
        ) : inProgress && item.inProgressAt != null ? (
          <span className="shrink-0 tabular-nums">
            {gt`Started ${{ time: formatRelativeTimeLabel(item.inProgressAt, messages, now.getTime()) }}`}
          </span>
        ) : (
          <span className="shrink-0 tabular-nums">
            {formatRelativeTimeLabel(item.attentionAt ?? item.createdAt, messages, now.getTime())}
          </span>
        )}
        {hosts.length > 1 && hostLabel !== null ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="inline-flex min-w-0 max-w-44 shrink-0 items-center gap-1">
                  <ServerIcon aria-hidden className="size-3 shrink-0" />
                  <span className="truncate">{hostLabel}</span>
                </span>
              }
            />
            <TooltipPopup>{gt`Machine: ${{ machine: hostLabel }}`}</TooltipPopup>
          </Tooltip>
        ) : null}
        {pdf && !snoozed ? <Badge size="sm" variant="info">{gt`Pending import`}</Badge> : null}
        {snoozed ? <OpenItemDeferralBadge item={item} /> : null}
        {doneMeta?.closedBy === "agent" ? (
          <Badge size="sm" variant="info" className="shrink-0">
            <BotIcon aria-hidden />
            {gt`Closed by agent`}
          </Badge>
        ) : null}
        <div className="ms-auto flex min-w-0 items-center gap-1">
          {!isDone ? (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="outline" disabled={!canWrite} />}>
                {inProgress && workStatus ? (
                  <OpenItemWorkStatusLabel status={workStatus} />
                ) : inProgress ? (
                  <>
                    <PlayIcon aria-hidden />
                    {gt`In progress`}
                  </>
                ) : item.direction === "maybe" ? (
                  <>
                    <EyeIcon aria-hidden />
                    {gt`Needs review`}
                  </>
                ) : item.direction === "needs_me" ? (
                  <>
                    <InboxIcon aria-hidden />
                    {gt`Needs you`}
                  </>
                ) : (
                  <>
                    <HourglassIcon aria-hidden />
                    {gt`Waiting on others`}
                  </>
                )}
                {canWrite ? <ChevronDownIcon aria-hidden /> : null}
              </MenuTrigger>
              <MenuPopup align="end">
                {inProgress || item.direction !== "needs_me" ? (
                  <MenuItem onClick={() => moveTo("needs_me")}>
                    <InboxIcon aria-hidden />
                    {gt`Move to Needs you`}
                  </MenuItem>
                ) : null}
                {!inProgress ? (
                  <MenuItem
                    onClick={() =>
                      runRemovalMutation(() => actions.update({ id: item.id, inProgress: true }))
                    }
                  >
                    <PlayIcon aria-hidden />
                    {gt`In progress`}
                  </MenuItem>
                ) : null}
                {inProgress || item.direction === "needs_me" ? (
                  <MenuItem onClick={() => moveTo("waiting_on_other")}>
                    <HourglassIcon aria-hidden />
                    {gt`Move to Waiting on others`}
                  </MenuItem>
                ) : null}
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      </div>

      {itemEdit ? (
        <OpenItemTitleEditor
          item={item}
          inputRef={titleRef}
          edit={itemEdit}
          setEdit={setEdit}
          saveOnBlur={false}
          allowCommitment={inboxItems !== undefined}
          onSave={actions.update}
        />
      ) : (
        <h2
          className={cn(
            "min-w-0 whitespace-pre-wrap break-words leading-snug",
            title.length > 160 ? "font-medium text-base" : "font-semibold text-lg",
            isDone ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {title}
        </h2>
      )}

      {doneMeta?.evidence ? (
        <div className="rounded-lg border-l-2 border-info/60 bg-muted/35 px-3 py-2 text-muted-foreground text-xs leading-relaxed">
          <p className="whitespace-pre-wrap break-words">
            {gt`Evidence: "${{ quote: doneMeta.evidence }}"`}
          </p>
        </div>
      ) : null}

      {showFindings ? (
        <OpenItemWorkFindings item={item} environmentId={environmentId} onOpenLink={openLink} />
      ) : (
        externalExcerpt !== null &&
        !doneMeta?.evidence && (
          <p className="wrap-anywhere whitespace-pre-wrap text-foreground/85 text-sm leading-relaxed">
            {externalExcerpt}
          </p>
        )
      )}
      {(originalTitle || (showOriginalExcerpt && originalExcerpt)) && (
        <details className="text-muted-foreground text-sm">
          <summary className="cursor-pointer">{gt`Original details`}</summary>
          {originalTitle && (
            <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{originalTitle}</p>
          )}
          {showOriginalExcerpt && originalExcerpt && (
            <p className="mt-1 whitespace-pre-wrap wrap-anywhere leading-relaxed">
              {originalExcerpt}
            </p>
          )}
        </details>
      )}

      {item.dueAt !== null && !isDone ? (
        <div>
          <OpenItemDueBadge item={item} now={now} />
        </div>
      ) : null}
      {reminder.deadline ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {gt`Source deadline ${{ date: reminder.deadline }}`}
          {suggestedDueAt && canWrite && !isDone && !item.archivedAt && !itemEdit ? (
            <Button
              size="compact"
              variant="outline"
              onClick={() =>
                void actions.update({
                  id: item.id,
                  dueAt: suggestedDueAt,
                  expectedUpdatedAt: item.updatedAt,
                })
              }
            >
              {gt`Use as due date`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!isDone && item.attentionAt ? (
        <div className="grid gap-1 border-s-2 border-primary/40 ps-3 text-sm leading-relaxed">
          <span className="font-medium text-muted-foreground text-xs">
            {item.attentionEvidence ? gt`New activity` : gt`Check-back due`}
          </span>
          {item.attentionEvidence ? (
            <p className="wrap-anywhere whitespace-pre-wrap">{item.attentionEvidence}</p>
          ) : null}
        </div>
      ) : null}

      {!itemEdit && (item.repeat || item.counterparty) ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {item.counterparty ? (
            <span className="wrap-anywhere">
              {item.direction === "waiting_on_other"
                ? gt`Waiting on ${{ person: item.counterparty }}`
                : gt`For ${{ person: item.counterparty }}`}
            </span>
          ) : null}
          {item.repeat ? (
            <Badge variant="outline" size="sm">
              {repeatLabels[item.repeat.frequency]}
            </Badge>
          ) : null}
        </div>
      ) : null}
      {item.threadId !== null && environmentId !== null ? (
        <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
          <span>{gt`Thread:`}</span>
          <OpenItemThreadLink
            environmentId={environmentId}
            threadId={item.threadId}
            className="font-medium text-foreground"
          />
        </div>
      ) : null}

      {requestThread && <LinkedAgentReply thread={requestThread} />}
      {environmentId !== null && !isDone ? (
        <OpenItemWorkAction
          item={item}
          environmentId={environmentId}
          snoozed={snoozed}
          sourceActions={sourceActions}
          hasLink={links.length > 0}
        >
          {renderActions}
        </OpenItemWorkAction>
      ) : (
        renderActions(null, null)
      )}
      {showFindings && canWrite && (
        <p className="text-muted-foreground text-xs">{gt`Done only closes this item in T3.`}</p>
      )}
      {onReview ? (
        <div className="text-xs">
          <InlineButton tone="muted" onClick={onReview}>{gt`Mark reviewed`}</InlineButton>
        </div>
      ) : null}

      {(!isDone && canWrite && (environmentProjects.length > 0 || item.projectId != null)) ||
      attachedProject !== null ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="min-w-14 text-muted-foreground">{gt`Project`}</span>
          {!isDone && canWrite && (environmentProjects.length > 0 || item.projectId != null) ? (
            <div className="w-48 max-w-full">
              <Select
                value={item.projectId ?? ""}
                disabled={pendingProjectItemIds.has(item.id)}
                onValueChange={(value) => {
                  if (pendingProjectItemIds.has(item.id) || value === (item.projectId ?? ""))
                    return;
                  const nextProjectId =
                    environmentProjects.find((entry) => entry.id === value)?.id ?? null;
                  if (nextProjectId === (item.projectId ?? null)) return;
                  const itemId = item.id;
                  setPendingProjectItemIds((current) => {
                    const next = new Set(current);
                    next.add(itemId);
                    return next;
                  });
                  void actions.update({ id: itemId, projectId: nextProjectId }).finally(() => {
                    setPendingProjectItemIds((current) => {
                      if (!current.has(itemId)) return current;
                      const next = new Set(current);
                      next.delete(itemId);
                      return next;
                    });
                  });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Project`} className="w-full">
                  <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  <SelectValue>
                    {attachedProject?.title ??
                      (item.projectId != null ? gt`Unavailable project` : gt`No project`)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="start">
                  <SelectItem value="">{gt`No project`}</SelectItem>
                  {attachedProject !== null &&
                  !environmentProjects.some((entry) => entry.id === attachedProject.id) ? (
                    <SelectItem value={attachedProject.id}>{attachedProject.title}</SelectItem>
                  ) : null}
                  {environmentProjects.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id}>
                      {entry.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : attachedProject !== null ? (
            <Badge size="sm" variant="outline">
              <FolderIcon aria-hidden />
              {attachedProject.title}
            </Badge>
          ) : null}
        </div>
      ) : null}

      {isNeedsYouOpen && priority !== null ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="min-w-14 text-muted-foreground">{gt`Priority`}</span>
          <ToggleGroup
            aria-label={gt`Priority`}
            variant="segmented"
            value={[priority]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "now" || value === "today" || value === "low") {
                onSetPriority(value);
              }
            }}
          >
            <Toggle value="now">{gt({ context: "priority band, urgent" })`Now`}</Toggle>
            <Toggle value="today">{gt({ context: "priority band, normal" })`Today`}</Toggle>
            <Toggle value="low">{gt({ context: "priority band, low" })`Can wait`}</Toggle>
          </ToggleGroup>
          {isManualPriority ? (
            <InlineButton tone="muted" onClick={() => onSetPriority(null)}>
              {gt({ context: "reset priority to automatic" })`Auto`}
            </InlineButton>
          ) : null}
        </div>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center gap-1.5 empty:hidden">
        {!isDone && !inProgress && monitoringHealth && environmentId ? (
          <OpenItemFollowUp
            item={item}
            anchor={moreRef}
            open={panel === "follow-up"}
            setOpen={(open) => setPanel(open ? "follow-up" : null)}
            environmentId={environmentId}
            health={monitoringHealth}
            now={now}
            canWrite={canWrite}
            onSave={async (input) => {
              const token = input.archived && !snoozed ? onBeforeRemoveSelected(itemKey) : null;
              const ok = await actions.update(input);
              if (token !== null) onAfterRemoveSelected(itemKey, ok, token);
              return ok;
            }}
          />
        ) : null}
        {checklistTemplates && environmentId ? (
          <OpenItemChecklistPanel
            item={item}
            editing={editingSteps}
            setEditing={setEditingSteps}
            templates={checklistTemplates}
            canEdit={canWrite && !isDone}
            onSave={actions.update}
          />
        ) : null}
        {inboxItems ? (
          <OpenItemRelationships
            item={item}
            items={inboxItems}
            anchor={moreRef}
            open={panel === "link"}
            setOpen={(open) => setPanel(open ? "link" : null)}
            actions={actions}
            canWrite={canWrite}
          />
        ) : null}
      </div>
    </aside>
  );
}
