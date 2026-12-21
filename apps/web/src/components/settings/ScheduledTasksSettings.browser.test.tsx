import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type UnifiedSettings,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { createModelCapabilities } from "@t3tools/shared/model";
import { act, render } from "../../../test/render";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { ConfirmDialogHost } from "../ConfirmDialogHost";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const task: ScheduledTask = {
  id: ScheduledTaskId.make("nightly"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId: ThreadId.make("older-thread"),
  sendMode: "queue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

// Stands in for the thread family read the editor makes when the shell lacks the bound thread.
const threadFamilyRead = {
  snapshotSequence: 1,
  threads: [
    {
      id: task.threadId,
      title: "Fix login bug",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    },
  ],
};

const state = vi.hoisted(() => ({
  connected: true,
  pendingPhase: null as "connecting" | "connected" | null,
  tasksLoaded: true,
  remove: vi.fn(),
  tasks: [] as ScheduledTask[],
  secondary: false,
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
  upsert: vi.fn(),
  preview: vi.fn(),
}));
const secondaryId = EnvironmentId.make("secondary");
const permissions = new Map<string, Atom.Writable<boolean>>();
type TaskList = { readonly tasks: ReadonlyArray<ScheduledTask>; readonly timeZone: string };
// The list each machine streams when several are in scope; unset machines are still loading.
const taskLists = new Map<string, Atom.Writable<AsyncResult.AsyncResult<TaskList>>>();
function taskList(id: string) {
  const existing = taskLists.get(id);
  if (existing) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<TaskList>>(AsyncResult.initial());
  taskLists.set(id, created);
  return created;
}

function setup() {
  state.connected = true;
  state.pendingPhase = null;
  state.tasksLoaded = true;
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.tasks = [task];
  state.secondary = false;
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.upsert.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.preview.mockReset().mockReturnValue(
    Effect.succeed({
      status: "ok",
      sample: {
        title: "Renew library card",
        recordId: "42",
        excerpt: "Due today",
        direction: "needs_me",
      },
    }),
  );
  permissions.clear();
  taskLists.clear();
  permissions.set(environmentId, Atom.make(true));
  permissions.set(secondaryId, Atom.make(true));
  permissions.set("", Atom.make(false));
}

function secondaryEnvironment() {
  return { ...environment(), environmentId: secondaryId, label: "Secondary" };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

function environment() {
  return {
    environmentId,
    label: "Laptop",
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: state.pendingPhase ?? (state.connected ? "connected" : "disconnected") },
    serverConfig: state.connected
      ? {
          environment: {
            platform: "linux",
            capabilities: { oneTimeSchedules: true, customOpenItemsSources: true },
          },
        }
      : null,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scope = () => {
    const entry = environment();
    return {
      scope: { kind: "all", label: "All", members: [], environmentIds: [environmentId] },
      environments: state.secondary ? [entry, secondaryEnvironment()] : [entry],
      connectedEnvironments: state.connected
        ? state.secondary
          ? [entry, secondaryEnvironment()]
          : [entry]
        : [],
      environment: entry,
      target: null,
      targets: [],
    };
  };
  return {
    ...(await original()),
    useSettingsScope: scope as never,
  };
});
const slackRead = { slackSocket: { state: "auth_failed" } };
const historyRead = {
  promptPreview: true,
  items: [
    {
      id: "invoice",
      title: "Review yesterday’s invoice",
      direction: "needs_me",
      updatedAt: "2026-12-16T00:00:00Z",
      source: {
        kind: "slack",
        scheduledTaskId: task.id,
        excerpt: "Due this week",
        url: "https://example.test",
      },
      checklist: { notes: "private" },
    },
    {
      title: "Another schedule",
      direction: "needs_me",
      source: { kind: "slack", scheduledTaskId: "work" },
    },
  ],
};
vi.mock(import("../../state/openItems"), async (original) => ({
  ...(await original()),
  useOpenItemsEnvironmentScope: (() => ({ environmentIds: [environmentId] })) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => state.providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      deleteScheduledTask: {
        ...actual.serverEnvironment.deleteScheduledTask,
        run: state.remove,
      },
      openItemsLive: (({
        environmentId: id,
        input,
      }: {
        environmentId: string;
        input: { slackStatusOnly?: boolean };
      }) =>
        id === environmentId ? (input.slackStatusOnly ? slackRead : historyRead) : null) as never,
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) =>
        taskList(environmentId)) as never,
      previewOpenItems: {
        ...actual.serverEnvironment.previewOpenItems,
        run: state.preview,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        run: state.upsert,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: { ...actual.threadFamilies, familyAtom: (() => threadFamilyRead) as never },
  };
});
// Mirrors the real query: a null request (disconnected environment) has no data.
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => ({
    data:
      request === null ||
      request === threadFamilyRead ||
      request === slackRead ||
      request === historyRead
        ? request
        : { tasks: state.tasksLoaded ? state.tasks : [], openItemActions: true },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId) =>
    id === secondaryId ? secondaryEnvironment() : environment()) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [{ id: projectId, environmentId, title: "Project" }]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
}));

