import type { AnyRouter } from "@tanstack/react-router";
import type { EnvironmentId, OpenItem } from "@t3tools/contracts";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { InboxIcon } from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { isWindowsPlatform } from "../../lib/utils";
import {
  readOpenItemsLastSeenAt,
  seedOpenItemsLastSeenIfUnset,
  subscribeOpenItemsLastSeen,
} from "../../state/openItemsSeen";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "../../threadNotifications";
import { toastManager } from "../ui/toast";
import { isOpenItemUnseen, maxOpenItemCreatedAtMs } from "./openItemsBoard.logic";

const DEFAULT_BATCH_DELAY_MS = 1_500;

type ToastId = ReturnType<typeof toastManager.add>;

interface PendingArrival {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly item: OpenItem;
}

function isActionableUnseen(item: OpenItem, lastSeenAt: number | null, now: Date): boolean {
  return lastSeenAt === null
    ? item.status === "open" &&
        item.direction === "needs_me" &&
        item.inProgressAt == null &&
        (item.snoozedUntil === null || Date.parse(item.snoozedUntil) <= now.getTime())
    : isOpenItemUnseen(item, lastSeenAt, now);
}

/**
 * Watches Open items snapshots across enabled connected environments and emits one batched
 * in-app toast or desktop notification whenever new `needs_me` items arrive away from `/open-items`.
 */
