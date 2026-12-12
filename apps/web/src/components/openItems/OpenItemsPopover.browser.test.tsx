import {
  EnvironmentId,
  type OpenItem,
  OpenItemId,
  type OpenItemSourceHealth,
  type OpenItemsSlackSocketStatus,
  type ScheduledTask,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import {
  markOpenItemsSeen,
  readOpenItemsLastSeenAt,
  resetOpenItemsLastSeenForTest,
} from "../../state/openItemsSeen";

const state = vi.hoisted(() => ({
  environmentId: null as EnvironmentId | null,
  environmentIds: null as ReadonlyArray<EnvironmentId> | null,
  environmentIdentities: [] as ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>,
  now: new Date(2026, 11, 3, 10, 0),
  items: [] as Array<OpenItem>,
  tasks: [] as Array<ScheduledTask>,
  tasksByEnv: null as ReadonlyArray<ReadonlyArray<ScheduledTask>> | null,
  sourceHealth: [] as Array<OpenItemSourceHealth>,
  sourceHealthByEnvironment: undefined as
    | ReadonlyMap<EnvironmentId, ReadonlyArray<OpenItemSourceHealth>>
    | undefined,
  slackSocketByEnvironment: undefined as
    | ReadonlyMap<EnvironmentId, OpenItemsSlackSocketStatus>
    | undefined,
  error: null as string | null,
  canRun: true,
  canRetry: true,
  runCommand: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  retryCommand: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  removeItem: vi.fn(async () => true),
  updateItem: vi.fn(async () => true),
  threads: [] as Array<Record<string, unknown>>,
  navigate: vi.fn(),
  tasksAtom: Symbol("tasks"),
  runCmd: Symbol("runCmd"),
  retryCmd: Symbol("retryCmd"),
}));

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown) => {
      if (atom === state.tasksAtom) {
        return (state.tasksByEnv ?? [state.tasks]).map((tasks) => AsyncResult.success({ tasks }));
      }
      return actual.useAtomValue(atom as never);
    }) as never,
  };
});

vi.mock(import("../../state/scheduledTasks"), () => ({
  scheduledTasksListAtom: (() => state.tasksAtom) as never,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: () => state.environmentIdentities as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const linkedWork = Atom.make(
    AsyncResult.success({
      status: "open_thread",
      threadId: ThreadId.make("work:popover"),
    }),
  );
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      openItemWork: () => linkedWork,
      runScheduledTaskNow: {
        __cmd: state.runCmd,
        permissionAtom: () => Atom.make(() => state.canRun),
      },
      retryOpenItemSource: {
        __cmd: state.retryCmd,
        permissionAtom: () => Atom.make(() => state.canRetry),
      },
      configureOpenItemsSlack: {
        permissionAtom: () => Atom.make(() => true),
      },
      disconnectOpenItemsSlack: {
        permissionAtom: () => Atom.make(() => true),
      },
    } as never,
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { __cmd?: symbol }) =>
    command.__cmd === state.retryCmd ? state.retryCommand : state.runCommand) as never,
}));

vi.mock(import("../../state/openItems"), () => ({
  useOpenItems: () => ({
    environmentId: state.environmentId,
    environmentIds: state.environmentIds ?? (state.environmentId ? [state.environmentId] : []),
    enabled: true,
    loadedEnvironmentIds: state.environmentId ? [state.environmentId] : [],
    items: state.items,
    itemEnvironmentById: new Map(
      state.environmentId === null
        ? []
        : state.items.map((item) => [item.id, state.environmentId!]),
    ),
    transitions: [],
    sourceHealth: state.sourceHealth,
    sourceHealthByEnvironment:
      state.sourceHealthByEnvironment ??
      new Map(state.environmentId ? [[state.environmentId, state.sourceHealth]] : []),
    slackSocket:
      state.environmentId !== null
        ? state.slackSocketByEnvironment?.get(state.environmentId)
        : undefined,
    slackSocketByEnvironment: state.slackSocketByEnvironment ?? new Map(),
    error: state.error,
    isPending: false,
  }),
  useOpenItemsClock: () => state.now,
  useOpenItemsSourceHealthClock: () => state.now,
  useOpenItemActions: () => ({
    canWrite: true,
    canWriteItem: () => true,
    add: vi.fn(async () => true),
    update: state.updateItem,
    remove: state.removeItem,
  }),
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useVisibleThreadShells: (() => state.threads) as never,
  useThreadShells: (() => state.threads) as never,
  useQuietThreadShell: (() => null) as never,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
}));

import { OpenItemsBoardButton } from "./OpenItemsPopover";

function makeTask(patch: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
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
    ...patch,
  } as ScheduledTask;
}

