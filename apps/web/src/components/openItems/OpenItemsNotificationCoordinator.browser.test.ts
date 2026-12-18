import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, type OpenItem, OpenItemId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../../test/render";
import { writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { markOpenItemsSeen, readOpenItemsLastSeenAt } from "../../state/openItemsSeen";
import type { playNotificationSound } from "../../threadNotifications";
import {
  BriefingTime,
  briefingTimeKey,
  delayedKey,
  notificationHoursKey,
} from "./openItemNotificationHours";
import {
  OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY,
  openItemSelectionKey,
} from "./openItemsBoard.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: true,
  hydrated: true,
  setup: "ready" as "pending" | "ready" | "unavailable",
  save: undefined as Promise<unknown> | undefined,
  selection: null as EnvironmentId | null,
  toastAdd: vi.fn((_args: unknown) => "toast-1"),
  toastClose: vi.fn(),
  sound: vi.fn<typeof playNotificationSound>(),
  navigate: vi.fn(),
  revealWindow: vi.fn(async () => {}),
  settingsListeners: new Set<() => void>(),
  hydrationListeners: new Set<() => void>(),
  routerListeners: new Set<() => void>(),
  pathname: "/threads/1",
  hasFocus: true,
  visibilityState: "visible" as DocumentVisibilityState,
}));

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toastAdd as never,
      close: state.toastClose as never,
    },
  };
});

vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      get environmentIdsAtom() {
        return pairedIdsAtom;
      },
      get connectedEnvironmentIdsAtom() {
        return connectedIdsAtom as never;
      },
    },
    environmentPresentations: {
      ...actual.environmentPresentations,
      get serverConfigsAtom() {
        return serverConfigsAtom as never;
      },
    },
  };
});

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      openItemsLive: (({ environmentId }: { readonly environmentId: EnvironmentId }) =>
        openItemsAtom(environmentId)) as never,
    },
  };
});

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  persistClientSettingsUpdate: (update) => {
    const save = Promise.resolve().then(() => {
      const next = update({
        ...DEFAULT_CLIENT_SETTINGS,
        openItemsSetup: state.setup,
      });
      state.selection = next.openItemsEnvironmentId;
      state.setup = next.openItemsSetup;
      for (const listener of state.settingsListeners) listener();
      return next;
    });
    state.save = save;
    return save;
  },
  isClientSettingsHydrated: () => state.hydrated,
  subscribeClientSettingsHydration: (listener: () => void) => {
    state.hydrationListeners.add(listener);
    return () => state.hydrationListeners.delete(listener);
  },
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
    openItemsEnvironmentId: state.selection,
    openItemsSetup: state.setup,
  })) as never,
}));

vi.mock(import("../../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
}));

import { startOpenItemsNotifications } from "./OpenItemsNotificationCoordinator";

const ENV_PRIMARY = EnvironmentId.make("primary");
const pairedIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
const connectedIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
const serverConfigsAtom = Atom.make<
  ReadonlyMap<EnvironmentId, { readonly settings: { readonly openItemsEnabled: boolean } }>
>(new Map());
const openItemsAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<OpenItem> }, unknown>>(
    AsyncResult.initial(),
  ).pipe(Atom.keepAlive),
);

class TestNotification extends EventTarget {
  static permission: NotificationPermission = "granted";
  static sent: TestNotification[] = [];
  readonly title: string;
  readonly options: NotificationOptions | undefined;
  readonly close = vi.fn();
  constructor(title: string, options?: NotificationOptions) {
    super();
    this.title = title;
    this.options = options;
    TestNotification.sent.push(this);
  }
}

const makeItem = (id: string, createdAt: string, patch: Partial<OpenItem> = {}): OpenItem => ({
  id: OpenItemId.make(id),
  title: id,
  direction: "needs_me",
  status: "open",
  dueAt: null,
  snoozedUntil: null,
  threadId: null,
  createdAt,
  updatedAt: createdAt,
  closedAt: null,
  ...patch,
});

function makeRouter(): AnyRouter {
  return {
    state: {
      get location() {
        return { pathname: state.pathname, search: { tab: "waiting" } };
      },
    },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      state.routerListeners.add(listener);
      return () => state.routerListeners.delete(listener);
    },
  } as unknown as AnyRouter;
}

