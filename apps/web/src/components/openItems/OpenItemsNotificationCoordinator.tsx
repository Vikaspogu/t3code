import type { AnyRouter } from "@tanstack/react-router";
import { openItemsEnvironmentIds } from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItem } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { getMessages, mSource, msg } from "gt-react";
import { InboxIcon } from "lucide-react";

import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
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
import {
  BriefingTime,
  briefingTimeKey,
  delayedKey,
  DelayedIds,
  nextOpenItemDelivery,
  notificationHoursKey,
  OpenItemNotificationHours,
} from "./openItemNotificationHours";
import {
  isOpenItemUnseen,
  maxOpenItemArrivalMs,
  openItemArrivalMs,
  openItemSelectionKey,
  OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY,
  OpenItemPriorityOverridesSchema,
  type OpenItemPriorityOverrideEntry,
  resolveOpenItemPriority,
} from "./openItemsBoard.logic";

const DEFAULT_BATCH_DELAY_MS = 1_500;

type ToastId = ReturnType<typeof toastManager.add>;

const BriefedDay = Schema.NullOr(Schema.String);

function watchBriefing(environmentId: EnvironmentId, router: AnyRouter) {
  const key = briefingTimeKey(environmentId);
  const sent = `t3code:open-items:briefing-sent:v1:${environmentId}`;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let toast: ToastId | null = null;
  let desktop: Notification | null = null;
  const closePresented = () => {
    if (toast !== null) toastManager.close(toast);
    toast = null;
    desktop?.close();
    desktop = null;
  };
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    closePresented();
  };
  const open = () => {
    const { pathname, search } = router.state.location;
    void router.navigate({
      to: "/open-items",
      search: { ...(pathname === "/open-items" ? search : {}), briefing: environmentId },
    });
  };
  const hours = () =>
    readLocalStorageValue(notificationHoursKey(environmentId), null, OpenItemNotificationHours);
  const schedule = () => {
    const time = readLocalStorageValue(key, null, BriefingTime);
    if (time === null) return;
    const now = new Date();
    const due = new Date(now);
    const setTime = () => due.setHours(Number(time.slice(0, 2)), Number(time.slice(3)), 0, 0);
    setTime();
    if (nextOpenItemDelivery(hours(), due) <= now.getTime()) {
      due.setDate(due.getDate() + 1);
      setTime();
    }
    const opening = nextOpenItemDelivery(hours(), due);
    const day = new Date(opening).toDateString();
    const handle = setTimeout(() => void notify(handle, day), Math.max(0, opening - now.getTime()));
    timer = handle;
  };
  const notify = async (handle: ReturnType<typeof setTimeout>, day: string) => {
    const m = await getMessages().catch(() => mSource);
    const show = () => {
      if (timer !== handle) return;
      closePresented();
      const now = new Date();
      if (
        now.toDateString() !== day ||
        nextOpenItemDelivery(hours(), now) > now.getTime() ||
        readLocalStorageValue(sent, null, BriefedDay) === day
      )
        return;
      const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
      const title = m(msg("Daily briefing"));
      const description = m(msg("Open today’s summary."));
      const looking = document.visibilityState === "visible" && document.hasFocus();
      if (looking && inAppNotificationsEnabled) {
        const id = toastManager.add({
          type: "info",
          title,
          description,
          data: { hideCopyButton: true },
          onRemove: () => {
            if (toast === id) toast = null;
          },
          actionProps: {
            children: m(msg({ context: "verb, opens the Open items page" })`View`),
            onClick: () => {
              if (toast === id) open();
            },
          },
        });
        toast = id;
      } else if (
        !looking &&
        hasDesktopNotifications(notificationMode) &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        try {
          const notification = new Notification(title, { body: description, silent: true });
          desktop = notification;
          notification.addEventListener("close", () => {
            if (desktop === notification) desktop = null;
          });
          notification.addEventListener("click", () => {
            if (desktop !== notification) return;
            notification.close();
            window.focus();
            void window.desktopBridge?.revealWindow().catch(() => undefined);
            open();
          });
        } catch {
          return;
        }
      } else return;
      writeLocalStorageValue(sent, day, null, BriefedDay);
    };
    // Several tabs can reach the reminder together. Plain HTTP hosts may not offer Web Locks.
    if (navigator.locks) await navigator.locks.request(key, show).catch(() => undefined);
    else show();
    if (timer === handle) schedule();
  };
  const reset = () => {
    cancel();
    schedule();
  };
  const stopTime = subscribeLocalStorageKey(key, reset);
  const stopHours = subscribeLocalStorageKey(notificationHoursKey(environmentId), reset);
  schedule();
  return () => {
    cancel();
    stopTime();
    stopHours();
  };
}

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
  const pendingBatch = new Map<string, PendingArrival>();
  const sharedPriorities = new Map<
    EnvironmentId,
    ReadonlyMap<string, OpenItemPriorityOverrideEntry>
  >();
  let batchTimer: ReturnType<typeof setTimeout> | null = null;
  let deliveryTimer: ReturnType<typeof setTimeout> | null = null;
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

  const saveDeferred = (id: EnvironmentId) => {
    const arrivals = Array.from(pendingBatch.values())
      .filter((entry) => entry.environmentId === id)
      .map(({ item }) => [item.id, openItemArrivalMs(item)] as const);
    writeLocalStorageValue(delayedKey(id), arrivals.length ? arrivals : null, null, DelayedIds);
  };

  const clearPendingBatch = (preserve = false) => {
    const affected = new Set(Array.from(pendingBatch.values(), (entry) => entry.environmentId));
    pendingBatch.clear();
    if (!preserve) for (const id of affected) saveDeferred(id);
    if (deliveryTimer !== null) {
      clearTimeout(deliveryTimer);
      deliveryTimer = null;
    }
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
    if (pendingBatch.size === 0) clearPendingBatch();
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
    if (batchTimer !== null) clearTimeout(batchTimer);
    batchTimer = null;
    if (pendingBatch.size === 0) return;
    const m = await getMessages().catch(() => mSource);
    if (stopped || pendingBatch.size === 0) return;
    if (isLookingAtOpenItems()) return clearPendingBatch();

    const now = new Date();
    const overrides = readLocalStorageValue(
      OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY,
      {},
      OpenItemPriorityOverridesSchema,
    );
    const openings = new Map<EnvironmentId, number>();
    const unseen: PendingArrival[] = [];
    let next = Infinity;
    for (const [key, entry] of pendingBatch) {
      const { item, environmentId } = entry;
      const opening =
        openings.get(environmentId) ??
        nextOpenItemDelivery(
          readLocalStorageValue(
            notificationHoursKey(environmentId),
            null,
            OpenItemNotificationHours,
          ),
          now,
        );
      openings.set(environmentId, opening);
      if (isActionableUnseen(item, readOpenItemsLastSeenAt(environmentId), now)) {
        const remote = sharedPriorities.get(environmentId);
        const priority = resolveOpenItemPriority(
          item,
          now,
          remote ? remote.get(item.id) : overrides[key],
        );
        if (opening > now.getTime() && priority.priority !== "now") {
          next = Math.min(next, opening);
          if (!priority.isManual && item.dueAt && Date.parse(item.dueAt) > now.getTime()) {
            next = Math.min(next, Date.parse(item.dueAt));
          }
          continue;
        }
        unseen.push(entry);
      }
      pendingBatch.delete(key);
    }
    for (const id of openings.keys()) saveDeferred(id);
    if (deliveryTimer !== null) clearTimeout(deliveryTimer);
    deliveryTimer = Number.isFinite(next)
      ? setTimeout(() => void flushBatch(), Math.max(0, next - Date.now()))
      : null;
    unseen.sort((a, b) => openItemArrivalMs(b.item) - openItemArrivalMs(a.item));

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

  const scheduleFlush = () => {
    if (pendingBatch.size === 0) return;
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
    let stopBriefing: (() => void) | undefined;
    let stopPreferences: (() => void) | undefined;
    let known: Map<string, number> | null = null;
    const unsubscribeHours = subscribeLocalStorageKey(
      notificationHoursKey(environmentId),
      scheduleFlush,
    );
    const unsubscribe = registry.subscribe(
      atom,
      (result) => {
        if (!watching) return;
        if (!AsyncResult.isSuccess(result)) {
          stopBriefing?.();
          stopBriefing = undefined;
          return;
        }
        if (result.value.preferenceSync) {
          stopPreferences ??= registry.subscribe(
            serverEnvironment.openItemsPreferencesAcross(JSON.stringify([environmentId])),
            (states) => {
              const state = states.get(environmentId);
              if (!state?.data || !watching) return;
              sharedPriorities.set(environmentId, state.priorities);
              if (pendingBatch.size > 0) scheduleFlush();
            },
            { immediate: true },
          );
        }
        stopBriefing ??= watchBriefing(environmentId, router);
        const items = result.value.items;
        const baseline = known === null;
        const deferred = baseline
          ? new Map(readLocalStorageValue(delayedKey(environmentId), null, DelayedIds) ?? [])
          : null;
        const prev = known;
        known = new Map();
        const latestById = new Map<string, OpenItem>();
        for (const item of items) {
          known.set(item.id, openItemArrivalMs(item));
          latestById.set(item.id, item);
        }

        if (baseline) {
          seedOpenItemsLastSeenIfUnset(environmentId, maxOpenItemArrivalMs(items) ?? 0);
          if (!deferred?.size) return;
        }

        const now = new Date();
        const lastSeenAt = readOpenItemsLastSeenAt(environmentId);

        // Revalidate already-queued arrivals against the latest snapshot so completed, snoozed,
        // or removed items do not fire stale notifications when the debounce batch flushes.
        let changed = baseline;
        for (const [key, entry] of pendingBatch) {
          if (entry.environmentId !== environmentId) continue;
          changed = true;
          const latest = latestById.get(entry.item.id);
          if (latest === undefined || !isActionableUnseen(latest, lastSeenAt, now)) {
            pendingBatch.delete(key);
          } else {
            pendingBatch.set(key, { key, environmentId, item: latest });
          }
        }
        if (!isLookingAtOpenItems()) {
          for (const item of items) {
            const arrival = openItemArrivalMs(item);
            if (
              deferred
                ? deferred.get(item.id) !== arrival
                : (prev?.get(item.id) ?? -Infinity) >= arrival
            )
              continue;
            if (!isActionableUnseen(item, lastSeenAt, now)) continue;
            const key = openItemSelectionKey(environmentId, item.id);
            pendingBatch.set(key, { key, environmentId, item });
            changed = true;
          }
        }
        if (changed) {
          if (
            baseline ||
            deliveryTimer !== null ||
            readLocalStorageValue(
              notificationHoursKey(environmentId),
              null,
              OpenItemNotificationHours,
            )
          )
            saveDeferred(environmentId);
          if (pendingBatch.size === 0) clearPendingBatch();
          else scheduleFlush();
        }
      },
      { immediate: true },
    );
    return () => {
      watching = false;
      stopPreferences?.();
      sharedPriorities.delete(environmentId);
      stopBriefing?.();
      unsubscribeHours();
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
      clearPendingForEnvironment(envId);
      if (
        !notificationsEnabled ||
        (selection !== null && selection !== envId) ||
        configs.get(envId)?.settings.openItemsEnabled === false
      )
        saveDeferred(envId);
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
        return seenAt !== null && openItemArrivalMs(item) <= seenAt;
      });
    if (activeToast !== null && allSeen(activeToast.batch)) closeActiveToast();
    if (activeNotification !== null && allSeen(activeNotification.batch)) closeActiveNotification();
    if (deliveryTimer !== null) scheduleFlush();
  });
  const unsubscribeRouter = router.subscribe("onResolved", () => {
    if (router.state.location.pathname === "/open-items") {
      clearPendingBatch();
      closeAllPresented();
    }
  });

  const unsubscribePriority = subscribeLocalStorageKey(
    OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY,
    scheduleFlush,
  );
  window.addEventListener("focus", scheduleFlush);
  document.addEventListener("visibilitychange", scheduleFlush);
  return () => {
    stopped = true;
    clearPendingBatch(true);
    closeAllPresented();
    unsubscribePaired();
    unsubscribeConnected();
    unsubscribeConfigs();
    unsubscribeSettings();
    unsubscribeHydration();
    unsubscribeSeen();
    unsubscribeRouter();
    unsubscribePriority();
    window.removeEventListener("focus", scheduleFlush);
    document.removeEventListener("visibilitychange", scheduleFlush);
    for (const stop of watched.values()) {
      stop();
    }
    watched.clear();
  };
}
