import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { agentsWaiting } from "@t3tools/client-runtime/state/open-items";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type OpenItem, type ScheduledTask } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { InboxIcon, RefreshCwIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";

import { useVisibleThreadShells } from "../../state/entities";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useOpenItemActions, useOpenItems, useOpenItemsClock } from "../../state/openItems";
import { scheduledTasksListAtom } from "../../state/scheduledTasks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { groupOpenItemsBoard, openItemsBoardBadge } from "./openItemsBoard.logic";
import { OpenItemRow, type OpenItemTitleEdit, OpenItemThreadLink } from "./OpenItemsPage";

const NO_TASKS: ReadonlyArray<ScheduledTask> = [];

/** Sidebar footer button that opens a compact Open items board. */
export function OpenItemsBoardButton({ onNavigate }: { readonly onNavigate: () => void }) {
  const gt = useGT();
  const { environmentId, enabled, items, isPending } = useOpenItems();
  const threads = useVisibleThreadShells(enabled).filter(
    (thread) => thread.environmentId === environmentId,
  );
  const now = useOpenItemsClock(items, threads);
  if (!enabled) return null;
  const waiting = agentsWaiting(threads, now);
  const badge = openItemsBoardBadge(items, waiting.length, now);
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover>
        <PopoverTrigger
          render={
            <SidebarMenuButton
              size="icon"
              aria-label={
                badge.count === 0
                  ? gt("Open items")
                  : gt("Open items, {count} need you", { count: badge.count })
              }
            />
          }
        >
          <InboxIcon />
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" width="lg" padding="compact">
          <OpenItemsBoard
            environmentId={environmentId}
            items={items}
            waiting={waiting}
            now={now}
            isPending={isPending}
            onNavigate={onNavigate}
          />
        </PopoverPopup>
      </Popover>
      {badge.count === 0 ? null : (
        <span className="pointer-events-none absolute -end-1 -top-1">
          <Badge size="sm" variant={badge.urgent ? "destructive" : "secondary"}>
            {badge.count}
          </Badge>
        </span>
      )}
    </SidebarMenuItem>
  );
}

