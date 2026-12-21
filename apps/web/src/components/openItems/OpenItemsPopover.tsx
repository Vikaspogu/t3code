import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { agentsWaiting } from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItem } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, BotIcon, ClockIcon, InboxIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { getFormattingLocale } from "../../i18n/runtime";
import { useOpenItemPreferenceState } from "../../state/openItemsPreferences";
import { useOpenItemThreadShells } from "../../state/entities";
import { useOpenItemActions, useOpenItems, useOpenItemsClock } from "../../state/openItems";
import {
  buildOpenItemsWatermarks,
  openItemChangeLookup,
  lookupOpenItemsLastSeenAt,
  seedOpenItemsLastSeenBatchIfUnset,
  useOpenItemsLastSeenMap,
} from "../../state/openItemsSeen";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { OpenItemAddForm } from "./OpenItemAddForm";
import {
  OpenItemsOverview,
  OpenItemSourceIcon,
  OpenItemDueBadge,
  OpenItemWorkFindings,
  OpenItemWorkStatusBadge,
} from "./OpenItemsShared";
import {
  groupOpenItemsBoard,
  inboxAttention,
  openItemWorkStatusLookup,
  openItemDisplayTitle,
  openItemPreview,
  openItemSelectionKey,
  openItemRows,
  OPEN_ITEM_SOURCE_NAMES,
} from "./openItemsBoard.logic";

