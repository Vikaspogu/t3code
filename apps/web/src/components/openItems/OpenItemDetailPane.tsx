import {
  isOpenItemInProgress,
  openItemLinkHost,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItem } from "@t3tools/contracts";
import {
  ArrowLeftIcon,
  BellRingIcon,
  BotIcon,
  CalendarX2Icon,
  CheckIcon,
  ClockIcon,
  ExternalLinkIcon,
  EyeIcon,
  HourglassIcon,
  InboxIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlayIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { useGT } from "gt-react";
import type { Dispatch, SetStateAction } from "react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { cn } from "~/lib/utils";

import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  type DoneItemEntry,
  OPEN_ITEM_SOURCE_NAMES,
  type OpenItemPriority,
} from "./openItemsBoard.logic";
import {
  formatHistoryDay,
  formatWhen,
  type OpenItemActions,
  OpenItemDueBadge,
  OpenItemSnoozeMenu,
  OpenItemSourceBadge,
  OpenItemThreadLink,
  type OpenItemTitleEdit,
  OpenItemTitleEditor,
  OpenItemWorkStatusBadge,
} from "./OpenItemsShared";
import { OpenItemWorkAction } from "./OpenItemWorkAction";

export function OpenItemDetailPane({
  item,
  itemKey,
  environmentId,
  now,
  actions,
  edit,
  setEdit,
  priority,
  isManualPriority,
  onSetPriority,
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
  readonly priority: OpenItemPriority | null;
  readonly isManualPriority: boolean;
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
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);

  if (item === null || itemKey === null) {
    return (
      <div className="flex min-h-48 items-center justify-center rounded-xl border border-border/60 border-dashed bg-card/20 p-6 text-center text-muted-foreground text-sm">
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
  const externalUrl = item.source?.url ?? null;
  const linkHost = openItemLinkHost(item);
  const externalExcerpt = item.source?.excerpt ?? null;
  const isDone = item.status === "done";
  const snoozed = item.snoozedUntil !== null && Date.parse(item.snoozedUntil) > now.getTime();
  const inProgress = isOpenItemInProgress(item, now);
  const isNeedsYouOpen =
    !isDone &&
    !snoozed &&
    !inProgress &&
    (item.direction === "needs_me" || item.direction === "maybe");
  const canWrite = actions.canWriteItem ? actions.canWriteItem(item.id) : actions.canWrite;
  const itemEdit = edit?.id === item.id ? edit : null;

  const openExternal = () => {
    if (externalUrl === null) return;
    void openInSystemBrowser(externalUrl).catch(() => {
      toastManager.add(stackedThreadToast({ type: "error", title: gt`Could not open link` }));
    });
  };

  const runRemovalMutation = (mutation: () => Promise<boolean>, clearEditDraft = false) => {
    const token = onBeforeRemoveSelected(itemKey);
    if (clearEditDraft) {
      setEdit((current) => (current?.id === item.id ? null : current));
    }
    void mutation().then((ok) => {
      onAfterRemoveSelected(itemKey, ok, token);
    });
  };

  const startEdit = () =>
    setEdit((current) =>
      current?.id === item.id
        ? current
        : { id: item.id, title: item.title, saving: false, session: Symbol("edit") },
    );

  return (
    <aside
      aria-label={gt`Item details`}
      className="grid min-w-0 content-start gap-3.5 rounded-xl border border-border/70 bg-card/40 p-4"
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

      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
        <OpenItemSourceBadge source={item.source?.kind ?? null} label={sourceName} />
        {linkHost !== null ? <span className="shrink-0">{linkHost}</span> : null}
        {isDone && item.closedAt !== null ? (
          <span className="shrink-0 tabular-nums">
            {gt`Done · ${{ day: formatHistoryDay(item.closedAt) }}`}
          </span>
        ) : inProgress && item.inProgressAt != null ? (
          <span className="shrink-0 tabular-nums">
            {gt`Started ${{ time: formatRelativeTimeLabel(item.inProgressAt, now.getTime()) }}`}
          </span>
        ) : (
          <span className="shrink-0 tabular-nums">
            {formatRelativeTimeLabel(item.createdAt, now.getTime())}
          </span>
        )}
        {inProgress ? (
          workStatus != null ? (
            <OpenItemWorkStatusBadge status={workStatus} />
          ) : (
            <Badge size="sm" variant="info" className="shrink-0">
              <PlayIcon aria-hidden />
              {gt`In progress`}
            </Badge>
          )
        ) : null}
        {item.direction === "maybe" && !isDone ? (
          <Badge size="sm" variant="warning" className="shrink-0">
            <EyeIcon aria-hidden />
            {gt`Needs review`}
          </Badge>
        ) : null}
        {item.dueAt !== null && !isDone ? <OpenItemDueBadge item={item} now={now} /> : null}
        {snoozed && item.snoozedUntil !== null ? (
          <Badge size="sm" variant="outline" className="shrink-0">
            <ClockIcon aria-hidden />
            {gt`Until ${{ time: formatWhen(item.snoozedUntil) }}`}
          </Badge>
        ) : null}
        {doneMeta?.closedBy === "agent" ? (
          <Badge size="sm" variant="info" className="shrink-0">
            <BotIcon aria-hidden />
            {gt`Closed by agent`}
          </Badge>
        ) : null}
      </div>

      {itemEdit ? (
        <OpenItemTitleEditor
          item={item}
          edit={itemEdit}
          setEdit={setEdit}
          saveOnBlur={false}
          onSave={(title) => actions.update({ id: item.id, title })}
        />
      ) : (
        <h2
          className={cn(
            "min-w-0 break-words font-semibold text-base leading-snug",
            isDone ? "text-muted-foreground line-through" : "text-foreground",
          )}
        >
          {item.title}
        </h2>
      )}

      {externalExcerpt !== null ? (
        <div className="rounded-lg border border-border/60 bg-background/60 px-3 py-2.5 text-muted-foreground text-xs leading-relaxed">
          <p className="break-words">{externalExcerpt}</p>
        </div>
      ) : null}

      {doneMeta?.evidence ? (
        <div className="rounded-lg border-l-2 border-info/60 bg-muted/35 px-3 py-2 text-muted-foreground text-xs leading-relaxed">
          <p className="whitespace-pre-wrap break-words">
            {gt`Evidence: "${{ quote: doneMeta.evidence }}"`}
          </p>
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

      {isNeedsYouOpen && priority !== null ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-border/50 pt-3 text-xs">
          <span className="text-muted-foreground">{gt`Priority`}</span>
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

      {canWrite || externalUrl !== null || (environmentId !== null && !isDone) ? (
        <div className="grid min-w-0 grid-cols-1 gap-2.5 border-t border-border/50 pt-3 empty:hidden">
          {canWrite || (environmentId !== null && !isDone) ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2 empty:hidden">
              {environmentId !== null && !isDone ? (
                <OpenItemWorkAction key={itemKey} item={item} environmentId={environmentId} />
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
                      variant="success-outline"
                      onClick={() =>
                        runRemovalMutation(() => actions.update({ id: item.id, status: "done" }))
                      }
                    >
                      <CheckIcon aria-hidden />
                      {gt`Done`}
                    </Button>
                    {snoozed ? (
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
                        itemId={item.id}
                        environmentId={environmentId}
                        actions={actions}
                        variant="warning-outline"
                        open={snoozeMenuOpen}
                        onOpenChange={onSnoozeMenuOpenChange}
                        onSnoozeRequested={() => onBeforeRemoveSelected(itemKey)}
                        onSnoozeSettled={(ok, token) => {
                          if (token !== undefined) {
                            onAfterRemoveSelected(itemKey, ok, token);
                          }
                        }}
                      />
                    )}
                    {!inProgress ? (
                      <Button
                        size="compact"
                        variant="outline"
                        onClick={() =>
                          runRemovalMutation(() =>
                            actions.update({ id: item.id, inProgress: true }),
                          )
                        }
                      >
                        <PlayIcon aria-hidden />
                        {gt`In progress`}
                      </Button>
                    ) : null}
                  </>
                )
              ) : null}
            </div>
          ) : null}

          {canWrite || externalUrl !== null ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-t border-border/40 pt-2.5 empty:hidden">
              {canWrite && !isDone ? (
                inProgress ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        runRemovalMutation(() =>
                          actions.update({ id: item.id, direction: "needs_me", inProgress: false }),
                        )
                      }
                    >
                      <InboxIcon aria-hidden />
                      {gt`Move to Needs you`}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        runRemovalMutation(() =>
                          actions.update({
                            id: item.id,
                            direction: "waiting_on_other",
                            inProgress: false,
                          }),
                        )
                      }
                    >
                      <HourglassIcon aria-hidden />
                      {gt`Move to Waiting on others`}
                    </Button>
                  </>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      const nextDirection =
                        item.direction === "needs_me" ? "waiting_on_other" : "needs_me";
                      const leavesCurrentTab = item.direction !== "maybe";
                      if (leavesCurrentTab) {
                        runRemovalMutation(() =>
                          actions.update({
                            id: item.id,
                            direction: nextDirection,
                            inProgress: false,
                          }),
                        );
                      } else {
                        void actions.update({
                          id: item.id,
                          direction: nextDirection,
                          inProgress: false,
                        });
                      }
                    }}
                  >
                    {item.direction === "needs_me" ? (
                      <HourglassIcon aria-hidden />
                    ) : (
                      <InboxIcon aria-hidden />
                    )}
                    {item.direction === "needs_me"
                      ? gt`Move to Waiting on others`
                      : gt`Move to Needs you`}
                  </Button>
                )
              ) : null}

              {externalUrl !== null ? (
                <Button size="xs" variant="outline" onClick={openExternal}>
                  <ExternalLinkIcon aria-hidden />
                  {gt`Open in ${{ source: sourceName ?? "" }}`}
                </Button>
              ) : null}

              {canWrite ? (
                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                  {!isDone ? (
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      onClick={() => runRemovalMutation(() => actions.remove(item.id), true)}
                    >
                      <Trash2Icon aria-hidden />
                      {gt`Dismiss`}
                    </Button>
                  ) : null}
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button size="icon-xs" variant="outline" aria-label={gt`More actions`} />
                      }
                    >
                      <MoreHorizontalIcon aria-hidden />
                    </MenuTrigger>
                    <MenuPopup align="end">
                      <MenuItem onClick={startEdit}>
                        <PencilIcon aria-hidden />
                        {gt`Edit`}
                      </MenuItem>
                      {item.dueAt !== null && !isDone ? (
                        <MenuItem onClick={() => void actions.update({ id: item.id, dueAt: null })}>
                          <CalendarX2Icon aria-hidden />
                          {gt`Clear due date`}
                        </MenuItem>
                      ) : null}
                      {!isDone ? (
                        <MenuItem
                          variant="destructive"
                          onClick={() => runRemovalMutation(() => actions.remove(item.id), true)}
                        >
                          <Trash2Icon aria-hidden />
                          {gt`Dismiss`}
                        </MenuItem>
                      ) : null}
                    </MenuPopup>
                  </Menu>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}
