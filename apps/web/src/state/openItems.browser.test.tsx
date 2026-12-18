import {
  EnvironmentId,
  OpenItemId,
  ScheduledTaskId,
  type OpenItem,
  type OpenItemListResult,
} from "@t3tools/contracts";
import { RegistryProvider } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";

const primaryEnv = EnvironmentId.make("primary");
const remoteEnv = EnvironmentId.make("remote-vm");

const state = vi.hoisted(() => ({
  primaryEnabled: true,
  selection: null as EnvironmentId | null,
  hydration: "ready" as "pending" | "retrying" | "failed" | "ready",
  subscriptions: new Set<EnvironmentId>(),
  connectedIds: [] as Array<EnvironmentId>,
  serverConfigs: new Map<
    EnvironmentId,
    { readonly settings: { readonly openItemsEnabled: boolean } }
  >(),
  resultsByEnv: new Map<EnvironmentId, AsyncResult.AsyncResult<OpenItemListResult, unknown>>(),
  updateCalls: [] as Array<{ environmentId: EnvironmentId; input: unknown }>,
  deleteCalls: [] as Array<{ environmentId: EnvironmentId; input: unknown }>,
  addCalls: [] as Array<{ environmentId: EnvironmentId; input: unknown }>,
  holdAdd: null as Promise<void> | null,
  addResult: null as Promise<boolean> | null,
  addCmd: Symbol("add"),
  updateCmd: Symbol("update"),
  deleteCmd: Symbol("delete"),
  importCmd: Symbol("import"),
  saveInbox: vi.fn(),
}));

vi.mock(import("../hooks/useSettings"), () => ({
  usePrimarySettings: (() => state.primaryEnabled) as never,
  useClientSettings: (() => state.selection) as never,
  useClientSettingsHydrationStatus: () => state.hydration,
}));

vi.mock(import("./entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: () => state.serverConfigs as never,
}));

vi.mock(import("./environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => primaryEnv,
  useConnectedEnvironmentIds: () => state.connectedIds,
}));

vi.mock(import("./server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      openItemsPreferencesAcross: (key: string) =>
        Atom.make(
          new Map(
            JSON.parse(key).map((id: EnvironmentId) => [
              id,
              { writable: true, priorities: new Map(), reviewed: new Map() },
            ]),
          ),
        ),
      updateOpenItemsPreferences: { __cmd: state.importCmd },
      openItemsLive: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
        Atom.make(() => {
          state.subscriptions.add(environmentId);
          return state.resultsByEnv.get(environmentId) ?? AsyncResult.initial(true);
        }),
      addOpenItem: {
        __cmd: state.addCmd,
        permissionAtom: () => Atom.make(() => true),
      },
      updateOpenItem: {
        __cmd: state.updateCmd,
        permissionAtom: () => Atom.make(() => true),
      },
      deleteOpenItem: {
        __cmd: state.deleteCmd,
        permissionAtom: () => Atom.make(() => true),
      },
    },
  } as never;
});

vi.mock(import("./use-atom-command"), () => ({
  useAtomCommand: ((command: { __cmd?: symbol }) =>
    async (payload: { environmentId: EnvironmentId; input: unknown }) => {
      if (command.__cmd === state.importCmd) return state.saveInbox(payload);
      if (command.__cmd === state.addCmd) {
        state.addCalls.push(payload);
        await state.holdAdd;
      }
      if (command.__cmd === state.updateCmd) state.updateCalls.push(payload);
      if (command.__cmd === state.deleteCmd) state.deleteCalls.push(payload);
      return { _tag: "Success" as const, value: undefined };
    }) as never,
}));

import { useCanAddOpenItem, useOpenItemActions, useOpenItems } from "./openItems";
import { useOpenItemPreferences } from "./openItemsPreferences";

const makeItem = (id: string, title: string): OpenItem => ({
  id: OpenItemId.make(id),
  title,
  direction: "needs_me",
  status: "open",
  dueAt: null,
  snoozedUntil: null,
  threadId: null,
  source: null,
  createdAt: "2026-12-07T10:00:00.000Z",
  updatedAt: "2026-12-07T10:00:00.000Z",
  closedAt: null,
});

function Probe() {
  const openItems = useOpenItems();
  const canAdd = useCanAddOpenItem();
  const actions = useOpenItemActions(
    openItems.environmentId,
    openItems.itemEnvironmentById,
    openItems.environmentIds,
  );
  return (
    <div>
      <output data-testid="probe">
        {JSON.stringify({
          isPending: openItems.isPending,
          itemCount: openItems.items.length,
          sourceHealthCount: openItems.sourceHealth.length,
          hasError: openItems.error !== null,
          environmentIds: openItems.environmentIds,
          itemOwners: Object.fromEntries(openItems.itemEnvironmentById),
        })}
      </output>
      <output data-testid="availability">
        {openItems.unavailable ? "Unavailable" : canAdd ? "Can add" : "Cannot add"}
      </output>
      <button
        type="button"
        onClick={() => {
          state.addResult = actions.add({ title: "Manual", direction: "needs_me" });
        }}
      >
        Add
      </button>
      <button
        type="button"
        onClick={() => void actions.update({ id: OpenItemId.make("remote-1"), status: "done" })}
      >
        Complete remote
      </button>
      <button type="button" onClick={() => void actions.remove(OpenItemId.make("remote-1"))}>
        Remove remote
      </button>
    </div>
  );
}

