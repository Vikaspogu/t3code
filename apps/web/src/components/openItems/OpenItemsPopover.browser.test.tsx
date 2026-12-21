import "~/index.css";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OpenItem,
  type OpenItemChecklistTemplate,
  type OpenItemTransition,
  OpenItemId,
  type OpenItemSourceHealth,
  type OpenItemsSlackSocketStatus,
  ProviderDriverKind,
  ProviderInstanceId,
  type ScheduledTask,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { RegistryProvider } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { openItemSelectionKey } from "./openItemsBoard.logic";
import { CODEX_PROVIDER } from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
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
  writable: false,
  add: vi.fn(),
  update: vi.fn(async (_input: { id: OpenItemId; snoozedUntil: string }) => true),
  canRun: true,
  canRetry: true,
  readOnlyEnvironmentId: null as EnvironmentId | null,
  runCommand: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  retryCommand: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  threads: [] as Array<Record<string, unknown>>,
  settingsAtom: vi.fn(),
  providersAtom: vi.fn(),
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
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: state.settingsAtom,
      providersValueAtom: state.providersAtom,
      upsertScheduledTask: {
        permissionAtom: (id: EnvironmentId) => Atom.make(() => id !== state.readOnlyEnvironmentId),
      },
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

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (id) => id !== state.readOnlyEnvironmentId,
  readEnvironmentScope: (id) => id !== state.readOnlyEnvironmentId,
}));

vi.mock(import("../../state/shell"), async (original) => {
  const actual = await original();
  const live = Atom.make("live" as const);
  return {
    ...actual,
    environmentShell: { ...actual.environmentShell, statusAtom: () => live },
    useEnvironmentShellStatus: () => "live" as const,
  };
});

vi.mock(import("../../state/openItems"), async (original) => ({
  ...(await original()),
  useOpenItemActions: (() => ({
    canWrite: state.writable,
    canWriteItem: () => state.writable,
    addEnvironmentIds: state.writable ? (state.environmentIds ?? [state.environmentId]) : [],
    add: state.add,
    update: state.update,
  })) as never,
  useOpenItems: () => ({
    preferenceEnvironmentIds: [],
    environmentId: state.environmentId,
    environmentIds: state.environmentIds ?? (state.environmentId ? [state.environmentId] : []),
    enabled: state.environmentId !== null,
    unavailable: state.environmentId === null,
    canLinkPrimaryThread: state.environmentId === EnvironmentId.make("primary"),
    loadedEnvironmentIds: state.environmentId ? [state.environmentId] : [],
    inboxFeatureEnvironmentIds: [],
    monitoringFeatureEnvironmentIds: [],
    checklistTemplatesByEnvironment: new Map<EnvironmentId, readonly OpenItemChecklistTemplate[]>(),
    itemEnvironmentByObject: new Map(
      state.environmentId === null ? [] : state.items.map((item) => [item, state.environmentId!]),
    ),
    transitionEnvironmentByObject: new Map<OpenItemTransition, EnvironmentId>(),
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
}));

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const live = Atom.make("live" as const);
  const noError = Atom.make(null);
  const detail = Atom.make(() => ({
    environmentId: "remote",
    projection: {
      thread: { id: "shared", providerInstanceId: "reviewer", worktreePath: null, projectId: null },
      providerThreads: [],
      providerSessions: [],
      runtimeRequests: [
        {
          id: "question",
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: DateTime.makeUnsafe(state.now),
        },
      ],
      turnItems: [
        {
          type: "user_input_request",
          requestId: "question",
          questions: [{ id: "choice", question: "Which version?", options: [] }],
        },
      ],
    },
  }));
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      statusAtom: () => live,
      errorAtom: () => noError,
      quietThreadAtom: () => detail as never,
    },
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      quietThreadShellsAtom: Atom.make(() => state.threads) as never,
      quietThreadShellAtom: ({ environmentId, threadId }) =>
        Atom.make(
          () =>
            state.threads.find(
              (thread) => thread.id === threadId && thread.environmentId === environmentId,
            ) ?? null,
        ) as never,
    },
  };
});

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
  useThreadVisibleTurnItems: ((ref: { threadId: ThreadId } | null) => {
    if (!ref) return [];
    const reply = (text: string, runId = "active", phase = "final_answer") => ({
      visibility: "local",
      item: {
        type: "assistant_message",
        runId,
        threadId: ref.threadId,
        status: "completed",
        streaming: false,
        phase,
        text,
      },
    });
    return [
      reply("The worker recovered.\n\nShould we close this incident?"),
      reply("Stale run", "previous"),
      reply("Checking logs", "active", "commentary"),
    ];
  }) as never,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useRouter: (() => ({ state: { location: { pathname: "/draft" } } })) as never,
}));