export function OpenItemsBoardButton({ onNavigate }: { readonly onNavigate: () => void }) {
  const gt = useGT();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const openItems = useOpenItems();
  const {
    environmentId,
    environmentIds,
    enabled,
    unavailable,
    items,
    itemEnvironmentById,
    itemEnvironmentByObject,
    loadedEnvironmentIds,
  } = openItems;
  const scopeEnvironmentSet = new Set(environmentIds);
  const lastSeenMap = useOpenItemsLastSeenMap();

  const resolveEnvironmentId = (item: OpenItem): EnvironmentId | null =>
    itemEnvironmentByObject?.get(item) ?? itemEnvironmentById.get(item.id) ?? environmentId;

  const { requests, linked } = useOpenItemThreadShells(
    enabled,
    items.flatMap((item) => {
      const owner = resolveEnvironmentId(item);
      return item.status === "open" && item.inProgressAt && item.workThreadId && owner
        ? [scopeThreadRef(owner, item.workThreadId)]
        : [];
    }),
  );
  const threads = requests.filter((thread) => scopeEnvironmentSet.has(thread.environmentId));
  const preferences = useOpenItemPreferenceState(
    openItems.preferenceEnvironmentIds,
    items,
    resolveEnvironmentId,
  );
  const now = useOpenItemsClock(items, threads, preferences.overrides);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- seed per-environment localStorage seen baselines once after first snapshot so pre-existing items are not flagged new
  useEffect(() => {
    if (!enabled || loadedEnvironmentIds.length === 0) return;
    const hasUnseededEnv = loadedEnvironmentIds.some(
      (envId) => lookupOpenItemsLastSeenAt(lastSeenMap, envId) === null,
    );
    if (!hasUnseededEnv) return;
    seedOpenItemsLastSeenBatchIfUnset(
      buildOpenItemsWatermarks(
        items,
        loadedEnvironmentIds,
        (item) =>
          itemEnvironmentByObject?.get(item) ?? itemEnvironmentById.get(item.id) ?? environmentId,
      ),
    );
  }, [
    enabled,
    items,
    lastSeenMap,
    loadedEnvironmentIds,
    itemEnvironmentByObject,
    itemEnvironmentById,
    environmentId,
  ]);

  if (!enabled && !unavailable) return null;
  const waiting = agentsWaiting(threads, now);
  const workStatusOf = openItemWorkStatusLookup(linked, resolveEnvironmentId);
  const badge = inboxAttention(groupOpenItemsBoard(items, now, { workStatusOf }), now, {
    overrides: preferences.overrides,
    rules: preferences.rules,
    workStatusOf,
    resolveEnvironmentId,
    waiting,
    lastSeen: (item) => lookupOpenItemsLastSeenAt(lastSeenMap, resolveEnvironmentId(item)),
    changeOf: openItemChangeLookup(preferences, lastSeenMap, resolveEnvironmentId, now),
  });
  const badgeVariant = badge.urgent
    ? "destructive"
    : badge.unseenCount > 0
      ? "default"
      : "secondary";
  const label =
    badge.count === 0
      ? gt`Open items`
      : badge.unseenCount > 0
        ? gt`Open items, ${{ count: badge.count }} need you, ${{ unseen: badge.unseenCount }} new`
        : gt`Open items, ${{ count: badge.count }} need you`;

  const leave = () => {
    setOpen(false);
    onNavigate();
  };
  const openInbox = (item?: OpenItem, owner?: EnvironmentId) => {
    leave();
    void navigate({
      to: "/open-items",
      ...(item
        ? {
            search: {
              focusItem: openItemSelectionKey(owner ?? resolveEnvironmentId(item), item.id),
            },
          }
        : {}),
    });
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger render={<SidebarMenuButton size="icon" aria-label={label} />}>
              <InboxIcon />
              {badge.unseenCount > 0 ? (
                <span
                  aria-hidden
                  className="absolute start-1 top-1 size-2 rounded-full bg-destructive ring-2 ring-sidebar"
                />
              ) : null}
            </PopoverTrigger>
          }
          label={label}
        />
        <PopoverPopup
          side="top"
          align="start"
          sideOffset={10}
          width="lg"
          touchBackdrop
          aria-label={gt`Quick look`}
        >
          <div className="mb-3 flex items-center gap-1">
            <div className="me-auto flex items-center gap-2">
              <h2 className="font-medium text-sm">{gt`Quick look`}</h2>
              {badge.count > 0 && (
                <Badge variant="secondary" size="sm">
                  {badge.count}
                </Badge>
              )}
            </div>
            <Button size="xs" variant="ghost-muted" onClick={() => openInbox()}>
              {gt`Open full inbox`} <ArrowUpRightIcon aria-hidden />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Close quick look`}
              onClick={() => setOpen(false)}
            >
              <XIcon aria-hidden />
            </Button>
          </div>
          <QuickLook
            key={JSON.stringify([environmentId, environmentIds])}
            openItems={openItems}
            now={now}
            waiting={waiting}
            inbox={badge}
            workStatusOf={workStatusOf}
            resolveEnvironmentId={resolveEnvironmentId}
            onReview={openInbox}
            onLeave={leave}
          />
        </PopoverPopup>
      </Popover>
      {badge.count === 0 ? null : (
        <span className="pointer-events-none absolute -end-1 -top-1">
          <Badge size="sm" variant={badgeVariant}>
            {badge.count}
          </Badge>
        </span>
      )}
    </SidebarMenuItem>
  );
}

function QuickLook({
  openItems,
  now,
  waiting,
  inbox,
  workStatusOf,
  resolveEnvironmentId,
  onReview,
  onLeave,
}: {
  readonly openItems: ReturnType<typeof useOpenItems>;
  readonly now: Date;
  readonly waiting: ReturnType<typeof agentsWaiting<EnvironmentThreadShell>>;
  readonly inbox: ReturnType<typeof inboxAttention>;
  readonly workStatusOf: ReturnType<typeof openItemWorkStatusLookup>;
  readonly resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null;
  readonly onReview: (item: OpenItem, owner?: EnvironmentId) => void;
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { environmentId, environmentIds, itemEnvironmentById } = openItems;
  const actions = useOpenItemActions(environmentId, itemEnvironmentById, environmentIds);
  const [pending, setPending] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const groups = openItemRows(inbox.requests, now, resolveEnvironmentId);
  const requests = expanded ? inbox.requests : groups.map(({ items }) => items[0]);
  const lead = waiting.length === 0 ? requests[0] : undefined;
  const rest = lead ? requests.slice(1) : requests;
  const context = lead && openItemPreview(lead, getFormattingLocale());
  const overflow = inbox.count - Math.min(3, waiting.length + groups.length);
  const relatedAlerts = (item: OpenItem) => {
    if (expanded || item.source?.kind !== "jira") return null;
    const count = groups.find((group) => group.items[0] === item)?.items.length ?? 0;
    return count > 1 ? gt`${{ count }} alerts` : null;
  };
  const finished = (item: OpenItem) => item.inProgressAt && workStatusOf(item) === "finished";
  const review = (item: OpenItem) => {
    const owner = resolveEnvironmentId(item);
    if (owner && item.workThreadId && finished(item)) {
      onLeave();
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(owner, item.workThreadId)),
      });
    } else onReview(item);
  };
  const sourceName = (item: OpenItem) =>
    !item.source
      ? gt`T3 agent`
      : item.source.kind === "custom"
        ? item.source.label
        : OPEN_ITEM_SOURCE_NAMES[item.source.kind];
  const remind = (item: OpenItem) => {
    setPending(true);
    void actions
      .update({
        id: item.id,
        snoozedUntil: new Date(Date.now() + 15 * 60_000).toISOString(),
      })
      .catch(() => {
        toastManager.add({ type: "error", title: gt`Could not update open item` });
      })
      .finally(() => setPending(false));
  };
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 text-sm">
      {openItems.unavailable || openItems.error ? (
        <p role="alert">{openItems.error ?? gt`Open items is unavailable`}</p>
      ) : null}
      {inbox.count > 0 && <OpenItemsOverview inbox={inbox} />}
      {waiting.slice(0, expanded ? undefined : 3).map(({ thread, reason }) => (
        <button
          type="button"
          className="flex min-w-0 items-center gap-2 rounded-lg py-1 text-start hover:bg-accent"
          key={JSON.stringify([thread.environmentId, thread.id])}
          onClick={() => {
            onLeave();
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
            });
          }}
        >
          <BotIcon aria-hidden className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{thread.title}</span>
          <Badge size="sm" variant="warning">
            {reason === "approval" ? gt`Needs approval` : gt`Needs an answer`}
          </Badge>
        </button>
      ))}
      {lead ? (
        <section className="grid min-w-0 grid-cols-1 gap-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground text-xs">
            {inbox.newest === lead ? (
              <span className="me-auto shrink-0 font-medium text-primary">{gt`New request`}</span>
            ) : null}
            {lead.inProgressAt && <OpenItemWorkStatusBadge status={workStatusOf(lead)} />}
            <OpenItemSourceIcon source={lead.source?.kind ?? null} className="size-4 shrink-0" />
            <span className="truncate">{sourceName(lead)}</span>
            {relatedAlerts(lead)}
            <span className="me-auto shrink-0">
              {formatRelativeTimeLabel(lead.attentionAt ?? lead.createdAt, messages, now.getTime())}
            </span>
            {lead.dueAt && <OpenItemDueBadge item={lead} now={now} />}
          </div>
          <h3 className="line-clamp-2 font-semibold text-base leading-snug wrap-anywhere">
            {openItemDisplayTitle(lead)}
          </h3>
          {finished(lead) ? (
            <OpenItemWorkFindings compact item={lead} environmentId={resolveEnvironmentId(lead)} />
          ) : context ? (
            <p className="line-clamp-3 text-muted-foreground text-xs leading-relaxed wrap-anywhere">
              {context}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-1">
            <Button size="compact" onClick={() => review(lead)}>
              {finished(lead) ? gt`Review findings` : gt`Review request`}
            </Button>
            {actions.canWriteItem(lead.id) && !lead.archivedAt ? (
              <Button
                size="compact"
                variant="ghost-muted"
                disabled={pending}
                onClick={() => remind(lead)}
              >
                <ClockIcon aria-hidden />
                {gt`Remind in 15 min`}
              </Button>
            ) : null}
          </div>
        </section>
      ) : !waiting.length && !openItems.unavailable && !openItems.error ? (
        <p className="text-muted-foreground">
          {openItems.isPending ? gt`Loading open items…` : gt`Nothing needs you right now.`}
        </p>
      ) : null}
      {rest.length || overflow > 0 ? (
        <div className="grid min-w-0 grid-cols-1 gap-1 border-t pt-2">
          {rest.length && (expanded || waiting.length < 3) ? (
            <h3 className="font-medium text-muted-foreground text-xs">{gt`Also needs your attention`}</h3>
          ) : null}
          {rest
            .slice(0, expanded ? undefined : Math.max(0, 3 - waiting.length - (lead ? 1 : 0)))
            .map((item) => (
              <button
                type="button"
                key={openItemSelectionKey(resolveEnvironmentId(item), item.id)}
                className="-mx-1.5 flex min-w-0 items-start gap-2 rounded-md p-1.5 text-start hover:bg-accent"
                onClick={() => review(item)}
              >
                <OpenItemSourceIcon
                  source={item.source?.kind ?? null}
                  className="mt-0.5 size-4 shrink-0"
                />
                <span className="grid min-w-0 flex-1 grid-cols-1 gap-0.5">
                  <span className="truncate">{openItemDisplayTitle(item)}</span>
                  <span className="truncate text-muted-foreground text-xs">
                    {item.inProgressAt ? (
                      <OpenItemWorkStatusBadge status={workStatusOf(item)} />
                    ) : (
                      (relatedAlerts(item) ??
                      openItemPreview(item, getFormattingLocale()) ??
                      sourceName(item))
                    )}
                  </span>
                </span>
                <span className="text-muted-foreground text-xs">
                  {formatRelativeTimeLabel(
                    item.attentionAt ?? item.createdAt,
                    messages,
                    now.getTime(),
                  )}
                </span>
              </button>
            ))}
          {overflow > 0 && (
            <Button
              variant="ghost-muted"
              size="xs"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? gt`Show less` : gt`Show ${{ count: overflow }} more`}
            </Button>
          )}
        </div>
      ) : null}
      {actions.canWrite && environmentId && (
        <OpenItemAddForm
          quickLook
          environmentId={environmentId}
          inboxFeatureEnvironmentIds={openItems.inboxFeatureEnvironmentIds}
          draftThreadId={null}
          onAdded={onReview}
          now={now}
          actions={actions}
        />
      )}
    </div>
  );
}