function createHarness(environments = [ENV_PRIMARY]) {
  window.localStorage.clear();
  const registry = AtomRegistry.make();
  TestNotification.sent = [];
  TestNotification.permission = "granted";
  state.mode = "notifications";
  state.inApp = true;
  state.hydrated = true;
  state.selection = null;
  state.setup = "ready";
  state.save = undefined;
  state.pathname = "/threads/1";
  state.hasFocus = true;
  state.visibilityState = "visible";
  state.toastAdd.mockClear();
  state.toastClose.mockClear();
  state.sound.mockClear();
  state.navigate.mockClear();
  state.revealWindow.mockClear();
  state.settingsListeners.clear();
  state.hydrationListeners.clear();
  state.routerListeners.clear();

  const origHasFocus = document.hasFocus.bind(document);
  vi.spyOn(document, "hasFocus").mockImplementation(() => state.hasFocus);
  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state.visibilityState,
  });

  registry.set(pairedIdsAtom, environments);
  registry.set(connectedIdsAtom, environments);
  registry.set(
    serverConfigsAtom,
    new Map(environments.map((id) => [id, { settings: { openItemsEnabled: true } }])),
  );
  registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.initial());

  let stop: (() => void) | null = null;
  return {
    registry,
    start(batchDelayMs: number) {
      stop?.();
      stop = startOpenItemsNotifications(registry, makeRouter(), { batchDelayMs });
    },
    [Symbol.dispose]() {
      stop?.();
      stop = null;
      vi.spyOn(document, "hasFocus").mockImplementation(origHasFocus);
      if (visibilityDesc) {
        Object.defineProperty(document, "visibilityState", visibilityDesc);
      } else {
        delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
      }
      vi.restoreAllMocks();
    },
  };
}

