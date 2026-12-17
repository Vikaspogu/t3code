import type { AnyRouter } from "@tanstack/react-router";
import { openItemsEnvironmentIds } from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItem } from "@t3tools/contracts";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { getMessages, mSource, msg } from "gt-react";
import { InboxIcon } from "lucide-react";

import {
  getClientSettings,
  isClientSettingsHydrated,
  persistClientSettingsUpdate,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "../../hooks/useSettings";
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
 * Watches Open items snapshots in this device's selected scope and emits one batched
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
  let selection: EnvironmentId | null | undefined;
  let savingPin = false;
  let soundGeneration = 0;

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
    soundGeneration += 1;
    closeActiveToast();
    closeActiveNotification();
  };

  const openFullPage = () => {
    closeAllPresented();
    void router.navigate({ to: "/open-items" });
  };

  let stopped = false;
  const flushBatch = async () => {
    batchTimer = null;
    if (pendingBatch.size === 0) return;
    const m = await getMessages().catch(() => mSource);
    if (stopped || pendingBatch.size === 0) return;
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
      const generation = soundGeneration;
      void playNotificationSound(
        "input",
        () =>
          generation === soundGeneration &&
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
          onClick: () => {
            if (activeToast?.id === toastId) openFullPage();
          },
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
        if (activeNotification?.notification !== notification) return;
        closeActiveNotification();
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
      void flushBatch();
      return;
    }
    if (batchTimer === null) {
      batchTimer = setTimeout(() => void flushBatch(), batchDelayMs);
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): (() => void) => {
    const atom = serverEnvironment.openItemsLive({ environmentId, input: {} });
    let watching = true;
    const unsubscribe = registry.subscribe(
      atom,
      (result) => {
        if (!watching || !AsyncResult.isSuccess(result)) return;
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
    return () => {
      watching = false;
      unsubscribe();
    };
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled, openItemsEnvironmentId, openItemsSetup } =
      getClientSettings();
    const ready = isClientSettingsHydrated();
    const connected = registry.get(environmentSummaries.connectedEnvironmentIdsAtom);
    const configs = registry.get(environmentPresentations.serverConfigsAtom);
    // This coordinator runs at startup even with notifications off. Count paired hosts, not just online ones.
    if (ready && openItemsSetup === "pending" && !savingPin) {
      const paired = registry.get(environmentSummaries.environmentIdsAtom);
      const [only] = paired;
      if (
        paired.length === 1 &&
        only &&
        openItemsEnvironmentIds(connected, configs, only).length > 0
      ) {
        savingPin = true;
        void persistClientSettingsUpdate((current) =>
          current.openItemsSetup === "pending"
            ? { ...current, openItemsEnvironmentId: only, openItemsSetup: "ready" }
            : current,
        )
          .catch(() => undefined)
          .finally(() => {
            savingPin = false;
          });
      }
    }
    const notificationsEnabled = notificationMode !== "off" || inAppNotificationsEnabled;
    const nextSelection = ready && openItemsSetup === "ready" ? openItemsEnvironmentId : undefined;
    if (!notificationsEnabled || selection !== nextSelection) {
      selection = nextSelection;
      clearPendingBatch();
      closeAllPresented();
    }
    const enabledIds = notificationsEnabled
      ? openItemsEnvironmentIds(connected, configs, selection)
      : [];
    const activeSet = new Set(enabledIds);

    for (const [envId, stop] of watched) {
      if (activeSet.has(envId)) continue;
      stop();
      watched.delete(envId);
      baselinedEnvs.delete(envId);
      knownIdsByEnv.delete(envId);
      clearPendingForEnvironment(envId);
      soundGeneration += 1;
      if (activeToast?.batch.some((entry) => entry.environmentId === envId)) closeActiveToast();
      if (activeNotification?.batch.some((entry) => entry.environmentId === envId)) {
        closeActiveNotification();
      }
    }
    for (const envId of enabledIds) {
      if (!watched.has(envId)) {
        watched.set(envId, watchEnvironment(envId));
      }
    }
  };

  syncEnvironments();
  const unsubscribePaired = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    syncEnvironments,
  );
  const unsubscribeConnected = registry.subscribe(
    environmentSummaries.connectedEnvironmentIdsAtom,
    syncEnvironments,
  );
  const unsubscribeConfigs = registry.subscribe(
    environmentPresentations.serverConfigsAtom,
    syncEnvironments,
  );
  const unsubscribeSettings = subscribeClientSettings(syncEnvironments);
  const unsubscribeHydration = subscribeClientSettingsHydration(syncEnvironments);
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
    stopped = true;
    clearPendingBatch();
    closeAllPresented();
    unsubscribePaired();
    unsubscribeConnected();
    unsubscribeConfigs();
    unsubscribeSettings();
    unsubscribeHydration();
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