import { OpenItemsBoardButton } from "./OpenItemsPopover";
import { OpenItemsSourceHealth } from "./OpenItemsShared";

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
  state.writable = false;
  state.add.mockReset();
  state.update.mockClear();
  state.canRun = true;
  state.canRetry = true;
  state.readOnlyEnvironmentId = null;
  state.navigate.mockClear();
  state.runCommand.mockClear();
  state.retryCommand.mockClear();
}

describe("OpenItemsBoardButton", () => {
  it("keeps chat open until the user requests the full inbox", async () => {
    setup();
    const onNavigate = vi.fn();
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={onNavigate} />
        </SidebarProvider>
      </RegistryProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));

    expect(onNavigate).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Open full inbox" }));
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(state.navigate).toHaveBeenCalledWith({ to: "/open-items" });
    expect(screen.getByRole("region", { name: "Sources" }).elements()).toHaveLength(0);
  });

  it("preserves new activity through quick look and opens the exact item on its machine", async () => {
    setup();
    const seenAt = new Date(2026, 11, 3, 9, 0).getTime();
    resetOpenItemsLastSeenForTest();
    const remoteId = EnvironmentId.make("remote-pending");
    state.environmentIds = [state.environmentId!, remoteId];
    state.writable = true;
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
    try {
      await using screen = await render(
        <RegistryProvider>
          <SidebarProvider>
            <OpenItemsBoardButton onNavigate={vi.fn()} />
          </SidebarProvider>
        </RegistryProvider>,
      );

      const trigger = screen.getByRole("button", { name: "Open items, 1 need you, 1 new" });
      await expect.element(trigger).toBeVisible();

      await userEvent.click(trigger);

      await expect.element(screen.getByText("Urgent CVE alert")).toBeVisible();
      const picker = screen.getByRole("combobox", { name: "Machine" });
      await expect.element(picker).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Task options" }));
      await expect.element(picker).toBeVisible();
      const add = screen.getByRole("button", { name: "Add", exact: true });
      expect(picker.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
        add.element().getBoundingClientRect().bottom,
      );
      expect(readOpenItemsLastSeenAt(state.environmentId!)).toBe(seenAt);
      expect(state.navigate).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Review request" }));
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/open-items",
        search: {
          focusItem: openItemSelectionKey(state.environmentId, OpenItemId.make("fresh-item")),
        },
      });
      expect(readOpenItemsLastSeenAt(remoteId)).toBeNull();
    } finally {
      state.environmentIds = null;
    }
  });

  it("keeps a rejected task editable for retry without leaving Quick look", async () => {
    setup();
    state.writable = true;
    state.add.mockRejectedValueOnce(new Error("Connection lost")).mockResolvedValueOnce(true);
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: /Open items/ }));
    const draft = screen.getByLabelText("New open item");
    await userEvent.fill(draft, "Prepare for review");
    await userEvent.keyboard("{Enter}");
    await expect.element(draft).toHaveValue("Prepare for review");
    expect(state.navigate).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(state.add).toHaveBeenCalledTimes(2);
    await expect.element(draft).toHaveValue("");
  });

  it("expands the preview, snoozes from click time and opens a captured task on the right machine", async () => {
    setup();
    state.writable = true;
    markOpenItemsSeen(state.environmentId!, state.now.getTime() - 60 * 60_000);
    state.items = [1, 2, 3, 4].map((n) => ({
      id: OpenItemId.make("task-" + n),
      title:
        n === 2
          ? "lab-worker-1 HGX boot failed"
          : n === 3
            ? "lab-worker-1 HGX worker node unhealthy"
            : "Request " + n,
      source:
        n === 2 || n === 3
          ? {
              kind: "jira" as const,
              scheduledTaskId: ScheduledTaskId.make("task-1"),
              conversationKey: "OPS-" + n,
              messageId: "issue",
              url: "https://example.atlassian.net/browse/OPS-" + n,
              excerpt: "Check worker health",
            }
          : null,
      direction: "needs_me",
      status: "open",
      threadId: null,
      dueAt: null,
      snoozedUntil: null,
      createdAt: new Date(state.now.getTime() - n * 60_000).toISOString(),
      updatedAt: state.now.toISOString(),
      closedAt: null,
    }));
    const added = { ...state.items[0]!, id: OpenItemId.make("created"), title: "Book a room" };
    state.add.mockImplementationOnce(
      async (_input, _owner, onSuccess: (item: OpenItem) => void) => {
        onSuccess(added);
        return true;
      },
    );
    await using screen = await render(
      <RegistryProvider>
        <SidebarProvider>
          <OpenItemsBoardButton onNavigate={vi.fn()} />
        </SidebarProvider>
      </RegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: /Open items/ }));
    const more = screen.getByRole("button", { name: "Show 1 more" });
    await expect.element(more).toBeVisible();
    await expect.element(screen.getByText("2 alerts")).toBeVisible();
    await expect.element(screen.getByText("Request 4")).toBeVisible();
    const secondAlert = screen.getByText("lab-worker-1 HGX worker node unhealthy");
    expect(secondAlert.elements()).toHaveLength(0);
    await userEvent.click(more);
    await expect.element(secondAlert).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show less" }));
    const clickedAt = state.now.getTime() + 3 * 60_000;
    using _clock = vi.spyOn(Date, "now").mockReturnValue(clickedAt);
    await userEvent.click(screen.getByRole("button", { name: "Remind in 15 min" }));
    expect(state.update).toHaveBeenCalledWith({
      id: "task-1",
      snoozedUntil: new Date(clickedAt + 15 * 60_000).toISOString(),
    });
    await userEvent.fill(screen.getByLabelText("New open item"), added.title);
    await userEvent.keyboard("{Enter}");
    expect(state.add).toHaveBeenCalledWith(
      expect.objectContaining({ title: added.title }),
      state.environmentId,
      expect.any(Function),
    );
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/open-items",
      search: { focusItem: openItemSelectionKey(state.environmentId, added.id) },
    });
  });

  it("surfaces agent work ready for review even with no new requests", async () => {
    setup();
    const threadId = ThreadId.make("review");
    state.threads = [
      {
        id: threadId,
        environmentId: state.environmentId,
        archivedAt: null,
        deletedAt: null,
        latestRun: { status: "completed", runId: "active" },
      },
    ];
    state.items = [
      {
        id: OpenItemId.make("review-result"),
        title: "OPS-482 assigned to you: Verify worker recovery",
        source: {
          kind: "jira",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "OPS-482",
          messageId: "issue",
          url: "https://example.atlassian.net/browse/OPS-482",
          excerpt:
            "Assigned to Sam (To Do, created 2026-12-02T10:00:00Z): Check the latest heartbeat.",
        },
        direction: "needs_me",
        status: "open",
        threadId: null,
        workThreadId: threadId,
        inProgressAt: state.now.toISOString(),
        dueAt: null,
        snoozedUntil: null,
        createdAt: new Date(2026, 11, 1).toISOString(),
        updatedAt: state.now.toISOString(),
        closedAt: null,
      },
    ];
    state.items.push({
      ...state.items[0]!,
      id: OpenItemId.make("overdue"),
      title: "Update the runbook",
      source: null,
      workThreadId: null,
      inProgressAt: null,
      createdAt: new Date(2026, 11, 2).toISOString(),
      dueAt: new Date(2026, 11, 2).toISOString(),
    });
    try {
      await using screen = await render(
        <RegistryProvider>
          <SidebarProvider>
            <OpenItemsBoardButton onNavigate={vi.fn()} />
          </SidebarProvider>
        </RegistryProvider>,
      );
      await userEvent.click(screen.getByRole("button", { name: "Open items, 2 need you" }));
      await expect.element(screen.getByRole("heading", { name: "Quick look" })).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Review findings" })).toBeVisible();
      await expect
        .element(screen.getByRole("heading", { name: /Verify worker recovery/ }))
        .toBeVisible();
      await expect.element(screen.getByText(/The worker recovered/)).toBeVisible();
      await expect.element(screen.getByText(/Should we close this incident/)).toBeVisible();
      expect(
        screen.getByText(/Check the latest heartbeat|Stale run|Checking logs/).elements(),
      ).toHaveLength(0);
      await userEvent.click(screen.getByRole("button", { name: "Review findings" }));
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: state.environmentId, threadId },
      });
    } finally {
      state.threads = [];
    }
  });

  it("rechecks the request and grant before replying on the other machine without navigating", async () => {
    setup();
    const remote = EnvironmentId.make("remote");
    const driver = ProviderDriverKind.make("hermes");
    const reviewer = { ...CODEX_PROVIDER, driver, instanceId: ProviderInstanceId.make("reviewer") };
    const providers = Atom.make([reviewer]);
    state.settingsAtom.mockReturnValue(
      Atom.make({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: { reviewer: { driver, enabled: true } },
      }),
    );
    state.providersAtom.mockReturnValue(providers);
    state.environmentIds = [state.environmentId!, remote];
    const question = {
      id: ThreadId.make("shared"),
      environmentId: remote,
      title: "Remote deployment",
      archivedAt: null,
      deletedAt: null,
      updatedAt: state.now.toISOString(),
      hasPendingUserInput: true,
      source: { pendingRuntimeRequest: { id: "question", kind: "user_input", blocking: false } },
    };
    state.threads = [
      { ...question, environmentId: state.environmentId, hasPendingUserInput: false },
      question,
    ];
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <OpenItemsBoardButton onNavigate={vi.fn()} />
          </SidebarProvider>
        </AppAtomRegistryProvider>,
      );
      await userEvent.click(screen.getByRole("button", { name: "Open items, 1 need you" }));
      await userEvent.click(
        screen.getByRole("button", { name: /Remote deployment.*Reply requested/ }),
      );
      await userEvent.fill(screen.getByRole("textbox", { name: "Your reply" }), "Use v2");
      const send = screen.getByRole("button", { name: "Send reply" });
      await act(() => appAtomRegistry.set(providers, []));
      await expect.element(send).toBeDisabled();
      await act(() => appAtomRegistry.set(providers, [reviewer]));
      await expect.element(send).toBeEnabled();
      state.threads[1] = { ...question, source: { pendingRuntimeRequest: null } };
      await userEvent.click(send);
      expect(state.runCommand).not.toHaveBeenCalled();
      state.threads[1] = question;
      state.readOnlyEnvironmentId = remote;
      await userEvent.click(send);
      expect(state.runCommand).not.toHaveBeenCalled();
      state.readOnlyEnvironmentId = null;
      await userEvent.click(send);
      await expect.element(screen.getByText("Reply sent")).toBeVisible();
      expect(state.runCommand).toHaveBeenCalledExactlyOnceWith({
        environmentId: remote,
        input: { threadId: "shared", requestId: "question", answers: { choice: "Use v2" } },
      });
      expect(state.navigate).not.toHaveBeenCalled();
    } finally {
      state.environmentIds = null;
      state.readOnlyEnvironmentId = null;
      state.threads = [];
    }
  });

  it("counts a waiting agent and its linked task once in the sidebar and Quick look", async () => {
    setup();
    const envId = state.environmentId!;
    const stamp = state.now.toISOString();
    state.threads = [
      {
        id: ThreadId.make("t-wait"),
        environmentId: envId,
        projectId: "proj-1",
        title: "Waiting thread",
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
          updatedAt: stamp,
        },
        remoteWorking: false,
        updatedAt: stamp,
      },
    ];
    state.threads.push({ ...state.threads[0], environmentId: EnvironmentId.make("other") });
    state.items = [
      {
        id: OpenItemId.make("linked"),
        title: "Check the deployment",
        direction: "needs_me",
        status: "open",
        threadId: null,
        workThreadId: ThreadId.make("t-wait"),
        inProgressAt: stamp,
        dueAt: null,
        snoozedUntil: null,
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

      await userEvent.click(screen.getByRole("button", { name: "Open items, 1 need you" }));
      await expect.element(screen.getByText("Check the deployment")).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: /Waiting thread/ }));
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: envId, threadId: "t-wait" },
      });
    } finally {
      state.threads = [];
    }
  });
});

