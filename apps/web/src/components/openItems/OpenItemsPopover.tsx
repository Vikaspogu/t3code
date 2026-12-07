import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { agentsWaiting } from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItem, OpenItemId, OpenItemSourceHealth } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { InboxIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";

import { useVisibleThreadShells } from "../../state/entities";
import { useOpenItemActions, useOpenItems, useOpenItemsClock } from "../../state/openItems";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { groupOpenItemsBoard, openItemsBoardBadge } from "./openItemsBoard.logic";
import {
  OpenItemRow,
  OpenItemsSourceHealth,
  OpenItemThreadLink,
  type OpenItemTitleEdit,
} from "./OpenItemsPage";
/** Sidebar footer button that opens a compact Open items board. */
export function OpenItemsBoardButton({ onNavigate }: { readonly onNavigate: () => void }) {
  const gt = useGT();
  const {
    environmentId,
    environmentIds,
    enabled,
    items,
    itemEnvironmentById,
    sourceHealth,
    sourceHealthByEnvironment,
    error,
    isPending,
  } = useOpenItems();
  const scopeEnvironmentIds = environmentIds ?? (environmentId === null ? [] : [environmentId]);
  const scopeEnvironmentSet = new Set(scopeEnvironmentIds);
  const threads = useVisibleThreadShells(enabled).filter((thread) =>
    scopeEnvironmentSet.has(thread.environmentId),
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
            environmentIds={scopeEnvironmentIds}
            items={items}
            itemEnvironmentById={itemEnvironmentById}
            sourceHealth={sourceHealth}
            sourceHealthByEnvironment={sourceHealthByEnvironment}
            error={error}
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
  environmentIds,
  items,
  itemEnvironmentById,
  sourceHealth,
  sourceHealthByEnvironment,
  error,
  waiting,
  now,
  isPending,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly items: ReadonlyArray<OpenItem>;
  readonly itemEnvironmentById?: ReadonlyMap<OpenItemId, EnvironmentId>;
  readonly sourceHealth: ReadonlyArray<OpenItemSourceHealth>;
  readonly sourceHealthByEnvironment?: ReadonlyMap<
    EnvironmentId,
    ReadonlyArray<OpenItemSourceHealth>
  >;
  readonly error: string | null;
  readonly waiting: ReturnType<typeof agentsWaiting<EnvironmentThreadShell>>;
  readonly now: Date;
  readonly isPending: boolean;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const actions = useOpenItemActions(environmentId, itemEnvironmentById, environmentIds);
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
    <div className="grid grid-cols-1 max-h-[min(70vh,560px)] gap-3 overflow-y-auto">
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
      {error ? (
        <p className="text-destructive-foreground text-sm" role="alert">
          {error}
        </p>
      ) : null}
      {waiting.length > 0 ? (
        <section aria-label={gt("Agents waiting")} className="grid grid-cols-1 gap-1">
          <h3 className="font-medium text-muted-foreground text-xs">{gt("Agents waiting")}</h3>
          <ul className="grid grid-cols-1 gap-px">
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
          <section key={section.key} aria-label={section.title} className="grid grid-cols-1 gap-1">
            <h3 className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
              {section.title}
              <span className="tabular-nums">{section.items.length}</span>
            </h3>
            <ul className="grid grid-cols-1 gap-px">
              {section.items.map((item) => {
                const itemEnvironmentId = itemEnvironmentById?.get(item.id) ?? environmentId;
                return (
                  <OpenItemRow
                    key={`${itemEnvironmentId ?? ""}:${item.id}`}
                    item={item}
                    now={now}
                    environmentId={itemEnvironmentId}
                    actions={actions}
                    edit={edit}
                    setEdit={setEdit}
                  />
                );
              })}
            </ul>
          </section>
        ),
      )}
      {!isPending &&
      !error &&
      waiting.length === 0 &&
      sections.every((section) => section.items.length === 0) ? (
        <p className="text-muted-foreground text-sm">{gt("Nothing open")}</p>
      ) : null}
      <OpenItemsSourceHealth
        environmentId={environmentId}
        environmentIds={environmentIds}
        sourceHealth={sourceHealth}
        sourceHealthByEnvironment={sourceHealthByEnvironment}
        onNavigate={onNavigate}
      />
    </div>
  );
}
