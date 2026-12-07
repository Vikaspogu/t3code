import {
  EnvironmentId,
  OpenItemId,
  ScheduledTaskId,
  type OpenItem,
  type OpenItemListResult,
} from "@t3tools/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";

const primaryEnv = EnvironmentId.make("primary");
const remoteEnv = EnvironmentId.make("remote-vm");

const state = vi.hoisted(() => ({
  primaryEnabled: true,
  connectedIds: [] as Array<EnvironmentId>,
  serverConfigs: new Map<
    EnvironmentId,
    { readonly settings: { readonly openItemsEnabled: boolean } }
  >(),
  resultsByEnv: new Map<EnvironmentId, AsyncResult.AsyncResult<OpenItemListResult, unknown>>(),
  updateCalls: [] as Array<{ environmentId: EnvironmentId; input: unknown }>,
  deleteCalls: [] as Array<{ environmentId: EnvironmentId; input: unknown }>,
  addCalls: [] as Array<{ environmentId: EnvironmentId; input: unknown }>,
  addCmd: Symbol("add"),
  updateCmd: Symbol("update"),
  deleteCmd: Symbol("delete"),
}));

vi.mock(import("../hooks/useSettings"), () => ({
  usePrimarySettings: (() => state.primaryEnabled) as never,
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
      openItemsLive: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
        Atom.make(() => state.resultsByEnv.get(environmentId) ?? AsyncResult.initial(true)),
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
      if (command.__cmd === state.addCmd) state.addCalls.push(payload);
      if (command.__cmd === state.updateCmd) state.updateCalls.push(payload);
      if (command.__cmd === state.deleteCmd) state.deleteCalls.push(payload);
      return { _tag: "Success" as const, value: undefined };
    }) as never,
}));

import { useOpenItemActions, useOpenItems } from "./openItems";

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
  it("reports isPending false once a live streaming snapshot arrives", async () => {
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
    state.primaryEnabled = true;
    state.connectedIds = [primaryEnv, remoteEnv];
    state.serverConfigs = new Map([
      [primaryEnv, { settings: { openItemsEnabled: true } }],
      [remoteEnv, { settings: { openItemsEnabled: true } }],
    ]);
    state.updateCalls = [];
    state.deleteCalls = [];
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
