import { openItemsEnvironmentIds } from "@t3tools/client-runtime/state/open-items";
import {
  EnvironmentId,
  OpenItemId,
  ScheduledTaskId,
  type OpenItem,
  type OpenItemTransition,
  type ScheduledTask,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import {
  mergeOpenItemsResults,
  openItemSections,
  openItemSourceUrl,
  openItemsSourceTasks,
  openItemsThisWeek,
} from "./open-items-environments";

const openItem = (id: string, patch: Partial<OpenItem> = {}): OpenItem => ({
  id: OpenItemId.make(id),
  title: id,
  direction: "needs_me",
  status: "open",
  dueAt: null,
  snoozedUntil: null,
  threadId: null,
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
  closedAt: null,
  ...patch,
});

it("limits connected, enabled environments to the pin unless the device is unpinned", () => {
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const disabled = EnvironmentId.make("disabled");
  const disconnected = EnvironmentId.make("disconnected");
  const noConfig = EnvironmentId.make("no-config");
  const enabledConfig = { settings: { openItemsEnabled: true } };
  const configs = new Map([
    [laptop, enabledConfig],
    [server, enabledConfig],
    [disabled, { settings: { openItemsEnabled: false } }],
    [disconnected, enabledConfig],
  ]);

  const connected = [laptop, disabled, noConfig, server];
  expect(openItemsEnvironmentIds(connected, configs, null)).toEqual([laptop, server]);
  expect(openItemsEnvironmentIds(connected, configs, server)).toEqual([server]);
  for (const pin of [disabled, disconnected, noConfig, undefined]) {
    expect(openItemsEnvironmentIds(connected, configs, pin)).toEqual([]);
  }
});

const personal = EnvironmentId.make("personal");
const work = EnvironmentId.make("work");
const preference = Atom.make<"loading" | "unavailable" | "setup" | { selection: EnvironmentId }>(
  "loading",
);
const connected = Atom.make([personal]);
const configs = Atom.make(
  new Map([personal, work].map((id) => [id, { settings: { openItemsEnabled: true } }])),
);
const catalog = Atom.make({ isReady: true, entries: new Map([[personal, {}]]) });
const opened = vi.fn(({ environmentId }: { environmentId: EnvironmentId }) =>
  Atom.make(AsyncResult.success({ items: [openItem(environmentId)] })),
);
const pin = vi.fn(
  (
    _registry: unknown,
    {
      transform,
    }: {
      transform: (current: { openItemsEnvironmentId: null }) => {
        openItemsEnvironmentId?: EnvironmentId;
      };
    },
  ) => Effect.succeed(transform({ openItemsEnvironmentId: null })),
);

vi.mock("../../connection/catalog", () => ({ environmentCatalog: { catalogValueAtom: catalog } }));
vi.mock("../../state/presentation", () => ({ connectedEnvironmentIdsAtom: connected }));
vi.mock("../../state/preferences", () => ({
  openItemsPreferenceAtom: preference,
  saveMobilePreferences: { run: pin },
  storedMobilePreferencesAtom: Atom.make({}),
}));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: configs,
  serverEnvironment: { openItemsLive: opened },
}));

it("waits for the initial pin and never opens a second server unless explicitly selected", async () => {
  const { openItemsAtom, openItemsEnvironmentIdsAtom, openItemsEnabledAtom } =
    await import("./open-items-state");
  const registry = AtomRegistry.make();
  const unmount = registry.mount(openItemsAtom);
  try {
    for (const value of ["loading", "unavailable", "setup"] as const) {
      registry.set(preference, value);
      expect(registry.get(openItemsAtom).items).toEqual([]);
    }
    expect(pin).toHaveBeenCalledOnce();
    expect(pin.mock.calls[0]?.[1].transform({ openItemsEnvironmentId: null })).toEqual({
      openItemsEnvironmentId: personal,
    });
    expect(opened).not.toHaveBeenCalled();
    registry.set(preference, { selection: personal });
    const first = registry.get(openItemsEnvironmentIdsAtom);
    registry.set(connected, [personal, work]);
    expect(registry.get(openItemsEnvironmentIdsAtom)).toBe(first);
    expect(registry.get(openItemsAtom).items.map((item) => item.title)).toEqual([personal]);
    registry.set(connected, [work]);
    expect(registry.get(openItemsEnabledAtom)).toBe(true);
    expect(registry.get(openItemsAtom).items).toEqual([]);
    expect(opened.mock.calls.map(([args]) => args.environmentId)).toEqual([personal]);
    registry.set(connected, [personal, work]);
    expect(registry.get(openItemsEnvironmentIdsAtom)).not.toBe(first);
    const pendingConfig = new Map(registry.get(configs));
    pendingConfig.delete(personal);
    registry.set(configs, pendingConfig);
    expect(registry.get(openItemsEnabledAtom)).toBe(false);
    registry.set(
      configs,
      new Map(registry.get(configs)).set(personal, { settings: { openItemsEnabled: false } }),
    );
    expect(registry.get(openItemsEnabledAtom)).toBe(false);
    registry.set(preference, { selection: work });
    expect(registry.get(openItemsEnabledAtom)).toBe(true);
    expect(registry.get(openItemsAtom).items.map((item) => item.title)).toEqual([work]);
  } finally {
    unmount();
    registry.dispose();
  }
});