describe("OpenItemsSourceHealth", () => {
  it("requires an explicit named server for setup and excludes read-only targets", async () => {
    setup();
    const work = EnvironmentId.make("work");
    const home = EnvironmentId.make("home");
    const viewer = EnvironmentId.make("viewer");
    const onNavigate = vi.fn();
    state.environmentIdentities = [
      { environmentId: work, label: "Office VM" },
      { environmentId: home, label: "Home Mac" },
      { environmentId: viewer, label: "Shared server" },
    ];
    state.readOnlyEnvironmentId = viewer;
    state.tasksByEnv = [[makeTask({ openItemsEnabled: false })], [], []];
    try {
      await using screen = await render(
        <RegistryProvider>
          <OpenItemsSourceHealth
            environmentId={work}
            environmentIds={[work, home, viewer]}
            sourceHealth={[]}
            layout="popover"
            onNavigate={onNavigate}
          />
        </RegistryProvider>,
      );

      await userEvent.click(screen.getByRole("button", { name: "Set up sources" }));
      expect(state.navigate).not.toHaveBeenCalled();
      expect(onNavigate).not.toHaveBeenCalled();
      await expect.element(screen.getByRole("menuitem", { name: "Office VM" })).toBeVisible();
      expect(screen.getByRole("menuitem", { name: "Shared server" }).elements()).toHaveLength(0);
      await userEvent.click(screen.getByRole("menuitem", { name: "Home Mac" }));
      expect(onNavigate).toHaveBeenCalledTimes(1);
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/settings/scheduled-tasks",
        search: { environmentId: home, setupOpenItems: true },
      });
    } finally {
      state.environmentIdentities = [];
      state.tasksByEnv = null;
      state.readOnlyEnvironmentId = null;
    }
  });

  it("renders per-source health and retries a failing source", async () => {
    setup();
    await using screen = await render(
      <RegistryProvider>
        <OpenItemsSourceHealth
          environmentId={state.environmentId}
          sourceHealth={state.sourceHealth}
          layout="popover"
        />
      </RegistryProvider>,
    );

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
        <OpenItemsSourceHealth
          environmentId={state.environmentId}
          sourceHealth={state.sourceHealth}
        />
      </RegistryProvider>,
    );

    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByRole("button", { name: "Retry Outlook" })).toBeDisabled();
  });

  it("disables Retry while the task is running", async () => {
    setup();
    state.tasks = [makeTask({ lastRunStatus: "running" })];
    await using screen = await render(
      <RegistryProvider>
        <OpenItemsSourceHealth
          environmentId={state.environmentId}
          sourceHealth={state.sourceHealth}
        />
      </RegistryProvider>,
    );

    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByRole("button", { name: "Retry Outlook" })).toBeDisabled();
  });

  it("refreshes without scanning and routes explicit scans, retries and edits to the writable server", async () => {
    setup();
    const onNavigate = vi.fn();
    const primaryEnv = EnvironmentId.make("primary-mac");
    const remoteEnv = EnvironmentId.make("remote-vm");
    const remoteTask = makeTask({
      id: ScheduledTaskId.make("task-remote"),
      title: "Open items",
      nextRunAt: new Date(state.now.getTime() - 60_000).toISOString(),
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
    state.readOnlyEnvironmentId = primaryEnv;
    state.tasksByEnv = [[makeTask({ id: remoteTask.id, enabled: false })], [remoteTask]];
    state.sourceHealth = [remoteHealth];
    state.sourceHealthByEnvironment = new Map([
      [primaryEnv, []],
      [remoteEnv, [remoteHealth]],
    ]);

    try {
      await using screen = await render(
        <RegistryProvider>
          <OpenItemsSourceHealth
            environmentId={primaryEnv}
            environmentIds={[primaryEnv, remoteEnv]}
            sourceHealth={state.sourceHealth}
            sourceHealthByEnvironment={state.sourceHealthByEnvironment}
            layout="popover"
            onNavigate={onNavigate}
          />
        </RegistryProvider>,
      );

      const sources = screen.getByRole("region", { name: "Sources" });
      await expect.element(sources.getByText("Open items")).toBeVisible();
      await expect.element(sources.getByText("omniblue-ubuntu24")).toBeVisible();
      await expect.element(sources.getByText(/rate limited ×1/)).toBeVisible();

      expect(sources.getByText(/Next run due/).query()).not.toBeNull();
      await userEvent.click(sources.getByRole("button", { name: "Refresh" }));
      expect(state.runCommand).not.toHaveBeenCalled();
      await userEvent.click(sources.getByRole("button", { name: "Run scan now" }));
      expect(state.runCommand).toHaveBeenCalledTimes(1);
      expect(state.runCommand).toHaveBeenCalledWith({
        environmentId: remoteEnv,
        input: { id: remoteTask.id },
      });

      await userEvent.click(sources.getByRole("button", { name: "Retry Slack" }));
      expect(state.retryCommand).toHaveBeenCalledWith({
        environmentId: remoteEnv,
        input: { scheduledTaskId: remoteTask.id, source: "slack" },
      });

      await userEvent.click(sources.getByRole("button", { name: "Manage sources" }));
      expect(onNavigate).toHaveBeenCalledTimes(1);
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/settings/scheduled-tasks",
        search: { environmentId: remoteEnv, taskId: remoteTask.id },
      });
    } finally {
      state.readOnlyEnvironmentId = null;
      state.environmentIds = null;
      state.environmentIdentities = [];
      state.tasksByEnv = null;
      state.sourceHealthByEnvironment = undefined;
    }
  });

  it("shows compact Slack live events status when configured in compact layout", async () => {
    setup();
    const slackMap = new Map([
      [
        EnvironmentId.make("primary"),
        {
          configured: true,
          state: "connected" as const,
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
    await using screen = await render(
      <RegistryProvider>
        <OpenItemsSourceHealth
          environmentId={state.environmentId}
          sourceHealth={state.sourceHealth}
          slackSocketByEnvironment={slackMap}
          layout="popover"
        />
      </RegistryProvider>,
    );

    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByText("Slack live events")).toBeVisible();
    await expect.element(sources.getByText(/1 queued/)).toBeVisible();
    await expect
      .element(sources.getByRole("button", { name: "Manage", exact: true }))
      .toBeVisible();
  });
});
