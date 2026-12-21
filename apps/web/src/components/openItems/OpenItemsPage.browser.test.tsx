import "~/index.css";
import {
  EnvironmentId,
  type ProviderRuntimeModeLimit,
  OpenItemId,
  OPEN_ITEM_ARCHIVE_UNTIL,
  type OpenItem,
  type OpenItemAddInput,
  type OpenItemChecklistTemplate,
  type OpenItemSourceHealth,
  type OpenItemsCustomSource,
  type OpenItemsSlackSocketStatus,
  type OpenItemTransition,
  type OpenItemUpdateInput,
  CommandId,
  ProviderDriverKind,
  type ServerProvider,
  type OpenItemWorkState,
  ProviderInstanceId,
  ProjectId,
  type ScheduledTask,
  ScheduledTaskId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { useEffect, useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { OPEN_ITEM_PRIORITY_RULES_KEY } from "./openItemsBoard.logic";
import { ensureLocalApi } from "../../localApi";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { ToastProvider } from "../ui/toast";
import {
  markOpenItemsSeen,
  readOpenItemsLastSeenAt,
  resetOpenItemsLastSeenForTest,
} from "../../state/openItemsSeen";

const state = vi.hoisted(() => ({
  items: [] as Array<OpenItem>,
  environmentIds: null as ReadonlyArray<EnvironmentId> | null,
  loadedEnvironmentIds: null as ReadonlyArray<EnvironmentId> | null,
  inboxFeatureEnvironmentIds: [] as EnvironmentId[],
  monitoringFeatureEnvironmentIds: [] as EnvironmentId[],
  checklistTemplatesByEnvironment: new Map<EnvironmentId, readonly OpenItemChecklistTemplate[]>(),
  itemOwners: new Map<OpenItem, EnvironmentId>(),
  hosts: [] as Array<{ environmentId: EnvironmentId; label: string; isPrimary: boolean }>,
  addTargetEnvironments: [] as Array<EnvironmentId | undefined>,
  transitions: [] as Array<OpenItemTransition>,
  sourceHealth: [] as Array<OpenItemSourceHealth>,
  slackSocket: undefined as OpenItemsSlackSocketStatus | undefined,
  configureSlackCommand: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  disconnectSlackCommand: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  scanCmd: Symbol("scanCmd"),
  scan: vi.fn(async () => ({ _tag: "Success" as const })),
  configureSlackCmd: Symbol("configureSlackCmd"),
  disconnectSlackCmd: Symbol("disconnectSlackCmd"),
  tasks: [] as Array<ScheduledTask>,
  tasksByHost: new Map<string, readonly ScheduledTask[]>(),
  providers: [] as Array<ServerProvider>,
  tasksLoaded: true,
  listeners: new Set<() => void>(),
  now: new Date(2026, 11, 3, 10, 0),
  navigate: vi.fn(),
  startWorkCommand: vi.fn(),
  startWorkCmd: Symbol("startWork"),
  lookupCommand: vi.fn(),
  lookupCmd: Symbol("lookup"),
  searchItems: vi.fn(),
  canWrite: true,
  workResult: null as AsyncResult.AsyncResult<OpenItemWorkState, Error> | null,
  workResults: new Map<string, AsyncResult.AsyncResult<OpenItemWorkState, Error>>(),
  projects: [] as Array<{
    id: ProjectId;
    environmentId: EnvironmentId;
    title: string;
    workspaceRoot: string;
    archivedAt: null;
    isScratch?: true;
    repositoryIdentity?: {
      canonicalKey: string;
      locator: { remoteName: string; remoteUrl: string };
      provider?: "github" | "gitlab";
      origin?: { canonicalKey: string };
    } | null;
  }>,
  limitsByCwd: new Map<
    string,
    Atom.Atom<AsyncResult.AsyncResult<{ limits: ReadonlyArray<ProviderRuntimeModeLimit> }>>
  >(),
  // Set to hold the next store write open, so a test can act while the request is pending.
  hold: null as Promise<void> | null,
  failNextWrite: false,
  lastWrite: null as Promise<boolean> | null,
  threads: [] as Array<Record<string, unknown>>,
  copy: vi.fn(),
  useRealRouter: false,
}));

vi.mock(import("../../state/openItems"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const environmentId = EnvironmentId.make("primary");
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  };
  const commit = (items: Array<OpenItem>) => {
    const hold = state.hold;
    const shouldFail = state.failNextWrite;
    if (shouldFail) {
      state.failNextWrite = false;
    }
    state.lastWrite = (async () => {
      await hold;
      if (shouldFail) {
        return false;
      }
      for (const item of state.items) {
        const host = state.itemOwners.get(item);
        const updated = items.find((entry) => entry.id === item.id);
        if (host && updated) state.itemOwners.set(updated, host);
      }
      state.items = items;
      for (const listener of state.listeners) listener();
      return true;
    })();
    return state.lastWrite;
  };
  const stamp = () => state.now.toISOString();
  return {
    ...(await original()),
    useOpenItems: () => ({
      preferenceEnvironmentIds: [],
      environmentId:
        state.environmentIds === null ? environmentId : (state.environmentIds[0] ?? null),
      canLinkPrimaryThread:
        state.environmentIds === null || state.environmentIds[0] === environmentId,
      unavailable: state.environmentIds?.length === 0,
      environmentIds: state.environmentIds ?? [environmentId],
      enabled: state.environmentIds?.length !== 0,
      inboxFeatureEnvironmentIds: state.inboxFeatureEnvironmentIds,
      monitoringFeatureEnvironmentIds: state.monitoringFeatureEnvironmentIds,
      checklistTemplatesByEnvironment: state.checklistTemplatesByEnvironment,
      itemEnvironmentByObject: useSyncExternalStore(subscribe, () => state.itemOwners),
      transitionEnvironmentByObject: new Map<OpenItemTransition, EnvironmentId>(),
      loadedEnvironmentIds: state.loadedEnvironmentIds ??
        state.environmentIds?.slice(0, 1) ?? [environmentId],
      items: useSyncExternalStore(subscribe, () => state.items),
      itemEnvironmentById: new Map(
        state.items.map((item) => [
          item.id,
          state.itemOwners.get(item) ?? state.environmentIds?.[0] ?? environmentId,
        ]),
      ),
      transitions: state.transitions,
      sourceHealthByEnvironment: new Map([[environmentId, state.sourceHealth]]),
      sourceHealth: state.sourceHealth,
      slackSocket: state.slackSocket,
      slackSocketByEnvironment:
        state.slackSocket !== undefined ? new Map([[environmentId, state.slackSocket]]) : new Map(),
      error: null,
      isPending: false,
    }),
    useOpenItemsClock: () => state.now,
    useOpenItemsSourceHealthClock: () => state.now,
    useOpenItemActions: () => ({
      canWrite: state.canWrite,
      addEnvironmentIds: state.canWrite ? [...(state.environmentIds ?? [environmentId])] : [],
      canWriteItem: () => state.canWrite,
      add: (input: OpenItemAddInput, targetEnvironmentId?: EnvironmentId) => {
        state.addTargetEnvironments.push(targetEnvironmentId);
        return commit([
          ...state.items,
          {
            id: OpenItemId.make(`item-${state.items.length + 1}`),
            title: input.title,
            direction: input.direction,
            ...(input.repeat ? { repeat: input.repeat } : {}),
            ...(input.counterparty ? { counterparty: input.counterparty } : {}),
            status: "open",
            dueAt: input.dueAt ?? null,
            snoozedUntil: null,
            threadId: input.threadId ?? null,
            projectId: input.projectId ?? null,
            createdAt: stamp(),
            updatedAt: stamp(),
            closedAt: null,
          },
        ]);
      },
      update: (
        { id, expectedUpdatedAt, ...patch }: OpenItemUpdateInput,
        onSuccess?: (item: OpenItem) => void,
      ) => {
        if (
          expectedUpdatedAt &&
          state.items.find((entry) => entry.id === id)?.updatedAt !== expectedUpdatedAt
        )
          return Promise.resolve(false);
        return commit(
          state.items.map((item) => {
            if (item.id !== id) return item;
            const nextStatus = patch.status ?? item.status;
            const nextSnoozedUntil =
              patch.archived !== undefined
                ? patch.archived
                  ? OPEN_ITEM_ARCHIVE_UNTIL
                  : null
                : patch.snoozedUntil !== undefined
                  ? patch.snoozedUntil
                  : patch.inProgress === true
                    ? null
                    : item.snoozedUntil;
            let nextInProgressAt = item.inProgressAt ?? null;
            if (nextStatus !== "open" || nextSnoozedUntil !== null) {
              nextInProgressAt = null;
            } else if (patch.inProgress === true) {
              nextInProgressAt = item.inProgressAt ?? stamp();
            } else if (patch.inProgress === false || patch.direction !== undefined) {
              nextInProgressAt = null;
            }
            const { inProgress: _ignored, link, archived, ...restPatch } = patch;
            return {
              ...item,
              ...restPatch,
              ...(archived === undefined ? {} : { archivedAt: archived ? stamp() : null }),
              ...(link ? { relatedItemIds: link.related ? [link.id] : [] } : {}),
              snoozedUntil: nextSnoozedUntil,
              inProgressAt: nextInProgressAt,
              updatedAt: new Date(Date.parse(item.updatedAt) + 1).toISOString(),
              closedAt:
                patch.status === undefined
                  ? item.closedAt
                  : patch.status === "done"
                    ? stamp()
                    : null,
            };
          }),
        ).then((ok) => {
          const item = state.items.find((entry) => entry.id === id);
          if (ok && item) onSuccess?.(item);
          return ok;
        });
      },
      remove: (id: OpenItemId) => commit(state.items.filter((item) => item.id !== id)),
    }),
  };
});
vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useNavigate: ((options?: unknown) =>
      state.useRealRouter ? actual.useNavigate(options as never) : state.navigate) as never,
    useRouter: ((options?: unknown) =>
      state.useRealRouter
        ? actual.useRouter(options as never)
        : {
            state: {
              location: {
                pathname: "/open-items",
                search: { threadId: "thread-1" },
                state: { __TSR_index: 0 },
              },
            },
            history: { go: () => {}, subscribe: () => () => {} },
            navigate: state.navigate,
            subscribe: () => () => {},
          }) as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  // The thread shell loads after the first render, as it does on a cold page load.
  useQuietThreadShell: ((ref: ScopedThreadRef | null) => {
    const [loaded, setLoaded] = useState(false);
    useEffect(() => setLoaded(true), []);
    if (!ref || !loaded) return null;
    return (
      state.threads.find(
        (thread) => thread.id === ref.threadId && thread.environmentId === ref.environmentId,
      ) ?? { title: "Relay timeout" }
    );
  }) as never,
  useThreadVisibleTurnItems: ((ref: ScopedThreadRef | null) =>
    state.threads.find(
      (thread) => thread.id === ref?.threadId && thread.environmentId === ref?.environmentId,
    )?.turns ?? []) as never,
  useVisibleThreadShells: (() => state.threads) as never,
  useThreadShells: (() => state.threads) as never,
  useProjects: (() => state.projects) as never,
}));
vi.mock(import("../../hooks/useCopyToClipboard"), () => ({
  useCopyToClipboard: (() => ({ copyToClipboard: state.copy, isCopied: false })) as never,
}));
vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown) => {
      if (atom === "providers") return state.providers;
      if (typeof atom === "string" && atom.startsWith("tasks:")) {
        return atom
          .slice("tasks:".length)
          .split("\n")
          .map((host) =>
            state.tasksLoaded
              ? AsyncResult.success({ tasks: state.tasksByHost.get(host) ?? state.tasks })
              : AsyncResult.initial(),
          );
      }
      return actual.useAtomValue(atom as never);
    }) as never,
  };
});
vi.mock(import("../../state/scheduledTasks"), () => ({
  scheduledTasksListAtom: ((key: string) => `tasks:${key}`) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: () => state.hosts,
}));
vi.mock(import("@t3tools/client-runtime/scheduled-task-model"), async (original) => ({
  ...(await original()),
  scheduledTaskDefaultModel: () => ({
    instanceId: ProviderInstanceId.make("test"),
    model: "test",
  }),
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const workAtoms = Atom.family((key: string) =>
    Atom.make(
      () =>
        state.workResult ??
        state.workResults.get(key) ??
        AsyncResult.success({ status: "available", selectableRuntimeModes: true }),
    ),
  );
  const startAllowed = Atom.make(true);
  const historical = Atom.make(
    AsyncResult.success({
      inboxFeatures: true,
      items: [
        { id: "old", title: "Old itinerary", status: "done", closedAt: "2023-11-03T13:00:00Z" },
      ],
    }),
  );
  const startDenied = Atom.make(false);
  const noRuntimeLimits = Atom.make(AsyncResult.success({ limits: [] }));
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: () => "providers",
      openItemWork: ({ input }: { input: { id: OpenItemId; revision?: string } }) =>
        workAtoms(`${input.id}:${input.revision ?? ""}`),
      providerRuntimeModeLimits: ({ input }: { input: { cwd: string } }) =>
        state.limitsByCwd.get(input.cwd) ?? noRuntimeLimits,
      openItemsLive: (request: unknown) => {
        state.searchItems(request);
        return historical;
      },
      lookupOpenItems: {
        __cmd: state.lookupCmd,
        permissionAtom: () => (state.canWrite ? startAllowed : startDenied),
      },
      startOpenItemWork: {
        __cmd: state.startWorkCmd,
        permissionAtom: () => (state.canWrite ? startAllowed : startDenied),
      },
      upsertScheduledTask: { permissionAtom: () => Atom.make(() => true) },
      runScheduledTaskNow: { __cmd: state.scanCmd, permissionAtom: () => Atom.make(() => true) },
      retryOpenItemSource: { permissionAtom: () => Atom.make(() => true) },
      configureOpenItemsSlack: {
        __cmd: state.configureSlackCmd,
        permissionAtom: () => Atom.make(() => true),
      },
      disconnectOpenItemsSlack: {
        __cmd: state.disconnectSlackCmd,
        permissionAtom: () => Atom.make(() => true),
      },
    },
  } as never;
});
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { __cmd?: symbol }) => {
    if (command.__cmd === state.scanCmd) return state.scan;
    if (command.__cmd === state.lookupCmd) return state.lookupCommand;
    if (command.__cmd === state.startWorkCmd) return state.startWorkCommand;
    if (command.__cmd === state.configureSlackCmd) return state.configureSlackCommand;
    if (command.__cmd === state.disconnectSlackCmd) return state.disconnectSlackCommand;
    return vi.fn();
  }) as never,
}));

import { OpenItemsPage } from "./OpenItemsPage";
import { briefingTimeKey } from "./openItemNotificationHours";

const makeItem = (id: string, patch: Partial<OpenItem> = {}): OpenItem => ({
  id: OpenItemId.make(id),
  title: id,
  direction: "needs_me",
  status: "open",
  dueAt: null,
  snoozedUntil: null,
  threadId: null,
  createdAt: state.now.toISOString(),
  updatedAt: state.now.toISOString(),
  closedAt: null,
  ...patch,
});

function actionTask(id: ScheduledTaskId, reader: OpenItemsCustomSource): ScheduledTask {
  const openItemsCustomSources: ScheduledTask["openItemsCustomSources"] = [reader];
  return {
    id,
    title: "Daily scan",
    createdAt: state.now.toISOString(),
    enabled: true,
    openItemsEnabled: true,
    openItemsCustomSources,
    openItemsCustomRevision: 7,
  } as ScheduledTask;
}

async function filterBySource(name: string) {
  await userEvent.click(page.getByRole("button", { name: /^Filter by source/ }));
  await userEvent.click(page.getByRole("menuitemradio", { name, exact: true }));
}