it("keeps cached items but enables inbox features on live streams and disables them on failure", () => {
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const item = (id: string, status: OpenItem["status"]): OpenItem => ({
    id: OpenItemId.make(id),
    title: id,
    direction: "needs_me",
    status,
    dueAt: null,
    snoozedUntil: null,
    threadId: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    closedAt: status === "open" ? null : "2026-03-02T00:00:00.000Z",
  });
  const laptopItem = item("laptop-open", "open");
  const health = {
    scheduledTaskId: ScheduledTaskId.make("scan"),
    source: "slack",
    lastSuccessAt: null,
    consecutiveFailures: 0,
    nextAllowedAt: null,
    lastError: null,
  } as const;
  const cached = (id: string) =>
    AsyncResult.success({
      items: [item(id, "open")],
      inboxFeatures: true,
      monitoringFeatures: true,
      checklistTemplates: [],
      sourceHealth: [health],
    });
  const cause = Cause.fail("offline");
  const transition: OpenItemTransition = {
    id: "t1",
    itemId: OpenItemId.make("server-open"),
    title: "server-open",
    kind: "closed",
    createdAt: "2026-03-02T00:00:00.000Z",
  };

  const merged = mergeOpenItemsResults([
    [laptop, AsyncResult.success({ items: [laptopItem, item("laptop-done", "done")] })],
    [personal, AsyncResult.success({ items: [], inboxFeatures: true, checklistTemplates: [] })],
    [
      server,
      AsyncResult.success({
        items: [item("server-open", "open")],
        transitions: [transition],
        inboxFeatures: true,
        monitoringFeatures: true,
        checklistTemplates: [{ id: laptopItem.id, title: "Trip", steps: ["Confirm"] }],
        sourceHealth: [health],
      }),
    ],
    [EnvironmentId.make("loading"), AsyncResult.initial()],
    [work, AsyncResult.waiting(cached("streaming-open"))],
    [
      EnvironmentId.make("broken"),
      AsyncResult.failure(cause, { previousSuccess: Option.some(cached("broken-open")) }),
    ],
  ]);

  expect(merged.items.map((entry) => entry.id)).toEqual([
    "laptop-open",
    "laptop-done",
    "server-open",
    "streaming-open",
    "broken-open",
  ]);
  expect(merged.environmentIdByItem.get(laptopItem)).toBe(laptop);
  expect([...merged.inboxEnvironments]).toEqual([personal, server, work]);
  expect([...merged.monitoringEnvironments]).toEqual([server, work]);
  expect([...merged.sourceHealthByEnvironment]).toEqual([
    [server, [health]],
    [work, [health]],
  ]);
  expect([...merged.checklistTemplates]).toEqual([
    [personal, []],
    [server, [{ id: laptopItem.id, title: "Trip", steps: ["Confirm"] }]],
    [work, []],
  ]);
  expect(merged.environmentIdByTransition.get(transition)).toBe(server);
  expect(merged.transitions).toEqual([transition]);
  expect(merged.isPending).toBe(true);
  expect(merged.failure).toBe(cause);
});

