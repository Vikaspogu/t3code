import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, type OpenItem, OpenItemId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../../test/render";
import { markOpenItemsSeen } from "../../state/openItemsSeen";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: true,
  toastAdd: vi.fn((_args: unknown) => "toast-1"),
  toastClose: vi.fn(),
  sound: vi.fn(),
  navigate: vi.fn(),
  revealWindow: vi.fn(async () => {}),
  settingsListeners: new Set<() => void>(),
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
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));

vi.mock(import("../../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
}));

import { startOpenItemsNotifications } from "./OpenItemsNotificationCoordinator";

const ENV_PRIMARY = EnvironmentId.make("primary");
const connectedIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
const serverConfigsAtom = Atom.make<
  ReadonlyMap<EnvironmentId, { readonly settings: { readonly openItemsEnabled: boolean } }>
>(new Map());
const openItemsAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<OpenItem> }, unknown>>(
    AsyncResult.initial(),
  ),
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
        return { pathname: state.pathname };
      },
    },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      state.routerListeners.add(listener);
      return () => state.routerListeners.delete(listener);
    },
  } as unknown as AnyRouter;
}

function createHarness() {
  window.localStorage.clear();
  const registry = AtomRegistry.make();
  TestNotification.sent = [];
  TestNotification.permission = "granted";
  state.mode = "notifications";
  state.inApp = true;
  state.pathname = "/threads/1";
  state.hasFocus = true;
  state.visibilityState = "visible";
  state.toastAdd.mockClear();
  state.toastClose.mockClear();
  state.sound.mockClear();
  state.navigate.mockClear();
  state.revealWindow.mockClear();
  state.settingsListeners.clear();
  state.routerListeners.clear();

  const origHasFocus = document.hasFocus.bind(document);
  vi.spyOn(document, "hasFocus").mockImplementation(() => state.hasFocus);
  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state.visibilityState,
  });

  registry.set(connectedIdsAtom, [ENV_PRIMARY]);
  registry.set(
    serverConfigsAtom,
    new Map([[ENV_PRIMARY, { settings: { openItemsEnabled: true } }]]),
  );
  registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.initial());

  let stop: (() => void) | null = null;
  return {
    registry,
    start(batchDelayMs: number) {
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
  it("batches new needs-me arrivals into one in-app toast without notifying on baseline", () => {
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-12-03T10:00:00.000Z"));
    using _notif = stubGlobal("Notification", TestNotification);
    using harness = createHarness();

    const existing = makeItem("existing", "2026-12-03T09:00:00.000Z", { title: "Existing item" });
    harness.registry.set(openItemsAtom(ENV_PRIMARY), AsyncResult.success({ items: [existing] }));

    harness.start(500);
    vi.advanceTimersByTime(1000);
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

    vi.advanceTimersByTime(500);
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

  it("emits a desktop notification when backgrounded and closes it when marked seen", () => {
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
    vi.advanceTimersByTime(250);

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
    vi.advanceTimersByTime(250);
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

  it("suppresses notifications while actively viewing /open-items", () => {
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
    vi.advanceTimersByTime(200);

    expect(state.toastAdd).not.toHaveBeenCalled();
    expect(TestNotification.sent).toHaveLength(0);
  });

  it("does not notify when an arriving open item is already in progress", () => {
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
    vi.advanceTimersByTime(200);

    expect(state.toastAdd).not.toHaveBeenCalled();
  });
});
