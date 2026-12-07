import {
  EnvironmentId,
  type OpenItemSourceHealth,
  type ScheduledTask,
  ScheduledTaskId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";

const state = vi.hoisted(() => ({
  environmentId: null as EnvironmentId | null,
  now: new Date(2026, 11, 3, 10, 0),
  tasks: [] as Array<ScheduledTask>,
  sourceHealth: [] as Array<OpenItemSourceHealth>,
  error: null as string | null,
  canRun: true,
  canRetry: true,
  runCommand: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  retryCommand: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  navigate: vi.fn(),
  tasksAtom: Symbol("tasks"),
  canRunAtom: Symbol("canRun"),
  canRetryAtom: Symbol("canRetry"),
  runCmd: Symbol("runCmd"),
  retryCmd: Symbol("retryCmd"),
}));

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown) => {
      if (atom === state.tasksAtom) {
        return [AsyncResult.success({ tasks: state.tasks })];
      }
      if (atom === state.canRunAtom) return state.canRun;
      if (atom === state.canRetryAtom) return state.canRetry;
      return actual.useAtomValue(atom as never);
    }) as never,
  };
});

vi.mock(import("../../state/scheduledTasks"), () => ({
  scheduledTasksListAtom: (() => state.tasksAtom) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      runScheduledTaskNow: {
        __cmd: state.runCmd,
        permissionAtom: () => state.canRunAtom,
      },
      retryOpenItemSource: {
        __cmd: state.retryCmd,
        permissionAtom: () => state.canRetryAtom,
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
    enabled: true,
    items: [],
    transitions: [],
    sourceHealth: state.sourceHealth,
    error: state.error,
    isPending: false,
  }),
  useOpenItemsClock: () => state.now,
  useOpenItemsSourceHealthClock: () => state.now,
  useOpenItemActions: () => ({
    canWrite: true,
    add: vi.fn(async () => true),
    update: vi.fn(async () => true),
    remove: vi.fn(async () => true),
  }),
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useVisibleThreadShells: (() => []) as never,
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
  state.environmentId = EnvironmentId.make("primary");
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
}

describe("OpenItemsPopover Sources", () => {
  it("renders per-source health and retries a failing source", async () => {
    setup();
    await using screen = await render(
      <SidebarProvider>
        <OpenItemsBoardButton onNavigate={vi.fn()} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));
    const sources = screen.getByRole("region", { name: "Sources" });

    await expect.element(sources.getByText("Work follow-ups")).toBeVisible();
    await expect.element(sources.getByText("ok · last ok 12m ago")).toBeVisible();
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
      <SidebarProvider>
        <OpenItemsBoardButton onNavigate={vi.fn()} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));
    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByRole("button", { name: "Retry Outlook" })).toBeDisabled();
  });

  it("disables Retry while the task is running", async () => {
    setup();
    state.tasks = [makeTask({ lastRunStatus: "running" })];
    await using screen = await render(
      <SidebarProvider>
        <OpenItemsBoardButton onNavigate={vi.fn()} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));
    const sources = screen.getByRole("region", { name: "Sources" });
    await expect.element(sources.getByRole("button", { name: "Retry Outlook" })).toBeDisabled();
  });

  it("shows the subscription error instead of Nothing open when loading fails", async () => {
    setup();
    state.error = "Open items stream disconnected";
    await using screen = await render(
      <SidebarProvider>
        <OpenItemsBoardButton onNavigate={vi.fn()} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open items" }));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Open items stream disconnected");
    expect(screen.getByText("Nothing open").elements()).toHaveLength(0);
  });
});