it("groups needs review into Needs you and snoozed items into Later", () => {
  const now = new Date("2026-03-05T12:00:00.000Z");
  const needsMe = openItem("needs-me");
  const review = openItem("review", { direction: "maybe" });
  const inProgress = openItem("in-progress", {
    direction: "needs_me",
    inProgressAt: "2026-03-05T10:00:00.000Z",
  });
  const inProgressReview = openItem("in-progress-review", {
    direction: "maybe",
    inProgressAt: "2026-03-05T11:00:00.000Z",
  });
  const waiting = openItem("waiting", { direction: "waiting_on_other" });
  const snoozed = openItem("snoozed", { snoozedUntil: "2026-03-06T09:00:00.000Z" });

  const sections = openItemSections(
    [needsMe, review, inProgress, inProgressReview, waiting, snoozed],
    now,
  );

  expect(sections.needsMe).toEqual([needsMe, review]);
  expect(sections.inProgress).toEqual([inProgress, inProgressReview]);
  expect([...sections.needsReview]).toEqual([review]);
  expect(sections.waitingOnOther).toEqual([waiting]);
  expect(sections.later).toEqual([snoozed]);
});

it("only opens HTTPS source links", () => {
  const source = (url: string) =>
    openItem("slack", {
      source: {
        kind: "slack",
        scheduledTaskId: ScheduledTaskId.make("slack-task"),
        conversationKey: "C1",
        messageId: "p1",
        url,
        excerpt: "hi",
      },
    });
  expect(openItemSourceUrl(source("https://acme.slack.com/archives/C1/p1"))).toBe(
    "https://acme.slack.com/archives/C1/p1",
  );
  expect(openItemSourceUrl(source("javascript:alert(1)"))).toBeNull();
  expect(openItemSourceUrl(source("not a url"))).toBeNull();
  expect(openItemSourceUrl(openItem("t3"))).toBeNull();
});

it("shows each current completion once and keeps earlier activity for seven local days", () => {
  const now = new Date(2026, 2, 10, 12);
  const at = (day: number) => new Date(2026, 2, day, 8).toISOString();
  const done = (id: string, day: number) => openItem(id, { status: "done", closedAt: at(day) });
  const event = (
    day: number,
    kind: OpenItemTransition["kind"],
    id = "item",
  ): OpenItemTransition => ({
    id: `${kind}-${day}`,
    itemId: OpenItemId.make(id),
    title: id,
    kind,
    createdAt: at(day),
  });
  const otherHost = event(10, "closed");
  const closeTime = Date.parse(at(8));
  const snapshot = mergeOpenItemsResults([
    [
      personal,
      AsyncResult.success({
        items: [done("old", 3), done("without-event", 4), done("item", 10), done("earlier", 8)],
        transitions: [
          event(3, "closed", "old"),
          event(4, "dismissed", "removed"),
          event(7, "closed"),
          { ...event(8, "closed", "earlier"), createdAt: new Date(closeTime + 1).toISOString() },
          event(9, "reopened"),
          event(10, "closed"),
        ],
      }),
    ],
    [work, AsyncResult.success({ items: [], transitions: [otherHost] })],
  ]);
  const { earlier, activity } = openItemsThisWeek(snapshot, now);
  expect(earlier.map((item) => item.id)).toEqual(["earlier", "without-event"]);
  expect(activity[0]).toBe(otherHost);
  expect(activity.map((entry) => entry.id)).toEqual([
    "closed-10",
    "reopened-9",
    "closed-7",
    "dismissed-4",
  ]);
});

it("lists only scheduled tasks that report Open items", () => {
  const environmentId = EnvironmentId.make("laptop");
  const slack = { id: "slack", openItemsEnabled: true } as unknown as ScheduledTask;
  const plain = { id: "plain" } as unknown as ScheduledTask;

  const snapshot = AsyncResult.success({ tasks: [slack, plain] });
  expect(openItemsSourceTasks([[environmentId, snapshot]])).toEqual([
    { environmentId, task: slack, stale: false },
  ]);
  expect(openItemsSourceTasks([[environmentId, AsyncResult.waiting(snapshot)]])).toEqual([
    { environmentId, task: slack, stale: false },
  ]);
  const failed = AsyncResult.failure(Cause.fail("offline"), {
    previousSuccess: Option.some(snapshot),
  });
  expect(openItemsSourceTasks([[environmentId, failed]])).toEqual([
    { environmentId, task: slack, stale: true },
  ]);
});