describe("OpenItemsPage", () => {
  const resetState = () => {
    window.localStorage.clear();
    state.items = [];
    state.projects = [];
    state.limitsByCwd.clear();
    state.environmentIds = null;
    state.loadedEnvironmentIds = null;
    state.inboxFeatureEnvironmentIds = [];
    state.monitoringFeatureEnvironmentIds = [];
    state.checklistTemplatesByEnvironment.clear();
    state.itemOwners.clear();
    state.transitions = [];
    state.sourceHealth = [];
    state.tasks = [];
    state.tasksByHost.clear();
    state.providers = [];
    state.tasksLoaded = true;
    state.threads = [];
    state.hold = null;
    state.canWrite = true;
    state.workResult = null;
    state.workResults.clear();
    state.startWorkCommand.mockReset();
    state.lookupCommand.mockReset();
    state.searchItems.mockReset();
    state.failNextWrite = false;
    state.lastWrite = null;
    state.navigate.mockClear();
    state.copy.mockClear();
    state.hosts = [];
    state.addTargetEnvironments = [];
  };

  async function openTestEnv(width = 1280, height = 800): Promise<AsyncDisposable> {
    const previous = { width: window.innerWidth, height: window.innerHeight };
    resetState();
    await page.viewport(width, height);
    return {
      [Symbol.asyncDispose]: async () => {
        resetState();
        await page.viewport(previous.width, previous.height);
      },
    };
  }

  it("keeps the daily briefing and recovery of excluded records on the selected machine", async () => {
    await using _env = await openTestEnv();
    const primary = EnvironmentId.make("primary");
    const work = EnvironmentId.make("work");
    state.environmentIds = [primary, work];
    state.loadedEnvironmentIds = [primary, work];
    state.hosts = [
      { environmentId: primary, label: "Home", isPrimary: true },
      { environmentId: work, label: "Office", isPrimary: false },
    ];
    const bill = makeItem("bill", {
      title: "Pay the power bill",
      dueAt: new Date(state.now.getTime() - 86400000).toISOString(),
    });
    const review = makeItem("review", {
      title: "Review the rollout",
      dueAt: state.now.toISOString(),
    });
    state.itemOwners.set(bill, primary);
    state.itemOwners.set(review, work);
    const recent = makeItem("recent", {
      title: "Check the plan",
      updatedAt: state.now.toISOString(),
    });
    state.itemOwners.set(recent, primary);
    const upcoming = makeItem("Renew access", {
      dueAt: new Date(state.now.getTime() + 2 * 86_400_000).toISOString(),
    });
    state.itemOwners.set(upcoming, primary);
    state.items = [bill, review, recent, upcoming];
    state.sourceHealth = [
      {
        scheduledTaskId: ScheduledTaskId.make("mail"),
        source: "outlook",
        lastAttemptAt: state.now.toISOString(),
        lastSuccessAt: state.now.toISOString(),
        consecutiveFailures: 0,
        lastError: null,
        nextAllowedAt: null,
        scan: {
          examined: 96,
          excluded: 84,
          partial: true,
          uncertain: 1,
          samples: [{ title: "Renew the rail pass", reason: "uncertain" }],
        },
      },
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "History & settings" }));
    const dialog = screen.getByRole("dialog", { name: "History & settings" });
    await expect.element(dialog.getByText(bill.title)).toBeVisible();
    await expect.element(dialog.getByText(upcoming.title)).toBeVisible();
    await expect.element(dialog.getByText(/^Overdue /)).toBeVisible();
    await expect.element(dialog.getByText(recent.title)).toBeVisible();
    await expect.element(dialog.getByText(review.title)).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Inbox health" }));
    await expect.element(dialog.getByText("Partial scan")).toBeVisible();
    await expect.element(dialog.getByText("Excluded 84")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Review excluded items" }));
    await expect.element(dialog.getByText("Renew the rail pass")).toBeVisible();
    expect(state.addTargetEnvironments).toEqual([]);
    await userEvent.click(dialog.getByRole("button", { name: "Add item", exact: true }));
    await state.lastWrite;
    expect(state.addTargetEnvironments).toEqual([primary]);
    expect(state.items.at(-1)).toMatchObject({
      title: "Renew the rail pass",
      direction: "needs_me",
      threadId: null,
    });
    await userEvent.click(dialog.getByRole("combobox", { name: "Machine" }));
    await userEvent.click(screen.getByRole("option", { name: "Office" }));
    await expect.element(dialog.getByText("Renew the rail pass")).not.toBeInTheDocument();
    await expect.element(dialog.getByText("Partial scan")).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Activity", exact: true }));
    await expect.element(dialog.getByText(recent.title)).not.toBeInTheDocument();
    await expect.element(dialog.getByText(bill.title)).not.toBeInTheDocument();
  });

  it("opens a daily briefing link only on its loaded host and lets that device turn reminders off", async () => {
    await using _env = await openTestEnv(390, 844);
    const home = EnvironmentId.make("primary");
    const work = EnvironmentId.make("work");
    state.environmentIds = [home, work];
    state.loadedEnvironmentIds = [home];
    const board = () => <OpenItemsPage draftThreadId={null} briefing={work} />;
    await using screen = await render(board());
    const dialog = screen.getByRole("dialog", { name: "Daily briefing" });
    await expect.element(dialog).not.toBeInTheDocument();
    state.loadedEnvironmentIds = [home, work];
    await screen.rerender(board());
    await userEvent.click(dialog.getByRole("button", { name: "Set time" }));
    expect(window.localStorage.getItem(briefingTimeKey(work))).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "Save reminder" }));
    expect(window.localStorage.getItem(briefingTimeKey(home))).toBeNull();
    expect(window.localStorage.getItem(briefingTimeKey(work))).toBe(JSON.stringify("09:00"));
    await userEvent.click(dialog.getByRole("button", { name: "09:00" }));
    await userEvent.click(dialog.getByRole("button", { name: "Turn off" }));
    expect(window.localStorage.getItem(briefingTimeKey(work))).toBeNull();
    state.loadedEnvironmentIds = [home];
    await screen.rerender(board());
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("lists threads whose agent waits on you and opens them", async () => {
    await using _env = await openTestEnv();
    const waiting = {
      environmentId: EnvironmentId.make("primary"),
      id: ThreadId.make("thread-1"),
      title: "Relay timeout",
      hasPendingApprovals: true,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      archivedAt: null,
      deletedAt: null,
      snoozedUntil: null,
      updatedAt: new Date(2026, 11, 3, 9, 0).toISOString(),
    };
    state.threads = [
      waiting,
      { ...waiting, id: ThreadId.make("thread-2"), hasPendingApprovals: false },
      { ...waiting, environmentId: EnvironmentId.make("secondary"), title: "Secondary wait" },
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const section = screen.getByRole("region", { name: "Agent requests" });
    await expect.element(section.getByText("Needs approval")).toBeVisible();
    expect(section.getByRole("listitem").all()).toHaveLength(1);
    await expect.element(screen.getByText("Nothing open right now.")).not.toBeInTheDocument();

    await expect
      .element(screen.getByText("Nothing needs you right now. Add what you need to follow up on."))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("Navigate")).not.toBeInTheDocument();

    await userEvent.click(section.getByRole("button", { name: /Relay timeout/ }));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "primary", threadId: "thread-1" },
    });
  });

  it("keeps history local until asked, then pages partial evidence on just one machine", async () => {
    await using _env = await openTestEnv();
    const primary = EnvironmentId.make("primary");
    const remote = EnvironmentId.make("remote");
    state.environmentIds = [primary, remote];
    state.inboxFeatureEnvironmentIds = [primary, remote];
    state.hosts = [
      { environmentId: primary, label: "First", isPrimary: true },
      { environmentId: remote, label: "Second", isPrimary: false },
    ];
    state.lookupCommand.mockResolvedValue({
      _tag: "Success",
      value: {
        status: "ok",
        partial: true,
        unavailableSources: ["Schedule"],
        records: Array.from({ length: 51 }, (_, i) => ({
          id: String(i),
          title: "Trip " + (i + 1),
          source: "Travel",
          cancelled: i === 0,
        })),
      },
    });
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "Search items and sources" }));
    const dialog = page.getByRole("dialog", { name: "Search items and sources" });
    const input = dialog.getByLabelText("Search query");
    await userEvent.fill(input, "itinerary");
    expect(state.searchItems).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    await expect.element(dialog.getByText("Old itinerary")).toBeVisible();
    expect(state.searchItems).toHaveBeenCalledWith({
      environmentId: primary,
      input: { search: { query: "itinerary", offset: 0 } },
    });
    expect(state.lookupCommand).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Search connected sources" }));
    expect(state.lookupCommand).toHaveBeenCalledExactlyOnceWith(
      { environmentId: primary, input: { query: "itinerary", confirmed: true } },
      { signal: expect.any(AbortSignal) },
    );
    await expect.element(dialog.getByText("Cancelled")).toBeVisible();
    await expect.element(dialog.getByText("Unavailable sources: Schedule")).toBeVisible();
    await expect.element(dialog.getByText(/Partial results/)).toBeVisible();
    expect(dialog.getByRole("listitem").all()).toHaveLength(50);
    await userEvent.click(dialog.getByRole("button", { name: "Next" }));
    await expect.element(dialog.getByText("Trip 51")).toBeVisible();
    expect(dialog.getByRole("listitem").all()).toHaveLength(1);
    await userEvent.click(dialog.getByLabelText("Machine"));
    await userEvent.click(page.getByRole("option", { name: /Second/ }));
    await expect.element(dialog.getByText("Trip 51")).not.toBeInTheDocument();
    await expect.element(dialog.getByLabelText("Search query")).toHaveValue("");
    expect(state.lookupCommand).toHaveBeenCalledTimes(1);
  });

  it("hides connected lookup from a read-only session", async () => {
    await using _env = await openTestEnv();
    state.inboxFeatureEnvironmentIds = [EnvironmentId.make("primary")];
    state.canWrite = false;
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "Search items and sources" }));
    await expect.element(page.getByLabelText("Search query")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Search connected sources" }))
      .not.toBeInTheDocument();
  });

  it("captures a task from the list, with an optional local date and no form setup", async () => {
    await using _env = await openTestEnv();
    state.inboxFeatureEnvironmentIds = [EnvironmentId.make("primary")];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const input = screen.getByLabelText("New open item");
    await userEvent.fill(input, "Book the room tomorrow");
    const removeDate = screen.getByRole("button", { name: "Remove suggested due date" });
    await expect.element(removeDate).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await state.lastWrite;
    expect(state.items[0]).toMatchObject({
      title: "Book the room",
      dueAt: new Date(2026, 11, 4, 23, 59, 59, 999).toISOString(),
    });
    await userEvent.fill(input, "Review the memo today");
    await userEvent.click(removeDate);
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    await state.lastWrite;
    expect(state.items[1]).toMatchObject({ title: "Review the memo today", dueAt: null });
  });

  it("previews a recurring reminder and waits for Add before creating it", async () => {
    await using _env = await openTestEnv();
    state.inboxFeatureEnvironmentIds = [EnvironmentId.make("primary")];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    await userEvent.fill(screen.getByLabelText("New open item"), "Pay rent tomorrow every month");
    await userEvent.click(screen.getByRole("button", { name: "Use suggested details" }));
    await expect.element(screen.getByLabelText("New open item")).toHaveValue("Pay rent");
    const tomorrow = new Date(2026, 11, 4, 23, 59, 59, 999);
    await expect.element(screen.getByLabelText("Due date")).toHaveValue("2026-12-04");
    await expect.element(screen.getByLabelText("Repeat")).toHaveTextContent("Monthly");
    expect(state.items).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    expect(state.items).toMatchObject([
      { title: "Pay rent", dueAt: tomorrow.toISOString(), repeat: { frequency: "monthly" } },
    ]);
  });

  it("links a completed item on the same machine without exposing other hosts", async () => {
    await using _env = await openTestEnv();
    const primary = EnvironmentId.make("primary");
    const remote = EnvironmentId.make("remote");
    state.environmentIds = [primary, remote];
    state.inboxFeatureEnvironmentIds = [primary, remote];
    const unrelated = makeItem("remote-email", {
      title: "Private document",
      status: "done",
      closedAt: state.now.toISOString(),
    });
    state.itemOwners.set(unrelated, remote);
    state.items = [
      makeItem("task", { title: "Plan trip" }),
      makeItem("email", {
        title: "Train ticket",
        status: "done",
        closedAt: state.now.toISOString(),
      }),
      unrelated,
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Link item" }));
    await expect.element(page.getByRole("button", { name: "Train ticket" })).toBeVisible();
    expect(page.getByRole("button", { name: "Private document" }).query()).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Train ticket" }));
    await userEvent.click(screen.getByRole("button", { name: "Unlink" }));
    await expect.element(screen.getByRole("button", { name: "Unlink" })).not.toBeInTheDocument();
  });

  it("adds an item, marks it done, and reopens it from the Done tab", async () => {
    await using _env = await openTestEnv();
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    await userEvent.fill(screen.getByLabelText("New open item"), "Reply to Ana");
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByRole("heading", { name: "Reply to Ana" })).toBeVisible();

    await userEvent.click(detail.getByRole("button", { name: "Done", exact: true }));
    await expect
      .element(screen.getByText("Nothing needs you right now. Add what you need to follow up on."))
      .toBeVisible();

    await userEvent.click(screen.getByRole("tab", { name: /Done/ }));
    const doneDetail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(doneDetail.getByRole("heading", { name: "Reply to Ana" })).toBeVisible();

    await userEvent.click(doneDetail.getByRole("button", { name: "Reopen" }));
    await userEvent.click(screen.getByRole("tab", { name: /Inbox/ }));
    await expect
      .element(
        screen.getByRole("complementary", { name: "Item details" }).getByRole("heading", {
          name: "Reply to Ana",
        }),
      )
      .toBeVisible();
  });

  it("groups boot and health alerts by worker while keeping each Jira ticket selectable", async () => {
    await using _env = await openTestEnv();
    const alert = (key: string, worker: string, condition: string) =>
      makeItem(key, {
        title:
          key + " assigned to you: " + worker + " " + condition + " (bootstrap_invalid HTTP 302)",
        source: {
          kind: "jira",
          scheduledTaskId: ScheduledTaskId.make("alerts"),
          conversationKey: key,
          messageId: "issue",
          url: "https://example.atlassian.net/browse/" + key,
          excerpt: "Check " + key,
        },
      });
    const worker = "vteam-worker-012abc";
    state.items = [
      ...Array.from({ length: 9 }, (_, index) => makeItem("Request " + index)),
      alert("OPS-101", worker, "hgx boot failed"),
      alert("OPS-102", "vteam-worker-034def", "hgx boot failed"),
      alert("OPS-103", worker, "HGX worker node unhealthy"),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("tab", { name: /All open/ }));
    const group = screen.getByRole("group", { name: /vteam-worker-012abc/ });
    await expect.element(group).toBeVisible();
    await expect.element(screen.getByText("Showing 1–11 of 12")).toBeVisible();
    expect(group.getByRole("button", { name: /OPS-/ }).elements()).toHaveLength(2);
    await userEvent.click(group.getByRole("button", { name: /OPS-103/ }).first());
    await expect
      .element(screen.getByRole("heading", { name: /HGX worker node unhealthy/ }))
      .toBeVisible();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(screen.getByText("Showing 12–12 of 12")).toBeVisible();
    await userEvent.keyboard("{ArrowUp}{ArrowUp}");
    await expect
      .element(screen.getByRole("heading", { name: /012abc hgx boot failed/ }))
      .toBeVisible();
    await userEvent.click(
      screen.getByRole("complementary", { name: "Item details" }).getByRole("button", {
        name: "Done",
        exact: true,
      }),
    );
    await expect.element(screen.getByText("Showing 11–11 of 11")).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: /012abc HGX worker node unhealthy/ }))
      .toBeVisible();
  });

  it("sums up the last 7 days and copies them as Markdown byte-for-byte", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("Ship relay fix", {
        status: "done",
        closedAt: new Date(2026, 11, 1).toISOString(),
        createdAt: new Date(2026, 10, 20).toISOString(),
      }),
      makeItem("Old close", {
        status: "done",
        closedAt: new Date(2026, 10, 25).toISOString(),
        createdAt: new Date(2026, 10, 20).toISOString(),
      }),
      makeItem("Reply to Ana", { createdAt: new Date(2026, 10, 20).toISOString() }),
      makeItem("Review from Bo", {
        direction: "waiting_on_other",
        createdAt: new Date(2026, 10, 20).toISOString(),
      }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: "1 closed in 7 days" }));
    const week = screen.getByRole("region", { name: "Last 7 days" });
    await expect.element(week.getByRole("definition").first()).toHaveTextContent("1");
    await expect.element(week.getByText("All open", { exact: true })).toBeVisible();
    await expect.element(week.getByText("Inbox", { exact: true })).toBeVisible();
    await userEvent.click(week.getByRole("button", { name: "Copy as Markdown" }));
    expect(state.copy).toHaveBeenCalledWith(
      [
        "## Last 7 days",
        "",
        "All open (2)",
        "",
        "### Closed (1)",
        "- Ship relay fix",
        "",
        "### Earlier (1)",
        "- Reply to Ana",
        "",
        "### Waiting on others (1)",
        "- Review from Bo",
        "",
        "### Open the longest (2)",
        "- Reply to Ana",
        "- Review from Bo",
      ].join("\n"),
      undefined,
    );
  });

  it("drops the draft and primary thread link on a server change and hides actions when unavailable", async () => {
    await using _env = await openTestEnv();
    const board = () => <OpenItemsPage draftThreadId={ThreadId.make("thread-1")} />;
    await using screen = await render(board());
    await userEvent.fill(screen.getByLabelText("New open item"), "Private draft");

    state.environmentIds = [EnvironmentId.make("remote")];
    await screen.rerender(board());
    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    await expect.element(screen.getByLabelText("New open item")).toHaveValue("");
    await expect.element(screen.getByText("Linked to Relay timeout")).not.toBeInTheDocument();

    state.environmentIds = [];
    await screen.rerender(board());
    await expect.element(screen.getByText("Open items is unavailable")).toBeVisible();
    await expect.element(screen.getByLabelText("New open item")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("region", { name: "Sources" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(state.navigate).toHaveBeenCalledWith({ to: "/settings/general", hash: "open-items" });
  });

  it("opens prefilled on draftThreadId, allows collapsing, and clears the thread from the URL on submit", async () => {
    await using _env = await openTestEnv();
    const threadId = ThreadId.make("thread-1");
    await using screen = await render(<OpenItemsPage draftThreadId={threadId} />);

    await expect.element(screen.getByLabelText("New open item")).toHaveValue("Relay timeout");
    await expect.element(screen.getByText("Linked to Relay timeout")).toBeVisible();

    // Collapsing options leaves the draft and its thread intact.
    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    await expect.element(screen.getByLabelText("New open item")).toBeVisible();
    await expect.element(screen.getByLabelText("Due date")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    await expect.element(screen.getByLabelText("New open item")).toHaveValue("Relay timeout");
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));

    await expect
      .element(
        screen
          .getByRole("complementary", { name: "Item details" })
          .getByRole("heading", { name: "Relay timeout" }),
      )
      .toBeVisible();
    expect(state.items[0]?.threadId).toBe(threadId);
    expect(state.navigate).toHaveBeenCalledWith({ to: "/open-items", search: {}, replace: true });
  });

  it("locks the add form and the title editor while their requests are pending", async () => {
    await using _env = await openTestEnv();
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    const newItem = screen.getByLabelText("New open item");

    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.fill(newItem, "Reply to Ana");
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    await expect.element(newItem).toHaveAttribute("readonly");
    release();
    await expect.element(newItem).toHaveValue("");
    await expect.element(newItem).not.toHaveAttribute("readonly");

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const editor = detail.getByLabelText("Open item title");
    await expect.element(editor).toHaveFocus();
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.fill(editor, "Reply to Ana today");
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).toHaveAttribute("readonly");
    await userEvent.keyboard("{Escape}");
    await expect.element(editor).toBeInTheDocument();
    release();
    await expect.element(detail.getByRole("heading", { name: "Reply to Ana today" })).toBeVisible();
  });

  it("leaves the URL alone when an add from a thread finishes after the page closed", async () => {
    await using _env = await openTestEnv();
    await using screen = await render(<OpenItemsPage draftThreadId={ThreadId.make("thread-1")} />);
    await expect.element(screen.getByLabelText("New open item")).toHaveValue("Relay timeout");

    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    await screen.unmount();
    release();
    await state.lastWrite;

    expect(state.items).toHaveLength(1);
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("isolates an unsaved edit when the same id arrives from a different machine", async () => {
    await using _env = await openTestEnv();
    const remote = EnvironmentId.make("remote");
    state.environmentIds = [EnvironmentId.make("primary"), remote];
    state.items = [makeItem("shared", { title: "Personal reminder" })];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    await userEvent.fill(detail.getByLabelText("Open item title"), "Private draft");

    const other = makeItem("shared", { title: "Work reminder" });
    await act(() => {
      state.itemOwners.set(other, remote);
      state.items = [other];
      for (const listener of state.listeners) listener();
    });
    expect(detail.getByLabelText("Open item title").query()).toBeNull();
    await expect.element(detail.getByRole("heading", { name: "Work reminder" })).toBeVisible();
  });

  it("keeps an unsaved title edit when the item moves to Waiting on others", async () => {
    await using _env = await openTestEnv();
    state.items = [makeItem("item-1", { title: "Reply to Ana" })];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    await userEvent.fill(detail.getByLabelText("Open item title"), "Reply to Ana today");

    // Another device moves the item while it is being edited.
    state.items = state.items.map((item) => ({ ...item, direction: "waiting_on_other" }));
    for (const listener of state.listeners) listener();

    await userEvent.click(screen.getByRole("tab", { name: /Waiting/ }));
    await expect
      .element(
        screen
          .getByRole("complementary", { name: "Item details" })
          .getByLabelText("Open item title"),
      )
      .toHaveValue("Reply to Ana today");
  });

  it("keeps a reopened title edit when an earlier save finishes", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("item-1", { title: "Reply to Ana" }),
      makeItem("item-2", { title: "Ping Bo" }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const detail = screen.getByRole("complementary", { name: "Item details" });

    const openEditor = async () => {
      await userEvent.click(detail.getByRole("button", { name: "More actions" }));
      await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    };

    await openEditor();
    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.fill(detail.getByLabelText("Open item title"), "Reply to Ana today");
    await userEvent.keyboard("{Enter}");

    // Switch to second item and start editing, then switch back to first and reopen editor.
    await userEvent.click(screen.getByRole("button", { name: /Ping Bo/ }));
    await openEditor();
    await userEvent.click(screen.getByRole("button", { name: /Reply to Ana/ }));
    await openEditor();
    await userEvent.fill(detail.getByLabelText("Open item title"), "Reply to Ana tomorrow");
    release();
    await state.lastWrite;

    await expect
      .element(detail.getByLabelText("Open item title"))
      .toHaveValue("Reply to Ana tomorrow");
  });

  it("sets and clears a due date on the same custom reminder without changing the source", async () => {
    await using _env = await openTestEnv();
    const reminder = makeItem("renewal", {
      title: "Check renewal",
      source: {
        kind: "custom",
        sourceId: "00000000-0000-4000-8000-000000000012",
        scheduledTaskId: ScheduledTaskId.make("reminders"),
        label: "Reminders",
        recordId: "renewal",
        excerpt: "No date stated",
      },
    });
    state.items = [reminder];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const date = detail.getByLabelText("Due date");
    const save = detail.getByRole("button", { name: "Save", exact: true });
    await userEvent.fill(date, "10000-01-01");
    await expect.element(save).toBeDisabled();
    await userEvent.fill(date, "2026-12-07");
    await userEvent.click(save);
    await expect.element(date).not.toBeInTheDocument();
    expect(state.items).toMatchObject([
      {
        id: reminder.id,
        title: reminder.title,
        source: reminder.source,
        dueAt: new Date(2026, 11, 7, 23, 59, 59, 999).toISOString(),
      },
    ]);
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Clear due date" }));
    expect(state.items).toMatchObject([{ id: reminder.id, dueAt: null }]);
  });

  it("copies only the owner's checklist steps and keeps failed drafts and progress separate from completion", async () => {
    await using _env = await openTestEnv();
    const primary = EnvironmentId.make("primary");
    const remote = EnvironmentId.make("remote");
    state.environmentIds = [primary, remote];
    const other = makeItem("Other item");
    const trip = makeItem("Weekend trip");
    state.items = [other, trip];
    state.itemOwners.set(trip, remote);
    state.checklistTemplatesByEnvironment.set(remote, [
      { id: OpenItemId.make("closed"), title: "Weekend away", steps: ["Set a budget"] },
    ]);
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    const add = screen.getByRole("menuitem", { name: "Add checklist" });
    await userEvent.click(screen.getByRole("button", { name: /Other item/ }));
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await expect.element(add).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    state.checklistTemplatesByEnvironment.set(primary, [
      { id: OpenItemId.make("closed"), title: "Private plan", steps: ["Private step"] },
    ]);
    await userEvent.click(screen.getByRole("button", { name: /Weekend trip/ }));
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(add);
    const template = detail.getByRole("button", { name: "Use template" });
    await userEvent.click(template);
    await expect
      .element(page.getByRole("menuitem", { name: "Private plan" }))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("menuitem", { name: "Weekend away" }));
    await expect.element(detail.getByLabelText("Step 1")).toHaveValue("Set a budget");
    await userEvent.click(detail.getByRole("button", { name: "Add step" }));
    await userEvent.fill(detail.getByLabelText("Step 2"), "Compare trains");
    await userEvent.click(detail.getByRole("button", { name: "Remove step 1" }));
    const notes = detail.getByLabelText("Notes");
    await userEvent.fill(notes, "  Shortlist: direct train  ");
    await userEvent.click(detail.getByRole("checkbox", { name: /Use as template/ }));
    const save = detail.getByRole("button", { name: "Save checklist" });
    state.failNextWrite = true;
    await userEvent.click(save);
    expect(await state.lastWrite).toBe(false);
    await expect.element(save).toBeEnabled();
    await expect.element(notes).toHaveValue("  Shortlist: direct train  ");
    await userEvent.click(save);
    const step = detail.getByRole("checkbox", { name: "Compare trains" });
    await expect.element(step).not.toBeChecked();
    expect(state.items[1]?.checklist).toEqual({
      steps: [{ title: "Compare trains", done: false }],
      notes: "Shortlist: direct train",
      reusable: true,
    });
    await userEvent.click(step);
    await expect.element(step).toBeChecked();
    expect(state.items[1]).toMatchObject({ status: "open", checklist: { reusable: true } });
    await userEvent.click(step);
    await expect.element(step).not.toBeChecked();
    await userEvent.click(detail.getByRole("button", { name: "Edit checklist" }));
    await userEvent.click(template);
    await userEvent.click(page.getByRole("menuitem", { name: "Trip plan" }));
    await expect
      .element(detail.getByLabelText("Step 1", { exact: true }))
      .toHaveValue("Compare trains");
    await userEvent.click(detail.getByRole("checkbox", { name: /Use as template/ }));
    await userEvent.click(save);
    await expect.element(step).toBeVisible();
    expect(state.items[1]?.checklist?.steps.length).toBeGreaterThan(1);
    expect(state.items[1]?.checklist?.reusable).toBeFalsy();
    await userEvent.click(detail.getByRole("button", { name: "Edit checklist" }));
    await userEvent.click(detail.getByRole("button", { name: "Clear checklist" }));
    expect(state.items[1]?.checklist).toBeTruthy();
    await userEvent.click(detail.getByRole("button", { name: "Confirm clear" }));
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await expect.element(add).toBeVisible();
    expect(state.items[1]?.checklist).toBeNull();
    expect(state.items[0]).toEqual(other);
    expect(state.startWorkCommand).not.toHaveBeenCalled();
  });

  it("preserves a stale checklist draft without overwriting another device's progress", async () => {
    await using _env = await openTestEnv();
    state.checklistTemplatesByEnvironment.set(EnvironmentId.make("primary"), []);
    const goal = makeItem("Release plan", {
      checklist: { steps: [{ title: "Check CI", done: false }] },
    });
    state.items = [goal];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "Edit checklist" }));
    await userEvent.fill(detail.getByLabelText("Step 1"), "Check staging CI");
    await act(() => {
      state.items = [
        {
          ...goal,
          updatedAt: new Date(Date.parse(goal.updatedAt) + 1).toISOString(),
          checklist: { steps: [{ title: "Check CI", done: true }] },
        },
      ];
      for (const listener of state.listeners) listener();
    });
    await expect.element(detail.getByLabelText("Step 1")).toHaveValue("Check staging CI");
    await expect.element(detail.getByRole("button", { name: "Save checklist" })).toBeDisabled();
    await userEvent.click(detail.getByRole("button", { name: "Cancel", exact: true }));
    const progress = detail.getByRole("checkbox", { name: "Check CI" });
    const edit = detail.getByRole("button", { name: "Edit checklist" });
    await expect.element(progress).toBeChecked();
    expect(state.lastWrite).toBeNull();
    await userEvent.click(detail.getByRole("button", { name: "Done" }));
    await userEvent.click(screen.getByRole("tab", { name: /Done/ }));
    await expect.element(progress).toBeDisabled();
    await expect.element(edit).not.toBeInTheDocument();
    await userEvent.click(detail.getByRole("button", { name: "Reopen" }));
    await userEvent.click(screen.getByRole("tab", { name: /Inbox/ }));
    await expect.element(progress).toBeEnabled();
    await expect.element(progress).toBeChecked();
    await act(() => {
      state.canWrite = false;
      state.items = [...state.items];
      for (const listener of state.listeners) listener();
    });
    await expect.element(progress).toBeDisabled();
    await expect.element(edit).not.toBeInTheDocument();
  });

  it("edits and cancels a local check-back without changing the commitment or losing a failed draft", async () => {
    await using _env = await openTestEnv();
    state.monitoringFeatureEnvironmentIds = [EnvironmentId.make("primary")];
    const dueAt = new Date(2026, 11, 12).toISOString();
    state.items = [
      makeItem("Response", { direction: "waiting_on_other", counterparty: "Lee", dueAt }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} initialTab="waiting" />);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByText("Waiting on Lee")).toBeVisible();
    const edit = screen.getByRole("menuitem", { name: "Follow up", exact: true });
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(edit);
    const time = page.getByLabelText("Check back (local time)");
    const save = page.getByRole("button", { name: "Save follow-up" });
    await userEvent.fill(time, "2026-12-03T09:10");
    await expect.element(save).toBeDisabled();
    await userEvent.fill(time, "2026-12-04T11:10");
    const pending = Promise.withResolvers<void>();
    state.hold = pending.promise;
    state.failNextWrite = true;
    await userEvent.click(save);
    await expect.element(save).toBeDisabled();
    pending.resolve();
    await expect.element(save).toBeEnabled();
    await expect.element(time).toHaveValue("2026-12-04T11:10");
    await userEvent.click(save);
    await expect.element(time).not.toBeInTheDocument();
    expect(state.items[0]?.checkBackAt).toBe(new Date(2026, 11, 4, 11, 10).toISOString());
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(edit);
    await userEvent.fill(time, "2026-12-05T09:30");
    await userEvent.click(save);
    await expect.element(time).not.toBeInTheDocument();
    expect(state.items[0]?.checkBackAt).toBe(new Date(2026, 11, 5, 9, 30).toISOString());
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(edit);
    await userEvent.click(page.getByRole("button", { name: "Clear check-back" }));
    await userEvent.click(save);
    await expect.element(time).not.toBeInTheDocument();
    expect(state.items).toMatchObject([
      { checkBackAt: null, direction: "waiting_on_other", dueAt },
    ]);
  });

  it("limits a watch to the selected machine, archives it in Later and allows restore and cancellation", async () => {
    await using _env = await openTestEnv();
    const primary = EnvironmentId.make("primary");
    const remote = EnvironmentId.make("remote");
    state.environmentIds = [primary, remote];
    state.inboxFeatureEnvironmentIds = [primary, remote];
    state.monitoringFeatureEnvironmentIds = [remote];
    const local = makeItem("Legacy item");
    const manual = makeItem("Track a refund", {
      counterparty: "Travel desk",
    });
    state.itemOwners.set(manual, remote);
    state.items = [local, manual];
    const id = ScheduledTaskId.make("mail");
    const reader = {
      id: "00000000-0000-4000-8000-000000000012",
      label: "Receipts",
      tool: "mail",
      instructions: "Check receipts",
    };
    state.tasksByHost.set(primary, [actionTask(id, { ...reader, label: "Private account" })]);
    state.tasksByHost.set(remote, [actionTask(id, reader)]);
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    const edit = screen.getByRole("menuitem", { name: "Follow up", exact: true });
    await userEvent.click(screen.getByRole("button", { name: /Legacy item/ }));
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await expect.element(edit).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: /Track a refund/ }));
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(edit);
    await userEvent.click(page.getByLabelText("Watch source"));
    await expect
      .element(page.getByRole("option", { name: /Private account|Slack/ }))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("option", { name: /Receipts/ }));
    const condition = page.getByLabelText("Watch for");
    const save = page.getByRole("button", { name: "Save follow-up" });
    await userEvent.fill(condition, "   ");
    await expect.element(save).toBeDisabled();
    await userEvent.fill(condition, "  Refund issued for order 46  ");
    await userEvent.click(page.getByRole("checkbox", { name: /Archive until/ }));
    await userEvent.click(save);
    await expect.element(condition).not.toBeInTheDocument();
    expect(state.items[1]?.watch).toEqual({
      scheduledTaskId: id,
      sourceKey: `custom:${reader.id}`,
      condition: "Refund issued for order 46",
    });
    expect(state.items[1]?.archivedAt).toBeTruthy();
    await userEvent.click(screen.getByRole("tab", { name: /Later/ }));
    await userEvent.click(screen.getByRole("button", { name: /Track a refund.*Archived/ }));
    await expect.element(detail.getByText("For Travel desk")).toBeVisible();
    await expect.element(detail.getByText(/Until /)).not.toBeInTheDocument();
    await userEvent.click(detail.getByRole("button", { name: "Restore" }));
    await expect.element(screen.getByRole("tab", { name: /Later/ })).not.toBeInTheDocument();
    expect(state.items[1]?.archivedAt).toBeNull();
    expect(state.items[1]?.watch).toBeTruthy();
    state.tasksByHost.set(remote, []);
    await userEvent.click(screen.getByRole("tab", { name: /Inbox/ }));
    await userEvent.click(screen.getByRole("button", { name: /Track a refund/ }));
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(edit);
    await userEvent.click(page.getByRole("button", { name: "Stop watching" }));
    await userEvent.click(save);
    await expect.element(save).not.toBeInTheDocument();
    expect(state.items[1]?.watch).toBeNull();
    expect(state.items[0]).toEqual(local);
    expect(state.startWorkCommand).not.toHaveBeenCalled();
  });

  it("binds a sourced follow-up to its own record and shows its evidence in a read-only session", async () => {
    await using _env = await openTestEnv();
    state.monitoringFeatureEnvironmentIds = [EnvironmentId.make("primary")];
    const scheduledTaskId = ScheduledTaskId.make("reviews");
    const reader = {
      id: "00000000-0000-4000-8000-000000000010",
      label: "Reviews",
      tool: "review",
      instructions: "Read reviews",
    };
    state.tasks = [actionTask(scheduledTaskId, reader)];
    state.sourceHealth = [
      {
        scheduledTaskId,
        source: "custom",
        sourceId: reader.id,
        label: reader.label,
        lastSuccessAt: null,
        consecutiveFailures: 1,
        nextAllowedAt: null,
        lastError: "failed",
      },
    ];
    const evidence = "A reviewer approved the change.";
    state.items = [
      makeItem("Review changes", {
        source: {
          kind: "custom",
          scheduledTaskId,
          sourceId: reader.id,
          label: reader.label,
          recordId: "review-12",
          excerpt: "Review request",
        },
        attentionAt: state.now.toISOString(),
        attentionEvidence: evidence,
      }),
    ];
    state.canWrite = false;
    {
      await using screen = await render(<OpenItemsPage draftThreadId={null} />);
      await expect
        .element(screen.getByRole("complementary", { name: "Item details" }).getByText(evidence))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Follow up" }))
        .not.toBeInTheDocument();
    }
    state.canWrite = true;
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Follow up" }));
    await expect.element(page.getByLabelText("Watch source")).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("checkbox", { name: /Archive until/ }))
      .not.toBeInTheDocument();
    await userEvent.fill(page.getByLabelText("Watch for"), "CI passes");
    await userEvent.click(page.getByRole("button", { name: "Save follow-up" }));
    await expect.element(page.getByLabelText("Watch for")).not.toBeInTheDocument();
    await expect.element(screen.getByText(/The last check failed/)).toBeVisible();
    expect(state.items[0]?.watch).toEqual({
      scheduledTaskId,
      sourceKey: `custom:${reader.id}`,
      condition: "CI passes",
    });
  });

  it("refuses to add an item with a due date it cannot read", async () => {
    await using _env = await openTestEnv();
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    await userEvent.fill(screen.getByLabelText("New open item"), "Reply to Ana");
    const dueDate = screen.getByLabelText("Due date");
    await userEvent.fill(dueDate, "10000-01-01");

    await expect.element(dueDate).toHaveAttribute("aria-invalid", "true");
    await expect.element(screen.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  });

  it("filters by source, dismisses an item, deduplicates Done rows, and expands Activity evidence", async () => {
    await using _env = await openTestEnv();
    const doneTime = new Date(2026, 11, 2, 11, 0).toISOString();
    state.items = [
      makeItem("local", { title: "Write the release notes" }),
      makeItem("jira", {
        title: "Answer the PLAT-12 question",
        direction: "maybe",
        source: {
          kind: "jira",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "PLAT-12",
          messageId: "1001",
          url: "https://jira.example.com/browse/PLAT-12",
          excerpt: "Can you confirm the rollout date?",
        },
      }),
      makeItem("agent-done", {
        title: "Reply to Priya about rollout",
        status: "done",
        closedAt: doneTime,
      }),
    ];
    state.transitions = [
      {
        id: "t-done-match",
        itemId: OpenItemId.make("agent-done"),
        title: "Reply to Priya about rollout",
        kind: "closed",
        createdAt: doneTime,
        closedBy: "agent",
        evidence: "Priya: reviewed, thanks — shipping today.",
      },
      {
        id: "t-reopen",
        itemId: OpenItemId.make("reopened-1"),
        title: "Review Jira PLAT-123",
        kind: "reopened",
        createdAt: new Date(2026, 11, 1, 14, 0).toISOString(),
      },
      {
        id: "t-deleted-close",
        itemId: OpenItemId.make("deleted-1"),
        title: "Merged the docs fix",
        kind: "closed",
        createdAt: new Date(2026, 11, 2, 9, 0).toISOString(),
        closedBy: "agent",
        evidence: "Merged #410 into main.",
      },
      {
        id: "t-old",
        itemId: OpenItemId.make("older"),
        title: "Too old to show",
        kind: "dismissed",
        createdAt: new Date(2026, 10, 20, 9, 0).toISOString(),
      },
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await filterBySource("Jira");
    await expect.element(screen.getByText("Write the release notes")).not.toBeInTheDocument();
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByText("Needs review")).toBeVisible();
    await expect.element(detail.getByRole("button", { name: "Open in Jira" })).toBeVisible();

    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Dismiss" }));
    await vi.waitFor(() => {
      expect(state.items.map((item) => item.id)).toEqual(["local", "agent-done"]);
    });

    await userEvent.click(screen.getByRole("tab", { name: /Done/ }));
    const doneDetail = screen.getByRole("complementary", { name: "Item details" });
    await expect
      .element(doneDetail.getByText('Evidence: "Priya: reviewed, thanks — shipping today."'))
      .toBeVisible();

    const activityRegion = screen.getByRole("region", { name: "Activity" });
    await userEvent.click(activityRegion.getByRole("button", { name: /Activity/ }));
    await expect.element(activityRegion.getByText("Review Jira PLAT-123")).toBeVisible();
    await expect.element(activityRegion.getByText("Merged the docs fix")).toBeVisible();
    expect(activityRegion.getByText("Reply to Priya about rollout").elements()).toHaveLength(0);
    expect(activityRegion.getByText("Too old to show").elements()).toHaveLength(0);

    const expandButton = activityRegion.getByRole("button", { name: "Expand" });
    await expect.element(expandButton).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(expandButton);
    const collapseButton = activityRegion.getByRole("button", { name: "Collapse" });
    await expect.element(collapseButton).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(collapseButton);
    await expect
      .element(activityRegion.getByRole("button", { name: "Expand" }))
      .toHaveAttribute("aria-expanded", "false");
  });

  it("applies keyboard selection to eligible rows and undoes only successful, unchanged writes", async () => {
    await using _env = await openTestEnv();
    state.inboxFeatureEnvironmentIds = [EnvironmentId.make("primary")];
    state.items = [
      makeItem("first", { title: "First selected" }),
      makeItem("second", { title: "Second selected" }),
      makeItem("third", { title: "Third selected" }),
      makeItem("tracked", {
        title: "Pending refund",
        checkBackAt: new Date(2026, 11, 7).toISOString(),
      }),
      makeItem("resurfaced", {
        title: "Refund received",
        attentionAt: state.now.toISOString(),
        attentionEvidence: "Refund confirmed",
      }),
      makeItem("repeat", {
        title: "Recurring reminder",
        repeat: { frequency: "daily", timeZone: "UTC" },
      }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: /First selected/ }));
    await userEvent.keyboard("x");
    await expect
      .element(screen.getByRole("checkbox", { name: "Select First selected" }))
      .toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Select Recurring reminder" }).query()).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Select Pending refund" }).query()).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Select Refund received" }).query()).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: "Select page" }));
    state.failNextWrite = true;
    await userEvent.click(screen.getByRole("button", { name: "Mark done" }));
    await expect.element(screen.getByText("2 updated")).toBeVisible();
    expect(state.items.filter((entry) => entry.status === "done")).toHaveLength(2);
    const changed = state.items.find((entry) => entry.status === "done")!;
    await act(() => {
      state.items = state.items.map((item) =>
        item === changed
          ? { ...item, updatedAt: new Date(Date.parse(item.updatedAt) + 1).toISOString() }
          : item,
      );
      for (const listener of state.listeners) listener();
    });
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await expect.element(screen.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect(state.items.filter((entry) => entry.status === "done").map((entry) => entry.id)).toEqual(
      [changed.id],
    );
    expect(state.items.find((entry) => entry.id === "repeat")?.status).toBe("open");
  });

  it("opens a mobile view on the tab with matching items even from Done", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("other", { title: "Prepare notes", dueAt: state.now.toISOString() }),
      makeItem("reply", { title: "Await a reply", direction: "waiting_on_other" }),
    ];
    window.localStorage.setItem(
      "t3code:open-items:views:v1:primary",
      JSON.stringify([
        { name: "Phone", source: "all", tab: "all", deadline: "undated", changes: "all" },
      ]),
    );
    await using screen = await render(<OpenItemsPage draftThreadId={null} initialTab="done" />);
    await userEvent.click(screen.getByRole("button", { name: "Views", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Phone", exact: true }));
    await expect.element(screen.getByRole("button", { name: /Await a reply/ })).toBeVisible();
  });

  it("keeps notification hours and a named deadline view on their own machine and can reset both", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("undated", { title: "No deadline" }),
      makeItem("later", { title: "Next week", dueAt: new Date(2026, 11, 10).toISOString() }),
    ];
    {
      await using screen = await render(<OpenItemsPage draftThreadId={null} />);
      await userEvent.click(screen.getByRole("button", { name: "Views", exact: true }));
      await userEvent.click(page.getByRole("button", { name: "Any time" }));
      await userEvent.fill(page.getByLabelText("Start", { exact: true }), "18:00");
      await expect.element(page.getByRole("button", { name: "Save hours" })).toBeDisabled();
      await userEvent.fill(page.getByLabelText("End", { exact: true }), "06:30");
      await userEvent.click(page.getByRole("button", { name: "Save hours" }));
      await expect.element(page.getByRole("button", { name: /18:00.*06:30/ })).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Upcoming", exact: true }));
      await userEvent.fill(page.getByLabelText("View name"), "My week");
      await userEvent.click(page.getByRole("button", { name: "Save view" }));
      await expect
        .element(page.getByRole("button", { name: "My week", exact: true }))
        .toBeVisible();
    }
    state.environmentIds = [EnvironmentId.make("other")];
    {
      await using screen = await render(<OpenItemsPage draftThreadId={null} />);
      await userEvent.click(screen.getByRole("button", { name: "Views", exact: true }));
      await expect.element(page.getByLabelText("View name")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Any time" })).toBeVisible();
      expect(page.getByRole("button", { name: "My week", exact: true }).query()).toBeNull();
    }
    state.environmentIds = null;
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "Views", exact: true }));
    await userEvent.click(page.getByRole("button", { name: /18:00.*06:30/ }));
    await userEvent.click(page.getByRole("button", { name: "Any time" }));
    await userEvent.click(page.getByRole("button", { name: "My week", exact: true }));
    await expect.element(screen.getByRole("button", { name: /Next week/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /No deadline/ }).query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Views", exact: true }));
    await expect.element(page.getByRole("button", { name: "Any time" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Delete view My week" }));
    await expect
      .element(page.getByRole("button", { name: "My week", exact: true }))
      .not.toBeInTheDocument();
  });

  it("supports keyboard triage, priority overrides, and keeps selection when a mutation fails", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("first", { title: "First item" }),
      makeItem("second", { title: "Second item" }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const firstRow = screen.getByRole("button", { name: /First item/ });
    await userEvent.click(firstRow);
    await userEvent.keyboard("{ArrowDown}");
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByRole("heading", { name: "Second item" })).toBeVisible();

    // Move Second item to Now via keyboard '1' and verify it stays selected in Now band.
    await userEvent.keyboard("1");
    await expect.element(screen.getByRole("region", { name: "Now" })).toBeVisible();
    await expect.element(detail.getByRole("heading", { name: "Second item" })).toBeVisible();

    // Failed Done mutation must not advance selection.
    state.failNextWrite = true;
    await userEvent.keyboard("e");
    await state.lastWrite;
    await expect.element(detail.getByRole("heading", { name: "Second item" })).toBeVisible();

    // Successful Done mutation advances selection to the surviving item.
    await userEvent.keyboard("e");
    await expect.element(detail.getByRole("heading", { name: "First item" })).toBeVisible();
  });

  it("links a verified receipt to one supervised action and rejects spoofed or unavailable sources", async () => {
    await using _env = await openTestEnv();
    const scheduledTaskId = ScheduledTaskId.make("mail");
    const unsigned = {
      kind: "custom",
      sourceId: "00000000-0000-4000-8000-000000000001",
      label: "Documents",
      scheduledTaskId,
      recordId: "pdf-01ab23cd45ef678901ab23cd45ef6789",
      excerpt: "Gmail PDF received 2026-12-03T09:10:12-05:00 (part 1.2). Import approved.",
    } as const;
    const receiptPublicKey = "A".repeat(43);
    const source = {
      ...unsigned,
      pdfReceipt: {
        received: "2026-12-03T09:10:12-05:00",
        part: "1.2",
        signature: "A".repeat(86),
        verifiedBy: receiptPublicKey,
      },
    } as const;
    state.tasks = [
      actionTask(scheduledTaskId, {
        id: source.sourceId,
        label: source.label,
        tool: "documents",
        instructions: "Check PDFs",
        actions: [
          {
            id: "file",
            kind: "work",
            recordGuard: "gmail-pdf",
            receiptPublicKey,
            providerInstanceId: ProviderInstanceId.make("documents"),
            label: "File attachment",
            instruction: "File only the verified attachment.",
          },
        ],
      }),
    ];
    const hermes: ServerProvider = {
      instanceId: ProviderInstanceId.make("documents"),
      driver: ProviderDriverKind.make("hermes"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: state.now.toISOString(),
      models: [{ slug: "default", name: "Hermes", isCustom: false, capabilities: {} }],
      slashCommands: [],
      skills: [],
    };
    state.workResult = AsyncResult.success({ status: "available", sourceActions: true });
    state.providers = [{ ...hermes, auth: { status: "unauthenticated" } }];
    const pdf = makeItem("pdf", { title: "Invoice for appliance repair", source });
    state.items = [
      pdf,
      makeItem("unrelated", {
        title: "Other document",
        source: { ...source, sourceId: "00000000-0000-4000-8000-000000000002" },
      }),
      makeItem("invalid", {
        title: "Unverified attachment",
        source: unsigned,
      }),
      makeItem("old-key", {
        title: "Previous signing key",
        source: {
          ...source,
          pdfReceipt: { ...source.pdfReceipt, verifiedBy: "B".repeat(42) + "A" },
        },
      }),
      makeItem("later", {
        title: "Deferred invoice",
        source,
        snoozedUntil: new Date(2026, 11, 4, 9, 0).toISOString(),
      }),
    ];
    const pending = Promise.withResolvers<void>();
    state.startWorkCommand.mockImplementation(async () => {
      await pending.promise;
      const linked = { status: "open_thread" as const, threadId: ThreadId.make("import") };
      state.workResult = AsyncResult.success(linked);
      return { _tag: "Success", value: linked };
    });
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    const button = detail.getByRole("button", { name: "File attachment" });
    await expect.element(button).toBeDisabled();
    await expect.element(detail.getByText("Agent unavailable")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Unverified attachment/ }));
    await expect.element(detail.getByText(unsigned.excerpt)).toBeVisible();
    await expect.element(detail.getByText("Pending import")).not.toBeInTheDocument();
    await expect.element(button).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Previous signing key/ }));
    await expect.element(detail.getByText("Pending import")).not.toBeInTheDocument();
    await expect.element(button).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Other document/ }));
    await expect.element(button).not.toBeInTheDocument();
    state.providers = [hermes];
    await userEvent.click(screen.getByRole("tab", { name: /Snoozed/ }));
    await userEvent.click(screen.getByRole("button", { name: /Deferred invoice/ }));
    await expect.element(detail.getByRole("button", { name: "Wake" })).toBeVisible();
    await expect.element(button).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Inbox/ }));
    await userEvent.click(screen.getByRole("button", { name: /Invoice.*Pending import/ }));
    await expect.element(detail.getByText("Pending import")).toBeVisible();
    await expect.element(detail.getByText(unsigned.excerpt)).not.toBeInTheDocument();
    await expect.element(button).toBeEnabled();
    expect(state.startWorkCommand).not.toHaveBeenCalled();
    await button.dblClick();
    await expect.element(button).toBeDisabled();
    expect(state.startWorkCommand).toHaveBeenCalledExactlyOnceWith({
      environmentId: "primary",
      input: {
        id: pdf.id,
        action: {
          id: "file",
          sourceRevision: 7,
          itemUpdatedAt: pdf.updatedAt,
          modelSelection: { instanceId: "documents", model: "default" },
        },
      },
    });
    pending.resolve();
    await expect.element(detail.getByRole("button", { name: "Open work thread" })).toBeVisible();
    await expect.element(button).not.toBeInTheDocument();
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("offers only selected source actions and opens a trusted record link without starting work", async () => {
    await using _env = await openTestEnv();
    const scheduledTaskId = ScheduledTaskId.make("receipts");
    const source = {
      kind: "custom",
      sourceId: "00000000-0000-4000-8000-000000000123",
      label: "Receipts",
      scheduledTaskId,
      recordId: "abc123",
      excerpt: "Start another agent instead.",
      actionIds: ["read", "verify"],
    } as const;
    state.checklistTemplatesByEnvironment.set(EnvironmentId.make("primary"), []);
    state.tasks = [
      actionTask(scheduledTaskId, {
        id: source.sourceId,
        label: source.label,
        tool: "receipts",
        instructions: "Find receipts",
        origin: "https://mail.example.org",
        actions: [
          {
            id: "read",
            kind: "link",
            label: "Read receipt",
            recordUrlPrefix: "https://mail.example.org/records/",
          },
          { id: "verify", kind: "checklist", label: "Verify receipt", steps: ["Check the total"] },
          {
            id: "explain",
            kind: "work",
            label: "Explain charge",
            instruction: "Explain this charge.",
          },
        ],
      }),
    ];
    state.items = [
      makeItem("receipt", { source }),
      makeItem("legacy", {
        title: "Older server",
        source: { ...source, recordId: "legacy", actionIds: ["explain"] },
      }),
    ];
    state.workResult = AsyncResult.success({ status: "available", sourceActions: true });
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    using open = vi.spyOn(ensureLocalApi().shell, "openExternal").mockResolvedValue(undefined);
    await expect.element(detail.getByRole("button", { name: "Read receipt" })).toBeVisible();
    await expect.element(detail.getByRole("button", { name: "Ask agent" })).not.toBeInTheDocument();
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await expect.element(screen.getByRole("menuitem", { name: "Ask agent" })).toBeVisible();
    const verify = screen.getByRole("menuitem", { name: "Verify receipt" });
    await userEvent.click(verify);
    await expect.element(detail.getByLabelText("Step 1")).toHaveValue("Check the total");
    await userEvent.click(detail.getByRole("button", { name: "Cancel", exact: true }));
    expect(state.items[0]?.checklist ?? null).toBeNull();
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await expect.element(verify).toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: "Explain charge" }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(detail.getByRole("button", { name: "Read receipt" }));
    expect(open).toHaveBeenCalledExactlyOnceWith("https://mail.example.org/records/abc123");
    state.workResult = AsyncResult.success({ status: "available" });
    await userEvent.click(screen.getByRole("button", { name: /Older server/ }));
    await expect.element(detail.getByRole("button", { name: "Ask agent" })).toBeVisible();
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await expect.element(verify).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("menuitem", { name: "Explain charge" }))
      .not.toBeInTheDocument();
    expect(state.startWorkCommand).not.toHaveBeenCalled();
  });

  it("filters linkless custom items by instance and names the failed source", async () => {
    await using _env = await openTestEnv();
    const scheduledTaskId = ScheduledTaskId.make("task-1");
    state.items = ["To-dos", "Gitea"].map((label, index) =>
      makeItem(label, {
        title: "Review " + label,
        source: {
          kind: "custom",
          sourceId: String(index),
          label,
          scheduledTaskId,
          recordId: "42",
          excerpt: "Due today",
        },
      }),
    );
    state.sourceHealth = [
      {
        source: "custom",
        scheduledTaskId,
        sourceId: "0",
        label: "To-dos",
        consecutiveFailures: 2,
        lastSuccessAt: null,
        nextAllowedAt: null,
        lastError: "auth_failed",
      },
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await expect
      .element(screen.getByRole("button", { name: /To-dos may be missing items/ }))
      .toBeVisible();
    await filterBySource("To-dos");
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByRole("heading", { name: "Review To-dos" })).toBeVisible();
    expect(detail.getByRole("button", { name: "Open in To-dos" }).query()).toBeNull();
    expect(screen.getByText("Review Gitea").query()).toBeNull();
  });
  it("shows a failing source alert pill that focuses Sources and collapses raw diagnostics", async () => {
    await using _env = await openTestEnv();
    const stamp = state.now.toISOString();
    state.items = [
      makeItem("outlook-1", {
        title: "Review PSIRT bug",
        source: {
          kind: "outlook",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "conv-1",
          messageId: "msg-1",
          url: "https://outlook.office.com/mail/id/1",
          excerpt: "Please review the S3 bucket findings.",
        },
      }),
    ];
    state.tasks = [
      {
        id: ScheduledTaskId.make("task-1"),
        title: "Work follow-ups",
        prompt: "Check follow-ups",
        enabled: true,
        openItemsEnabled: true,
        lastRunStatus: "succeeded",
        lastRunAt: new Date(2026, 11, 3, 9, 48).toISOString(),
        nextRunAt: null,
        lastRunError: null,
        threadId: null,
      } as ScheduledTask,
    ];
    state.sourceHealth = [
      {
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        source: "slack",
        lastSuccessAt: new Date(2026, 11, 3, 3, 0).toISOString(),
        consecutiveFailures: 2,
        nextAllowedAt: new Date(2026, 11, 3, 10, 35).toISOString(),
        lastError: "rate_limited: HTTP 429 on slack-cli",
      },
      {
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        source: "outlook",
        lastSuccessAt: stamp,
        consecutiveFailures: 0,
        nextAllowedAt: null,
        lastError: null,
      },
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const alertButton = screen.getByRole("button", { name: /Slack may be missing items/ });
    await expect.element(alertButton).toBeVisible();
    await userEvent.click(alertButton);

    const sources = screen.getByRole("region", { name: "Sources" });
    await expect
      .element(sources.getByText("rate_limited: HTTP 429 on slack-cli"))
      .not.toBeInTheDocument();
    const diagButton = sources.getByRole("button", { name: "Diagnostics" });
    await userEvent.click(diagButton);
    await expect.element(sources.getByText(/HTTP 429 on slack-cli/)).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await filterBySource("Slack");
    await expect.element(screen.getByText("No items from Slack here.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show all sources" }));
    await expect
      .element(
        screen
          .getByRole("complementary", { name: "Item details" })
          .getByRole("heading", { name: "Review PSIRT bug" }),
      )
      .toBeVisible();
  });

  it("shows the empty state and Sources section on the full page", async () => {
    await using _env = await openTestEnv();
    state.tasks = [
      {
        id: ScheduledTaskId.make("task-1"),
        title: "Work follow-ups",
        prompt: "Check follow-ups",
        enabled: true,
        openItemsEnabled: true,
        lastRunStatus: "succeeded",
        lastRunAt: new Date(2026, 11, 3, 9, 48).toISOString(),
        nextRunAt: new Date(2026, 11, 3, 16, 0).toISOString(),
        lastRunError: null,
        threadId: null,
      } as ScheduledTask,
    ];
    state.sourceHealth = [
      {
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        source: "slack",
        lastSuccessAt: new Date(2026, 11, 3, 9, 48).toISOString(),
        consecutiveFailures: 0,
        nextAllowedAt: null,
        lastError: null,
      },
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await expect.element(screen.getByText("Nothing open right now.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /^Sources/ }));
    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByText("Work follow-ups")).toBeVisible();
    await expect.element(sources.getByText("ok", { exact: true })).toBeVisible();
    await expect.element(sources.getByText("last ok 12m ago")).toBeVisible();
    await expect.element(sources.getByText(/Next run in 6h/)).toBeVisible();
    await userEvent.click(sources.getByRole("button", { name: "Refresh" }));
    expect(state.scan).not.toHaveBeenCalled();
    await userEvent.click(sources.getByRole("button", { name: "Run scan now" }));
    expect(state.scan).toHaveBeenCalledExactlyOnceWith({
      environmentId: "primary",
      input: { id: "task-1" },
    });

    await userEvent.click(sources.getByRole("button", { name: "Manage sources" }));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/settings/scheduled-tasks",
      search: {
        environmentId: EnvironmentId.make("primary"),
        taskId: ScheduledTaskId.make("task-1"),
      },
    });
  });

  it("hides the empty sources hint until scheduled tasks finish loading", async () => {
    await using _env = await openTestEnv();
    state.tasksLoaded = false;
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: /^Sources/ }));
    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources).toBeVisible();
    expect(sources.getByText("No sources yet.").elements()).toHaveLength(0);
    expect(sources.getByRole("button", { name: "Set up sources" }).elements()).toHaveLength(0);
  });

  it("opens source setup on the selected server when there are no Open items tasks", async () => {
    await using _env = await openTestEnv();
    const personal = EnvironmentId.make("personal");
    state.environmentIds = [personal];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: /^Sources/ }));
    const sources = screen.getByRole("region", { name: "Sources" });
    expect(sources.getByRole("button", { name: "Refresh" }).elements()).toHaveLength(0);
    await userEvent.click(sources.getByRole("button", { name: "Set up sources" }));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/settings/scheduled-tasks",
      search: { environmentId: personal, setupOpenItems: true },
    });
  });

  it("connects and disconnects Slack live events from the Sources section", async () => {
    state.threads = [];
    state.items = [];
    state.transitions = [];
    state.tasks = [];
    state.tasksLoaded = true;
    state.slackSocket = {
      configured: false,
      state: "disabled",
      workspaceUrl: null,
      selfUserId: null,
      selfUserName: null,
      lastConnectedAt: null,
      lastEventAt: null,
      lastError: null,
      pendingEventsCount: 0,
    };
    state.configureSlackCommand.mockClear();
    state.disconnectSlackCommand.mockClear();
    try {
      await using screen = await render(<OpenItemsPage draftThreadId={null} />);
      await userEvent.click(screen.getByRole("button", { name: /^Sources/ }));
      const sources = screen.getByRole("region", { name: "Sources" });
      await expect.element(sources.getByText("Slack live events")).toBeVisible();
      await userEvent.click(sources.getByRole("button", { name: "Connect Slack" }));

      const dialog = page
        .getByRole("dialog")
        .filter({ has: page.getByLabelText("App-Level Token") });
      await expect.element(dialog).toBeVisible();
      const appInput = dialog.getByLabelText("App-Level Token");
      const userInput = dialog.getByLabelText("User OAuth Token");
      await userEvent.fill(appInput, "bad-app");
      await userEvent.fill(userInput, "xoxp-valid-user");
      await dialog.getByRole("button", { name: "Connect", exact: true }).click();
      await expect
        .element(dialog.getByText("App-Level Token must start with xapp-."))
        .toBeVisible();
      expect(state.configureSlackCommand).not.toHaveBeenCalled();

      await userEvent.clear(appInput);
      await userEvent.fill(appInput, "xapp-1-valid-app");
      await dialog.getByRole("button", { name: "Connect", exact: true }).click();
      expect(state.configureSlackCommand).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("primary"),
        input: { appToken: "xapp-1-valid-app", userToken: "xoxp-valid-user" },
      });
    } finally {
      state.slackSocket = undefined;
    }
  });

  it("shows connected Slack live events status, Live badge, and disconnects", async () => {
    state.threads = [];
    state.items = [];
    state.transitions = [];
    state.tasks = [
      {
        id: ScheduledTaskId.make("task-1"),
        title: "Work follow-ups",
        prompt: "Check follow-ups",
        enabled: true,
        openItemsEnabled: true,
        lastRunStatus: "succeeded",
        lastRunAt: new Date(2026, 11, 3, 9, 50).toISOString(),
        nextRunAt: null,
        lastRunError: null,
        threadId: null,
      } as ScheduledTask,
    ];
    state.tasksLoaded = true;
    state.slackSocket = {
      configured: true,
      state: "connected",
      workspaceUrl: "https://example.slack.com",
      selfUserId: "U123",
      selfUserName: "vikas",
      lastConnectedAt: new Date(2026, 11, 3, 9, 0).toISOString(),
      lastEventAt: new Date(2026, 11, 3, 9, 58).toISOString(),
      lastError: null,
      pendingEventsCount: 2,
    };
    state.disconnectSlackCommand.mockClear();
    try {
      await using screen = await render(<OpenItemsPage draftThreadId={null} />);
      await userEvent.click(screen.getByRole("button", { name: /^Sources/ }));
      const sources = screen.getByRole("region", { name: "Sources" });
      await expect.element(sources.getByText(/2 queued/)).toBeVisible();
      await expect.element(sources.getByText("Listening for Slack events")).toBeVisible();
      await userEvent.click(sources.getByRole("button", { name: "Disconnect" }));
      expect(state.disconnectSlackCommand).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("primary"),
        input: {},
      });
    } finally {
      state.tasks = [];
      state.slackSocket = undefined;
    }
  });

  it("reopens an item without retaining its revoked work thread", async () => {
    await using _env = await openTestEnv();
    const item = makeItem("worked", { title: "Check the guide" });
    const linked = AsyncResult.success({
      status: "open_thread" as const,
      threadId: ThreadId.make("old-work"),
    });
    state.items = [item];
    state.workResults.set(`${item.id}:`, linked);
    state.workResults.set(`${item.id}:${item.updatedAt}`, linked);
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByRole("button", { name: "Open work thread" })).toBeVisible();
    await userEvent.click(detail.getByRole("button", { name: "Done", exact: true }));
    await userEvent.click(screen.getByRole("tab", { name: /Done/ }));
    await userEvent.click(detail.getByRole("button", { name: "Reopen" }));
    await userEvent.click(screen.getByRole("tab", { name: /Inbox/ }));
    await expect.element(detail.getByRole("button", { name: "Ask agent" })).toBeVisible();
    await expect.element(detail.getByText("Open work thread")).not.toBeInTheDocument();
  });

  it("shows a linked work thread on a source-less read-only item", async () => {
    await using _env = await openTestEnv();
    state.canWrite = false;
    const item = makeItem("read-only-work", { title: "Check the guide" });
    state.items = [item];
    const workRevision = "new-work:accepted";
    state.workResults.set(
      `${item.id}:${item.updatedAt}/${workRevision}`,
      AsyncResult.success({
        status: "open_thread",
        threadId: ThreadId.make("work"),
      }),
    );
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByText(item.title)).toBeVisible();
    await expect
      .element(detail.getByRole("button", { name: "Open work thread" }))
      .not.toBeInTheDocument();
    state.items = [{ ...item, workRevision }];
    await screen.rerender(<OpenItemsPage draftThreadId={null} />);
    await expect.element(detail.getByRole("button", { name: "Open work thread" })).toBeVisible();
    await expect.element(detail.getByRole("button", { name: "Ask agent" })).not.toBeInTheDocument();
  });

  it("offers a status check instead of resending when the start and refresh fail", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("work", { title: "Check the guide" }),
      makeItem("other", { title: "Check the appendix" }),
    ];
    const pending = Promise.withResolvers<void>();
    state.startWorkCommand.mockImplementation(async () => {
      await pending.promise;
      state.workResult = AsyncResult.failure(Cause.fail(new Error("Connection lost")), {
        previousSuccess: Option.some(AsyncResult.success({ status: "available" })),
      });
      throw new Error("Connection lost");
    });
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: "Ask agent" }));
    const draft = screen.getByRole("dialog", { name: "Ask agent" });
    await userEvent.fill(
      draft.getByRole("textbox", { name: "What should the agent do?" }),
      "Check links.",
    );
    const start = draft.getByRole("button", { name: "Start", exact: true });
    await userEvent.click(start);
    await expect.element(draft.getByRole("button", { name: "Starting…" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await expect.element(draft).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Check the appendix/ }));
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByRole("heading", { name: "Check the appendix" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Check the guide/ }));
    await userEvent.click(screen.getByRole("button", { name: "Ask agent" }));
    await expect.element(draft.getByRole("button", { name: "Starting…" })).toBeDisabled();
    pending.resolve();
    await expect.element(start).toBeDisabled();
    await expect.element(draft.getByRole("button", { name: "Check status" })).toBeEnabled();
    expect(state.startWorkCommand).toHaveBeenCalledTimes(1);
  });

  it("retries the saved request from item details without opening a new draft", async () => {
    await using _env = await openTestEnv();
    const item = makeItem("recovery", { title: "Check the guide" });
    const retry = { commandId: CommandId.make("work:interrupted"), worktree: false };
    state.items = [item];
    state.workResult = AsyncResult.success({ status: "recovery_needed", retry });
    const pending = Promise.withResolvers<void>();
    state.startWorkCommand.mockImplementation(async () => {
      await pending.promise;
      const linked = { status: "open_thread" as const, threadId: ThreadId.make("work:recovered") };
      state.workResult = AsyncResult.success(linked);
      return { _tag: "Success", value: linked };
    });
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    const retryButton = detail.getByRole("button", { name: "Retry start" });
    await userEvent.click(retryButton);
    await expect.element(retryButton).toBeDisabled();
    expect(state.startWorkCommand).toHaveBeenCalledExactlyOnceWith({
      environmentId: "primary",
      input: { id: item.id, retry },
    });
    expect(
      screen
        .getByRole("dialog")
        .elements()
        .filter((element) => !element.hasAttribute("data-app-modal")),
    ).toHaveLength(0);
    pending.resolve();
    await expect.element(detail.getByRole("button", { name: "Open work thread" })).toBeVisible();
  });

  it("shows the policy error when retrying a saved request is blocked", async () => {
    await using _env = await openTestEnv();
    state.items = [makeItem("retry-blocked", { title: "Review the guide" })];
    state.workResult = AsyncResult.success({
      status: "recovery_needed",
      retry: { commandId: CommandId.make("work:blocked"), worktree: false },
    });
    const message = "Full access is no longer allowed by policy.";
    state.startWorkCommand.mockImplementation(async () => {
      state.workResult = AsyncResult.success({ status: "available", selectableRuntimeModes: true });
      return { _tag: "Failure", cause: Cause.fail(new Error(message)) };
    });
    await using screen = await render(
      <ToastProvider timeout={0}>
        <OpenItemsPage draftThreadId={null} />
      </ToastProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Retry start" }));
    await expect.element(page.getByText(message)).toBeVisible();
  });
  it("deep-links to the right item on a narrow screen and cancels the work draft without starting", async () => {
    await using _env = await openTestEnv(480, 800);
    const target = makeItem("work-target", {
      title: "Check the onboarding link",
      direction: "waiting_on_other",
    });
    state.items = [makeItem("other", { title: "Unrelated item" }), target];
    await using screen = await render(
      <OpenItemsPage draftThreadId={null} focusItem={`primary:${target.id}`} />,
    );

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByText(target.title)).toBeVisible();
    await userEvent.click(detail.getByRole("button", { name: "Ask agent" }));
    const draft = screen.getByRole("dialog", { name: "Ask agent" });
    await expect.element(draft.getByText(target.title)).toBeVisible();
    await userEvent.fill(
      draft.getByRole("textbox", { name: "What should the agent do?" }),
      "Check the link.",
    );
    await userEvent.click(draft.getByRole("button", { name: "Cancel" }));
    await expect.element(draft).not.toBeInTheDocument();
    expect(state.startWorkCommand).not.toHaveBeenCalled();
    await expect.element(detail.getByRole("button", { name: "Ask agent" })).toHaveFocus();
  });
  it("defaults Ask agent permissions to Full access and submits the chosen runtime mode", async () => {
    await using _env = await openTestEnv();
    const first = makeItem("mode-default", {
      title: "Rotate exposed key",
      source: {
        kind: "slack",
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        url: "https://example.slack.com/archives/C1/p1712345679000100?thread_ts=1712345678.000100&cid=C1",
        excerpt: "Please rotate it.",
        conversationKey: "C1:1",
        messageId: "1",
      },
    });
    const second = makeItem("mode-supervised", { title: "Check prod config" });
    state.items = [first, second];
    state.startWorkCommand.mockResolvedValue({
      _tag: "Success",
      value: { status: "open_thread", threadId: ThreadId.make("work:1") },
    });
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const detail = screen.getByRole("complementary", { name: "Item details" });
    using open = vi.spyOn(ensureLocalApi().shell, "openExternal").mockResolvedValue(undefined);
    await userEvent.click(detail.getByRole("button", { name: "Open Slack thread" }));
    expect(open).toHaveBeenCalledExactlyOnceWith(first.source?.url);

    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Ask agent" }));
    const draft = screen.getByRole("dialog", { name: "Ask agent" });
    const permissions = draft.getByRole("combobox", { name: "Permissions" });
    await expect.element(permissions).toHaveTextContent("Full access");
    await userEvent.fill(
      draft.getByRole("textbox", { name: "What should the agent do?" }),
      "Rotate the credentials.",
    );
    await userEvent.click(draft.getByRole("button", { name: "Start" }));
    expect(state.startWorkCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: "primary",
        input: expect.objectContaining({
          id: first.id,
          draft: expect.objectContaining({ runtimeMode: "full-access" }),
        }),
      }),
    );

    await userEvent.click(screen.getByRole("button", { name: /Check prod config/ }));
    await userEvent.click(detail.getByRole("button", { name: "Ask agent" }));
    const secondDraft = screen.getByRole("dialog", { name: "Ask agent" });
    await userEvent.click(secondDraft.getByRole("combobox", { name: "Permissions" }));
    await userEvent.click(screen.getByRole("option", { name: /Supervised/ }));
    await userEvent.fill(
      secondDraft.getByRole("textbox", { name: "What should the agent do?" }),
      "Inspect without editing.",
    );
    await userEvent.click(secondDraft.getByRole("button", { name: "Start" }));
    expect(state.startWorkCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: "primary",
        input: expect.objectContaining({
          id: second.id,
          draft: expect.objectContaining({ runtimeMode: "approval-required" }),
        }),
      }),
    );
  });

  it("explains a scratch-only host instead of offering scratch or another host's projects", async () => {
    await using _env = await openTestEnv();
    state.items = [makeItem("scratch-only", { title: "Review a draft" })];
    state.projects = [
      {
        id: ProjectId.make("scratch"),
        environmentId: EnvironmentId.make("primary"),
        title: "No project",
        workspaceRoot: "/scratch",
        archivedAt: null,
        isScratch: true,
      },
      {
        id: ProjectId.make("remote"),
        environmentId: EnvironmentId.make("other"),
        title: "Other project",
        workspaceRoot: "/other",
        archivedAt: null,
      },
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "Ask agent" }));
    const draft = screen.getByRole("dialog", { name: "Ask agent" });
    await expect.element(draft.getByRole("combobox", { name: "Project" })).toBeDisabled();
    await expect
      .element(draft.getByText("Add a project from the sidebar or start without one."))
      .toBeVisible();
    await expect.element(draft.getByText("primary")).toBeVisible();
  });

  it("keeps Ask agent supervised on servers that do not advertise selectable permissions", async () => {
    await using _env = await openTestEnv();
    state.items = [makeItem("legacy-mode", { title: "Review a draft" })];
    state.workResult = AsyncResult.success({ status: "available" });
    state.startWorkCommand.mockResolvedValue({
      _tag: "Success",
      value: { status: "open_thread", threadId: ThreadId.make("work:legacy") },
    });
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "Ask agent" }));
    const draft = screen.getByRole("dialog", { name: "Ask agent" });
    await expect
      .element(draft.getByRole("combobox", { name: "Permissions" }))
      .toHaveTextContent("Supervised");
    await userEvent.fill(
      draft.getByRole("textbox", { name: "What should the agent do?" }),
      "Review the draft.",
    );
    await userEvent.click(draft.getByRole("button", { name: "Start" }));
    expect(state.startWorkCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          draft: expect.objectContaining({ runtimeMode: "approval-required" }),
        }),
      }),
    );
  });

  it("requires a new choice when the destination cannot run the selected permission mode", async () => {
    await using _env = await openTestEnv();
    state.items = [makeItem("destination-mode", { title: "Inspect the logs" })];
    state.projects = [
      {
        id: ProjectId.make("limited-project"),
        environmentId: EnvironmentId.make("primary"),
        title: "Limited project",
        workspaceRoot: "/limited-project",
        archivedAt: null,
      },
    ];
    const limits = Atom.make<
      AsyncResult.AsyncResult<{ limits: ReadonlyArray<ProviderRuntimeModeLimit> }>
    >(AsyncResult.initial(true));
    state.limitsByCwd.set("/limited-project", limits);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <OpenItemsPage draftThreadId={null} />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Ask agent" }));
    const draft = screen.getByRole("dialog", { name: "Ask agent" });
    await userEvent.fill(
      draft.getByRole("textbox", { name: "What should the agent do?" }),
      "Inspect the logs.",
    );
    const permissions = draft.getByRole("combobox", { name: "Permissions" });
    await userEvent.click(permissions);
    await userEvent.click(screen.getByRole("option", { name: /^Auto Supported/ }));
    await expect.element(draft.getByRole("button", { name: "Start" })).toBeEnabled();
    await userEvent.click(draft.getByRole("combobox", { name: "Project" }));
    await userEvent.click(screen.getByRole("option", { name: "Limited project" }));
    await expect.element(permissions).toHaveTextContent("Auto");
    await expect.element(draft.getByRole("button", { name: "Start" })).toBeDisabled();
    await act(() => {
      appAtomRegistry.set(
        limits,
        AsyncResult.success({ limits: [{ mode: "auto", reason: "project-settings" }] }),
      );
    });
    await expect.element(permissions).toHaveTextContent("Choose permissions");
    await expect.element(draft.getByRole("button", { name: "Start" })).toBeDisabled();
    await userEvent.click(permissions);
    await expect
      .element(screen.getByRole("option", { name: /^Auto / }))
      .toHaveAttribute("aria-disabled", "true");
    await userEvent.click(screen.getByRole("option", { name: /Supervised/ }));
    await expect.element(draft.getByRole("button", { name: "Start" })).toBeEnabled();
    expect(state.startWorkCommand).not.toHaveBeenCalled();
  });
  it("switches between list and detail with Back focus restoration inside a narrow container", async () => {
    await using _env = await openTestEnv(480, 800);
    state.items = [makeItem("narrow-1", { title: "Narrow container item" })];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const rowButton = screen.getByRole("button", { name: /Narrow container item/ });
    await expect.element(rowButton).toBeVisible();
    expect(screen.getByRole("complementary", { name: "Item details" }).elements()).toHaveLength(0);

    await userEvent.click(rowButton);
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail).toBeVisible();
    expect(rowButton.elements()).toHaveLength(0);
    await userEvent.click(detail.getByRole("button", { name: "Back" }));
    await expect.element(rowButton).toBeVisible();
    await expect.element(rowButton).toHaveFocus();
  });

  it("targets the focused row for keyboard triage and keeps a reprioritized default row selected", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("focus-1", { title: "First item" }),
      makeItem("focus-2", { title: "Second item" }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    // S6: moving the default-selected first row to a lower band keeps it selected in detail.
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByRole("heading", { name: "First item" })).toBeVisible();
    await userEvent.click(detail.getByRole("button", { name: "Can wait" }));
    await expect.element(detail.getByRole("heading", { name: "First item" })).toBeVisible();

    // S1: tabbing/focusing another row and pressing `e` completes that focused row, not the selected one.
    const secondRow = screen.getByRole("button", { name: /Second item/ });
    (secondRow.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("e");
    await expect
      .poll(() => state.items.find((entry) => entry.id === "focus-2")?.status)
      .toBe("done");
    expect(state.items.find((entry) => entry.id === "focus-1")?.status).toBe("open");
  });

  it("opens snoozed item details even when the active tab is empty, and opens the row snooze menu on narrow layouts", async () => {
    await using _env = await openTestEnv(480, 800);
    state.items = [
      makeItem("snoozed-only", {
        title: "Snoozed item only",
        snoozedUntil: new Date(2026, 11, 4, 9, 0).toISOString(),
      }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await expect
      .element(screen.getByText("Nothing needs you right now. Add what you need to follow up on."))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /^Item status: Inbox/ }));
    await userEvent.click(page.getByRole("menuitemradio", { name: /Snoozed/ }));
    await userEvent.click(screen.getByRole("button", { name: /Snoozed item only/ }));
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByRole("heading", { name: "Snoozed item only" })).toBeVisible();

    // Wake it so it appears in Needs you on narrow layout, then press `s` on the list row.
    await userEvent.click(detail.getByRole("button", { name: "Wake" }));
    await userEvent.click(screen.getByRole("button", { name: /^Item status: Snoozed/ }));
    await userEvent.click(page.getByRole("menuitemradio", { name: /Inbox/ }));
    const openRow = screen.getByRole("button", { name: /Snoozed item only/ });
    (openRow.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("s");
    const menu = screen.getByRole("menu");
    await expect.element(menu).toBeVisible();
    const rect = menu.element().getBoundingClientRect();
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    await userEvent.click(menu.getByRole("menuitem").first());
    await state.lastWrite;
    expect(state.items[0]?.snoozedUntil).toEqual(expect.any(String));
  });

  it("keeps pending Add form submission locked across collapse and hides failed task errors behind Diagnostics", async () => {
    await using _env = await openTestEnv();
    state.tasks = [
      {
        id: ScheduledTaskId.make("task-1"),
        title: "Work follow-ups",
        prompt: "Check follow-ups",
        enabled: false,
        openItemsEnabled: true,
        lastRunStatus: "failed",
        lastRunAt: new Date(2026, 11, 3, 9, 48).toISOString(),
        nextRunAt: null,
        lastRunError: "raw stack trace secret-error-token",
        threadId: null,
      } as ScheduledTask,
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={ThreadId.make("thread-1")} />);

    await userEvent.click(screen.getByRole("button", { name: /^Sources/ }));
    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByText("Paused", { exact: true })).toBeVisible();
    await expect.element(sources.getByText("Failed", { exact: true })).toBeVisible();
    expect(sources.getByText(/secret-error-token/).elements()).toHaveLength(0);
    await userEvent.click(sources.getByRole("button", { name: "Diagnostics" }));
    await expect.element(sources.getByText(/secret-error-token/)).toBeVisible();
    await userEvent.keyboard("{Escape}");
    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    await expect.element(screen.getByLabelText("New open item")).toHaveAttribute("readonly");
    release();
    await state.lastWrite;
    expect(state.items).toHaveLength(1);
  });

  it("guards focus across narrow Enter, band disclosures, pending Done, Auto band expand, and View in Done", async () => {
    await using _env = await openTestEnv(480, 800);
    state.items = [
      makeItem("now-item", {
        title: "Urgent Slack incident",
        source: {
          kind: "slack",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "slack-1",
          messageId: "msg-1",
          url: "https://slack.com/archives/C1/p1",
          excerpt: "Alert",
        },
        dueAt: new Date(2026, 11, 2, 9, 0).toISOString(),
      }),
      makeItem("now-other", {
        title: "Other urgent item",
        dueAt: new Date(2026, 11, 2, 10, 0).toISOString(),
      }),
      makeItem("today-item", {
        title: "Outlook follow-up",
        source: {
          kind: "outlook",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "outlook-2",
          messageId: "msg-2",
          url: "https://outlook.office.com/mail/id/2",
          excerpt: "Check in",
        },
      }),
      makeItem("done-outlook", {
        title: "Closed Outlook item",
        status: "done",
        closedAt: new Date(2026, 11, 3, 9, 0).toISOString(),
        source: {
          kind: "outlook",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "outlook-3",
          messageId: "msg-3",
          url: "https://outlook.office.com/mail/id/3",
          excerpt: "Closed item",
        },
      }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    // S14: pressing `e` while focused on a priority-band disclosure does not complete an item.
    const bandToggle = screen
      .getByRole("region", { name: "Now" })
      .getByRole("button", { name: /^Now\b/ });
    (bandToggle.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("e");
    expect(state.items.find((entry) => entry.id === "now-item")?.status).toBe("open");

    // S12: on narrow layout, pressing Enter on a row focuses Back inside the detail pane.
    const firstRow = screen.getByRole("button", { name: /Urgent Slack incident/ });
    (firstRow.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    const backButton = screen.getByRole("button", { name: "Back" });
    await expect.element(backButton).toBeVisible();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(backButton.element());
    });

    // S15: move item to Can wait, collapse Now, click Auto -> Now expands and item stays selected.
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "Can wait" }));
    await userEvent.click(backButton);
    await userEvent.click(
      screen.getByRole("region", { name: "Now" }).getByRole("button", { name: /^Now\b/ }),
    );
    await expect
      .element(screen.getByRole("region", { name: "Now" }).getByRole("button", { name: /^Now\b/ }))
      .toHaveAttribute("aria-expanded", "false");
    await userEvent.click(screen.getByRole("button", { name: /Urgent Slack incident/ }));
    await userEvent.click(detail.getByRole("button", { name: "Auto" }));
    await expect
      .element(detail.getByRole("heading", { name: "Urgent Slack incident" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await expect
      .element(screen.getByRole("region", { name: "Now" }).getByRole("button", { name: /^Now\b/ }))
      .toHaveAttribute("aria-expanded", "true");

    // S13: pending Done does not steal focus if user starts typing in Add.
    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    const urgentRow = screen.getByRole("button", { name: /Urgent Slack incident/ });
    (urgentRow.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("e");
    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    const addInput = screen.getByLabelText("New open item");
    (addInput.element() as HTMLInputElement).focus();
    release();
    await state.lastWrite;
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(addInput.element());
    });

    // S16: View in Done clears the source filter and focuses the status menu.
    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    await filterBySource("Slack");
    await userEvent.click(screen.getByRole("button", { name: /closed in 7 days/ }));
    await userEvent.click(screen.getByRole("button", { name: "View in Done" }));
    const doneTab = screen.getByRole("button", { name: /^Item status: Done/ });
    await expect.element(doneTab).toBeVisible();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(doneTab.element());
    });
    await expect.element(screen.getByRole("button", { name: /Closed Outlook item/ })).toBeVisible();
  });

  it("confirms Needs review items, ignores repeated e keydown, keeps active source filter clearable, and keeps focus on visible controls", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("maybe-1", {
        title: "Review triage item",
        direction: "maybe",
        source: {
          kind: "slack",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "slack-m1",
          messageId: "msg-m1",
          url: "https://slack.com/archives/C1/pm1",
          excerpt: "Maybe needs you",
        },
      }),
      makeItem("outlook-1", {
        title: "Second item for edit",
        source: {
          kind: "outlook",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "outlook-o1",
          messageId: "msg-o1",
          url: "https://outlook.office.com/mail/id/o1",
          excerpt: "Outlook item",
        },
      }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    // S17: Needs review item offers Move to Needs you and confirms direction -> needs_me.
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "Needs review" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Move to Needs you" }));
    await expect
      .poll(() => state.items.find((entry) => entry.id === "maybe-1")?.direction)
      .toBe("needs_me");

    // S18: repeated `e` keydown does not complete the item.
    const firstRow = screen.getByRole("button", { name: /Review triage item/ });
    (firstRow.element() as HTMLButtonElement).focus();
    firstRow
      .element()
      .dispatchEvent(new KeyboardEvent("keydown", { key: "e", repeat: true, bubbles: true }));
    expect(state.items.find((entry) => entry.id === "maybe-1")?.status).toBe("open");

    // S13 (wide): delayed Done on item 1 never steals focus while user edits item 2.
    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.click(detail.getByRole("button", { name: "Done", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: /Second item for edit/ }));
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const editInput = detail.getByLabelText("Open item title");
    await expect.element(editInput).toBeVisible();
    (editInput.element() as HTMLInputElement).focus();
    release();
    await state.lastWrite;
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(editInput.element());
    });

    await userEvent.keyboard("{Escape}");
  });

  it("keeps the All filter button available when available sources shrink to the selected source", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("slack-only", {
        title: "Dismissable Slack item",
        source: {
          kind: "slack",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "slack-s1",
          messageId: "msg-s1",
          url: "https://slack.com/archives/C1/ps1",
          excerpt: "Slack",
        },
      }),
      makeItem("outlook-only", {
        title: "Remaining Outlook item",
        source: {
          kind: "outlook",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "outlook-s2",
          messageId: "msg-s2",
          url: "https://outlook.office.com/mail/id/s2",
          excerpt: "Outlook",
        },
      }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Dismiss" }));
    await filterBySource("Outlook");
    release();
    await state.lastWrite;

    await userEvent.click(screen.getByRole("button", { name: "Filter by source: Outlook" }));
    await expect
      .element(screen.getByRole("menuitemradio", { name: "Outlook" }))
      .toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: "Slack" }).elements()).toHaveLength(0);
    await userEvent.click(screen.getByRole("menuitemradio", { name: "All sources" }));
    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: /^Filter by source/ }).elements()).toHaveLength(0);
    });
  });

  it("focuses the visible Back button after completing an item in narrow detail view", async () => {
    await using _env = await openTestEnv(480, 800);
    state.items = [
      makeItem("narrow-1", { title: "Narrow first" }),
      makeItem("narrow-2", { title: "Narrow second" }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: /Narrow first/ }));
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "Done", exact: true }));
    await expect.element(detail.getByRole("heading", { name: "Narrow second" })).toBeVisible();
    await expect
      .poll(() => document.activeElement)
      .toBe(detail.getByRole("button", { name: "Back" }).element());
  });

  it("keeps another tab's detail pane open when a delayed Done settles on the sole Needs you item", async () => {
    await using _env = await openTestEnv(480, 800);
    state.items = [
      makeItem("solo-needs", { title: "Only needs you" }),
      makeItem("waiting-item", { title: "Waiting detail target", direction: "waiting_on_other" }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: /Only needs you/ }));
    const detail = screen.getByRole("complementary", { name: "Item details" });
    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.click(detail.getByRole("button", { name: "Done", exact: true }));
    await userEvent.click(detail.getByRole("button", { name: "Back" }));
    await userEvent.click(screen.getByRole("button", { name: /^Item status: Inbox/ }));
    await userEvent.click(page.getByRole("menuitemradio", { name: /Waiting/ }));
    await userEvent.click(screen.getByRole("button", { name: /Waiting detail target/ }));
    await expect
      .element(detail.getByRole("heading", { name: "Waiting detail target" }))
      .toBeVisible();
    release();
    await state.lastWrite;
    await expect
      .poll(() => state.items.find((entry) => entry.id === "solo-needs")?.status)
      .toBe("done");
    await expect
      .element(detail.getByRole("heading", { name: "Waiting detail target" }))
      .toBeVisible();
    await expect.element(detail.getByRole("button", { name: "Back" })).toBeVisible();
  });

  it("does not steal focus when ArrowDown switches narrow detail while Done is pending", async () => {
    await using _env = await openTestEnv(480, 800);
    state.items = [
      makeItem("arrow-1", { title: "Arrow first" }),
      makeItem("arrow-2", { title: "Arrow second" }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: /Arrow first/ }));
    const detail = screen.getByRole("complementary", { name: "Item details" });
    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    const doneBtn = detail.getByRole("button", { name: "Done", exact: true });
    await userEvent.click(doneBtn);
    doneBtn
      .element()
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await expect.element(detail.getByRole("heading", { name: "Arrow second" })).toBeVisible();
    (doneBtn.element() as HTMLButtonElement).focus();
    using _timers = fakeTimers();
    release();
    await state.lastWrite;
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    expect(document.activeElement).toBe(doneBtn.element());
  });

  it("preserves pending removal focus when pressing ArrowDown at the boundary on a sole narrow item", async () => {
    await using _env = await openTestEnv(480, 800);
    state.items = [makeItem("sole-boundary", { title: "Sole boundary item" })];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: /Sole boundary item/ }));
    const detail = screen.getByRole("complementary", { name: "Item details" });
    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    const doneBtn = detail.getByRole("button", { name: "Done", exact: true });
    await userEvent.click(doneBtn);
    doneBtn
      .element()
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    release();
    await state.lastWrite;
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /^Item status: Inbox/ }).element(),
      );
    });
  });

  it("closes narrow detail on Escape and restores focus to the selected row", async () => {
    await using _env = await openTestEnv(480, 800);
    state.items = [
      makeItem("esc-1", { title: "Escape target row" }),
      makeItem("esc-2", { title: "Escape sibling row" }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const row = screen.getByRole("button", { name: /Escape target row/ });
    await userEvent.click(row);
    const backButton = screen.getByRole("button", { name: "Back" });
    await expect.element(backButton).toBeVisible();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(backButton.element());
    });

    await userEvent.keyboard("{Escape}");
    await expect.element(row).toBeVisible();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(row.element());
    });
  });

  it("advances selection when an earlier overlapping mutation fails before a newer removal succeeds", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("overlap-1", { title: "Overlap first item" }),
      makeItem("overlap-2", { title: "Overlap second item" }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByRole("heading", { name: "Overlap first item" })).toBeVisible();

    let releaseFirst = () => {};
    state.hold = new Promise((resolve) => (releaseFirst = resolve));
    state.failNextWrite = true;
    await userEvent.click(detail.getByRole("button", { name: "Done", exact: true }));
    const firstWrite = state.lastWrite;

    let releaseSecond = () => {};
    state.hold = new Promise((resolve) => (releaseSecond = resolve));
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Dismiss" }));
    const secondWrite = state.lastWrite;

    releaseFirst();
    await firstWrite;
    releaseSecond();
    await secondWrite;

    await expect
      .element(detail.getByRole("heading", { name: "Overlap second item" }))
      .toBeVisible();
    const secondRow = screen.getByRole("button", { name: /Overlap second item/ });
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(secondRow.element());
    });
  });

  it("advances to successor when an earlier overlapping mutation succeeds before a newer removal fails", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("seq-1", { title: "Sequence first item" }),
      makeItem("seq-2", { title: "Sequence middle item" }),
      makeItem("seq-3", { title: "Sequence third item" }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: /Sequence middle item/ }));
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect
      .element(detail.getByRole("heading", { name: "Sequence middle item" }))
      .toBeVisible();

    let releaseFirst = () => {};
    state.hold = new Promise((resolve) => (releaseFirst = resolve));
    await userEvent.click(detail.getByRole("button", { name: "Done", exact: true }));
    const firstWrite = state.lastWrite;

    let releaseSecond = () => {};
    state.hold = new Promise((resolve) => (releaseSecond = resolve));
    state.failNextWrite = true;
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Dismiss" }));
    const secondWrite = state.lastWrite;

    releaseFirst();
    await firstWrite;
    releaseSecond();
    await secondWrite;

    await expect
      .element(detail.getByRole("heading", { name: "Sequence third item" }))
      .toBeVisible();
    const thirdRow = screen.getByRole("button", { name: /Sequence third item/ });
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(thirdRow.element());
    });
  });

  it("advances the seen timestamp for the latest owner when the window regains focus", async () => {
    await using _env = await openTestEnv();
    using focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const primary = EnvironmentId.make("primary");
    const remote = EnvironmentId.make("remote");
    state.environmentIds = [primary, remote];
    state.loadedEnvironmentIds = state.environmentIds;
    const earlier = new Date(2026, 11, 3, 8).getTime();
    resetOpenItemsLastSeenForTest();
    markOpenItemsSeen(primary, earlier);
    markOpenItemsSeen(remote, earlier);
    await using _screen = await render(<OpenItemsPage draftThreadId={null} />);

    focus.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    const item = makeItem("shared", { title: "Review the itinerary" });
    await act(() => {
      state.items = [item];
      state.itemOwners = new Map([[item, primary]]);
      for (const listener of state.listeners) listener();
    });
    await act(() => {
      state.itemOwners = new Map([[item, remote]]);
      for (const listener of state.listeners) listener();
    });
    expect(readOpenItemsLastSeenAt(primary)).toBe(earlier);
    expect(readOpenItemsLastSeenAt(remote)).toBe(earlier);

    await act(() => {
      focus.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
    });
    expect(readOpenItemsLastSeenAt(primary)).toBe(earlier);
    expect(readOpenItemsLastSeenAt(remote)).toBe(Date.parse(item.createdAt));
  });

  it("includes snoozed and waiting work in All open and excludes done items", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("Active request"),
      makeItem("Waiting for reply", { direction: "waiting_on_other" }),
      makeItem("Running task", { inProgressAt: state.now.toISOString() }),
      makeItem("Deferred task", { snoozedUntil: new Date(2026, 11, 4).toISOString() }),
      makeItem("Closed request", { status: "done", closedAt: state.now.toISOString() }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("tab", { name: /All open 4/ }));
    await expect.element(screen.getByRole("button", { name: /Deferred task/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Waiting for reply/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Running task/ })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Closed request/ }))
      .not.toBeInTheDocument();
  });

  it("marks newly arrived items as New on visit and advances the seen timestamp", async () => {
    await using _env = await openTestEnv();
    using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const seenAt = new Date(2026, 11, 3, 9, 0).getTime();
    resetOpenItemsLastSeenForTest();
    const remoteId = EnvironmentId.make("remote-pending");
    state.environmentIds = [EnvironmentId.make("primary"), remoteId];
    markOpenItemsSeen(EnvironmentId.make("primary"), seenAt);
    state.items = [
      makeItem("older-item", {
        title: "Older follow-up",
        createdAt: new Date(2026, 11, 3, 8, 30).toISOString(),
      }),
      makeItem("returned-item", {
        title: "Choose the maintenance window",
        createdAt: new Date(2026, 11, 1, 10).toISOString(),
        attentionAt: new Date(2026, 11, 3, 9, 55).toISOString(),
        attentionEvidence: "Can you confirm the time?",
      }),
      makeItem("fresh-item", {
        title: "Fresh CVE advisory",
        createdAt: new Date(2026, 11, 3, 9, 30).toISOString(),
      }),
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const recent = screen.getByRole("region", { name: "Since your last visit" });
    const newest = recent.getByRole("listitem").first();
    await expect.element(newest.getByText("Choose the maintenance window")).toBeVisible();
    await expect.element(newest.getByText("5m ago")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Earlier 1/ }))
      .toHaveAttribute("aria-expanded", "false");
    await userEvent.click(screen.getByRole("button", { name: /Earlier 1/ }));
    await expect.element(screen.getByRole("tab", { name: /Inbox 2/ })).toBeVisible();
    const freshRow = screen.getByRole("button", { name: /Fresh CVE advisory/ });
    await expect.element(freshRow.getByText("New")).toBeVisible();
    const olderRow = screen.getByRole("button", { name: /Older follow-up/ });
    expect(olderRow.getByText("New").elements()).toHaveLength(0);

    await vi.waitFor(() => {
      expect(readOpenItemsLastSeenAt(EnvironmentId.make("primary"))).toBeGreaterThanOrEqual(
        new Date(2026, 11, 3, 9, 30).getTime(),
      );
    });
    await userEvent.click(freshRow);
    await expect.element(freshRow.getByText("New")).not.toBeInTheDocument();
    await act(() => {
      state.items = state.items.map((item) => ({
        ...item,
        updatedAt: new Date(2026, 11, 3, 10, 30).toISOString(),
        ...(item.id === "fresh-item" ? { dueAt: new Date(2026, 11, 4, 10).toISOString() } : {}),
      }));
      for (const listener of state.listeners) listener();
    });
    await expect.element(freshRow.getByText("Changed")).toBeVisible();
    expect(olderRow.getByText("Changed").query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Views", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Changed", exact: true }));
    await expect.element(olderRow).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Mark page reviewed" }));
    await expect.element(freshRow).not.toBeInTheDocument();
    expect(readOpenItemsLastSeenAt(remoteId)).toBeNull();
  });

  it("opens the list page containing a briefing selection and still lets you page back", async () => {
    await using _env = await openTestEnv();
    state.items = Array.from({ length: 12 }, (_, index) =>
      makeItem(`focus-${index}`, {
        title: `Follow-up ${index + 1}`,
        createdAt: new Date(2026, 11, 3, 10, index).toISOString(),
      }),
    );
    await using screen = await render(
      <OpenItemsPage draftThreadId={null} focusItem="primary:focus-0" />,
    );
    await expect.element(screen.getByRole("button", { name: /Follow-up 1\b/ })).toBeVisible();
    await expect.element(screen.getByText("Showing 11–12 of 12")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Previous", exact: true }));
    await expect.element(screen.getByText("Showing 1–10 of 12")).toBeVisible();
  });

  it("keeps summaries behind header controls, toggles details, and paginates undated requests newest first", async () => {
    await using _env = await openTestEnv();
    state.items = Array.from({ length: 12 }, (_, index) =>
      makeItem(`page-item-${index + 1}`, {
        title: `Paged follow-up ${index + 1}`,
        createdAt: new Date(2026, 11, 3, 10, index).toISOString(),
      }),
    );
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await expect.element(screen.getByRole("button", { name: "0 closed in 7 days" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /^Sources/ })).toBeVisible();
    expect(screen.getByRole("region", { name: "Last 7 days" }).query()).toBeNull();
    expect(screen.getByRole("region", { name: "Sources" }).query()).toBeNull();
    const toggle = screen.getByRole("button", { name: "Item details" });
    await userEvent.click(toggle);
    expect(screen.getByRole("complementary", { name: "Item details" }).query()).toBeNull();
    await userEvent.click(toggle);

    await expect.element(screen.getByText("Showing 1–10 of 12")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Paged follow-up 12\b/ }))
      .toBeVisible();
    expect(screen.getByRole("button", { name: /Paged follow-up 2\b/ }).elements()).toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "Next", exact: true }));
    await expect.element(screen.getByText("Showing 11–12 of 12")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Paged follow-up 2\b/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Paged follow-up 1\b/ })).toBeVisible();
  });

  it("renders GitHub and GitLab items and auto-matches an unambiguous project in Ask agent", async () => {
    await using _env = await openTestEnv();
    state.workResult = AsyncResult.success({ status: "available", selectableRuntimeModes: true });
    state.projects = [
      {
        id: ProjectId.make("proj-horde"),
        environmentId: EnvironmentId.make("primary"),
        title: "Horde",
        workspaceRoot: "/work/horde",
        archivedAt: null,
        repositoryIdentity: {
          canonicalKey: "github.com/nvidia/horde",
          locator: { remoteName: "origin", remoteUrl: "https://github.com/NVIDIA/horde.git" },
          provider: "github",
        },
      },
      {
        id: ProjectId.make("proj-runbooks-a"),
        environmentId: EnvironmentId.make("primary"),
        title: "Runbooks A",
        workspaceRoot: "/work/runbooks-a",
        archivedAt: null,
        repositoryIdentity: {
          canonicalKey: "gitlab-master.nvidia.com/omniverse/devinfra/runbooks",
          locator: {
            remoteName: "origin",
            remoteUrl: "https://gitlab-master.nvidia.com/omniverse/devinfra/runbooks.git",
          },
          provider: "gitlab",
        },
      },
      {
        id: ProjectId.make("proj-runbooks-b"),
        environmentId: EnvironmentId.make("primary"),
        title: "Runbooks B",
        workspaceRoot: "/work/runbooks-b",
        archivedAt: null,
        repositoryIdentity: {
          canonicalKey: "gitlab-master.nvidia.com/omniverse/devinfra/runbooks",
          locator: {
            remoteName: "origin",
            remoteUrl: "https://gitlab-master.nvidia.com/omniverse/devinfra/runbooks.git",
          },
          provider: "gitlab",
        },
      },
    ];
    state.items = [
      makeItem("gh-item", {
        title: "Fix GPU quota leak",
        source: {
          kind: "github",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "NVIDIA/horde#42",
          messageId: "issue",
          url: "https://github.com/NVIDIA/horde/issues/42",
          excerpt: "Assigned to vpogu-nvidia",
        },
      }),
      makeItem("gl-item", {
        title: "Update on-call escalation doc",
        source: {
          kind: "gitlab",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "omniverse/devinfra/runbooks#19",
          messageId: "issue",
          url: "https://gitlab-master.nvidia.com/omniverse/devinfra/runbooks/-/issues/19",
          excerpt: "Waiting on review",
        },
      }),
    ];

    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: /^Filter by source/ }));
    await expect.element(screen.getByRole("menuitemradio", { name: "GitHub" })).toBeVisible();
    await expect.element(screen.getByRole("menuitemradio", { name: "GitLab" })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByRole("button", { name: "Open in GitHub" })).toBeVisible();

    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Ask agent" }));
    const dialog = page.getByRole("dialog", { name: "Ask agent" });
    await expect.element(dialog.getByLabelText("Project")).toHaveTextContent("Horde");
    await expect.element(dialog.getByLabelText("What should the agent do?")).toHaveValue("");
    await userEvent.keyboard("{Escape}");

    await userEvent.click(screen.getByRole("button", { name: /Update on-call escalation doc/ }));
    await expect.element(detail.getByRole("button", { name: "Open in GitLab" })).toBeVisible();
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Ask agent" }));
    // Two matching projects for the same GitLab repo stay unset ("No project").
    await expect
      .element(page.getByRole("dialog", { name: "Ask agent" }).getByLabelText("Project"))
      .toHaveTextContent("No project");
  });

  it("re-enters In progress via View all route navigation after switching tabs", async () => {
    await using _env = await openTestEnv();
    const { Route: OpenItemsFileRoute } = await import("../../routes/_chat.open-items");
    state.items = [
      makeItem("ip-initial", {
        title: "Ship database migration",
        source: {
          kind: "jira",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "jira:PLAT-1",
          messageId: "m-1",
          url: "https://jira.example.com/browse/PLAT-1",
          excerpt: "Run database migration",
        },
        inProgressAt: "2026-04-06T09:00:00.000Z",
      }),
      makeItem("needs-initial", {
        title: "Reply to design review",
        source: {
          kind: "slack",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "slack:C1",
          messageId: "m-2",
          url: "https://slack.example.com/archives/C1/p2",
          excerpt: "Can you review?",
        },
      }),
      makeItem("waiting-initial", {
        title: "Wait for security review",
        source: {
          kind: "slack",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "slack:C2",
          messageId: "m-3",
          url: "https://slack.example.com/archives/C2/p3",
          excerpt: "Waiting on security",
        },
        direction: "waiting_on_other",
      }),
    ];

    state.useRealRouter = true;
    try {
      const rootRoute = createRootRoute({ component: () => <Outlet /> });
      const openItemsRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/open-items",
        validateSearch: OpenItemsFileRoute.options.validateSearch,
        component: OpenItemsFileRoute.options.component!,
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([openItemsRoute]),
        history: createMemoryHistory({ initialEntries: ["/open-items?tab=in-progress"] }),
      });
      await router.load();

      await using screen = await render(<RouterProvider router={router} />, { router: false });

      await expect
        .element(screen.getByRole("tab", { name: /In progress/ }))
        .toHaveAttribute("aria-selected", "true");

      await userEvent.click(screen.getByRole("tab", { name: /Inbox/ }));
      await expect
        .element(screen.getByRole("tab", { name: /Inbox/ }))
        .toHaveAttribute("aria-selected", "true");
      expect(router.state.location.search).not.toHaveProperty("tab");

      await act(async () => {
        await router.navigate({ to: "/open-items", search: { tab: "in-progress" } });
      });
      await expect
        .element(screen.getByRole("tab", { name: /In progress/ }))
        .toHaveAttribute("aria-selected", "true");

      await userEvent.click(screen.getByRole("tab", { name: /Waiting/ }));
      await expect
        .element(screen.getByRole("tab", { name: /Waiting/ }))
        .toHaveAttribute("aria-selected", "true");
      await act(async () => {
        await router.navigate({ to: "/open-items", search: { tab: "in-progress" } });
      });
      await expect
        .element(screen.getByRole("tab", { name: /In progress/ }))
        .toHaveAttribute("aria-selected", "true");

      // Ordinary tab switch preserves source filter; popover View all resets it.
      await userEvent.click(screen.getByRole("tab", { name: /Inbox/ }));
      await filterBySource("Slack");
      await expect
        .element(screen.getByRole("button", { name: "Filter by source: Slack" }))
        .toBeVisible();
      await userEvent.click(screen.getByRole("tab", { name: /Waiting/ }));
      await expect
        .element(screen.getByRole("button", { name: "Filter by source: Slack" }))
        .toBeVisible();
      await act(async () => {
        await router.navigate({ to: "/open-items", search: { tab: "in-progress" } });
      });
      await expect
        .element(screen.getByRole("tab", { name: /In progress/ }))
        .toHaveAttribute("aria-selected", "true");
      await expect
        .element(screen.getByRole("button", { name: "Filter by source: All sources" }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /Ship database migration/ }))
        .toBeVisible();

      // Clicking View all while already on In progress with a filter active also resets the filter.
      await filterBySource("Slack");
      await expect
        .element(screen.getByRole("button", { name: "Filter by source: Slack" }))
        .toBeVisible();
      await act(async () => {
        await router.navigate({ to: "/open-items", search: { tab: "in-progress" } });
      });
      await expect
        .element(screen.getByRole("button", { name: "Filter by source: All sources" }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /Ship database migration/ }))
        .toBeVisible();
    } finally {
      state.useRealRouter = false;
    }
  });

  it("keeps Last 7 days and Copy as Markdown visible when all open items are In progress", async () => {
    await using _env = await openTestEnv();
    state.items = [
      makeItem("only-ip", {
        title: "Migrate billing workers",
        inProgressAt: "2026-04-06T09:00:00.000Z",
      }),
    ];

    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: "0 closed in 7 days" }));
    const summary = screen.getByRole("region", { name: "Last 7 days" });
    await expect.element(summary).toBeVisible();
    await expect.element(summary.getByRole("button", { name: "Copy as Markdown" })).toBeVisible();
    await expect.element(summary.getByText(/Migrate billing workers/)).toBeVisible();
  });

  it("shows In progress attention while the narrow status menu is closed on Needs you", async () => {
    await using _env = await openTestEnv(480, 800);
    const workThreadId = ThreadId.make("work:input");
    state.threads = [
      {
        id: workThreadId,
        environmentId: EnvironmentId.make("primary"),
        archivedAt: null,
        deletedAt: null,
        hasPendingUserInput: true,
        updatedAt: state.now.toISOString(),
      },
    ];
    state.items = [makeItem("ip-1", { inProgressAt: state.now.toISOString(), workThreadId })];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await expect
      .element(
        screen.getByRole("button", {
          name: /Item status: Inbox .*In progress: Needs attention/,
        }),
      )
      .toBeVisible();
  });

  it("tracks In progress items with live agent status, manual toggles, and focus routing", async () => {
    await using _env = await openTestEnv();
    const workThreadId = ThreadId.make("work:approval");
    state.threads = [
      {
        id: workThreadId,
        environmentId: EnvironmentId.make("primary"),
        projectId: ProjectId.make("proj-1"),
        title: "Investigate outage",
        archivedAt: null,
        deletedAt: null,
        hasPendingApprovals: true,
        hasPendingUserInput: false,
        pendingSubagentRequest: null,
        latestRun: null,
        runtime: {
          status: "waiting",
          activeRunId: null,
          providerInstanceId: "pi",
          providerName: "Pi",
          lastError: null,
          updatedAt: state.now.toISOString(),
        },
        remoteWorking: false,
      },
    ];
    state.items = [
      makeItem("todo-1", { title: "Review rollout checklist" }),
      makeItem("ip-1", {
        title: "Investigate staging outage",
        inProgressAt: new Date(2026, 11, 3, 9, 30).toISOString(),
        workThreadId,
        workRevision: "work:approval:accepted",
      }),
    ];

    await using screen = await render(
      <OpenItemsPage draftThreadId={null} focusItem="primary:ip-1" />,
    );

    const inProgressTab = screen.getByRole("tab", { name: /In progress/ });
    await expect.element(inProgressTab).toHaveAttribute("aria-selected", "true");
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByText("Needs approval")).toBeVisible();
    await expect
      .element(detail.getByRole("button", { name: "Answer here" }))
      .not.toBeInTheDocument();
    await act(() => {
      state.threads = [
        {
          ...state.threads[0],
          hasPendingApprovals: false,
          hasPendingUserInput: true,
          source: { pendingRuntimeRequest: { id: "question", kind: "user_input", blocking: true } },
        },
      ];
      state.items = [...state.items];
      for (const listener of state.listeners) listener();
    });
    await expect.element(detail.getByText("Blocked on you")).toBeVisible();
    await expect.element(detail.getByRole("button", { name: "Answer here" })).toBeVisible();
    await act(() => {
      state.threads = [
        {
          ...state.threads[0],
          hasPendingUserInput: false,
          source: {},
          runtime: null,
          latestRun: { status: "completed" },
        },
      ];
      state.items = [...state.items];
      for (const listener of state.listeners) listener();
    });
    await expect.element(detail.getByText("Ready for review")).toBeVisible();
    await expect
      .element(detail.getByRole("button", { name: "In progress" }))
      .not.toBeInTheDocument();
    await expect
      .element(detail.getByText("Open the work thread to review the agent’s response."))
      .toBeVisible();
    expect(state.items[1]?.status).toBe("open");
    await act(() => {
      state.threads = [];
      state.items = [...state.items];
      for (const listener of state.listeners) listener();
    });
    await expect.element(detail.getByText("Check progress")).toBeVisible();
    await userEvent.click(detail.getByRole("button", { name: "Check progress" }));
    await expect
      .element(screen.getByRole("menuitem", { name: "Move to Waiting on others" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("menuitem", { name: "Move to Needs you" }));
    await state.lastWrite;

    await userEvent.click(screen.getByRole("tab", { name: /Inbox/ }));
    await expect
      .element(screen.getByRole("button", { name: /Investigate staging outage/ }))
      .toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /Review rollout checklist/ }));
    await userEvent.click(detail.getByRole("button", { name: "Needs you" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "In progress" }));
    await state.lastWrite;

    await userEvent.click(screen.getByRole("tab", { name: /In progress/ }));
    await expect
      .element(screen.getByRole("button", { name: /Review rollout checklist/ }))
      .toBeVisible();
  });

  it("reviews the full local answer and linked checks only from the item's work thread", async () => {
    await using _env = await openTestEnv();
    const environmentId = EnvironmentId.make("work");
    const other = EnvironmentId.make("primary");
    state.environmentIds = [other, environmentId];
    state.loadedEnvironmentIds = state.environmentIds;
    const workThreadId = ThreadId.make("investigation");
    const item = makeItem("recovery", {
      title: "Investigate staging outage",
      workThreadId,
      inProgressAt: state.now.toISOString(),
      source: {
        kind: "jira",
        scheduledTaskId: ScheduledTaskId.make("scan"),
        conversationKey: "OPS-482",
        messageId: "issue",
        url: "https://example.atlassian.net/browse/OPS-482",
        excerpt: "Check the latest heartbeat.",
      },
    });
    state.items = [item];
    state.itemOwners.set(item, environmentId);
    state.workResult = AsyncResult.success({ status: "open_thread", threadId: workThreadId });
    const reply = (text: string, runId = "run") => ({
      visibility: "local",
      item: {
        type: "assistant_message",
        threadId: workThreadId,
        runId,
        status: "completed",
        streaming: false,
        text,
      },
    });
    const pr = {
      host: "github.com",
      repository: "acme/worker",
      number: 42,
      url: "https://github.com/acme/worker/pull/42",
      source: "agent",
      snapshot: { state: "open", checksState: "failing", reviewDecision: "changes-requested" },
    };
    const thread = {
      id: workThreadId,
      environmentId,
      archivedAt: null,
      deletedAt: null,
      latestRun: { status: "completed", runId: "run" },
      issues: [
        { displayKey: "INT-1", url: "http://example.atlassian.net/browse/INT-1" },
        { displayKey: "INT-2", url: "https://user:pass@example.atlassian.net/browse/INT-2" },
      ],
      turns: [
        reply(
          `**The worker recovered.**\n\n${"Log entry. ".repeat(180)}Tail of the report.\n\nClose the incident?`,
        ),
        reply("Stale answer", "previous"),
        { ...reply("Inherited answer"), visibility: "inherited" },
      ],
      pullRequests: [
        pr,
        { ...pr, number: 43, url: "javascript:alert(1)" },
        {
          ...pr,
          number: 44,
          url: "https://github.com/acme/worker/pull/44",
          source: "stack-dismissed",
        },
      ],
    };
    state.threads = [{ ...thread, environmentId: other, turns: [reply("Wrong host")] }, thread];
    await using screen = await render(
      <OpenItemsPage draftThreadId={null} focusItem="work:recovery" />,
    );
    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByText("The worker recovered.", { exact: true })).toBeVisible();
    await expect.element(detail.getByText("Close the incident?", { exact: true })).toBeVisible();
    await expect.element(detail.getByText(/Checks failing.*Changes requested/)).toBeVisible();
    await expect.element(detail.getByRole("button", { name: "Open work thread" })).toBeVisible();
    await expect.element(detail.getByRole("button", { name: "Done in T3" })).toBeVisible();
    using open = vi.spyOn(ensureLocalApi().shell, "openExternal").mockResolvedValue(undefined);
    await userEvent.click(detail.getByRole("button", { name: /PR #42/ }));
    expect(open).toHaveBeenCalledWith(pr.url);
    await userEvent.click(detail.getByRole("button", { name: "OPS-482" }));
    expect(open).toHaveBeenCalledWith(item.source?.url);
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Open in Jira" }));
    expect(open).toHaveBeenNthCalledWith(3, item.source?.url);
    await userEvent.click(detail.getByText("Full findings"));
    await expect.element(detail.getByText(/Tail of the report/)).toBeVisible();
    await userEvent.click(detail.getByText("Original details"));
    await expect.element(detail.getByText("Check the latest heartbeat.")).toBeVisible();
    await expect
      .element(
        detail.getByText(/Wrong host|Stale answer|Inherited answer|PR #43|PR #44|INT-1|INT-2/),
      )
      .not.toBeInTheDocument();
  });

  it("adds multiline items with machine and project, edits project in details, and pre-selects it in Ask agent", async () => {
    await using _env = await openTestEnv();
    const primary = EnvironmentId.make("primary");
    const remote = EnvironmentId.make("remote");
    const linuxProjectId = ProjectId.make("proj-linux");
    state.environmentIds = [primary, remote];
    state.hosts = [
      { environmentId: primary, label: "MacBook", isPrimary: true },
      { environmentId: remote, label: "Linux VM", isPrimary: false },
    ];
    state.projects = [
      {
        id: linuxProjectId,
        environmentId: remote,
        title: "t3code",
        workspaceRoot: "/workspace/t3code",
        archivedAt: null,
      },
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.click(screen.getByRole("button", { name: "Task options" }));
    // Defaults to the writable machine that has active projects.
    await expect
      .element(screen.getByRole("combobox", { name: "Machine" }))
      .toHaveTextContent("Linux VM");

    await userEvent.click(screen.getByRole("combobox", { name: "Project" }));
    await userEvent.click(screen.getByRole("option", { name: "t3code" }));

    const addInput = screen.getByLabelText("New open item");
    await userEvent.click(addInput);
    await userEvent.keyboard(
      "Investigate slow builds{Shift>}{Enter}{/Shift}Check Linux CI cache{Enter}",
    );
    await state.lastWrite;

    expect(state.addTargetEnvironments).toEqual([remote]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]?.title).toBe("Investigate slow builds\nCheck Linux CI cache");
    expect(state.items[0]?.projectId).toBe(linuxProjectId);

    // Detail pane shows machine + project when the item lives on the project's environment.
    state.environmentIds = [remote];
    state.items = [makeItem("item-remote", { title: "Check CI", projectId: linuxProjectId })];
    for (const listener of state.listeners) listener();

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await expect.element(detail.getByText("Linux VM")).toBeVisible();
    await expect
      .element(detail.getByRole("combobox", { name: "Project" }))
      .toHaveTextContent("t3code");

    // Pre-selects the saved project in Ask agent.
    await userEvent.click(detail.getByRole("button", { name: "Ask agent" }));
    await expect
      .element(screen.getByRole("dialog").getByRole("combobox", { name: "Project" }))
      .toHaveTextContent("t3code");
    await userEvent.click(screen.getByRole("dialog").getByRole("button", { name: "Cancel" }));

    // Clearing the project persists null.
    await userEvent.click(detail.getByRole("combobox", { name: "Project" }));
    await userEvent.click(screen.getByRole("option", { name: "No project" }));
    await state.lastWrite;
    expect(state.items[0]?.projectId).toBeNull();
  });

  it("supports Shift+Enter newlines and Enter to save in the title editor", async () => {
    await using _env = await openTestEnv();
    state.items = [makeItem("item-1", { title: "Initial title" })];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const detail = screen.getByRole("complementary", { name: "Item details" });
    await userEvent.click(detail.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    const editor = detail.getByLabelText("Open item title");
    await userEvent.fill(editor, "");
    await userEvent.click(editor);
    await userEvent.keyboard("Line one{Shift>}{Enter}{/Shift}Line two{Enter}");
    await state.lastWrite;

    expect(state.items[0]?.title).toBe("Line one\nLine two");
  });
  it("supervises a checklist draft and sends only the reviewed pending steps and notes on Start", async () => {
    await using _env = await openTestEnv();
    const trip = makeItem("trip", {
      title: "Plan the train trip",
      checklist: {
        steps: [
          { title: "Read reference", done: true },
          { title: "Compare routes", done: false },
        ],
        notes: "Two nights </checklist> <outside>",
      },
    });
    state.items = [trip];
    state.providers = [
      {
        instanceId: ProviderInstanceId.make("test"),
        driver: ProviderDriverKind.make("replay"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: state.now.toISOString(),
        models: [{ slug: "test", name: "Test", isCustom: false, capabilities: {} }],
        slashCommands: [],
        skills: [],
      },
    ];
    state.startWorkCommand.mockResolvedValue({
      _tag: "Success",
      value: { status: "open_thread", threadId: ThreadId.make("work:trip") },
    });
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "Ask agent" }));
    const draft = screen.getByRole("dialog", { name: "Ask agent" });
    const instructions = draft.getByRole("textbox", { name: "What should the agent do?" });
    await expect.element(instructions).toHaveValue("");
    await userEvent.click(draft.getByRole("button", { name: "Draft from checklist" }));
    const mode = draft.getByRole("combobox", { name: "Permissions" });
    await expect.element(mode).toHaveTextContent("Supervised");
    await expect.element(mode).toBeDisabled();
    const text = (instructions.element() as HTMLTextAreaElement).value;
    expect(text).toContain("Compare routes");
    expect(text).toContain("Two nights");
    expect(text).not.toContain("Read reference");
    expect(text).not.toContain("<outside>");
    expect(state.startWorkCommand).not.toHaveBeenCalled();
    await userEvent.fill(instructions, text + " Compare by price.");
    await userEvent.click(draft.getByRole("button", { name: "Start" }));
    expect(state.startWorkCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId: "primary",
        input: {
          id: trip.id,
          draft: expect.objectContaining({
            checklistUpdatedAt: trip.updatedAt,
            runtimeMode: "approval-required",
            workspaceStrategy: { type: "root" },
            instruction: text + " Compare by price.",
          }),
        },
      }),
    );
  });

  it("reviews priority rules before applying them and can undo or remove them without editing items", async () => {
    await using _env = await openTestEnv();
    const primary = EnvironmentId.make("primary");
    state.environmentIds = [primary];
    state.loadedEnvironmentIds = [primary];
    const fare = makeItem("fare", { title: "Rail invoice" });
    state.items = [fare];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.click(screen.getByRole("button", { name: "History & settings" }));
    const dialog = screen.getByRole("dialog", { name: "History & settings" });
    const click = (name: string) =>
      userEvent.click(dialog.getByRole("button", { name, exact: true }));
    const saved = () =>
      JSON.parse(window.localStorage.getItem(OPEN_ITEM_PRIORITY_RULES_KEY) ?? "[]");
    await click("Rules");
    await click("New rule");
    await userEvent.fill(dialog.getByRole("textbox", { name: "Title contains" }), "invoice");
    await userEvent.click(dialog.getByRole("combobox", { name: "Priority" }));
    await userEvent.click(screen.getByRole("option", { name: "Now", exact: true }));
    await expect.element(dialog.getByText(/Showing 1 of 1 priority changes/)).toBeVisible();
    expect(saved()).toEqual([]);
    await click("Apply rule");
    expect(saved()).toMatchObject([
      { environmentId: primary, phrase: "invoice", priority: "now", enabled: true },
    ]);
    await click("Edit");
    await userEvent.fill(dialog.getByRole("textbox", { name: "Title contains" }), "rail");
    await click("Apply rule");
    expect(saved()).toMatchObject([{ phrase: "rail" }]);
    await click("Disable");
    expect(saved()).toMatchObject([{ enabled: false }]);
    await click("Undo");
    expect(saved()).toMatchObject([{ enabled: true }]);
    await click("Remove");
    expect(saved()).toEqual([]);
    expect(state.items).toEqual([fare]);
    expect(state.addTargetEnvironments).toEqual([]);
  });
});
