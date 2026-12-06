import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agentsWaiting,
  groupOpenItems,
  openItemDueAtFromLocalDate,
  openItemDueState,
  openItemLinkHost,
  openItemsWeek,
} from "@t3tools/client-runtime/state/open-items";
import {
  type EnvironmentId,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  type OpenItem,
  type OpenItemTransition,
  type OpenItemDirection,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { MoreHorizontalIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { type Dispatch, type FormEvent, type SetStateAction, useRef, useState } from "react";

import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { workspaceAreaProps } from "~/lib/workspaceFocus";

import { getFormattingLocale } from "../../i18n/runtime";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShell, useVisibleThreadShells } from "../../state/entities";
import { useOpenItemActions, useOpenItems, useOpenItemsClock } from "../../state/openItems";
import { buildThreadRouteParams } from "../../threadRoutes";
import { pickSnoozePreset, resolveSnoozePresets } from "../Sidebar.snooze";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import {
  filterOpenItemsBySource,
  groupOpenItemsBoard,
  OPEN_ITEM_SOURCE_NAMES,
  openItemOrigins,
  type OpenItemsSourceFilter,
  openItemsWeekHistory,
} from "./openItemsBoard.logic";

type OpenItemActions = ReturnType<typeof useOpenItemActions>;

export function OpenItemsPage({ draftThreadId }: { readonly draftThreadId: ThreadId | null }) {
  const gt = useGT();
  const { environmentId, enabled, items, transitions, error, isPending } = useOpenItems();
  const threads = useVisibleThreadShells(enabled).filter(
    (thread) => thread.environmentId === environmentId,
  );
  const now = useOpenItemsClock(items, threads);
  const actions = useOpenItemActions(environmentId);
  const [pickedSourceFilter, setSourceFilter] = useState<OpenItemsSourceFilter>("all");
  const origins = openItemOrigins(items);
  // A source whose last item was closed or dismissed falls back to All, so the filter never strands the list.
  const sourceFilter =
    pickedSourceFilter !== "all" && origins.length > 1 && origins.includes(pickedSourceFilter)
      ? pickedSourceFilter
      : "all";
  const visibleItems = filterOpenItemsBySource(items, sourceFilter);
  const groups = groupOpenItems(visibleItems, now);
  const waitingThreads =
    sourceFilter === "all" || sourceFilter === "t3" ? agentsWaiting(threads, now) : [];
  // Kept here so a title edit survives its row moving to another section, such as a snooze ending.
  const [edit, setEdit] = useState<OpenItemTitleEdit | null>(null);
  const sections = [
    {
      key: "needs-me",
      title: gt("Needs you"),
      items: groupOpenItemsBoard(visibleItems, now).needsYou,
    },
    { key: "waiting", title: gt("Waiting on others"), items: groups.waitingOnOther },
    { key: "snoozed", title: gt("Snoozed"), items: groups.snoozed },
    { key: "done-today", title: gt("Done today"), items: groups.doneToday },
  ];

  return (
    <SidebarInset
      {...workspaceAreaProps("open-items", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt("Open items breadcrumb")}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, personal list of things to follow up on">Open items</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="readable" className="min-h-full gap-6">
            {!enabled ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{gt("Open items is off")}</EmptyTitle>
                  <EmptyDescription>
                    {gt("Turn on Open items in Settings to track what needs you.")}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                {environmentId !== null && actions.canWrite ? (
                  <OpenItemAddForm
                    key={`thread:${draftThreadId ?? ""}`}
                    environmentId={environmentId}
                    draftThreadId={draftThreadId}
                    actions={actions}
                  />
                ) : null}
                {origins.length > 1 ? (
                  <ToggleGroup
                    aria-label={gt("Filter by source")}
                    variant="segmented"
                    value={[sourceFilter]}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value === "all" || origins.some((origin) => origin === value)) {
                        setSourceFilter(value as OpenItemsSourceFilter);
                      }
                    }}
                  >
                    <Toggle value="all">{gt("All")}</Toggle>
                    {origins.map((origin) => (
                      <Toggle key={origin} value={origin}>
                        {origin === "t3" ? gt("T3 agent") : OPEN_ITEM_SOURCE_NAMES[origin]}
                      </Toggle>
                    ))}
                  </ToggleGroup>
                ) : null}
                {error ? (
                  <p className="text-destructive-foreground text-sm" role="alert">
                    {error}
                  </p>
                ) : null}
                {waitingThreads.length > 0 ? (
                  <section aria-label={gt("Agents waiting")} className="grid gap-1">
                    <h2 className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
                      {gt("Agents waiting")}
                      <span className="tabular-nums">{waitingThreads.length}</span>
                    </h2>
                    <ul className="grid gap-px">
                      {waitingThreads.map(({ thread, reason }) => (
                        <li
                          key={`${thread.environmentId}:${thread.id}`}
                          className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent/50"
                        >
                          <OpenItemThreadLink
                            environmentId={thread.environmentId}
                            threadId={thread.id}
                          />
                          <Badge variant="warning" size="sm" className="shrink-0">
                            {reason === "approval" ? gt("Needs approval") : gt("Needs an answer")}
                          </Badge>
                          <span className="ml-auto shrink-0 text-muted-foreground text-xs">
                            {formatWhen(thread.updatedAt)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
                {!isPending &&
                waitingThreads.length === 0 &&
                sections.every((section) => section.items.length === 0) &&
                !error ? (
                  <p className="text-muted-foreground text-sm">
                    {gt("Nothing open. Add what you need to follow up on.")}
                  </p>
                ) : null}
                {sections.map((section) =>
                  section.items.length === 0 ? null : (
                    <section key={section.key} aria-label={section.title} className="grid gap-1">
                      <h2 className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
                        {section.title}
                        <span className="tabular-nums">{section.items.length}</span>
                      </h2>
                      <ul className="grid gap-px">
                        {section.items.map((item) => (
                          <OpenItemRow
                            key={item.id}
                            item={item}
                            now={now}
                            environmentId={environmentId}
                            actions={actions}
                            edit={edit?.id === item.id ? edit : null}
                            setEdit={setEdit}
                          />
                        ))}
                      </ul>
                    </section>
                  ),
                )}
                <OpenItemsWeekSummary items={items} now={now} />
                <OpenItemsHistory
                  transitions={transitions}
                  items={items}
                  actions={actions}
                  now={now}
                />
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
}: {
  readonly items: ReadonlyArray<OpenItem>;
  readonly now: Date;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const week = openItemsWeek(items, now);
  const tiles = [
    { key: "closed", label: gt("Closed"), items: week.closed },
    { key: "needs-me", label: gt("Still need you"), items: week.needsMe },
    { key: "waiting", label: gt("Waiting on others"), items: week.waitingOnOther },
  ];
  if (tiles.every((tile) => tile.items.length === 0)) return null;
  const markdown = [
    `## ${gt("Last 7 days")}`,
    ...[
      ...tiles,
      { key: "longest", label: gt("Open the longest"), items: week.openLongest },
    ].flatMap((tile) =>
      tile.items.length === 0
        ? []
        : [
            "",
            `### ${tile.label} (${tile.items.length})`,
            ...tile.items.map((item) => `- ${item.title}`),
          ],
    ),
  ].join("\n");
  return (
    <section aria-label={gt("Last 7 days")} className="grid gap-2">
      <h2 className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
        {gt("Last 7 days")}
        <Button
          size="xs"
          variant="ghost"
          className="ml-auto"
          onClick={() => copyToClipboard(markdown, undefined)}
        >
          {isCopied ? gt("Copied") : gt("Copy as Markdown")}
        </Button>
      </h2>
      <dl className="grid grid-cols-3 gap-2">
        {tiles.map((tile) => (
          <div key={tile.key} className="rounded-md border px-3 py-2">
            <dt className="text-muted-foreground text-xs">{tile.label}</dt>
            <dd className="font-medium text-lg tabular-nums">{tile.items.length}</dd>
          </div>
        ))}
      </dl>
      {week.openLongest.length > 0 ? (
        <p className="truncate text-muted-foreground text-xs">
          {gt("Open the longest")}: {week.openLongest.map((item) => item.title).join(", ")}
        </p>
      ) : null}
    </section>
  );
}

function OpenItemsHistory({
  transitions,
  items,
  actions,
  now,
}: {
  readonly transitions: ReadonlyArray<OpenItemTransition>;
  readonly items: ReadonlyArray<OpenItem>;
  readonly actions: OpenItemActions;
  readonly now: Date;
}) {
  const gt = useGT();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const history = openItemsWeekHistory(transitions, now);
  // Done today already offers Reopen; older closes are only reachable here.
  const reopenable = new Set(
    items.filter((item) => item.status === "done").map((item) => item.id as string),
  );
  if (history.length === 0) return null;
  const kindLabels = {
    closed: gt("Done"),
    reopened: gt("Reopened"),
    dismissed: gt("Dismissed"),
  } satisfies Record<OpenItemTransition["kind"], string>;
  const toggleExpanded = (id: string) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };
  return (
    <section aria-label={gt("This week")} className="grid gap-2">
      <h2 className="font-medium text-muted-foreground text-xs">{gt("This week")}</h2>
      <ul className="grid gap-1.5">
        {history.map((transition) => {
          const closedByAgent = transition.kind === "closed" && transition.closedBy === "agent";
          const evidence = transition.evidence?.trim() ?? "";
          const hasEvidence = evidence.length > 0;
          const expanded = expandedIds.has(transition.id);
          return (
            <li key={transition.id} className="grid gap-1 text-sm">
              <div className="flex min-w-0 items-center gap-2">
                <Badge
                  size="sm"
                  variant={closedByAgent ? "secondary" : "outline"}
                  className="shrink-0"
                >
                  {closedByAgent ? gt("Closed by agent") : kindLabels[transition.kind]}
                </Badge>
                <span className="min-w-0 flex-1 truncate">{transition.title}</span>
                <span className="shrink-0 text-muted-foreground text-xs">
                  {formatRelativeTimeLabel(transition.createdAt, now.getTime())}
                </span>
                {actions.canWrite &&
                transition.kind === "closed" &&
                reopenable.delete(transition.itemId) ? (
                  <Button
                    size="compact"
                    variant="outline"
                    onClick={() => void actions.update({ id: transition.itemId, status: "open" })}
                  >
                    {gt("Reopen")}
                  </Button>
                ) : null}
              </div>
              {hasEvidence ? (
                <div className="flex min-w-0 items-start gap-2 pl-2 text-muted-foreground text-xs">
                  <span
                    className={
                      expanded
                        ? "min-w-0 flex-1 whitespace-pre-wrap break-words"
                        : "min-w-0 flex-1 truncate"
                    }
                  >
                    {gt("Evidence: {quote}", { quote: evidence })}
                  </span>
                  <InlineButton
                    tone="muted"
                    aria-expanded={expanded}
                    onClick={() => toggleExpanded(transition.id)}
                  >
                    {expanded ? gt("Collapse") : gt("Expand")}
                  </InlineButton>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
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
    <form ref={form} className="grid gap-2" onSubmit={submit}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-48 flex-1">
          <Input
            autoFocus
            aria-label={gt("New open item")}
            placeholder={gt("Add an open item")}
            value={title}
            maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
            readOnly={pending}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </div>
        <div className="w-40">
          <Input
            type="date"
            aria-label={gt("Due date")}
            value={dueDate}
            readOnly={pending}
            aria-invalid={dueDateInvalid}
            onChange={(event) => setDueDate(event.currentTarget.value)}
          />
        </div>
        <Button type="submit" disabled={pending || dueDateInvalid || title.trim().length === 0}>
          {gt("Add")}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
        <ToggleGroup
          aria-label={gt("Who owes the next step")}
          variant="segmented"
          value={[direction]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "needs_me" || value === "waiting_on_other") setDirection(value);
          }}
        >
          <Toggle value="needs_me">{gt("Needs you")}</Toggle>
          <Toggle value="waiting_on_other">{gt("Waiting on others")}</Toggle>
        </ToggleGroup>
        {threadId !== null ? (
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate">
              {gt("Linked to {title}", { title: draftThread?.title ?? gt("thread") })}
            </span>
            <Button
              type="button"
              size="compact"
              variant="ghost"
              disabled={pending}
              onClick={() => setThreadId(null)}
            >
              {gt("Unlink")}
            </Button>
          </span>
        ) : null}
      </div>
    </form>
  );
}

export function OpenItemRow({
  item,
  now,
  environmentId,
  actions,
  edit,
  setEdit,
}: {
  readonly item: OpenItem;
  readonly now: Date;
  readonly environmentId: EnvironmentId | null;
  readonly actions: OpenItemActions;
  readonly edit: OpenItemTitleEdit | null;
  readonly setEdit: Dispatch<SetStateAction<OpenItemTitleEdit | null>>;
}) {
  const gt = useGT();
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const sourceName = item.source ? OPEN_ITEM_SOURCE_NAMES[item.source.kind] : null;
  const externalUrl = item.source?.url ?? null;
  const linkHost = openItemLinkHost(item);
  const externalExcerpt = item.source?.excerpt ?? null;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const isDone = item.status === "done";
  const snoozed = item.snoozedUntil !== null && Date.parse(item.snoozedUntil) > now.getTime();
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const snoozePresets =
    snoozeOpen && environmentId !== null
      ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
        resolveSnoozePresets(new Date(), timestampFormat, environmentId)
      : [];

  return (
    <li className="flex min-h-10 items-center gap-2 rounded-md px-2 py-1 hover:bg-accent/40">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {edit ? (
          <OpenItemTitleEditor
            item={item}
            edit={edit}
            setEdit={setEdit}
            onSave={(title) => actions.update({ id: item.id, title })}
          />
        ) : (
          <span className={isDone ? "truncate text-muted-foreground line-through" : "truncate"}>
            {item.title}
          </span>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground text-xs">
          <Badge size="sm" variant="outline" className="shrink-0">
            {sourceName ?? gt("T3 agent")}
          </Badge>
          {linkHost !== null ? <span className="shrink-0">{linkHost}</span> : null}
          {item.direction === "maybe" && !isDone ? (
            <Badge size="sm" variant="warning" className="shrink-0">
              {gt("Needs review")}
            </Badge>
          ) : null}
          {isDone ? null : (
            <span className="shrink-0">
              {formatRelativeTimeLabel(item.createdAt, now.getTime())}
            </span>
          )}
          {item.dueAt !== null && !isDone ? <OpenItemDueBadge item={item} now={now} /> : null}
          {snoozed && item.snoozedUntil !== null ? (
            <span>{gt("Until {time}", { time: formatWhen(item.snoozedUntil) })}</span>
          ) : null}
          {item.threadId !== null && environmentId !== null ? (
            <OpenItemThreadLink environmentId={environmentId} threadId={item.threadId} />
          ) : null}
          {externalExcerpt !== null ? (
            <span className="max-w-full truncate">{externalExcerpt}</span>
          ) : null}
          {externalUrl !== null ? (
            <Button
              size="compact"
              variant="ghost"
              onClick={() =>
                void openInSystemBrowser(externalUrl).catch(() => {
                  toastManager.add(
                    stackedThreadToast({ type: "error", title: gt("Could not open link") }),
                  );
                })
              }
            >
              {gt("Open in {source}", { source: sourceName ?? "" })}
            </Button>
          ) : null}
        </div>
      </div>
      {actions.canWrite ? (
        <div className="flex shrink-0 items-center gap-1">
          {isDone ? (
            <Button
              size="compact"
              variant="outline"
              onClick={() => void actions.update({ id: item.id, status: "open" })}
            >
              {gt("Reopen")}
            </Button>
          ) : (
            <>
              {snoozed ? (
                <Button
                  size="compact"
                  variant="ghost"
                  onClick={() => void actions.update({ id: item.id, snoozedUntil: null })}
                >
                  {gt("Wake")}
                </Button>
              ) : (
                <Menu open={snoozeOpen} onOpenChange={setSnoozeOpen}>
                  <MenuTrigger render={<Button size="compact" variant="ghost" />}>
                    {gt("Snooze")}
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
                            void actions.update({ id: item.id, snoozedUntil: picked.snoozedUntil });
                          }
                        }}
                      >
                        {preset.label}
                        <span className="ms-auto ps-4 text-muted-foreground text-xs">
                          {preset.whenLabel}
                        </span>
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              )}
              <Button
                size="compact"
                variant="outline"
                onClick={() => void actions.update({ id: item.id, status: "done" })}
              >
                {gt("Done")}
              </Button>
              <Button size="compact" variant="ghost" onClick={() => void actions.remove(item.id)}>
                {gt("Dismiss")}
              </Button>
            </>
          )}
          <Menu>
            <MenuTrigger
              render={<Button size="icon-tiny" variant="ghost" aria-label={gt("More actions")} />}
            >
              <MoreHorizontalIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                onClick={() =>
                  setEdit((current) =>
                    current?.id === item.id
                      ? current
                      : { id: item.id, title: item.title, saving: false, session: Symbol("edit") },
                  )
                }
              >
                {gt("Edit")}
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
                    ? gt("Move to Waiting on others")
                    : gt("Move to Needs you")}
                </MenuItem>
              )}
              {item.dueAt !== null && !isDone ? (
                <MenuItem onClick={() => void actions.update({ id: item.id, dueAt: null })}>
                  {gt("Clear due date")}
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      ) : null}
    </li>
  );
}

export type OpenItemTitleEdit = {
  readonly id: OpenItem["id"];
  readonly title: string;
  readonly saving: boolean;
  // Each opened editor gets its own session, so a late save can only close the editor that sent it.
  readonly session: symbol;
};

function OpenItemTitleEditor({
  item,
  edit,
  setEdit,
  onSave,
}: {
  readonly item: OpenItem;
  readonly edit: OpenItemTitleEdit;
  readonly setEdit: Dispatch<SetStateAction<OpenItemTitleEdit | null>>;
  readonly onSave: (title: string) => Promise<boolean>;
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
    <Input
      autoFocus
      size="sm"
      aria-label={gt("Open item title")}
      value={edit.title}
      maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
      readOnly={edit.saving}
      onChange={(event) => patch({ title: event.currentTarget.value })}
      onBlur={() => void save()}
      onKeyDown={(event) => {
        if (event.key === "Enter") void save();
        // Closing mid-save would let the late result close a reopened editor.
        if (event.key === "Escape" && !edit.saving) patch(null);
      }}
    />
  );
}

function OpenItemDueBadge({ item, now }: { readonly item: OpenItem; readonly now: Date }) {
  const gt = useGT();
  const state = openItemDueState(item, now);
  const date = item.dueAt === null ? "" : formatDueDate(item.dueAt);
  return (
    <Badge
      size="sm"
      variant={state === "overdue" ? "error" : state === "due_soon" ? "warning" : "outline"}
    >
      {state === "overdue" ? gt("Overdue {date}", { date }) : gt("Due {date}", { date })}
    </Badge>
  );
}

export function OpenItemThreadLink({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  if (thread === null) {
    return <span className="italic">{gt("Linked thread not found")}</span>;
  }
  return (
    <button
      type="button"
      className="min-w-0 truncate underline-offset-2 hover:text-foreground hover:underline"
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        })
      }
    >
      {thread.title}
    </button>
  );
}

function formatDueDate(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), { month: "short", day: "numeric" }).format(
    new Date(iso),
  );
}

function formatWhen(iso: string): string {
  return new Intl.DateTimeFormat(getFormattingLocale(), {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}