describe("startOpenItemsNotifications", () => {
  it("opens one opted-in briefing on its own host after quiet hours without disclosing item titles", async () => {
    using _timers = fakeTimers();
    using _notifications = stubGlobal("Notification", TestNotification);
    using harness = createHarness();
    const now = new Date(2026, 11, 3, 7, 58);
    vi.setSystemTime(now);
    const item = makeItem("only on this device", now.toISOString());
    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [item] }));
    window.localStorage.setItem(
      notificationHoursKey(ENV_PRIMARY),
      JSON.stringify({ start: "08:00", end: "19:00" }),
    );
    const key = briefingTimeKey(ENV_PRIMARY);
    const drain = () => navigator.locks?.request(key, () => undefined);
    writeLocalStorageValue(key, "07:59", null, BriefingTime);
    harness.start(100);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.toastAdd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(state.toastAdd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Daily briefing" }),
    );
    expect(JSON.stringify(state.toastAdd.mock.calls)).not.toContain(item.title);
    const action = state.toastAdd.mock.calls[0]![0] as { actionProps: { onClick: () => void } };
    state.pathname = "/open-items";
    action.actionProps.onClick();
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/open-items",
      search: { briefing: ENV_PRIMARY, tab: "waiting" },
    });
    harness.start(100);
    writeLocalStorageValue(key, "08:01", null, BriefingTime);
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(state.toastAdd).toHaveBeenCalledTimes(1);
    state.hasFocus = false;
    vi.setSystemTime(new Date(2026, 11, 4, 8, 0, 59));
    harness.start(100);
    await vi.advanceTimersByTimeAsync(1000);
    await drain();
    expect(TestNotification.sent).toHaveLength(1);
    expect(TestNotification.sent[0]?.options?.body).not.toContain(item.title);
    writeLocalStorageValue(key, null, null, BriefingTime);
    expect(TestNotification.sent[0]?.close).toHaveBeenCalledTimes(1);
    TestNotification.sent[0]?.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(2026, 11, 5, 8, 0, 59));
    writeLocalStorageValue(key, "08:01", null, BriefingTime);
    // Resume on the next day before its scheduled time. Yesterday's timer must not deliver.
    vi.setSystemTime(new Date(2026, 11, 6, 8, 0, 58));
    await vi.advanceTimersByTimeAsync(1000);
    await drain();
    expect(TestNotification.sent).toHaveLength(1);
    harness.registry.set(connectedIdsAtom, []);
    await vi.advanceTimersByTimeAsync(1000);
    await drain();
    expect(TestNotification.sent).toHaveLength(1);
  });

  it("batches routine arrivals across restart, lets deadlines through and drops completed items", async () => {
    using _timers = fakeTimers();
    using harness = createHarness();
    const start = new Date(2026, 11, 3, 7, 58);
    vi.setSystemTime(start);
    const publish = (...items: OpenItem[]) =>
      harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items }));
    window.localStorage.setItem(
      notificationHoursKey(ENV_PRIMARY),
      JSON.stringify({ start: "08:00", end: "18:00" }),
    );
    const waiting = makeItem("old", new Date(2026, 11, 2).toISOString(), {
      direction: "waiting_on_other",
    });
    publish(waiting);
    harness.start(100);
    const routine = makeItem("a", start.toISOString(), { title: "Private mail" });
    const completed = makeItem("b", start.toISOString());
    const upcoming = makeItem("c", start.toISOString(), {
      dueAt: new Date(2026, 11, 3, 7, 59).toISOString(),
    });
    const attention = {
      ...waiting,
      direction: "needs_me" as const,
      attentionAt: start.toISOString(),
      title: "Refund arrived",
    };
    publish(routine, completed, upcoming, attention);
    await vi.advanceTimersByTimeAsync(100);
    expect(state.toastAdd).not.toHaveBeenCalled();
    expect(JSON.stringify(window.localStorage)).not.toContain("Private mail");
    harness.start(100);
    publish(routine, { ...completed, status: "done" }, upcoming, attention);
    await vi.advanceTimersByTimeAsync(59_900);
    expect(state.toastAdd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ description: "c" }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.toastAdd).toHaveBeenCalledTimes(2);
    expect(state.toastAdd).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "2 new open items" }),
    );
    harness.start(100);
    await vi.advanceTimersByTimeAsync(500);
    expect(state.toastAdd).toHaveBeenCalledTimes(2);
  });

  it("discards deferred arrivals on a page visit even if the seen watermark stays unchanged across restart", async () => {
    using _timers = fakeTimers();
    using harness = createHarness();
    const start = new Date(2026, 11, 3, 7, 59);
    vi.setSystemTime(start);
    window.localStorage.setItem(
      notificationHoursKey(ENV_PRIMARY),
      JSON.stringify({ start: "08:00", end: "18:00" }),
    );
    const publish = (...items: OpenItem[]) =>
      harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items }));
    const item = makeItem("routine", start.toISOString());
    const key = delayedKey(ENV_PRIMARY);
    publish();
    harness.start(100);
    publish(item);
    await vi.advanceTimersByTimeAsync(100);
    expect(window.localStorage.getItem(key)).toBe(JSON.stringify([[item.id, start.getTime()]]));

    // Focus the page without a route event so the batch flush itself must discard the arrivals.
    state.pathname = "/open-items";
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(100);
    expect(window.localStorage.getItem(key)).toBeNull();
    state.pathname = "/threads/1";
    harness.start(100);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readOpenItemsLastSeenAt(ENV_PRIMARY)).toBe(0);
    expect(state.toastAdd).not.toHaveBeenCalled();

    publish({ ...item, attentionAt: new Date(2026, 11, 3, 8).toISOString() });
    await vi.advanceTimersByTimeAsync(100);
    expect(state.toastAdd).toHaveBeenCalledTimes(1);
  });

  it("keeps hours and Now overrides on the right machine and drops alerts after review", async () => {
    using _timers = fakeTimers();
    const remote = EnvironmentId.make("remote");
    using harness = createHarness([ENV_PRIMARY, remote]);
    const noon = new Date(2026, 11, 3, 12);
    vi.setSystemTime(noon);
    window.localStorage.setItem(
      notificationHoursKey(ENV_PRIMARY),
      JSON.stringify({ start: "13:00", end: "18:00" }),
    );
    window.localStorage.setItem(
      OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY,
      JSON.stringify({
        [openItemSelectionKey(ENV_PRIMARY, OpenItemId.make("important"))]: {
          priority: "now",
          updatedAt: noon.getTime(),
        },
      }),
    );
    const publish = (id: EnvironmentId, ...items: OpenItem[]) =>
      harness.registry.set(openItemsAtom(id), AsyncResult.success({ items }));
    publish(ENV_PRIMARY);
    publish(remote);
    harness.start(100);
    publish(
      ENV_PRIMARY,
      makeItem("important", noon.toISOString()),
      makeItem("routine", noon.toISOString()),
    );
    publish(remote, makeItem("routine", noon.toISOString(), { title: "Remote item" }));
    await vi.advanceTimersByTimeAsync(100);
    expect(state.toastAdd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "2 new open items", description: "important and 1 more" }),
    );
    markOpenItemsSeen(ENV_PRIMARY, noon.getTime());
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(state.toastAdd).toHaveBeenCalledTimes(1);
  });

  it("alerts once on a new follow-up and rechecks overnight hours when preferences change", async () => {
    using _timers = fakeTimers();
    using harness = createHarness();
    const noon = new Date(2026, 11, 3, 12);
    vi.setSystemTime(noon);
    const publish = (item: OpenItem) =>
      harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [item] }));
    const key = notificationHoursKey(ENV_PRIMARY);
    window.localStorage.setItem(key, JSON.stringify({ start: "20:00", end: "06:00" }));
    const old = makeItem("old", new Date(2026, 11, 1).toISOString());
    publish(old);
    harness.start(100);
    const followUp = { ...old, attentionAt: noon.toISOString() };
    publish(followUp);
    await vi.advanceTimersByTimeAsync(100);
    expect(state.toastAdd).not.toHaveBeenCalled();
    window.localStorage.setItem(key, JSON.stringify({ start: "11:00", end: "06:00" }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
    await vi.advanceTimersByTimeAsync(100);
    expect(state.toastAdd).toHaveBeenCalledTimes(1);
    publish({ ...followUp, updatedAt: new Date(noon.getTime() + 200).toISOString() });
    await vi.advanceTimersByTimeAsync(100);
    expect(state.toastAdd).toHaveBeenCalledTimes(1);
  });

  it("does not auto-pin or subscribe when the device history is unreadable", () => {
    using harness = createHarness();
    state.setup = "unavailable";
    harness.start(0);
    expect(state.save).toBeUndefined();
    expect(harness.registry.getNodes().get(openItemsAtom(ENV_PRIMARY))?.listeners.size ?? 0).toBe(
      0,
    );
  });

  it("pins the only paired server before watching and never broadens on later connection", async () => {
    using harness = createHarness();
    state.setup = "pending";
    state.inApp = false;
    state.mode = "off";
    harness.start(0);
    await state.save;
    expect(state.selection).toBe(ENV_PRIMARY);
    const remote = EnvironmentId.make("remote");
    const both = [ENV_PRIMARY, remote];
    harness.registry.set(pairedIdsAtom, both);
    harness.registry.set(
      serverConfigsAtom,
      new Map(both.map((id) => [id, { settings: { openItemsEnabled: true } }])),
    );
    harness.registry.set(connectedIdsAtom, both);
    state.inApp = true;
    for (const listener of state.settingsListeners) listener();
    expect(harness.registry.getNodes().get(openItemsAtom(ENV_PRIMARY))?.listeners.size).toBe(1);
    expect(harness.registry.getNodes().get(openItemsAtom(remote))?.listeners.size ?? 0).toBe(0);
  });

  it("waits for a choice on a fresh device even if just one of two paired servers is online", () => {
    using harness = createHarness([ENV_PRIMARY, EnvironmentId.make("remote")]);
    harness.registry.set(connectedIdsAtom, [ENV_PRIMARY]);
    state.setup = "pending";
    harness.start(0);
    expect(state.save).toBeUndefined();
    expect(harness.registry.getNodes().get(openItemsAtom(ENV_PRIMARY))?.listeners.size ?? 0).toBe(
      0,
    );
  });

  it("waits for hydration and watches only the pinned environment until explicitly unpinned", () => {
    const remote = EnvironmentId.make("remote");
    const both = [ENV_PRIMARY, remote];
    using harness = createHarness(both);
    const { registry } = harness;
    const enabled = registry.get(serverConfigsAtom);
    const watched = () =>
      both.filter((id) => registry.getNodes().get(openItemsAtom(id))?.listeners.size);
    state.hydrated = false;
    harness.start(0);
    expect(watched()).toEqual([]);

    state.selection = remote;
    for (const listener of state.settingsListeners) listener();
    expect(watched()).toEqual([]);
    state.hydrated = true;
    for (const listener of state.hydrationListeners) listener();
    expect(watched()).toEqual([remote]);

    registry.set(connectedIdsAtom, [ENV_PRIMARY]);
    expect(watched()).toEqual([]);
    registry.set(connectedIdsAtom, both);
    expect(watched()).toEqual([remote]);
    registry.set(
      serverConfigsAtom,
      new Map([...enabled, [remote, { settings: { openItemsEnabled: false } }]]),
    );
    expect(watched()).toEqual([]);

    state.selection = null;
    for (const listener of state.settingsListeners) listener();
    expect(watched()).toEqual([ENV_PRIMARY]);
    registry.set(serverConfigsAtom, enabled);
    expect(watched()).toEqual(both);
    state.hydrated = false;
    for (const listener of state.hydrationListeners) listener();
    expect(watched()).toEqual([]);
  });

  it("drops queued, visible and late notices when the device switches lists or disconnects", async () => {
    using _timers = fakeTimers();
    using _notif = stubGlobal("Notification", TestNotification);
    const remote = EnvironmentId.make("remote");
    using harness = createHarness([ENV_PRIMARY, remote]);
    const { registry } = harness;
    const publish = (id: EnvironmentId, ...items: OpenItem[]) =>
      registry.set(openItemsAtom(id), AsyncResult.success({ items }));
    publish(ENV_PRIMARY);
    publish(remote);
    state.mode = "notifications-and-sound";
    state.selection = ENV_PRIMARY;
    harness.start(100);
    const [lateResponse] = registry.ensureNode(openItemsAtom(ENV_PRIMARY)).listeners;
    publish(ENV_PRIMARY, makeItem("visible", "2026-12-03T10:01:00.000Z"));
    state.inApp = false;
    for (const listener of state.settingsListeners) listener();
    state.inApp = true;
    for (const listener of state.settingsListeners) listener();
    expect(registry.ensureNode(openItemsAtom(ENV_PRIMARY)).listeners.has(lateResponse!)).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(state.toastAdd).toHaveBeenCalledTimes(1);
    const shouldPlay = state.sound.mock.calls[0]![1];
    expect(shouldPlay()).toBe(true);

    publish(ENV_PRIMARY, makeItem("queued", "2026-12-03T10:02:00.000Z"));
    state.selection = remote;
    for (const listener of state.settingsListeners) listener();
    expect(state.toastClose).toHaveBeenCalledWith("toast-1");
    expect(shouldPlay()).toBe(false);
    lateResponse!();
    publish(ENV_PRIMARY, makeItem("late", "2026-12-03T10:03:00.000Z"));
    lateResponse!();
    await vi.advanceTimersByTimeAsync(100);
    expect(state.toastAdd).toHaveBeenCalledTimes(1);
    expect(state.sound).toHaveBeenCalledTimes(1);

    state.hasFocus = false;
    publish(remote, makeItem("personal", "2026-12-03T10:04:00.000Z"));
    await vi.advanceTimersByTimeAsync(100);
    expect(TestNotification.sent[0]?.options?.body).toBe("personal");
    publish(remote, makeItem("pending", "2026-12-03T10:05:00.000Z"));
    registry.set(connectedIdsAtom, [ENV_PRIMARY]);
    await vi.advanceTimersByTimeAsync(100);
    expect(TestNotification.sent[0]?.close).toHaveBeenCalledTimes(1);
    expect(TestNotification.sent).toHaveLength(1);
    TestNotification.sent[0]?.dispatchEvent(new Event("click"));
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("batches new needs-me arrivals into one in-app toast without notifying on baseline", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-12-03T10:00:00.000Z"));
    using _notif = stubGlobal("Notification", TestNotification);
    using harness = createHarness();

    const existing = makeItem("existing", "2026-12-03T09:00:00.000Z", { title: "Existing item" });
    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [existing] }));

    harness.start(500);
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.toastAdd).not.toHaveBeenCalled();

    const fresh1 = makeItem("fresh-1", "2026-12-03T10:01:00.000Z", { title: "Review CVE email" });
    const fresh2 = makeItem("fresh-2", "2026-12-03T10:02:00.000Z", {
      title: "Approve rollout PR",
    });
    const waiting = makeItem("wait-1", "2026-12-03T10:02:30.000Z", {
      title: "Waiting on vendor",
      direction: "waiting_on_other",
    });

    harness.registry.set(
      openItemsAtom(ENV_PRIMARY),
      AsyncResult.success({ items: [existing, fresh1] }),
    );
    harness.registry.set(
      openItemsAtom(ENV_PRIMARY),
      AsyncResult.success({ items: [existing, fresh1, fresh2, waiting] }),
    );
    expect(state.toastAdd).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(state.toastAdd).toHaveBeenCalledTimes(1);
    const toastArg = state.toastAdd.mock.calls[0]?.[0] as {
      readonly title: string;
      readonly description: string;
      readonly actionProps: { readonly onClick: () => void };
    };
    expect(toastArg.title).toBe("2 new open items");
    expect(toastArg.description).toBe("Approve rollout PR and 1 more");

    toastArg.actionProps.onClick();
    expect(state.navigate).toHaveBeenCalledWith({ to: "/open-items" });
    expect(state.toastClose).toHaveBeenCalledWith("toast-1");
  });

  it("emits a desktop notification when backgrounded and closes it when marked seen", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-12-03T10:00:00.000Z"));
    using _notif = stubGlobal("Notification", TestNotification);
    using _bridge = stubGlobal("desktopBridge", { revealWindow: state.revealWindow });
    using harness = createHarness();

    state.hasFocus = false;
    state.visibilityState = "hidden";
    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [] }));

    harness.start(250);

    const cve = makeItem("cve-1", "2026-12-03T10:05:00.000Z", {
      title: "PSIRT CVE advisory",
    });
    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [cve] }));
    await vi.advanceTimersByTimeAsync(250);

    expect(state.toastAdd).not.toHaveBeenCalled();
    expect(TestNotification.sent).toHaveLength(1);
    expect(TestNotification.sent[0]?.title).toBe("New open item");
    expect(TestNotification.sent[0]?.options?.body).toBe("PSIRT CVE advisory");

    TestNotification.sent[0]?.dispatchEvent(new Event("click"));
    expect(state.revealWindow).toHaveBeenCalledTimes(1);
    expect(state.navigate).toHaveBeenCalledWith({ to: "/open-items" });

    // A second notification closes when open items are marked seen.
    const second = makeItem("cve-2", "2026-12-03T10:06:00.000Z", { title: "Follow up on bug" });
    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [cve, second] }));
    await vi.advanceTimersByTimeAsync(250);
    expect(TestNotification.sent).toHaveLength(2);
    const remote = EnvironmentId.make("remote");
    harness.registry.set(
      serverConfigsAtom,
      new Map([
        [ENV_PRIMARY, { settings: { openItemsEnabled: true } }],
        [remote, { settings: { openItemsEnabled: true } }],
      ]),
    );
    harness.registry.set(connectedIdsAtom, [ENV_PRIMARY, remote]);
    harness.registry.set(
      openItemsAtom(remote),
      AsyncResult.success({ items: [makeItem("remote-existing", "2026-12-03T10:07:00.000Z")] }),
    );
    expect(TestNotification.sent[1]?.close).not.toHaveBeenCalled();
    markOpenItemsSeen(ENV_PRIMARY, Date.parse("2026-12-03T10:07:00.000Z"));
    expect(TestNotification.sent[1]?.close).toHaveBeenCalledTimes(1);
  });

  it("suppresses notifications while actively viewing /open-items", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-12-03T10:00:00.000Z"));
    using _notif = stubGlobal("Notification", TestNotification);
    using harness = createHarness();

    state.pathname = "/open-items";
    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [] }));

    harness.start(100);
    const fresh = makeItem("live-1", "2026-12-03T10:05:00.000Z", {
      title: "Arrived while viewing",
    });
    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [fresh] }));
    await vi.advanceTimersByTimeAsync(200);

    expect(state.toastAdd).not.toHaveBeenCalled();
    expect(TestNotification.sent).toHaveLength(0);
  });

  it("does not notify when an arriving open item is already in progress", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-12-03T10:00:00.000Z"));
    using harness = createHarness();

    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [] }));
    harness.start(100);

    const active = makeItem("ip-arrival", "2026-12-03T10:05:00.000Z", {
      title: "Already started item",
      inProgressAt: "2026-12-03T10:05:00.000Z",
    });
    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [active] }));
    await vi.advanceTimersByTimeAsync(200);

    expect(state.toastAdd).not.toHaveBeenCalled();
  });
});
