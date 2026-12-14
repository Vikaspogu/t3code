import { agentsWaiting } from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItemId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { InboxIcon } from "lucide-react";
import { useEffect } from "react";

import { useVisibleThreadShells } from "../../state/entities";
import { useOpenItems, useOpenItemsClock } from "../../state/openItems";
import {
  buildOpenItemsWatermarks,
  lookupOpenItemsLastSeenAt,
  markOpenItemsSeenBatch,
  seedOpenItemsLastSeenBatchIfUnset,
  useOpenItemsLastSeenMap,
} from "../../state/openItemsSeen";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { openItemsBoardBadge } from "./openItemsBoard.logic";

/** Sidebar footer button that opens the Open items page directly. */
export function OpenItemsBoardButton({ onNavigate }: { readonly onNavigate: () => void }) {
  const gt = useGT();
  const navigate = useNavigate();
  const {
    environmentId,
    environmentIds,
    enabled,
    items,
    itemEnvironmentById,
    loadedEnvironmentIds,
  } = useOpenItems();
  const scopeEnvironmentIds = environmentIds ?? (environmentId === null ? [] : [environmentId]);
  const scopeEnvironmentSet = new Set(scopeEnvironmentIds);
  const threads = useVisibleThreadShells(enabled).filter((thread) =>
    scopeEnvironmentSet.has(thread.environmentId),
  );
  const now = useOpenItemsClock(items, threads);
  const lastSeenMap = useOpenItemsLastSeenMap();

  const resolveEnvironmentId = (item: { readonly id: string }): EnvironmentId | null =>
    itemEnvironmentById?.get(item.id as OpenItemId) ?? environmentId;

  const markScopeSeen = () => {
    if (loadedEnvironmentIds.length === 0) return;
    markOpenItemsSeenBatch(
      buildOpenItemsWatermarks(items, loadedEnvironmentIds, resolveEnvironmentId),
    );
  };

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
        (item) => itemEnvironmentById?.get(item.id as OpenItemId) ?? environmentId,
      ),
    );
  }, [enabled, items, lastSeenMap, loadedEnvironmentIds, itemEnvironmentById, environmentId]);

  if (!enabled) return null;
  const waiting = agentsWaiting(threads, now);
  const badge = openItemsBoardBadge(items, waiting.length, now, (item) =>
    lookupOpenItemsLastSeenAt(lastSeenMap, resolveEnvironmentId(item)),
  );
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

  const handleClick = () => {
    markScopeSeen();
    onNavigate();
    void navigate({ to: "/open-items" });
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton size="icon" aria-label={label} onClick={handleClick}>
            <InboxIcon />
          </SidebarMenuButton>
        }
        label={label}
      />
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