function setup() {
  window.localStorage.clear();
  state.environmentId = EnvironmentId.make("primary");
  state.items = [];
  state.tasks = [makeTask()];
  state.sourceHealth = [
    {
      scheduledTaskId: ScheduledTaskId.make("task-1"),
      source: "slack",
      lastSuccessAt: new Date(2026, 11, 3, 9, 48).toISOString(),
      consecutiveFailures: 0,
      nextAllowedAt: null,
      lastError: null,
    },
    {
      scheduledTaskId: ScheduledTaskId.make("task-1"),
      source: "outlook",
      lastSuccessAt: new Date(2026, 11, 3, 4, 0).toISOString(),
      consecutiveFailures: 3,
      nextAllowedAt: new Date(2026, 11, 3, 12, 0).toISOString(),
      lastError: "outlook-cli: token expired",
    },
  ];
  state.error = null;
  state.canRun = true;
  state.canRetry = true;
  state.runCommand.mockClear();
  state.retryCommand.mockClear();
  state.removeItem.mockClear();
}

describe("OpenItemsPopover Sources", () => {
  it("renders per-source health and retries a failing source", async () => {
    setup();
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));
    const sources = screen.getByRole("region", { name: "Sources" });

    await expect.element(sources.getByText("Work follow-ups")).toBeVisible();
    await expect.element(sources.getByText("ok", { exact: true })).toBeVisible();
    await expect.element(sources.getByText("last ok 12m ago")).toBeVisible();
    await expect.element(sources.getByText("Not checked yet")).toBeVisible();
    await expect.element(sources.getByText("auth failed ×3 · retry in 2h")).toBeVisible();
    await expect.element(sources.getByText("last ok 6h ago")).toBeVisible();
    await expect.element(sources.getByText('"outlook-cli: token expired"')).toBeVisible();

    const retryButton = sources.getByRole("button", { name: "Retry Outlook" });
    await userEvent.click(retryButton);

    expect(state.retryCommand).toHaveBeenCalledWith({
      environmentId: state.environmentId,
      input: {
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        source: "outlook",
      },
    });
  });

  it("disables Retry when the user lacks permission", async () => {
    setup();
    state.canRetry = false;
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));
    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByRole("button", { name: "Retry Outlook" })).toBeDisabled();
  });

  it("disables Retry while the task is running", async () => {
    setup();
    state.tasks = [makeTask({ lastRunStatus: "running" })];
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));
    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByRole("button", { name: "Retry Outlook" })).toBeDisabled();
  });

  it("shows the subscription error instead of Nothing open when loading fails", async () => {
    setup();
    state.error = "Open items stream disconnected";
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Open items stream disconnected");
    expect(screen.getByText("Nothing open").elements()).toHaveLength(0);
  });

  it("shows remote environment sources and routes Refresh and Retry to the remote server", async () => {
    const primaryEnv = EnvironmentId.make("primary-mac");
    const remoteEnv = EnvironmentId.make("remote-vm");
    const remoteTask = makeTask({
      id: ScheduledTaskId.make("task-remote"),
      title: "Open items",
    });
    const remoteHealth: OpenItemSourceHealth = {
      scheduledTaskId: remoteTask.id,
      source: "slack",
      lastSuccessAt: null,
      consecutiveFailures: 1,
      nextAllowedAt: "2026-12-03T10:30:00.000Z",
      lastError: "rate_limited",
    };

    state.environmentId = primaryEnv;
    state.environmentIds = [primaryEnv, remoteEnv];
    state.environmentIdentities = [
      { environmentId: primaryEnv, label: "This Mac" },
      { environmentId: remoteEnv, label: "omniblue-ubuntu24" },
    ];
    state.tasksByEnv = [[], [remoteTask]];
    state.sourceHealth = [remoteHealth];
    state.sourceHealthByEnvironment = new Map([
      [primaryEnv, []],
      [remoteEnv, [remoteHealth]],
    ]);
    state.error = null;
    state.canRun = true;
    state.canRetry = true;
    state.runCommand.mockClear();
    state.retryCommand.mockClear();

    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));
    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByText("Open items")).toBeVisible();
    await expect.element(sources.getByText("omniblue-ubuntu24")).toBeVisible();
    await expect.element(sources.getByText(/rate limited ×1/)).toBeVisible();

    await userEvent.click(sources.getByRole("button", { name: "Refresh" }));
    expect(state.runCommand).toHaveBeenCalledWith({
      environmentId: remoteEnv,
      input: { id: remoteTask.id },
    });

    await userEvent.click(sources.getByRole("button", { name: "Retry Slack" }));
    expect(state.retryCommand).toHaveBeenCalledWith({
      environmentId: remoteEnv,
      input: { scheduledTaskId: remoteTask.id, source: "slack" },
    });

    state.environmentIds = null;
    state.environmentIdentities = [];
    state.tasksByEnv = null;
    state.sourceHealthByEnvironment = undefined;
  });

  it("moves Dismiss into the More actions menu on popover cards", async () => {
    setup();
    const stamp = state.now.toISOString();
    state.items = [
      {
        id: OpenItemId.make("outlook-1"),
        title: "PSIRT Bug 7077322 (ARB): AWS S3 bucket takeover blocking buckets",
        direction: "needs_me",
        status: "open",
        dueAt: null,
        snoozedUntil: null,
        threadId: null,
        createdAt: stamp,
        updatedAt: stamp,
        closedAt: null,
        source: {
          kind: "outlook",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "conv-1",
          messageId: "msg-1",
          url: "https://outlook.office.com/mail/id/1",
          excerpt: "Drew Como added you to ARB on PSIRT bug 7077322.",
        },
      },
    ];
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items, 1 need you" }));
    const needsYou = screen.getByRole("region", { name: "Needs you" });
    await expect.element(needsYou.getByRole("button", { name: "Open in Outlook" })).toBeVisible();
    await expect.element(needsYou.getByRole("button", { name: "Snooze" })).toBeVisible();
    await expect.element(needsYou.getByRole("button", { name: "Done" })).toBeVisible();
    expect(needsYou.getByRole("button", { name: "Dismiss" }).elements()).toHaveLength(0);

    await userEvent.click(needsYou.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Dismiss" }));
    expect(state.removeItem).toHaveBeenCalledWith(OpenItemId.make("outlook-1"));
  });

  it("opens a confirmed Ask agent thread from its popover card", async () => {
    setup();
    const stamp = state.now.toISOString();
    state.items = [
      {
        id: OpenItemId.make("with-work"),
        title: "Check the deployment",
        direction: "needs_me",
        status: "open",
        dueAt: null,
        snoozedUntil: null,
        threadId: null,
        workRevision: "work:popover:accepted",
        createdAt: stamp,
        updatedAt: stamp,
        closedAt: null,
      },
    ];
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open items, 1 need you" }));
    await userEvent.click(screen.getByRole("button", { name: "Open work thread" }));
    expect(state.navigate).toHaveBeenLastCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "primary", threadId: "work:popover" },
    });
  });
  it("shows compact Slack live events status in the popover when configured", async () => {
    setup();
    state.slackSocketByEnvironment = new Map([
      [
        EnvironmentId.make("primary"),
        {
          configured: true,
          state: "connected",
          workspaceUrl: "https://example.slack.com",
          selfUserId: "U123",
          selfUserName: "vikas",
          lastConnectedAt: new Date(2026, 11, 3, 9, 0).toISOString(),
          lastEventAt: new Date(2026, 11, 3, 9, 55).toISOString(),
          lastError: null,
          pendingEventsCount: 1,
        },
      ],
    ]);
    try {
      await using screen = await render(
        <RegistryProvider>
          <SidebarProvider>
            <OpenItemsBoardButton onNavigate={vi.fn()} />
          </SidebarProvider>
        </RegistryProvider>,
      );

      await userEvent.click(screen.getByRole("button", { name: "Open items" }));
      const sources = screen.getByRole("region", { name: "Sources" });
      await expect.element(sources.getByText("Slack live events")).toBeVisible();
      await expect.element(sources.getByText(/1 queued/)).toBeVisible();
      await expect.element(sources.getByRole("button", { name: "Manage" })).toBeVisible();
    } finally {
      state.slackSocketByEnvironment = undefined;
    }
  });

  it("highlights the badge and marks new items until the popover closes", async () => {
    setup();
    const seenAt = new Date(2026, 11, 3, 9, 0).getTime();
    resetOpenItemsLastSeenForTest();
    const remoteId = EnvironmentId.make("remote-pending");
    state.environmentIds = [state.environmentId!, remoteId];
    markOpenItemsSeen(state.environmentId!, seenAt);
    state.items = [
      {
        id: OpenItemId.make("seen-item"),
        title: "Already viewed follow-up",
        direction: "needs_me",
        status: "open",
        dueAt: null,
        snoozedUntil: null,
        threadId: null,
        createdAt: new Date(2026, 11, 3, 8, 30).toISOString(),
        updatedAt: new Date(2026, 11, 3, 8, 30).toISOString(),
        closedAt: null,
      },
      {
        id: OpenItemId.make("fresh-item"),
        title: "Urgent CVE alert",
        direction: "needs_me",
        status: "open",
        dueAt: null,
        snoozedUntil: null,
        threadId: null,
        createdAt: new Date(2026, 11, 3, 9, 30).toISOString(),
        updatedAt: new Date(2026, 11, 3, 9, 30).toISOString(),
        closedAt: null,
      },
    ];
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );

    const trigger = screen.getByRole("button", { name: "Open items, 2 need you, 1 new" });
    await expect.element(trigger).toBeVisible();

    await userEvent.click(trigger);
    const needsYou = screen.getByRole("region", { name: "Needs you" });
    await expect.element(needsYou.getByText("Urgent CVE alert")).toBeVisible();
    await expect.element(needsYou.getByText("New")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("button", { name: "Open items, 2 need you" }))
      .toBeVisible();
    expect(readOpenItemsLastSeenAt(state.environmentId!)).toBeGreaterThan(seenAt);
    expect(readOpenItemsLastSeenAt(remoteId)).toBeNull();
    state.environmentIds = null;
  });

  it("caps popover In progress rows at 3 and suppresses only visible waiting-agent duplicates", async () => {
    setup();
    const envId = state.environmentId!;
    const stamp = state.now.toISOString();
    const makeThread = (id: string, title: string, approval: boolean) => ({
      id: ThreadId.make(id),
      environmentId: envId,
      projectId: "proj-1",
      title,
      archivedAt: null,
      deletedAt: null,
      hasPendingApprovals: approval,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      latestRun: null,
      runtime: {
        status: approval ? "waiting" : "running",
        activeRunId: null,
        providerInstanceId: "pi",
        providerName: "Pi",
        lastError: null,
        updatedAt: stamp,
      },
      remoteWorking: false,
      updatedAt: stamp,
    });
    state.threads = [
      makeThread("t-visible-wait", "Visible waiting thread", true),
      makeThread("t-hidden-wait", "Hidden waiting thread", true),
    ];
    state.items = [
      {
        id: OpenItemId.make("ip-1"),
        title: "First visible waiting item",
        direction: "needs_me",
        status: "open",
        dueAt: null,
        snoozedUntil: null,
        inProgressAt: new Date(2026, 11, 3, 8, 0).toISOString(),
        workThreadId: ThreadId.make("t-visible-wait"),
        threadId: null,
        createdAt: stamp,
        updatedAt: stamp,
        closedAt: null,
      },
      {
        id: OpenItemId.make("ip-2"),
        title: "Second in-progress item",
        direction: "needs_me",
        status: "open",
        dueAt: null,
        snoozedUntil: null,
        inProgressAt: new Date(2026, 11, 3, 8, 10).toISOString(),
        workThreadId: null,
        threadId: null,
        createdAt: stamp,
        updatedAt: stamp,
        closedAt: null,
      },
      {
        id: OpenItemId.make("ip-3"),
        title: "Third in-progress item",
        direction: "needs_me",
        status: "open",
        dueAt: null,
        snoozedUntil: null,
        inProgressAt: new Date(2026, 11, 3, 8, 20).toISOString(),
        workThreadId: null,
        threadId: null,
        createdAt: stamp,
        updatedAt: stamp,
        closedAt: null,
      },
      {
        id: OpenItemId.make("ip-4"),
        title: "Fourth overflow item",
        direction: "needs_me",
        status: "open",
        dueAt: null,
        snoozedUntil: null,
        inProgressAt: new Date(2026, 11, 3, 8, 30).toISOString(),
        workThreadId: ThreadId.make("t-hidden-wait"),
        threadId: null,
        createdAt: stamp,
        updatedAt: stamp,
        closedAt: null,
      },
    ];
    try {
      await using screen = await render(
        <RegistryProvider>
          <SidebarProvider>
            <OpenItemsBoardButton onNavigate={vi.fn()} />
          </SidebarProvider>
        </RegistryProvider>,
      );

      await userEvent.click(screen.getByRole("button", { name: /Open items/ }));
      const inProgress = screen.getByRole("region", { name: "In progress" });
      await expect.element(inProgress.getByText("First visible waiting item")).toBeVisible();
      await expect.element(inProgress.getByText("Fourth overflow item")).toBeVisible();
      // Capped to 3 rows: two attention items + oldest remaining item, with View all 4 link.
      expect(inProgress.getByText("Third in-progress item").elements()).toHaveLength(0);
      await expect.element(inProgress.getByRole("button", { name: "View all 4" })).toBeVisible();
      await userEvent.click(inProgress.getByRole("button", { name: "View all 4" }));
      expect(state.navigate).toHaveBeenLastCalledWith({
        to: "/open-items",
        search: { tab: "in-progress" },
      });
      // Both waiting threads are visible in the top 3 (attention sorted first), so no duplicate Waiting agents section renders.
      expect(screen.getByRole("region", { name: "Agents waiting" }).elements()).toHaveLength(0);
    } finally {
      state.threads = [];
    }
  });
});