function OpenItemsBoard({
  environmentId,
  items,
  waiting,
  now,
  isPending,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly items: ReadonlyArray<OpenItem>;
  readonly waiting: ReturnType<typeof agentsWaiting<EnvironmentThreadShell>>;
  readonly now: Date;
  readonly isPending: boolean;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const actions = useOpenItemActions(environmentId);
  const [edit, setEdit] = useState<OpenItemTitleEdit | null>(null);
  const groups = groupOpenItemsBoard(items, now);
  const sections = [
    { key: "needs-you", title: gt("Needs you"), items: groups.needsYou },
    { key: "waiting", title: gt("Waiting on others"), items: groups.waiting },
    { key: "later", title: gt("Later"), items: groups.later },
  ];
  const go = (to: "/open-items" | "/settings/scheduled-tasks") => {
    onNavigate();
    void navigate({ to });
  };
  return (
    <div className="grid max-h-[min(70vh,560px)] gap-3 overflow-y-auto">
      <header className="flex items-center gap-1">
        <h2 className="font-medium text-sm">{gt("Open items")}</h2>
        <Button size="xs" variant="ghost" className="ml-auto" onClick={() => go("/open-items")}>
          {gt("Open full page")}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt("Open items settings")}
          onClick={() => go("/settings/scheduled-tasks")}
        >
          <SettingsIcon />
        </Button>
      </header>
      {waiting.length > 0 ? (
        <section aria-label={gt("Agents waiting")} className="grid gap-1">
          <h3 className="font-medium text-muted-foreground text-xs">{gt("Agents waiting")}</h3>
          <ul className="grid gap-px">
            {waiting.map(({ thread, reason }) => (
              <li
                key={`${thread.environmentId}:${thread.id}`}
                className="flex min-w-0 items-center gap-2 text-sm"
              >
                <OpenItemThreadLink environmentId={thread.environmentId} threadId={thread.id} />
                <Badge variant="warning" size="sm" className="shrink-0">
                  {reason === "approval" ? gt("Needs approval") : gt("Needs an answer")}
                </Badge>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {sections.map((section) =>
        section.items.length === 0 ? null : (
          <section key={section.key} aria-label={section.title} className="grid gap-1">
            <h3 className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
              {section.title}
              <span className="tabular-nums">{section.items.length}</span>
            </h3>
            <ul className="grid gap-px">
              {section.items.map((item) => (
                <OpenItemRow
                  key={item.id}
                  item={item}
                  now={now}
                  environmentId={environmentId}
                  actions={actions}
                  edit={edit}
                  setEdit={setEdit}
                />
              ))}
            </ul>
          </section>
        ),
      )}
      {!isPending &&
      waiting.length === 0 &&
      sections.every((section) => section.items.length === 0) ? (
        <p className="text-muted-foreground text-sm">{gt("Nothing open")}</p>
      ) : null}
      <OpenItemsSourceHealth environmentId={environmentId} now={now} />
    </div>
  );
}

function OpenItemsSourceHealth({
  environmentId,
  now,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly now: Date;
}) {
  const gt = useGT();
  const queries = useAtomValue(
    scheduledTasksListAtom(environmentIdsKey(environmentId === null ? [] : [environmentId])),
  );
  const query = queries[0];
  const tasks = (
    query === undefined ? NO_TASKS : (AsyncResult.getOrElse(query, () => null)?.tasks ?? NO_TASKS)
  ).filter((task) => task.openItemsEnabled === true);
  const canRun = useAtomValue(serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId));
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "open items source refresh",
  });
  const [refreshing, setRefreshing] = useState(false);
  if (environmentId === null) return null;
  const runnable = tasks.filter((task) => task.enabled && task.lastRunStatus !== "running");
  const refresh = async () => {
    setRefreshing(true);
    const results = await Promise.all(
      runnable.map((task) => run({ environmentId, input: { id: task.id } })),
    );
    setRefreshing(false);
    for (const result of results) {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) continue;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not refresh Open items"),
          description: String(squashAtomCommandFailure(result)),
        }),
      );
      return;
    }
  };
  return (
    <section aria-label={gt("Sources")} className="grid gap-1 border-t pt-2">
      <h3 className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
        {gt("Sources")}
        <Button
          size="xs"
          variant="ghost"
          className="ml-auto"
          disabled={!canRun || refreshing || runnable.length === 0}
          onClick={() => void refresh()}
        >
          <RefreshCwIcon />
          {gt("Refresh")}
        </Button>
      </h3>
      {tasks.length === 0 ? (
        <p className="text-muted-foreground text-xs">
          {gt("No sources. Turn on Send to Open items in a scheduled task.")}
        </p>
      ) : (
        <ul className="grid gap-1">
          {tasks.map((task) => {
            return (
              <li key={task.id} className="grid gap-0.5 text-xs">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium">{task.title}</span>
                  {!task.enabled ? (
                    <Badge size="sm" variant="outline">
                      {gt("Paused")}
                    </Badge>
                  ) : task.lastRunStatus === "failed" ? (
                    <Badge size="sm" variant="error">
                      {gt("Failed")}
                    </Badge>
                  ) : task.lastRunStatus === "running" ? (
                    <Badge size="sm" variant="info">
                      {gt("Running")}
                    </Badge>
                  ) : null}
                  <span className="ml-auto text-muted-foreground">
                    {task.lastRunAt === null
                      ? gt("Never run")
                      : gt("Last run {time}", {
                          time: formatRelativeTimeLabel(task.lastRunAt, now.getTime()),
                        })}
                    {task.enabled && task.nextRunAt
                      ? ` · ${gt("next {time}", { time: formatRelativeTimeLabel(task.nextRunAt, now.getTime()) })}`
                      : null}
                  </span>
                </span>
                {task.threadId !== null ? (
                  <span className="flex min-w-0 text-muted-foreground">
                    <OpenItemThreadLink environmentId={environmentId} threadId={task.threadId} />
                  </span>
                ) : null}
                {task.lastRunStatus === "failed" ? (
                  <span className="text-destructive">
                    {task.lastRunError ??
                      gt("Check that the source CLIs are installed and signed in.")}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
