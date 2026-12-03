import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  groupOpenItems,
  openItemDueAtFromLocalDate,
  openItemDueState,
} from "@t3tools/client-runtime/state/open-items";
import {
  type EnvironmentId,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  type OpenItem,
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
import { workspaceAreaProps } from "~/lib/workspaceFocus";

import { getFormattingLocale } from "../../i18n/runtime";
import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShell } from "../../state/entities";
import { useOpenItemActions, useOpenItems, useOpenItemsClock } from "../../state/openItems";
import { buildThreadRouteParams } from "../../threadRoutes";
import { pickSnoozePreset, resolveSnoozePresets } from "../Sidebar.snooze";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

type OpenItemActions = ReturnType<typeof useOpenItemActions>;

export function OpenItemsPage({ draftThreadId }: { readonly draftThreadId: ThreadId | null }) {
  const gt = useGT();
  const { environmentId, enabled, items, error, isPending } = useOpenItems();
  const now = useOpenItemsClock(items);
  const actions = useOpenItemActions(environmentId);
  const groups = groupOpenItems(items, now);
  // Kept here so a title edit survives its row moving to another section, such as a snooze ending.
  const [edit, setEdit] = useState<OpenItemTitleEdit | null>(null);
  const sections = [
    { key: "needs-me", title: gt("Needs you"), items: groups.needsMe },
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
                {error ? (
                  <p className="text-destructive-foreground text-sm" role="alert">
                    {error}
                  </p>
                ) : null}
                {!isPending && sections.every((section) => section.items.length === 0) && !error ? (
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
              </>
            )}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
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

function OpenItemRow({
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
          {item.dueAt !== null && !isDone ? <OpenItemDueBadge item={item} now={now} /> : null}
          {snoozed && item.snoozedUntil !== null ? (
            <span>{gt("Until {time}", { time: formatWhen(item.snoozedUntil) })}</span>
          ) : null}
          {item.threadId !== null && environmentId !== null ? (
            <OpenItemThreadLink environmentId={environmentId} threadId={item.threadId} />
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
              <MenuSeparator />
              <MenuItem variant="destructive" onClick={() => void actions.remove(item.id)}>
                {gt("Delete")}
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      ) : null}
    </li>
  );
}

type OpenItemTitleEdit = {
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

function OpenItemThreadLink({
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