describe("useOpenItems", () => {
  it("retries a lost inbox import on reconnect and stops after acknowledgement", async () => {
    const key = "t3code:open-items:reviews:v1";
    const marker = `t3code:open-items:imported:v1:${remoteEnv}`;
    const reviewed = { [remoteEnv]: { reminder: "v1" }, [primaryEnv]: { other: "v2" } };
    localStorage.setItem(key, JSON.stringify(reviewed));
    state.saveInbox
      .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt(1)))
      .mockResolvedValue(AsyncResult.success(undefined));
    function Inbox({ connected }: { connected: boolean }) {
      useOpenItemPreferences(connected ? [remoteEnv] : [], [], () => null);
      return null;
    }
    try {
      await using screen = await render(<Inbox connected />);
      expect(state.saveInbox).toHaveBeenCalledExactlyOnceWith({
        environmentId: remoteEnv,
        input: {
          kind: "import",
          preferences: {
            reviewed: [{ id: "reminder", revision: "v1" }],
            views: [],
            rules: [],
            priorities: [],
          },
        },
      });
      expect(localStorage.getItem(marker)).toBeNull();
      await screen.rerender(<Inbox connected={false} />);
      await screen.rerender(<Inbox connected />);
      expect(localStorage.getItem(marker)).toBe("true");
      await screen.rerender(<Inbox connected />);
      expect(state.saveInbox).toHaveBeenCalledTimes(2);
    } finally {
      localStorage.removeItem(key);
      localStorage.removeItem(marker);
    }
  });

  function resetState() {
    state.selection = null;
    state.hydration = "ready";
    state.subscriptions.clear();
    state.updateCalls = [];
    state.deleteCalls = [];
    state.addCalls = [];
    state.holdAdd = null;
    state.addResult = null;
  }

  it("waits for hydration, then reads and writes only on the pin and drops stale item targets on change", async () => {
    resetState();
    state.connectedIds = [primaryEnv, remoteEnv];
    state.serverConfigs = new Map([
      [primaryEnv, { settings: { openItemsEnabled: true } }],
      [remoteEnv, { settings: { openItemsEnabled: true } }],
    ]);
    state.resultsByEnv = new Map([
      [primaryEnv, AsyncResult.success({ items: [makeItem("local-1", "Local")] })],
      [remoteEnv, AsyncResult.success({ items: [makeItem("remote-1", "Remote")] })],
    ]);
    const probe = () => (
      <RegistryProvider>
        <Probe />
      </RegistryProvider>
    );
    state.hydration = "pending";
    await using screen = await render(probe());
    const availability = screen.getByTestId("availability");
    await expect.element(availability).toHaveTextContent("Cannot add");
    state.hydration = "failed";
    await screen.rerender(probe());
    await expect.element(availability).toHaveTextContent("Unavailable");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(state.addCalls).toEqual([]);
    state.hydration = "retrying";
    await screen.rerender(probe());
    expect(state.subscriptions.size).toBe(0);

    state.selection = remoteEnv;
    state.hydration = "ready";
    await screen.rerender(probe());
    await expect.element(availability).toHaveTextContent("Can add");
    await expect
      .element(screen.getByTestId("probe"))
      .toHaveTextContent(
        '{"isPending":false,"itemCount":1,"sourceHealthCount":0,"hasError":false,"environmentIds":["remote-vm"],"itemOwners":{"remote-1":"remote-vm"}}',
      );
    expect([...state.subscriptions]).toEqual([remoteEnv]);
    const request = Promise.withResolvers<void>();
    state.holdAdd = request.promise;
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(state.addCalls).toEqual([
      { environmentId: remoteEnv, input: { title: "Manual", direction: "needs_me" } },
    ]);

    state.connectedIds = [primaryEnv];
    await screen.rerender(probe());
    await expect.element(availability).toHaveTextContent("Unavailable");
    request.resolve();
    expect(await state.addResult).toBe(false);
    state.connectedIds = [primaryEnv, remoteEnv];
    await screen.rerender(probe());
    await expect.element(availability).toHaveTextContent("Can add");
    expect([...state.subscriptions]).toEqual([remoteEnv]);
    state.selection = primaryEnv;
    await screen.rerender(probe());
    await expect
      .element(screen.getByTestId("probe"))
      .toHaveTextContent(
        '{"isPending":false,"itemCount":1,"sourceHealthCount":0,"hasError":false,"environmentIds":["primary"],"itemOwners":{"local-1":"primary"}}',
      );
    await userEvent.click(screen.getByRole("button", { name: "Complete remote" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove remote" }));
    expect(state.updateCalls).toEqual([]);
    expect(state.deleteCalls).toEqual([]);
  });

  it.each(["disconnected", "disabled", "removed"])(
    "never falls back when the pin is %s",
    async (reason) => {
      resetState();
      state.selection = remoteEnv;
      state.connectedIds = reason === "disabled" ? [primaryEnv, remoteEnv] : [primaryEnv];
      state.serverConfigs = new Map([
        [primaryEnv, { settings: { openItemsEnabled: true } }],
        [remoteEnv, { settings: { openItemsEnabled: reason !== "disabled" } }],
      ]);
      if (reason === "removed") state.serverConfigs.delete(remoteEnv);
      await using screen = await render(
        <RegistryProvider>
          <Probe />
        </RegistryProvider>,
      );
      expect(state.subscriptions.size).toBe(0);
      await expect.element(screen.getByTestId("availability")).toHaveTextContent("Unavailable");
      await userEvent.click(screen.getByRole("button", { name: "Add" }));
      expect(state.addCalls).toEqual([]);
    },
  );

  it("reports isPending false once a live streaming snapshot arrives", async () => {
    resetState();
    state.primaryEnabled = true;
    state.connectedIds = [primaryEnv];
    state.serverConfigs = new Map([[primaryEnv, { settings: { openItemsEnabled: true } }]]);
    state.resultsByEnv = new Map([[primaryEnv, AsyncResult.initial(true)]]);
    {
      await using screen = await render(
        <RegistryProvider>
          <Probe />
        </RegistryProvider>,
      );
      await expect
        .element(screen.getByTestId("probe"))
        .toHaveTextContent(
          '{"isPending":true,"itemCount":0,"sourceHealthCount":0,"hasError":false,"environmentIds":["primary"],"itemOwners":{}}',
        );
    }

    state.resultsByEnv = new Map([
      [
        primaryEnv,
        AsyncResult.success({ items: [], transitions: [], sourceHealth: [] }, { waiting: true }),
      ],
    ]);
    {
      await using screen = await render(
        <RegistryProvider>
          <Probe />
        </RegistryProvider>,
      );
      await expect
        .element(screen.getByTestId("probe"))
        .toHaveTextContent(
          '{"isPending":false,"itemCount":0,"sourceHealthCount":0,"hasError":false,"environmentIds":["primary"],"itemOwners":{}}',
        );
    }
  });

  it("stays pending while disconnected before any snapshot arrives", async () => {
    resetState();
    state.primaryEnabled = true;
    state.connectedIds = [];
    state.serverConfigs = new Map();
    state.resultsByEnv = new Map();
    await using screen = await render(
      <RegistryProvider>
        <Probe />
      </RegistryProvider>,
    );
    await expect
      .element(screen.getByTestId("probe"))
      .toHaveTextContent(
        '{"isPending":true,"itemCount":0,"sourceHealthCount":0,"hasError":false,"environmentIds":[],"itemOwners":{}}',
      );
  });

  it("merges items and sourceHealth across connected environments and routes writes to each item owner", async () => {
    resetState();
    state.primaryEnabled = true;
    state.connectedIds = [primaryEnv, remoteEnv];
    state.serverConfigs = new Map([
      [primaryEnv, { settings: { openItemsEnabled: true } }],
      [remoteEnv, { settings: { openItemsEnabled: true } }],
    ]);
    state.resultsByEnv = new Map([
      [
        primaryEnv,
        AsyncResult.success(
          { items: [makeItem("local-1", "Local task")], transitions: [], sourceHealth: [] },
          { waiting: true },
        ),
      ],
      [
        remoteEnv,
        AsyncResult.success(
          {
            items: [makeItem("remote-1", "Remote Outlook item")],
            transitions: [],
            sourceHealth: [
              {
                scheduledTaskId: ScheduledTaskId.make("task-remote"),
                source: "slack",
                lastSuccessAt: null,
                consecutiveFailures: 1,
                nextAllowedAt: "2026-12-07T17:32:39.184Z",
                lastError: "rate_limited",
              },
            ],
          },
          { waiting: true },
        ),
      ],
    ]);

    await using screen = await render(
      <RegistryProvider>
        <Probe />
      </RegistryProvider>,
    );
    await expect
      .element(screen.getByTestId("probe"))
      .toHaveTextContent(
        '{"isPending":false,"itemCount":2,"sourceHealthCount":1,"hasError":false,"environmentIds":["primary","remote-vm"],"itemOwners":{"local-1":"primary","remote-1":"remote-vm"}}',
      );

    await userEvent.click(screen.getByRole("button", { name: "Complete remote" }));
    expect(state.updateCalls).toEqual([
      { environmentId: remoteEnv, input: { id: OpenItemId.make("remote-1"), status: "done" } },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Remove remote" }));
    expect(state.deleteCalls).toEqual([
      { environmentId: remoteEnv, input: { id: OpenItemId.make("remote-1") } },
    ]);
  });
});