function setupEffortTask(supportedRuntimeModes?: ServerProvider["supportedRuntimeModes"]) {
  setup();
  const selection = {
    ...task.modelSelection,
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  state.tasks = [{ ...task, threadId: null, modelSelection: selection }];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, defaultModelSelection: selection };
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([
    {
      instanceId: selection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      ...(supportedRuntimeModes ? { supportedRuntimeModes } : {}),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-03T00:00:00.000Z",
      models: [
        {
          slug: selection.model,
          name: "GPT-5.4",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [
                  { id: "low", label: "Low", isDefault: true },
                  { id: "high", label: "High" },
                ],
                currentValue: "low",
              },
            ],
          }),
        },
        { slug: "plain", name: "Plain model", isCustom: false, capabilities: null },
        { slug: "gpt-5.5", name: "Bound model", isCustom: false, capabilities: null },
      ],
      skills: [],
      slashCommands: [],
    },
  ]);
  return selection;
}

async function fillTitleAndPrompt() {
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Effort task");
  await userEvent.fill(page.getByRole("textbox", { name: "Prompt", exact: true }), "Review issues");
}

describe("ScheduledTasksSettings", () => {
  it("only deletes a scheduled task after confirmation, including after cancelling", async () => {
    setup();
    await using screen = await render(
      <>
        <ScheduledTasksSettings />
        <ConfirmDialogHost />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(state.remove).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(state.remove).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("button", { name: "Actions for Review issues" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: task.id },
      }),
    );
  });

  it.each([false])(
    "keeps model options when the same model is reselected (existing task: %s)",
    async (editing) => {
      const selection = setupEffortTask();
      await using screen = await render(
        <ScheduledTasksSettings {...(editing ? { taskId: task.id } : {})} />,
      );
      if (!editing) {
        await screen.getByRole("button", { name: "New task" }).click();
        await page.getByRole("combobox", { name: "Workspace" }).click();
        await page.getByRole("option", { name: "Use the project checkout" }).click();
      }
      await fillTitleAndPrompt();
      await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
      await page.getByRole("option", { name: /GPT-5.4/ }).click();
      await expect.element(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
      await page.getByRole("button", { name: editing ? "Save task" : "Create task" }).click();
      await vi.waitFor(() =>
        expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
          environmentId,
          input: expect.objectContaining({ modelSelection: selection }),
        }),
      );
    },
  );

  it("saves a changed effort and drops options when switching models", async () => {
    const selection = setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "High", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^Low/ }).click();
    await expect.element(page.getByRole("button", { name: "Low", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: {
            ...selection,
            options: expect.arrayContaining([{ id: "reasoningEffort", value: "low" }]),
          },
        }),
      }),
    );

    await screen.rerender(<ScheduledTasksSettings />);
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
    await page.getByRole("option", { name: /Plain model/ }).click();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: { instanceId: selection.instanceId, model: "plain" },
        }),
      }),
    );
  });

  it("shows loading instead of disconnected while a machine's config is pending", async () => {
    setup();
    state.connected = false;
    await using screen = await render(<ScheduledTasksSettings />);
    for (const phase of ["connecting", "connected"] as const) {
      state.pendingPhase = phase;
      await screen.rerender(<ScheduledTasksSettings key={phase} />);
      await expect
        .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
        .toBeVisible();
      await expect.element(screen.getByText("Environment disconnected")).not.toBeInTheDocument();
    }
    state.secondary = true;
    await screen.rerender(<ScheduledTasksSettings key="multi" />);
    await expect.element(screen.getByText(/Not connected/)).not.toBeInTheDocument();
    state.pendingPhase = null;
    await screen.rerender(<ScheduledTasksSettings key="disconnected" />);
    await expect.element(screen.getByText(/Not connected: Laptop/)).toBeVisible();
  });

  it("creates on a permitted secondary and reacts to permission changes", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(permissions.get(environmentId)!, false);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
    const create = screen.getByRole("button", { name: "New task" });
    await expect.element(create).toBeEnabled();
    await act(() => registry.set(permissions.get(secondaryId)!, false));
    await expect.element(create).toBeDisabled();
    await act(() => registry.set(permissions.get(secondaryId)!, true));
    await expect.element(create).toBeEnabled();
    await create.click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
  });
  it.each([true, false])("saves interval quiet hours when enabled is %s", async (enabled) => {
    setupEffortTask();
    const quietHours = { start: "20:00", end: "07:00", timeZone: "America/New_York" };
    const schedule = { type: "interval", everyMs: 900_000, quietHours } as const;
    state.tasks = state.tasks.map((task) => ({ ...task, schedule }));
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    const toggle = page.getByRole("switch", { name: "Quiet hours", exact: true });
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("textbox", { name: "Time zone" }))
      .toHaveValue(quietHours.timeZone);
    if (!enabled) await toggle.click();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          schedule: {
            type: "interval",
            everyMs: schedule.everyMs,
            ...(enabled ? {} : { quietHours: null }),
          },
        }),
      }),
    );
  });

  it("opens an empty setup directly on the linked machine and only offers recurring triggers", async () => {
    setupEffortTask();
    await using _screen = await render(
      <ScheduledTasksSettings environmentId={environmentId} setupOpenItems />,
    );
    await expect.element(page.getByRole("button", { name: "Add source" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Save schedule" })).toBeDisabled();
    expect(page.getByRole("button", { name: "Once" }).query()).toBeNull();
    expect(page.getByRole("button", { name: "Webhook" }).query()).toBeNull();
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it("checks a custom draft only with consent and saves without any built-in sources", async () => {
    setupEffortTask();
    await using _screen = await render(
      <ScheduledTasksSettings environmentId={environmentId} setupOpenItems />,
    );
    const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
    const fill = (name: string, value: string) =>
      userEvent.fill(page.getByRole("textbox", { name, exact: true }), value);
    await click("Add source");
    await click("Custom tool");
    await fill("Source name", "Library");
    await fill("CLI or MCP tool", "my-tasks");
    await fill("What to look for", "Tasks due today");
    expect(page.getByRole("button", { name: "Check source" }).query()).toBeNull();
    await expect.element(page.getByText(/CLI tools run on schedule/)).toBeVisible();
    await fill("CLI or MCP tool", "mcp__tasks__list");
    await click("Check source");
    expect(state.preview).not.toHaveBeenCalled();
    await click("Run check");
    await expect.element(page.getByText("Renew library card")).toBeVisible();
    expect(state.preview.mock.calls[0]![1].input).not.toHaveProperty("projectId");
    expect(state.upsert).not.toHaveBeenCalled();
    await fill("CLI or MCP tool", "my-tasks");
    await fill("Source name", "To-dos");
    expect(page.getByText("Renew library card").query()).toBeNull();
    await click("Add action");
    await fill("Button label", "Prepare reply");
    await fill("Agent instructions", "Draft a response for my review.");
    await click("Add source");
    await click("Save schedule");
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          openItemsSources: [],
          openItemsCustomRevision: 0,
          openItemsCustomSources: [
            {
              label: "To-dos",
              tool: "my-tasks",
              instructions: "Tasks due today",
              actions: [
                {
                  id: expect.any(String),
                  kind: "work",
                  label: "Prepare reply",
                  instruction: "Draft a response for my review.",
                },
              ],
            },
          ],
        }),
      }),
    );
  });
  it("requires a receipt public key for guarded actions and drops it when the guard is removed", async () => {
    setupEffortTask();
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const providers = registry.get(state.providers);
    const providerInstanceId = ProviderInstanceId.make("documents");
    registry.set(state.providers, [
      ...providers,
      {
        ...providers[0]!,
        instanceId: providerInstanceId,
        driver: ProviderDriverKind.make("hermes"),
      },
    ]);
    const action = {
      id: "file",
      kind: "work",
      label: "File attachment",
      instruction: "File the verified attachment.",
      providerInstanceId,
    } as const;
    const source = {
      id: "00000000-0000-4000-8000-000000000001",
      label: "Documents",
      tool: "documents",
      instructions: "Find attachments.",
      actions: [action],
    };
    state.tasks = [
      {
        ...task,
        threadId: null,
        openItemsEnabled: true,
        openItemsSources: [],
        openItemsCustomSources: [source],
        openItemsCustomRevision: 1,
      },
    ];
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings taskId={task.id} />
      </RegistryContext.Provider>,
    );
    await page.getByRole("button", { name: "Edit Documents" }).click();
    const guard = page.getByRole("switch", { name: "Require a verified Gmail PDF" });
    const provider = page.getByRole("combobox", { name: "Agent provider" });
    const apply = page.getByRole("button", { name: "Apply changes" });
    const key = page.getByRole("textbox", { name: "Receipt public key" });
    await guard.click();
    await expect.element(provider).toBeDisabled();
    await expect.element(apply).toBeDisabled();
    await userEvent.fill(key, "A".repeat(44));
    await expect.element(apply).toBeDisabled();
    await userEvent.fill(key, "A".repeat(43));
    await expect.element(apply).toBeEnabled();
    await apply.click();
    await page.getByRole("button", { name: "Edit Documents" }).click();
    await expect.element(key).toHaveValue("A".repeat(43));
    await guard.click();
    await expect.element(key).not.toBeInTheDocument();
    await expect.element(provider).toBeEnabled();
    await apply.click();
    await page.getByRole("button", { name: "Save schedule" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledOnce());
    expect(state.upsert.mock.calls[0]![1].input.openItemsCustomSources).toEqual([source]);
  });

  it("compares a draft prompt only against consenting, same-schedule examples without saving", async () => {
    const selection = setupEffortTask();
    state.tasks = [{ ...task, threadId: null, openItemsEnabled: true, modelSelection: selection }];
    state.preview.mockReturnValue(Effect.succeed({ status: "compared", decisions: ["exclude"] }));
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    const prompt = page.getByRole("textbox", { name: "What needs your attention?" });
    await userEvent.fill(prompt, "Only surface overdue invoices.");
    await page.getByRole("button", { name: "Test on recent items" }).click();
    await expect.element(page.getByText("Review yesterday’s invoice")).toBeVisible();
    await expect.element(page.getByText("Another schedule")).not.toBeInTheDocument();
    expect(state.preview).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Compare with draft" }).click();
    await expect.element(page.getByText("Would exclude")).toBeVisible();
    expect(state.preview).toHaveBeenCalledOnce();
    const sent = state.preview.mock.calls[0]![1];
    expect(sent.environmentId).toBe(environmentId);
    expect(sent.input.history).toEqual({
      prompt: "Only surface overdue invoices.",
      examples: [
        { title: "Review yesterday’s invoice", direction: "needs_me", excerpt: "Due this week" },
      ],
    });
    expect(sent.input.runtimeMode).toBe("approval-required");
    await userEvent.fill(prompt, "Surface all invoices.");
    await expect.element(page.getByText("Would exclude")).not.toBeInTheDocument();
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it("cancels an in-flight historical comparison when the draft changes", async () => {
    const selection = setupEffortTask();
    state.tasks = [{ ...task, threadId: null, openItemsEnabled: true, modelSelection: selection }];
    const interrupted = Promise.withResolvers<void>();
    state.preview.mockReturnValue(
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve()))),
    );
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "Test on recent items" }).click();
    await page.getByRole("button", { name: "Compare with draft" }).click();
    await expect.element(page.getByRole("button", { name: "Comparing…" })).toBeDisabled();
    await userEvent.fill(
      page.getByRole("textbox", { name: "What needs your attention?" }),
      "Only reminders.",
    );
    await interrupted.promise;
    await expect.element(page.getByText("Review yesterday’s invoice")).not.toBeInTheDocument();
    expect(state.preview).toHaveBeenCalledOnce();
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it("preserves a legacy schedule and its prompt while opting out of Slack live events", async () => {
    const selection = setupEffortTask();
    const prompt = "  Keep these custom instructions.\n";
    state.tasks = [{ ...task, prompt, openItemsEnabled: true, modelSelection: selection }];
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "Edit Slack" }).click();
    await expect.element(page.getByText("Auth failed")).toBeVisible();
    const slackToggle = page.getByRole("switch", { name: "Use Slack live events" });
    await expect.element(slackToggle).toHaveAttribute("aria-checked", "true");
    await slackToggle.click();
    await page.getByRole("button", { name: "Add action" }).click();
    await userEvent.fill(page.getByRole("textbox", { name: "Button label" }), "Summarize thread");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Agent instructions" }),
      "List the decisions in this thread.",
    );
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await page.getByRole("button", { name: "Save schedule" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          id: task.id,
          requireExisting: true,
          openItemsEnabled: true,
          openItemsSources: ["slack", "jira", "outlook"],
          openItemsSlackSocketEnabled: false,
          openItemsSourceActions: [
            {
              source: "slack",
              actions: [
                {
                  id: expect.any(String),
                  label: "Summarize thread",
                  kind: "work",
                  instruction: "List the decisions in this thread.",
                },
              ],
            },
          ],
          threadId: task.threadId,
          modelSelection: selection,
          runtimeMode: task.runtimeMode,
          prompt,
        }),
      }),
    );
  });

  it("opts into just GitHub and GitLab with supervised access and submits by keyboard", async () => {
    setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New task" }).click();
    await page.getByRole("button", { name: "Send to Open items" }).click();
    for (const name of ["GitHub", "GitLab"]) {
      await page.getByRole("button", { name: "Add source" }).click();
      await page.getByRole("button", { name: `Add ${name}` }).click();
    }
    await userEvent.fill(page.getByRole("spinbutton", { name: "Run every" }), "45");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          openItemsEnabled: true,
          runtimeMode: "approval-required",
          openItemsSources: ["github", "gitlab"],
          schedule: { type: "interval", everyMs: 2700000 },
        }),
      }),
    );
  });

  it("requires an explicit choice when the provider only supports full access", async () => {
    setupEffortTask(["full-access"]);
    await using _screen = await render(
      <ScheduledTasksSettings environmentId={environmentId} setupOpenItems />,
    );
    await page.getByRole("button", { name: "Add source" }).click();
    await page.getByRole("button", { name: "Add GitHub" }).click();
    const save = page.getByRole("button", { name: "Save schedule" });
    await expect.element(save).toBeDisabled();
    await page.getByRole("combobox", { name: "Agent access" }).click();
    await page.getByRole("option", { name: "Full access" }).click();
    await save.click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({ runtimeMode: "full-access" }),
      }),
    );
  });

  it("restores the original task after backing out of a conversion", async () => {
    const selection = setupEffortTask();
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "Send to Open items" }).click();
    await userEvent.fill(
      page.getByRole("textbox", { name: "What needs your attention?" }),
      "New rules",
    );
    await page.getByRole("button", { name: "Back to task" }).click();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          id: task.id,
          openItemsEnabled: false,
          title: "Effort task",
          prompt: "Review issues",
          runtimeMode: task.runtimeMode,
          schedule: task.schedule,
          modelSelection: selection,
        }),
      }),
    );
  });
});