export function startOpenItemsNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  options?: { readonly batchDelayMs?: number },
): () => void {
  const batchDelayMs = options?.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
  const watched = new Map<EnvironmentId, () => void>();
  const baselinedEnvs = new Set<EnvironmentId>();
  const knownIdsByEnv = new Map<EnvironmentId, Set<string>>();
  const pendingBatch = new Map<string, PendingArrival>();
  let batchTimer: ReturnType<typeof setTimeout> | null = null;
  let activeToast: { id: ToastId; batch: ReadonlyArray<PendingArrival> } | null = null;
  let activeNotification: {
    notification: Notification;
    batch: ReadonlyArray<PendingArrival>;
  } | null = null;
  let notificationSequence = 0;

  const isLookingAtOpenItems = () =>
    router.state.location.pathname === "/open-items" &&
    document.visibilityState === "visible" &&
    document.hasFocus();

  const closeActiveToast = () => {
    if (activeToast === null) return;
    const { id } = activeToast;
    activeToast = null;
    toastManager.close(id);
  };

  const closeActiveNotification = () => {
    if (activeNotification === null) return;
    const { notification } = activeNotification;
    activeNotification = null;
    notification.close();
  };

  const clearPendingBatch = () => {
    pendingBatch.clear();
    if (batchTimer !== null) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
  };

  const clearPendingForEnvironment = (environmentId: EnvironmentId) => {
    for (const [key, entry] of pendingBatch) {
      if (entry.environmentId === environmentId) {
        pendingBatch.delete(key);
      }
    }
    if (pendingBatch.size === 0 && batchTimer !== null) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
  };

  const closeAllPresented = () => {
    closeActiveToast();
    closeActiveNotification();
  };

  const openFullPage = () => {
    closeAllPresented();
    void router.navigate({ to: "/open-items" });
  };

  const flushBatch = () => {
    batchTimer = null;
    if (pendingBatch.size === 0) return;
    const candidates = [...pendingBatch.values()];
    pendingBatch.clear();

    if (isLookingAtOpenItems()) return;

    const now = new Date();
    const unseen = candidates
      .filter((entry) =>
        isActionableUnseen(entry.item, readOpenItemsLastSeenAt(entry.environmentId), now),
      )
      .sort((a, b) => Date.parse(b.item.createdAt) - Date.parse(a.item.createdAt));

    if (unseen.length === 0) return;

    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const top = unseen[0]!.item;
    const count = unseen.length;
    const title = count === 1 ? m(msg("New open item")) : m(msg`${{ count }} new open items`);
    const description =
      count === 1 ? top.title : m(msg`${{ title: top.title }} and ${{ count: count - 1 }} more`);

    if (hasNotificationSound(mode)) {
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }

    const looking = document.visibilityState === "visible" && document.hasFocus();
    if (inAppNotificationsEnabled && looking) {
      closeActiveToast();
      const toastId = toastManager.add({
        onRemove: () => {
          if (activeToast?.id === toastId) activeToast = null;
        },
        type: "info",
        title,
        description,
        data: {
          hideCopyButton: true,
          leadingIcon: <InboxIcon aria-hidden className="size-4 text-info-foreground" />,
        },
        actionProps: {
          children: m(msg({ context: "verb, opens the Open items page" })`View`),
          onClick: openFullPage,
        },
      });
      activeToast = { id: toastId, batch: unseen };
      return;
    }

    if (
      !hasDesktopNotifications(mode) ||
      looking ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    ) {
      return;
    }

    const windows = isWindowsPlatform(navigator.platform);
    closeActiveNotification();
    try {
      const notification = new Notification(title, {
        body: description,
        tag: windows ? `open-items-${(notificationSequence += 1)}` : "open-items",
        silent: true,
      });
      activeNotification = { notification, batch: unseen };
      notification.addEventListener("close", () => {
        if (activeNotification?.notification === notification) activeNotification = null;
      });
      notification.addEventListener("click", () => {
        notification.close();
        if (activeNotification?.notification === notification) activeNotification = null;
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        void router.navigate({ to: "/open-items" });
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const enqueueArrivals = (environmentId: EnvironmentId, items: ReadonlyArray<OpenItem>) => {
    for (const item of items) {
      const key = `${environmentId}:${item.id}`;
      pendingBatch.set(key, { key, environmentId, item });
    }
    if (batchDelayMs <= 0) {
      flushBatch();
      return;
    }
    if (batchTimer === null) {
      batchTimer = setTimeout(flushBatch, batchDelayMs);
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): (() => void) => {
    const atom = serverEnvironment.openItemsLive({ environmentId, input: {} });
    return registry.subscribe(
      atom,
      (result) => {
        if (!AsyncResult.isSuccess(result)) return;
        const items = result.value.items;
        const maxCreatedAt = maxOpenItemCreatedAtMs(items);
        const nextKnownIds = new Set<string>();
        const latestById = new Map<string, OpenItem>();
        for (const item of items) {
          nextKnownIds.add(item.id);
          latestById.set(item.id, item);
        }

        if (!baselinedEnvs.has(environmentId)) {
          baselinedEnvs.add(environmentId);
          knownIdsByEnv.set(environmentId, nextKnownIds);
          seedOpenItemsLastSeenIfUnset(environmentId, maxCreatedAt ?? 0);
          return;
        }

        const prevKnownIds = knownIdsByEnv.get(environmentId) ?? new Set<string>();
        knownIdsByEnv.set(environmentId, nextKnownIds);

        const now = new Date();
        const lastSeenAt = readOpenItemsLastSeenAt(environmentId);

        // Revalidate already-queued arrivals against the latest snapshot so completed, snoozed,
        // or removed items do not fire stale notifications when the debounce batch flushes.
        for (const [key, entry] of pendingBatch) {
          if (entry.environmentId !== environmentId) continue;
          const latest = latestById.get(entry.item.id);
          if (latest === undefined || !isActionableUnseen(latest, lastSeenAt, now)) {
            pendingBatch.delete(key);
          } else {
            pendingBatch.set(key, { key, environmentId, item: latest });
          }
        }
        if (pendingBatch.size === 0 && batchTimer !== null) {
          clearTimeout(batchTimer);
          batchTimer = null;
        }

        const fresh: OpenItem[] = [];
        for (const item of items) {
          if (prevKnownIds.has(item.id)) continue;
          if (isActionableUnseen(item, lastSeenAt, now)) {
            fresh.push(item);
          }
        }

        if (fresh.length > 0 && !isLookingAtOpenItems()) {
          enqueueArrivals(environmentId, fresh);
        }
      },
      { immediate: true },
    );
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const notificationsEnabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!notificationsEnabled) {
      clearPendingBatch();
      closeAllPresented();
    }
    const connectedIds = notificationsEnabled
      ? registry.get(environmentSummaries.connectedEnvironmentIdsAtom)
      : [];
    const configs = notificationsEnabled
      ? registry.get(environmentPresentations.serverConfigsAtom)
      : new Map();
    const enabledIds = connectedIds.filter(
      (id) => configs.get(id)?.settings.openItemsEnabled === true,
    );
    const activeSet = new Set(enabledIds);

    for (const [envId, stop] of watched) {
      if (activeSet.has(envId)) continue;
      stop();
      watched.delete(envId);
      baselinedEnvs.delete(envId);
      knownIdsByEnv.delete(envId);
      clearPendingForEnvironment(envId);
    }
    for (const envId of enabledIds) {
      if (!watched.has(envId)) {
        watched.set(envId, watchEnvironment(envId));
      }
    }
  };

  syncEnvironments();
  const unsubscribeConnected = registry.subscribe(
    environmentSummaries.connectedEnvironmentIdsAtom,
    syncEnvironments,
  );
  const unsubscribeConfigs = registry.subscribe(
    environmentPresentations.serverConfigsAtom,
    syncEnvironments,
  );
  const unsubscribeSettings = subscribeClientSettings(syncEnvironments);
  const unsubscribeSeen = subscribeOpenItemsLastSeen(() => {
    const allSeen = (batch: ReadonlyArray<PendingArrival>) =>
      batch.every(({ environmentId, item }) => {
        const seenAt = readOpenItemsLastSeenAt(environmentId);
        return seenAt !== null && Date.parse(item.createdAt) <= seenAt;
      });
    if (activeToast !== null && allSeen(activeToast.batch)) closeActiveToast();
    if (activeNotification !== null && allSeen(activeNotification.batch)) closeActiveNotification();
  });
  const unsubscribeRouter = router.subscribe("onResolved", () => {
    if (router.state.location.pathname === "/open-items") {
      clearPendingBatch();
      closeAllPresented();
    }
  });

  return () => {
    clearPendingBatch();
    closeAllPresented();
    unsubscribeConnected();
    unsubscribeConfigs();
    unsubscribeSettings();
    unsubscribeSeen();
    unsubscribeRouter();
    for (const stop of watched.values()) {
      stop();
    }
    watched.clear();
    baselinedEnvs.clear();
    knownIdsByEnv.clear();
  };
}
