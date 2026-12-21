import "@fontsource-variable/inter";
import "~/index.css";
import type { ComponentProps } from "react";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  ServerProvider,
  ThreadId,
  MessageId,
  TurnItemId,
  ServerSettings,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { T3_CHAT_THEME, getThemeColorsForAppearance } from "@t3tools/shared/themePalettes";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { environmentContextRecord } from "@t3tools/shared/composerContextReferences";
import { responseContextRecord } from "../../lib/composerContextRecords";
import { useUiStateStore } from "../../uiStateStore";
import { useHandleNewThread, useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { readProjects, useProjects, useQuietThreadShells } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";
import Sidebar from "../Sidebar";
import { SidebarProvider } from "../ui/sidebar";

type Config = Pick<EnvironmentServerConfig, "settings">;
const fixture = vi.hoisted(() => ({
  scheduledTasks: new Map<EnvironmentId, ScheduledTask[]>(),
  configSetters: [] as Array<(configs: ReadonlyMap<EnvironmentId, Config>) => void>,
  providerSetters: [] as Array<
    (providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>) => void
  >,
  setConfigs: (configs: ReadonlyMap<EnvironmentId, Config>): void =>
    fixture.configSetters.forEach((set) => set(configs)),
  setProviders: (providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>): void =>
    fixture.providerSetters.forEach((set) => set(providers)),
  setLive: (_live: ReadonlySet<EnvironmentId>) => {},
}));

vi.mock("../../state/presentation", async (original) => {
  const actual = await original<typeof import("../../state/presentation")>();
  const { Atom } = await import("effect/reactivity");
  const { EnvironmentId } = await import("@t3tools/contracts");
  const { appAtomRegistry } = await import("../../rpc/atomRegistry");
  const configs = Atom.make<ReadonlyMap<EnvironmentId, Config>>(new Map()).pipe(Atom.keepAlive);
  const providers = Atom.make<ReadonlyMap<EnvironmentId, readonly ServerProvider[]>>(
    new Map(),
  ).pipe(Atom.keepAlive);
  fixture.configSetters.push((value) => appAtomRegistry.set(configs, value));
  fixture.providerSetters.push((value) => appAtomRegistry.set(providers, value));
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      connectedEnvironmentIdsAtom: Atom.make([
        EnvironmentId.make("local"),
        EnvironmentId.make("remote"),
      ]),
    },
    environmentPresentations: {
      ...actual.environmentPresentations,
      serverConfigsAtom: Atom.make(
        (get) =>
          new Map(
            [...get(configs)].map(([environmentId, config]) => [
              environmentId,
              {
                ...config,
                environment: { capabilities: { projectOrganization: false } },
                providers: get(providers).get(environmentId) ?? [],
              },
            ]),
          ),
      ),
      providersByEnvironmentAtom: providers,
    },
  };
});
vi.mock("../../state/shell", async (original) => {
  const actual = await original<typeof import("../../state/shell")>();
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("../../rpc/atomRegistry");
  const live = Atom.make<ReadonlySet<EnvironmentId>>(new Set<EnvironmentId>());
  fixture.setLive = (value) => appAtomRegistry.set(live, value);
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      statusAtom: Atom.family((environmentId: EnvironmentId) =>
        Atom.make((get) => (get(live).has(environmentId) ? "live" : "cached")),
      ),
    },
  };
});
vi.mock("../../state/entities", { spy: true });
vi.mock("../../hooks/useHandleNewThread", { spy: true });
vi.mock("../../hooks/useScratchProject", { spy: true });
vi.mock("../../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../../state/session", { spy: true });
vi.mock("../../state/environments", async (original) => {
  const actual = await original<typeof import("../../state/environments")>();
  return {
    ...actual,
    useConnectedEnvironmentIds: vi.fn(actual.useConnectedEnvironmentIds),
    usePrimaryEnvironmentId: vi.fn(actual.usePrimaryEnvironmentId),
    useEnvironmentIdentities: vi.fn(actual.useEnvironmentIdentities),
  };
});
vi.mock("../../lib/t3ProjectFileDefaults", () => ({
  readT3ProjectFile: vi.fn(async () => null),
  peekT3ProjectFile: vi.fn(() => undefined),
}));
vi.mock("../../state/server", async (original) => {
  const actual = await original<typeof import("../../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { appAtomRegistry } = await import("../../rpc/atomRegistry");
  const configs = Atom.make<ReadonlyMap<EnvironmentId, Config>>(new Map()).pipe(Atom.keepAlive);
  const providers = Atom.make<ReadonlyMap<EnvironmentId, readonly ServerProvider[]>>(
    new Map(),
  ).pipe(Atom.keepAlive);
  fixture.configSetters.push((value) => appAtomRegistry.set(configs, value));
  fixture.providerSetters.push((value) => appAtomRegistry.set(providers, value));
  const environmentServerConfigsAtom = Atom.make(
    (get) =>
      new Map(
        [...get(configs)].map(([environmentId, config]) => [
          environmentId,
          {
            ...config,
            providers: get(providers).get(environmentId) ?? [],
          },
        ]),
      ),
  );
  return {
    ...actual,
    environmentServerConfigsAtom,
    serverEnvironment: {
      ...actual.serverEnvironment,
      scheduledTasksLive: ({ environmentId }: { environmentId: EnvironmentId }) =>
        Atom.make(AsyncResult.success({ tasks: fixture.scheduledTasks.get(environmentId) ?? [] })),
    },
    primaryServerKeybindingsAtom: Atom.make(
      compileResolvedKeybindingsConfig([
        { key: "f1", command: "thread.jump.1" },
        { key: "mod+1", command: "thread.jump.1" },
        { key: "ctrl+shift+[", command: "thread.previous" },
        { key: "ctrl+shift+]", command: "thread.next" },
        { key: "f2", command: "thread.jump.2" },
        { key: "mod+2", command: "thread.jump.2" },
      ]),
    ),
  };
});
vi.mock("../sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const alpha = ProviderInstanceId.make("cluster-alpha");
const beta = ProviderInstanceId.make("cluster-beta");
function project(environmentId = local): Project {
  return {
    environmentId,
    id: ProjectId.make("scratch"),
    title: "No project",
    workspaceRoot: "/scratch",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}
function settings(
  instances: Record<string, { driver: "hermes"; displayName: string; enabled?: boolean }>,
): ServerSettings {
  const providerInstances: Record<
    ProviderInstanceId,
    { driver: ProviderDriverKind; displayName: string; enabled?: boolean }
  > = {};
  for (const [id, config] of Object.entries(instances)) {
    providerInstances[ProviderInstanceId.make(id)] = {
      ...config,
      driver: ProviderDriverKind.make(config.driver),
    };
  }
  return { ...DEFAULT_SERVER_SETTINGS, providerInstances };
}
const decodeServerProvider = Schema.decodeSync(ServerProvider);
function snapshot(instanceId: ProviderInstanceId) {
  return decodeServerProvider({
    instanceId,
    driver: "hermes",
    enabled: true,
    installed: true,
    availability: "available",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    version: null,
    models: [{ slug: "m", name: "M", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });
}
const openScratch = vi.fn(async (environmentId: EnvironmentId) => project(environmentId));

const starts: Array<ReturnType<ReturnType<typeof useNewThreadHandler>>> = [];

function setup() {
  fixture.scheduledTasks.clear();
  const previousSettings = getClientSettings();
  const previousCollapse = localStorage.getItem("t3code:sidebar:hermes-collapsed");
  localStorage.removeItem("t3code:sidebar:hermes-collapsed");
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarPinnedStatusEnabled: true });
  fixture.setConfigs(
    new Map([
      [
        local,
        {
          settings: settings({
            [alpha]: { driver: "hermes", displayName: "Cluster Alpha" },
            [beta]: { driver: "hermes", displayName: "Cluster Beta" },
          }),
        },
      ],
    ]),
  );
  fixture.setProviders(new Map([[local, [snapshot(alpha), snapshot(beta)]]]));
  fixture.setLive(new Set([local, remote]));
  vi.mocked(useProjects).mockReturnValue([project(), project(remote)]);
  vi.mocked(readProjects).mockReturnValue([project(), project(remote)]);
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([local, remote]);
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(local);
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  openScratch.mockReset().mockImplementation(async (environmentId) => project(environmentId));
  starts.length = 0;
  vi.mocked(useScratchProject).mockReturnValue({
    openScratchProject: openScratch,
    scratchWorkspaceRootFor: vi.fn(() => "/scratch"),
    scratchEnvironmentId: vi.fn(() => local),
    startScratchThread: vi.fn(async () => undefined),
  });
  vi.mocked(useHandleNewThread).mockImplementation(() => {
    const handler = useNewThreadHandler();
    const handleNewThread: ReturnType<typeof useNewThreadHandler> = (projectRef, options) => {
      const result = handler(projectRef, options);
      starts.push(result);
      return result;
    };
    return {
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: local, projectId: project().id },
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    };
  });
  return {
    [Symbol.dispose]() {
      __setClientSettingsForTests(previousSettings);
      vi.restoreAllMocks();
      if (previousCollapse === null) localStorage.removeItem("t3code:sidebar:hermes-collapsed");
      else localStorage.setItem("t3code:sidebar:hermes-collapsed", previousCollapse);
    },
  };
}

function sidebarElement(
  routeReveal: ComponentProps<typeof Sidebar>["routeReveal"] = {
    observedKey: null,
    pendingKey: null,
  },
) {
  return (
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>
    </AppAtomRegistryProvider>
  );
}

async function mount() {
  return render(sidebarElement());
}

it("shows trigger text only for directly bound T3 tasks in the row's environment", async () => {
  using _fixture = setup();
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local, label: "Local machine" },
    { environmentId: remote, label: "Remote machine" },
  ]);
  const threadId = ThreadId.make("alert-thread");
  const task: ScheduledTask = {
    id: ScheduledTaskId.make("daily"),
    title: "Daily digest",
    prompt: "Read the daily alerts",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: project().id,
    threadId,
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: alpha, model: "m" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };
  fixture.scheduledTasks.set(local, [task]);
  fixture.scheduledTasks.set(remote, [
    { ...task, title: "Unbound digest", threadMode: "new_thread" },
  ]);
  vi.mocked(useQuietThreadShells).mockReturnValue(
    [local, remote].map((environmentId) =>
      makeThreadFixture({
        id: threadId,
        environmentId,
        projectId: project(environmentId).id,
        modelSelection: { instanceId: alpha, model: "m" },
        title: `Alerts on ${environmentId}`,
        hasPendingApprovals: true,
      }),
    ),
  );
  await using screen = await mount();
  await expect.element(screen.getByText("Alerts on remote")).toBeVisible();
  await expect.element(screen.getByText("Schedule: Daily digest")).toBeVisible();
  await expect.element(screen.getByText("Schedule: Unbound digest")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("radio", { name: /^Needs input\s*2$/ }));
  const localTitle = screen
    .getByText("Alerts on local", { exact: true })
    .elements()
    .find((element) => element.closest("[data-sidebar-row]"))!;
  const localRow = localTitle.closest("[data-sidebar-row]");
  expect(localRow?.textContent).toContain("Schedule: Daily digest");
  expect(localRow?.textContent).toContain("Local machine");
  expect(localTitle.parentElement?.textContent).not.toContain("Schedule: Daily digest");
  expect(localTitle.parentElement?.textContent).not.toContain("Local machine");
  const remoteTitle = screen
    .getByText("Alerts on remote", { exact: true })
    .elements()
    .find((element) => element.closest("[data-sidebar-row]"))!;
  const remoteRow = remoteTitle.closest("[data-sidebar-row]");
  expect(remoteRow?.textContent).toContain("Remote machine");
  expect(remoteTitle.parentElement?.textContent).not.toContain("Remote machine");
});
it("opens attached homes without creating scratch resources and preserves legacy-off rendering", async () => {
  using _fixture = setup();
  const previous = getClientSettings();
  using _settings = { [Symbol.dispose]: () => __setClientSettingsForTests(previous) };
  await using screen = await mount();
  await expect
    .element(screen.getByRole("button", { name: "Cluster Alpha conversations" }))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cluster Alpha conversations" }));
  expect(openScratch).not.toHaveBeenCalled();
  await screen.unmount();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarPinnedStatusEnabled: false });
  await using legacy = await mount();
  await expect.element(legacy.getByTestId("sidebar-hermes-home")).not.toBeInTheDocument();
});

it("creates separate scoped drafts for two instances in one scratch project and the same instance in another environment", async () => {
  using _fixture = setup();
  const initial = useComposerDraftStore.getState();
  using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true) };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  fixture.setConfigs(
    new Map([
      [
        local,
        {
          settings: settings({
            [alpha]: { driver: "hermes", displayName: "Cluster Alpha" },
            [beta]: { driver: "hermes", displayName: "Cluster Beta" },
          }),
        },
      ],
      [
        remote,
        { settings: settings({ [alpha]: { driver: "hermes", displayName: "Remote Alpha" } }) },
      ],
    ]),
  );
  fixture.setProviders(
    new Map([
      [local, [snapshot(alpha), snapshot(beta)]],
      [remote, [snapshot(alpha)]],
    ]),
  );
  await using screen = await mount();
  await userEvent.click(
    screen.getByRole("button", { name: "New conversation with Cluster Alpha" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "New conversation with Cluster Beta" }));
  await userEvent.click(screen.getByRole("button", { name: "New conversation with Remote Alpha" }));
  await act(async () => {
    await Promise.all(starts);
  });
  expect(openScratch.mock.calls.map(([environmentId]) => environmentId)).toEqual([
    local,
    local,
    remote,
  ]);
  const sessions = Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey);
  expect(sessions).toHaveLength(3);
  expect(new Set(sessions.map((draft) => draft.threadId)).size).toBe(3);
  expect(new Set(sessions.map((draft) => draft.projectId))).toEqual(new Set([project().id]));
  expect(
    Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey).map(
      (draftId) => useComposerDraftStore.getState().draftsByThreadKey[draftId]?.activeProvider,
    ),
  ).toEqual([alpha, beta, alpha]);
  await userEvent.click(
    screen.getByRole("button", { name: "New conversation with Cluster Alpha" }),
  );
  await act(async () => {
    await Promise.all(starts);
  });
  expect(Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey)).toHaveLength(3);
});

it("keeps attached disabled and cached homes, blocks creation, and removes only detached homes", async () => {
  using _fixture = setup();
  await using screen = await mount();
  await act(() => {
    fixture.setConfigs(
      new Map([
        [
          local,
          {
            settings: settings({
              [alpha]: { driver: "hermes", displayName: "Cluster Alpha", enabled: false },
              [beta]: { driver: "hermes", displayName: "Cluster Beta" },
            }),
          },
        ],
      ]),
    );
    fixture.setLive(new Set());
  });
  await expect
    .element(screen.getByRole("button", { name: "Cluster Alpha conversations" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "New conversation with Cluster Alpha" }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "New conversation with Cluster Beta" }))
    .toBeDisabled();
  await act(() =>
    fixture.setConfigs(
      new Map([
        [
          local,
          { settings: settings({ [beta]: { driver: "hermes", displayName: "Cluster Beta" } }) },
        ],
      ]),
    ),
  );
  await expect
    .element(screen.getByRole("button", { name: "Cluster Alpha conversations" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Cluster Beta conversations" }))
    .toBeVisible();
  expect(openScratch).not.toHaveBeenCalled();
});

it("removes deleted conversations from Hermes groups, pinned and settled shelves, and search", async () => {
  using _fixture = setup();
  const selection = { instanceId: alpha, model: "m" };
  vi.mocked(useQuietThreadShells).mockReturnValue([
    makeThreadFixture({
      id: ThreadId.make("active-cluster"),
      environmentId: local,
      projectId: project().id,
      modelSelection: selection,
      title: "Active cluster alert",
    }),
    makeThreadFixture({
      id: ThreadId.make("pinned-cluster"),
      environmentId: local,
      projectId: project().id,
      modelSelection: selection,
      title: "Pinned cluster alert",
      pinnedAt: "2026-01-01T00:00:00.000Z",
    }),
    makeThreadFixture({
      id: ThreadId.make("settled-cluster"),
      environmentId: local,
      projectId: project().id,
      modelSelection: selection,
      title: "Settled cluster alert",
      settledAt: "2026-01-01T00:00:00.000Z",
    }),
  ]);
  await using screen = await mount();
  await expect.element(screen.getByText("Active cluster alert")).toBeVisible();
  await expect.element(screen.getByText("Pinned cluster alert")).toBeVisible();
  await userEvent.click(screen.getByTestId("sidebar-settled-shelf-toggle"));
  await expect.element(screen.getByText("Settled cluster alert")).toBeVisible();

  const search = screen.getByRole("combobox", { name: "Search threads" });
  await userEvent.fill(search, "cluster alert");
  for (const title of ["Active cluster alert", "Pinned cluster alert", "Settled cluster alert"]) {
    await expect.element(screen.getByRole("option", { name: new RegExp(title) })).toBeVisible();
  }
  await userEvent.fill(search, "");
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  await screen.rerender(sidebarElement());
  for (const title of ["Active cluster alert", "Pinned cluster alert", "Settled cluster alert"]) {
    await expect.element(screen.getByText(title)).not.toBeInTheDocument();
  }

  await userEvent.fill(search, "cluster alert");
  for (const title of ["Active cluster alert", "Pinned cluster alert", "Settled cluster alert"]) {
    await expect
      .element(screen.getByRole("option", { name: new RegExp(title) }))
      .not.toBeInTheDocument();
  }
});

it("changes cached unknown attention to canonical live requests without acknowledging them", async () => {
  using _fixture = setup();
  vi.mocked(useQuietThreadShells).mockReturnValue([
    makeThreadFixture({
      environmentId: local,
      id: ThreadId.make("waiting"),
      projectId: project().id,
      providerInstanceId: alpha,
      hasPendingUserInput: true,
    }),
  ]);
  fixture.setLive(new Set());
  await using screen = await mount();
  await expect.element(screen.getByText("1 not checked")).toBeVisible();
  await act(() => fixture.setLive(new Set([local])));
  await expect.element(screen.getByText("1 needs you")).toBeVisible();
  await expect.element(screen.getByText("1 not checked")).not.toBeInTheDocument();
  expect(openScratch).not.toHaveBeenCalled();
});

it("excludes settled conversations from the All count", async () => {
  using _fixture = setup();
  vi.mocked(useQuietThreadShells).mockReturnValue([
    makeThreadFixture({
      environmentId: local,
      id: ThreadId.make("active-count"),
      projectId: project().id,
      title: "Active count",
    }),
    makeThreadFixture({
      environmentId: local,
      id: ThreadId.make("settled-count"),
      projectId: project().id,
      title: "Settled count",
      settledAt: "2026-01-01T00:00:00.000Z",
      settledOverride: "settled",
    }),
  ]);

  await using screen = await mount();
  await expect.element(screen.getByRole("radio", { name: "All 1" })).toBeVisible();
});

it("filters live requests across Hermes and coding without changing collapse state", async () => {
  using _fixture = setup();
  const initialDrafts = useComposerDraftStore.getState();
  using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(initialDrafts, true) };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const freshDraftId = DraftId.make("mixed-filter-fresh-draft");
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "draft", draftId: freshDraftId });
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(local, project().id), freshDraftId, {
      threadId: ThreadId.make("mixed-filter-fresh-thread"),
    });
  const coding = makeThreadFixture({
    environmentId: local,
    id: ThreadId.make("coding-request"),
    projectId: project().id,
    title: "Coding request",
    hasPendingApprovals: true,
  });
  const hermes = makeThreadFixture({
    environmentId: local,
    id: ThreadId.make("hermes-request"),
    projectId: project().id,
    providerInstanceId: alpha,
    title: "Hermes request",
    hasPendingUserInput: true,
  });
  const idle = makeThreadFixture({
    environmentId: local,
    id: ThreadId.make("hermes-idle"),
    projectId: project().id,
    providerInstanceId: beta,
    title: "Hermes idle",
  });
  const running = makeThreadFixture({
    environmentId: local,
    id: ThreadId.make("hermes-running"),
    projectId: project().id,
    providerInstanceId: beta,
    title: "Hermes working",
    pinnedAt: "2026-01-01T00:00:00.000Z",
    runtime: {
      status: "running",
      activeRunId: null,
      providerInstanceId: beta,
      providerName: null,
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  });
  const limited = makeThreadFixture({
    environmentId: local,
    id: ThreadId.make("hermes-limited"),
    projectId: project().id,
    providerInstanceId: alpha,
    title: "Hermes usage limit",
    runtime: {
      status: "failed",
      activeRunId: null,
      providerInstanceId: alpha,
      providerName: null,
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  });
  vi.mocked(useQuietThreadShells).mockReturnValue([coding, hermes, idle, running, limited]);
  await using screen = await mount();
  await expect.element(screen.getByText("Hermes usage limit", { exact: true })).toBeVisible();
  expect(screen.getByText("1 needs you", { exact: true }).elements()).toHaveLength(1);
  expect(screen.getByText("2 need you", { exact: true }).elements()).toHaveLength(0);
  const all = screen.getByRole("radio", { name: /^All\s*\d+$/ });
  const needsYou = screen.getByRole("radio", { name: /^Needs input\s*2$/ });
  const runningFilter = screen.getByRole("radio", { name: /^Running\s*1$/ });
  const alphaHome = screen.getByRole("button", { name: "Cluster Alpha conversations" });
  const openOutsideFilter = screen.getByText("Open conversation (outside filter)");
  await expect.element(all).toHaveAttribute("aria-checked", "true");
  await expect.element(all).toHaveAccessibleName("All 5");
  expect(alphaHome.element().querySelector('[data-testid="sidebar-hermes-icon"]')).not.toBeNull();
  await userEvent.click(alphaHome);
  await expect.element(screen.getByText("Hermes request")).not.toBeInTheDocument();
  await userEvent.click(needsYou);
  await expect.element(needsYou).toHaveAttribute("aria-checked", "true");
  await expect.element(runningFilter).toHaveAttribute("aria-checked", "false");
  await expect.element(screen.getByText("Coding request")).toBeVisible();
  await expect.element(screen.getByText("Hermes request")).toBeVisible();
  await expect.element(screen.getByText("Hermes idle")).not.toBeInTheDocument();
  const codingRow = screen.getByText("Coding request").elements()[0]?.closest("[data-sidebar-row]");
  const hermesRow = screen.getByText("Hermes request").elements()[0]?.closest("[data-sidebar-row]");
  expect(codingRow?.textContent).toContain("No project");
  expect(hermesRow?.textContent).toContain("Cluster Alpha");
  expect(hermesRow?.querySelector('[data-testid="sidebar-hermes-icon"]')).not.toBeNull();
  await expect.element(screen.getByText("Hermes working")).not.toBeInTheDocument();
  using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
  await userEvent.keyboard("{Control>}1{/Control}");
  expect(navigate).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ params: { environmentId: local, threadId: coding.id } }),
  );
  await userEvent.keyboard("{Control>}2{/Control}");
  expect(navigate).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ params: { environmentId: local, threadId: hermes.id } }),
  );
  await userEvent.keyboard("{Control>}{Shift>}{[}{/Shift}{/Control}");
  expect(navigate).toHaveBeenNthCalledWith(
    3,
    expect.objectContaining({ params: { environmentId: local, threadId: hermes.id } }),
  );
  await act(() => {
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(local, hermes.id),
    });
  });
  await screen.rerender(sidebarElement());
  await userEvent.keyboard("{Control>}{Shift>}{[}{/Shift}{/Control}");
  expect(navigate).toHaveBeenNthCalledWith(
    4,
    expect.objectContaining({ params: { environmentId: local, threadId: coding.id } }),
  );

  await userEvent.click(runningFilter);
  await expect.element(runningFilter).toHaveAttribute("aria-checked", "true");
  await expect.element(needsYou).toHaveAttribute("aria-checked", "false");
  await expect.element(screen.getByText("Coding request")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Hermes working")).toBeVisible();
  const runningRow = screen
    .getByText("Hermes working")
    .elements()[0]
    ?.closest("[data-sidebar-row]");
  const runningOrganizationRow = runningRow;
  expect(runningOrganizationRow?.getAttribute("data-testid")).toBe("sidebar-row-card");
  expect(runningOrganizationRow).not.toBeNull();
  expect(runningOrganizationRow?.textContent).toContain("Cluster Beta");
  expect(runningOrganizationRow?.textContent).toContain("Working");
  expect(runningOrganizationRow?.querySelector("svg.lucide-circle-dashed")).not.toBeNull();
  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(local, idle.id),
  });
  vi.mocked(useQuietThreadShells).mockReturnValue([coding, hermes, idle, limited]);
  await screen.rerender(sidebarElement());
  await userEvent.click(screen.getByRole("radio", { name: /^All 4$/ }));
  await expect.element(all).toHaveAccessibleName("All 4");
  await expect.element(screen.getByText("Nothing is running")).toBeVisible();
  await expect.element(openOutsideFilter).toBeVisible();
  expect(openOutsideFilter.elements()).toHaveLength(1);
  await expect.element(screen.getByText("Hermes idle")).toBeVisible();
  await userEvent.click(all);
  await expect.element(alphaHome).toHaveAttribute("aria-expanded", "false");
  await expect.element(openOutsideFilter).not.toBeInTheDocument();
  await expect.element(screen.getByText("Hermes idle")).toBeVisible();
  expect(openScratch).not.toHaveBeenCalled();
});

it("lists only unread completed results and clears them after a visit", async () => {
  using _fixture = setup();
  const latestRun = {
    runId: "completed-run" as never,
    status: "completed" as const,
    assistantMessageId: null,
    requestedAt: "2026-01-02T00:00:00.000Z",
    startedAt: "2026-01-02T00:00:00.000Z",
    completedAt: "2026-01-02T00:01:00.000Z",
  };
  const completed = makeThreadFixture({
    environmentId: local,
    projectId: project().id,
    providerInstanceId: alpha,
    id: ThreadId.make("completed-result"),
    title: "Completed result",
    lastVisitedAt: "2026-01-02T00:00:30.000Z",
    runtime: {
      providerInstanceId: alpha,
      providerName: "Hermes",
      lastError: null,
      updatedAt: "2026-01-02T00:01:00.000Z",
      status: "completed",
      activeRunId: null,
    },
    latestRun,
  });
  const running = makeThreadFixture({
    environmentId: local,
    projectId: project().id,
    providerInstanceId: beta,
    id: ThreadId.make("still-running"),
    title: "Still running",
    lastVisitedAt: "2026-01-02T00:00:30.000Z",
    runtime: {
      providerInstanceId: beta,
      providerName: "Hermes",
      lastError: null,
      updatedAt: "2026-01-02T00:01:00.000Z",
      status: "running",
      activeRunId: null,
    },
    latestRun,
  });
  const failed = {
    ...completed,
    id: ThreadId.make("failed-result"),
    title: "Failed result",
    latestRun: { ...latestRun, status: "failed" as const },
  };
  vi.mocked(useQuietThreadShells).mockReturnValue([completed, running, failed]);

  await using screen = await mount();
  const completedFilter = screen.getByRole("radio", { name: "Completed 1" });
  await expect.element(screen.getByRole("radio", { name: "Running 1" })).toBeVisible();
  await userEvent.click(completedFilter);
  await expect.element(screen.getByText("Completed result", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Still running", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Failed result", { exact: true })).not.toBeInTheDocument();

  vi.mocked(useQuietThreadShells).mockReturnValue([
    { ...completed, lastVisitedAt: "2026-01-03T00:00:00.000Z" },
    running,
    failed,
  ]);
  await screen.rerender(sidebarElement());
  await expect
    .element(screen.getByRole("radio", { name: "Completed 0" }))
    .toHaveAccessibleName("Completed 0");
  await expect.element(screen.getByText("No completed results", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("Completed result", { exact: true }))
    .not.toBeInTheDocument();
});

it("keeps settled and snoozed actions on shared filtered rows", async () => {
  vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
  using _fixture = setup();
  const latestRun = {
    turnId: "filtered-action-turn" as never,
    runId: "filtered-action-run" as never,
    status: "completed" as const,
    assistantMessageId: null,
    requestedAt: "2026-01-02T00:00:00.000Z",
    startedAt: "2026-01-02T00:00:00.000Z",
    completedAt: "2026-01-02T00:01:00.000Z",
  };
  const completedThread = (id: string, title: string) => ({
    environmentId: local,
    projectId: project().id,
    id: ThreadId.make(id),
    title,
    lastVisitedAt: "2026-01-02T00:00:30.000Z",
    runtime: {
      providerInstanceId: alpha,
      providerName: "Hermes",
      lastError: null,
      updatedAt: "2026-01-02T00:01:00.000Z",
      status: "completed" as const,
      activeRunId: null,
    },
    latestRun,
  });
  vi.mocked(useQuietThreadShells).mockReturnValue([
    makeThreadFixture({
      ...completedThread("settled-filtered", "Settled result"),
      settledAt: "2026-01-02T00:02:00.000Z",
      settledOverride: "settled",
    }),
    makeThreadFixture({
      ...completedThread("snoozed-filtered", "Snoozed result"),
      snoozedUntil: "2027-01-01T00:00:00.000Z",
    }),
  ]);
  await using screen = await mount();
  await userEvent.click(screen.getByRole("radio", { name: "Completed 2" }));
  const filteredRow = (title: string) => {
    const row = [...document.querySelectorAll<HTMLElement>("[data-sidebar-row]")].find(
      (element) =>
        element.textContent?.includes(title) &&
        element.getAttribute("data-sidebar-parent") === null,
    );
    if (!row) throw new Error(`Missing filtered row: ${title}`);
    return row;
  };
  const settledRow = filteredRow("Settled result");
  await userEvent.hover(settledRow);
  expect(settledRow.innerHTML).toContain('aria-label="Un-settle thread"');
  const snoozedRow = filteredRow("Snoozed result");
  await userEvent.hover(snoozedRow);
  expect(snoozedRow.innerHTML).toContain('aria-label="Wake thread now"');
});

it("caps large filter counts and supports keyboard lens navigation", async () => {
  using _fixture = setup();
  vi.mocked(useQuietThreadShells).mockReturnValue(
    Array.from({ length: 100 }, (_, index) =>
      makeThreadFixture({
        environmentId: local,
        projectId: project().id,
        id: ThreadId.make(`lens-thread-${index}`),
        title: `Lens thread ${index}`,
        hasPendingApprovals: index === 0,
      }),
    ),
  );

  await using screen = await mount();
  const all = screen.getByRole("radio", { name: "All 99+" });
  const needsInput = screen.getByRole("radio", { name: "Needs input 1" });
  const completed = screen.getByRole("radio", { name: "Completed 0" });
  const running = screen.getByRole("radio", { name: "Running 0" });
  expect(all.element().textContent).toContain("99+");
  const sidebarElement = all.element().closest<HTMLElement>('[data-slot="sidebar-wrapper"]');
  expect(sidebarElement).not.toBeNull();
  const allElement = all.element();
  const allIcon = allElement.querySelector("svg");
  const allBadge = allElement.querySelector("span");
  expect(allIcon).not.toBeNull();
  expect(allBadge).not.toBeNull();
  const previousRootFontSize = document.documentElement.style.fontSize;
  sidebarElement!.style.width = "208px";
  sidebarElement!.style.borderRight = "1px solid transparent";
  try {
    await document.fonts.load('500 12px "Inter Variable"', "99+");
    for (const fontFamily of ['"Inter Variable"', "system-ui", "Arial"]) {
      sidebarElement!.style.fontFamily = fontFamily;
      for (const fontSize of ["16px", "17px", "18px", "20px"]) {
        document.documentElement.style.fontSize = fontSize;
        const buttonRect = allElement.getBoundingClientRect();
        const buttonStyle = getComputedStyle(allElement);
        const innerLeft = buttonRect.left + Number.parseFloat(buttonStyle.borderLeftWidth);
        const innerRight = buttonRect.right - Number.parseFloat(buttonStyle.borderRightWidth);
        const iconRect = allIcon!.getBoundingClientRect();
        const badgeRect = allBadge!.getBoundingClientRect();
        expect(iconRect.left).toBeGreaterThanOrEqual(innerLeft - 0.5);
        expect(badgeRect.right).toBeLessThanOrEqual(innerRight + 0.5);
        const badgeStyle = getComputedStyle(allBadge!);
        const badgeInnerLeft = badgeRect.left + Number.parseFloat(badgeStyle.borderLeftWidth);
        const badgeInnerRight = badgeRect.right - Number.parseFloat(badgeStyle.borderRightWidth);
        const badgeTextRange = document.createRange();
        badgeTextRange.selectNodeContents(allBadge!);
        const badgeTextRect = badgeTextRange.getBoundingClientRect();
        expect(badgeTextRect.left).toBeGreaterThanOrEqual(badgeInnerLeft - 0.5);
        expect(badgeTextRect.right).toBeLessThanOrEqual(badgeInnerRight + 0.5);
      }
    }
  } finally {
    document.documentElement.style.fontSize = previousRootFontSize;
    sidebarElement!.style.removeProperty("font-family");
    sidebarElement!.style.removeProperty("width");
    sidebarElement!.style.removeProperty("border-right");
  }
  expect(all.element().className).toContain("border-primary/35");
  expect(all.element().className).toContain("bg-primary/2");
  expect(all.element().className).toContain("text-primary-text");
  const root = document.documentElement;
  const previousThemeId = root.dataset.themeId;
  const wasDark = root.classList.contains("dark");
  const themeVariableNames = new Set<string>();
  root.dataset.themeId = "t3-chat";
  sidebarElement!.dataset.appSidebar = "";
  sidebarElement!.classList.add("bg-sidebar");
  try {
    const applyAppearance = (appearance: "light" | "dark") => {
      root.classList.toggle("dark", appearance === "dark");
      for (const [name, value] of Object.entries(
        getThemeColorsForAppearance(T3_CHAT_THEME, appearance) ?? {},
      )) {
        const cssVar = `--app-theme-${name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)}`;
        themeVariableNames.add(cssVar);
        root.style.setProperty(cssVar, value);
      }
    };
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d")!;
    const parseRgba = (cssColor: string): [number, number, number, number] => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = cssColor;
      context.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const compositeRgba = (
      bg: [number, number, number, number],
      fg: [number, number, number, number],
    ): [number, number, number, number] => [
      bg[0] * (1 - fg[3]) + fg[0] * fg[3],
      bg[1] * (1 - fg[3]) + fg[1] * fg[3],
      bg[2] * (1 - fg[3]) + fg[2] * fg[3],
      1,
    ];
    const luminance = ([r, g, b]: [number, number, number, number]): number => {
      const channel = (value: number): number => {
        const normalized = value / 255;
        return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const measureBadgeContrast = (buttonEl: Element): number => {
      const radiogroup = buttonEl.closest<HTMLElement>('[role="radiogroup"]')!;
      const badgeEl = buttonEl.querySelector<HTMLElement>("span")!;
      const sidebarBg = parseRgba(getComputedStyle(sidebarElement!).backgroundColor);
      const gradientMatches =
        getComputedStyle(radiogroup).backgroundImage.match(
          /(?:rgba?|oklch|oklab|color)\([^)]*\)/g,
        ) ?? [];
      expect(gradientMatches.length).toBeGreaterThanOrEqual(2);
      const barBgs = gradientMatches.map((stop) => compositeRgba(sidebarBg, parseRgba(stop)));
      const buttonFill = parseRgba(getComputedStyle(buttonEl).backgroundColor);
      const badgeFill = parseRgba(getComputedStyle(badgeEl).backgroundColor);
      const badgeText = parseRgba(getComputedStyle(badgeEl).color);
      return Math.min(
        ...barBgs.map((barBg) => {
          const buttonBg = compositeRgba(barBg, buttonFill);
          const badgeBg = compositeRgba(buttonBg, badgeFill);
          const badgeFg = compositeRgba(badgeBg, badgeText);
          const l1 = luminance(badgeBg);
          const l2 = luminance(badgeFg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        }),
      );
    };
    const tokenProbe = document.createElement("span");
    sidebarElement!.appendChild(tokenProbe);
    try {
      for (const appearance of ["light", "dark"] as const) {
        applyAppearance(appearance);
        const sidebarBg = parseRgba(getComputedStyle(sidebarElement!).backgroundColor);
        for (const tokenClass of [
          "text-primary-text",
          "text-warning-foreground",
          "text-error-foreground",
          "text-success-foreground",
          "text-info-foreground",
        ]) {
          tokenProbe.className = tokenClass;
          const tokenFg = compositeRgba(sidebarBg, parseRgba(getComputedStyle(tokenProbe).color));
          const l1 = luminance(sidebarBg);
          const l2 = luminance(tokenFg);
          expect((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toBeGreaterThanOrEqual(4.5);
        }
        expect(measureBadgeContrast(allElement)).toBeGreaterThanOrEqual(4.5);
        expect(measureBadgeContrast(needsInput.element())).toBeGreaterThanOrEqual(4.5);
        await userEvent.hover(all);
        expect(measureBadgeContrast(allElement)).toBeGreaterThanOrEqual(4.5);
        await userEvent.unhover(all);
      }
    } finally {
      tokenProbe.remove();
    }
  } finally {
    root.classList.toggle("dark", wasDark);
    delete sidebarElement!.dataset.appSidebar;
    sidebarElement!.classList.remove("bg-sidebar");
    if (previousThemeId === undefined) {
      delete root.dataset.themeId;
    } else {
      root.dataset.themeId = previousThemeId;
    }
    for (const cssVar of themeVariableNames) {
      root.style.removeProperty(cssVar);
    }
  }
  expect(needsInput.element().className).toContain("border-transparent");
  expect(needsInput.element().querySelector("span")?.className).toContain(
    "text-warning-foreground",
  );
  expect(needsInput.element().querySelector("svg")?.getAttribute("class")).toContain(
    "text-warning-foreground",
  );
  expect(completed.element().querySelector("svg")?.getAttribute("class")).not.toContain(
    "text-success-foreground",
  );
  expect(running.element().querySelector("svg")?.getAttribute("class")).not.toContain(
    "text-info-foreground",
  );
  await userEvent.hover(needsInput);
  await expect.element(screen.getByText("Needs input", { exact: true })).toBeVisible();

  await userEvent.click(all);
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(needsInput).toHaveAttribute("aria-checked", "true");
  expect(needsInput.element().className).toContain("border-warning/35");
  await expect.element(needsInput).toHaveFocus();
  await userEvent.keyboard("{End}");
  await expect
    .element(screen.getByRole("radio", { name: "Running 0" }))
    .toHaveAttribute("aria-checked", "true");
  expect(running.element().className).toContain("border-info/35");
  expect(running.element().querySelector("svg")?.getAttribute("class")).toContain(
    "text-info-foreground",
  );
  await userEvent.keyboard("{Home}");
  await expect.element(all).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{ArrowLeft}");
  await expect
    .element(screen.getByRole("radio", { name: "Running 0" }))
    .toHaveAttribute("aria-checked", "true");
});

it("jumps to visible conversations in sidebar order when a Hermes home collapses", async () => {
  using _fixture = setup();
  const initial = useComposerDraftStore.getState();
  using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true) };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const projectId = project().id;
  const draftId = DraftId.make("cluster-shortcut-draft");
  const drafts = useComposerDraftStore.getState();
  drafts.setLogicalProjectDraftThreadId(projectId, scopeProjectRef(local, projectId), draftId);
  drafts.setModelSelection(draftId, { instanceId: alpha, model: "m" });
  drafts.setPrompt(draftId, "Unsent cluster check");
  const pinned = makeThreadFixture({
    environmentId: local,
    projectId,
    id: ThreadId.make("pinned-shortcut"),
    title: "Pinned conversation",
    pinnedAt: "2026-01-01T00:00:00.000Z",
  });
  const coding = makeThreadFixture({
    environmentId: local,
    projectId,
    id: ThreadId.make("coding-shortcut"),
    title: "Coding conversation",
  });
  vi.mocked(useQuietThreadShells).mockReturnValue([pinned, coding]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(local, pinned.id),
  });
  await using screen = await mount();
  using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
  await expect.element(screen.getByText("Unsent cluster check")).toBeVisible();
  await userEvent.keyboard("{F1}{F2}");
  expect(navigate).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ params: { environmentId: local, threadId: pinned.id } }),
  );
  expect(navigate).toHaveBeenNthCalledWith(2, { to: "/draft/$draftId", params: { draftId } });

  await userEvent.keyboard("{Control>}1{/Control}");
  expect(navigate).toHaveBeenLastCalledWith(
    expect.objectContaining({ params: { environmentId: local, threadId: pinned.id } }),
  );
  await userEvent.keyboard("{Control>}2{/Control}");
  expect(navigate).toHaveBeenLastCalledWith({ to: "/draft/$draftId", params: { draftId } });
  await userEvent.keyboard("{Control>}{Shift>}{]}{/Shift}{/Control}");
  expect(navigate).toHaveBeenCalledTimes(5);
  expect(navigate).toHaveBeenNthCalledWith(5, { to: "/draft/$draftId", params: { draftId } });
  await act(() => {
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "draft", draftId });
  });
  await screen.rerender(sidebarElement());
  await userEvent.keyboard("{Control>}{Shift>}{[}{/Shift}{/Control}");
  expect(navigate).toHaveBeenCalledTimes(6);
  expect(navigate).toHaveBeenNthCalledWith(
    6,
    expect.objectContaining({ params: { environmentId: local, threadId: pinned.id } }),
  );
  await act(() => {
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(local, pinned.id),
    });
  });
  await screen.rerender(sidebarElement());
  await userEvent.click(screen.getByRole("button", { name: "Cluster Alpha conversations" }));
  await expect.element(screen.getByTestId("sidebar-draft-row")).not.toBeInTheDocument();
  await userEvent.keyboard("{F2}");
  expect(navigate).toHaveBeenLastCalledWith(
    expect.objectContaining({ params: { environmentId: local, threadId: coding.id } }),
  );
});

it("does not create a draft when operation permission is revoked while scratch is opening", async () => {
  using _fixture = setup();
  const initial = useComposerDraftStore.getState();
  using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true) };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  openScratch.mockImplementationOnce(async (environmentId) => {
    vi.mocked(readEnvironmentScope).mockReturnValue(false);
    return project(environmentId);
  });
  await using screen = await mount();
  await userEvent.click(
    screen.getByRole("button", { name: "New conversation with Cluster Alpha" }),
  );
  await act(async () => {
    await Promise.all(starts);
  });
  expect(openScratch).toHaveBeenCalledTimes(1);
  expect(Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey)).toHaveLength(0);
});

it("preserves typed scoped drafts when their current provider changes and is detached", async () => {
  using _fixture = setup();
  const initial = useComposerDraftStore.getState();
  using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true) };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  await using screen = await mount();
  await userEvent.click(
    screen.getByRole("button", { name: "New conversation with Cluster Alpha" }),
  );
  await act(async () => {
    await Promise.all(starts);
  });
  const [draftId] = Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey);
  expect(draftId).toBeDefined();
  const id = DraftId.make(draftId!);
  await act(() => useComposerDraftStore.getState().setPrompt(id, "Keep this conversation intact"));
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).toHaveAccessibleName("Keep this conversation intact, Unsent draft");
  await act(() =>
    useComposerDraftStore.getState().setModelSelection(id, { instanceId: beta, model: "m" }),
  );
  await expect
    .element(row)
    .toHaveAttribute("data-sidebar-parent", `hermes:${JSON.stringify([local, beta])}`);
  await userEvent.click(
    screen.getByRole("button", { name: "New conversation with Cluster Alpha" }),
  );
  await act(async () => {
    await Promise.all(starts);
  });
  expect(Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey)).toHaveLength(2);
  await act(() =>
    fixture.setConfigs(
      new Map([
        [
          local,
          { settings: settings({ [alpha]: { driver: "hermes", displayName: "Cluster Alpha" } }) },
        ],
      ]),
    ),
  );
  await expect.element(row).not.toHaveAttribute("data-sidebar-parent");
  await expect
    .element(row)
    .toHaveAccessibleName("Keep this conversation intact, Unsent draft, No project");
  expect(useComposerDraftStore.getState().getComposerDraft(id)?.activeProvider).toBe(beta);
});

it("honors project provider overrides received while scratch is opening without falling back", async () => {
  using _fixture = setup();
  const initial = useComposerDraftStore.getState();
  using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true) };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  openScratch.mockImplementationOnce(async (environmentId) => {
    const current = settings({ [alpha]: { driver: "hermes", displayName: "Cluster Alpha" } });
    fixture.setConfigs(
      new Map([
        [
          local,
          {
            settings: {
              ...current,
              defaultModelSelection: { instanceId: beta, model: "m" },
              fallbackModelSelection: { instanceId: beta, model: "m" },
              projectSettingsOverrides: {
                [project().id]: { providerInstances: { [alpha]: { enabled: false } } },
              },
            },
          },
        ],
      ]),
    );
    return project(environmentId);
  });
  await using screen = await mount();
  await userEvent.click(
    screen.getByRole("button", { name: "New conversation with Cluster Alpha" }),
  );
  const results = await Promise.allSettled(starts);
  expect(results).toHaveLength(1);
  expect(results[0]?.status).toBe("rejected");
  expect(Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey)).toHaveLength(0);
});

it("keeps only the eligible fresh open draft in a filtered list and announces its fallback once", async () => {
  using _fixture = setup();
  const initial = useComposerDraftStore.getState();
  using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true) };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const draftId = DraftId.make("fresh-filtered-draft");
  const otherDraftId = DraftId.make("populated-filtered-draft");
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "draft", draftId });
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(remote, project(remote).id), otherDraftId, {
    threadId: ThreadId.make("populated-filtered-thread"),
  });
  drafts.setPrompt(otherDraftId, "This draft must stay outside the filtered list");
  drafts.setProjectDraftThreadId(scopeProjectRef(local, project().id), draftId, {
    threadId: ThreadId.make("fresh-filtered-thread"),
  });

  await using screen = await mount();
  const needsYou = screen.getByRole("radio", { name: /^Needs input\s*0$/ });
  await userEvent.click(needsYou);
  await expect.element(needsYou).toHaveAttribute("aria-checked", "true");
  await screen.rerender(sidebarElement());

  const rows = screen.getByTestId("sidebar-draft-row");
  expect(rows.elements()).toHaveLength(1);
  await expect.element(rows).toHaveAttribute("data-sidebar-row", `draft:${draftId}`);
  await expect.element(rows).toHaveAccessibleName("Unsent draft, No project");
  expect(screen.getByText("Unsent draft", { exact: true }).elements()).toHaveLength(1);
  expect(screen.getByText("0 attachments", { exact: true }).elements()).toHaveLength(0);
  expect(
    screen
      .getByRole("button", { name: /This draft must stay outside the filtered list/ })
      .elements(),
  ).toHaveLength(0);

  using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
  await userEvent.keyboard("{F1}");
  expect(navigate).toHaveBeenCalledTimes(1);
  await userEvent.keyboard("{F2}");
  expect(navigate).toHaveBeenCalledTimes(1);
  await userEvent.keyboard("{Control>}{Shift>}{[}{/Shift}{/Control}");
  expect(navigate).toHaveBeenCalledTimes(1);
  await userEvent.keyboard("{Control>}{Shift>}{]}{/Shift}{/Control}");
  expect(navigate).toHaveBeenCalledTimes(1);
  for (const [target] of navigate.mock.calls) {
    expect(target).toEqual({ to: "/draft/$draftId", params: { draftId } });
  }
});

it.each(["reply", "thread", "environment"] as const)(
  "preserves the legacy title and accessible name for an open %s-only draft in enabled filtered mode",
  async (contextKind) => {
    using _fixture = setup();
    const initial = useComposerDraftStore.getState();
    using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true) };
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
    const draftId = DraftId.make(`${contextKind}-only-filtered-draft`);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "draft", draftId });
    const drafts = useComposerDraftStore.getState();
    drafts.setProjectDraftThreadId(scopeProjectRef(local, project().id), draftId, {
      threadId: ThreadId.make(`${contextKind}-only-filtered-thread`),
    });
    if (contextKind === "reply") {
      drafts.setReplyTo(
        draftId,
        responseContextRecord({
          citation: {
            version: 1,
            environmentId: local,
            threadId: ThreadId.make("source-thread"),
            messageId: MessageId.make("source-message"),
            text: "Reply context",
            start: 0,
            end: 13,
            prefix: "",
            suffix: "",
          },
          itemId: TurnItemId.make("source-item"),
          subagents: [],
        }),
      );
    } else if (contextKind === "thread") {
      drafts.addThreadContexts(
        draftId,
        [
          threadContextRecord(
            scopeThreadRef(local, ThreadId.make("context-thread")),
            "Context thread",
          ),
        ],
        { appendReference: false },
      );
    } else {
      drafts.addEnvironmentContexts(draftId, [environmentContextRecord(local, "Build host")], {
        appendReference: false,
      });
    }

    await using screen = await mount();
    await userEvent.click(screen.getByRole("radio", { name: /^Needs input\s*0$/ }));
    const row = screen.getByTestId("sidebar-draft-row");
    await expect.element(row).toHaveAccessibleName("0 attachments, Unsent draft, No project");
    await expect.element(screen.getByText("0 attachments", { exact: true })).toBeVisible();
    await screen.unmount();
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarPinnedStatusEnabled: false });
    await using legacy = await mount();
    const legacyRow = legacy.getByTestId("sidebar-draft-row");
    await expect.element(legacyRow).toHaveAccessibleName("0 attachments, Unsent draft, No project");
    await expect.element(legacy.getByText("0 attachments", { exact: true })).toBeVisible();
    await expect
      .element(legacy.getByRole("radio", { name: /^All\s*\d+$/ }))
      .not.toBeInTheDocument();
    using legacyNavigate = vi.spyOn(legacy.router!, "navigate").mockResolvedValue(undefined);
    await userEvent.keyboard("{F1}");
    expect(legacyNavigate).toHaveBeenCalledTimes(1);
    expect(legacyNavigate).toHaveBeenNthCalledWith(1, {
      to: "/draft/$draftId",
      params: { draftId },
    });
    await userEvent.keyboard("{F2}");
    expect(legacyNavigate).toHaveBeenCalledTimes(1);
  },
);

it("summarizes every collapsed pin, discloses hidden pins, and keeps a visited failure urgent", async () => {
  using _fixture = setup();
  const previousExpanded = localStorage.getItem("t3code:sidebar:pinned-expanded");
  const previousVisits = useUiStateStore.getState().threadLastVisitedAtById;
  localStorage.setItem("t3code:sidebar:pinned-expanded", "false");
  using _state = {
    [Symbol.dispose]: () => {
      if (previousExpanded === null) localStorage.removeItem("t3code:sidebar:pinned-expanded");
      else localStorage.setItem("t3code:sidebar:pinned-expanded", previousExpanded);
      useUiStateStore.setState({ threadLastVisitedAtById: previousVisits });
    },
  };
  const common = {
    environmentId: local,
    projectId: project().id,
    modelSelection: { instanceId: alpha, model: "m" },
  } as const;
  const failed = makeThreadFixture({
    ...common,
    id: ThreadId.make("failed-pinned"),
    title: "Failed monitor",
    pinnedAt: "2026-01-04T00:00:00.000Z",
    runtime: {
      providerInstanceId: alpha,
      providerName: "Hermes",
      lastError: null,
      updatedAt: "2026-01-02T00:00:00.000Z",
      status: "failed",
      activeRunId: null,
    },
    latestRun: {
      runId: "failed-run" as never,
      status: "failed",
      assistantMessageId: null,
      requestedAt: "2026-01-01T00:00:00.000Z",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
    },
  });
  const done = makeThreadFixture({
    ...common,
    id: ThreadId.make("done-pinned"),
    title: "Finished digest",
    pinnedAt: "2026-01-03T00:00:00.000Z",
    lastVisitedAt: "2026-01-02T00:00:30.000Z",
    runtime: {
      providerInstanceId: alpha,
      providerName: "Hermes",
      lastError: null,
      updatedAt: "2026-01-02T00:00:00.000Z",
      status: "completed",
      activeRunId: null,
    },
    latestRun: {
      runId: "done-run" as never,
      status: "completed",
      assistantMessageId: null,
      requestedAt: "2026-01-02T00:00:00.000Z",
      startedAt: "2026-01-02T00:00:00.000Z",
      completedAt: "2026-01-02T00:01:00.000Z",
    },
  });
  const working = makeThreadFixture({
    ...common,
    id: ThreadId.make("working-pinned"),
    title: "Working monitor",
    pinnedAt: "2026-01-02T00:00:00.000Z",
    runtime: {
      providerInstanceId: alpha,
      providerName: "Hermes",
      lastError: null,
      updatedAt: "2026-01-02T00:00:00.000Z",
      status: "running",
      activeRunId: null,
    },
  });
  const idle = makeThreadFixture({
    ...common,
    id: ThreadId.make("idle-pinned"),
    title: "Idle monitor",
    pinnedAt: "2026-01-01T00:00:00.000Z",
  });
  vi.mocked(useQuietThreadShells).mockReturnValue([failed, done, working, idle]);

  await using screen = await mount();
  expect(screen.getByText("1 failed", { exact: true }).elements()).toHaveLength(1);
  expect(screen.getByText("1 new", { exact: true }).elements()).toHaveLength(1);
  expect(screen.getByText("1 working", { exact: true }).elements()).toHaveLength(1);
  expect(screen.getByText("+3", { exact: true }).elements()).toHaveLength(1);
  expect(screen.getByText("Failed monitor", { exact: true }).elements()).toHaveLength(1);
  expect(screen.getByText("Finished digest", { exact: true }).elements()).toHaveLength(0);

  await userEvent.click(screen.getByRole("button", { name: "Show 3 more pins" }));
  await expect.element(screen.getByText("Finished digest", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Working monitor", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Idle monitor", { exact: true })).toBeVisible();
  const expandedFailedRow = screen
    .getByText("Failed monitor", { exact: true })
    .elements()[0]
    ?.closest("[data-sidebar-row]");
  expect(expandedFailedRow?.textContent).toContain("Cluster Alpha");
  await userEvent.click(screen.getByRole("button", { name: /^Pinned/ }));
  await expect
    .element(screen.getByText("Finished digest", { exact: true }))
    .not.toBeInTheDocument();

  await act(() => {
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(local, failed.id),
    });
    useUiStateStore
      .getState()
      .markThreadVisited(
        scopedThreadKey(scopeThreadRef(local, failed.id)),
        "2026-01-05T00:00:00.000Z",
      );
  });
  await screen.rerender(sidebarElement());
  expect(screen.getByText("Failed monitor", { exact: true }).elements()).toHaveLength(1);
  await expect.element(screen.getByText("Failed", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("agent stopped", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("+3", { exact: true })).toBeVisible();
  const failedRow = screen
    .getByTestId("sidebar-row-card")
    .elements()
    .find((row) => row.textContent?.includes("Failed monitor"));
  await expect.element(failedRow!).toHaveAccessibleName("Failed monitor, Failed, Cluster Alpha");
  await expect.element(failedRow!).toHaveAttribute("aria-current", "page");
  expect(
    failedRow?.closest("li")
      ? getComputedStyle(failedRow.closest("li")!).getPropertyValue("contain-intrinsic-size")
      : undefined,
  ).toBe("auto 36px");
  await userEvent.click(failedRow!);
  await expect.element(screen.getByText("Failed", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("agent stopped", { exact: true })).toBeVisible();

  await userEvent.click(screen.getByRole("radio", { name: /^Needs input\s*0$/ }));
  const filteredFailedRow = screen
    .getByTestId("sidebar-row-card")
    .elements()
    .find((row) => row.textContent?.includes("Failed monitor"));
  await expect
    .element(filteredFailedRow!)
    .toHaveAccessibleName("Failed monitor, Failed, Cluster Alpha");
  expect(filteredFailedRow?.textContent).toContain("agent stopped");
  await userEvent.hover(filteredFailedRow!);
  await expect.element(screen.getByText("Failed", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("agent stopped", { exact: true })).toBeVisible();
  await act(() => {
    screen.getByText("Failed", { exact: true }).element().textContent = "Fehlgeschlagen";
    screen.getByText("agent stopped", { exact: true }).element().textContent =
      "Agent wurde unerwartet beendet";
  });
  const filteredSettleButton = screen
    .getByRole("button", { name: "Settle thread" })
    .elements()
    .find((button) => filteredFailedRow!.contains(button))!;
  const filteredSettleRect = filteredSettleButton.getBoundingClientRect();
  const filteredRowRect = filteredFailedRow!.getBoundingClientRect();
  expect(filteredSettleRect.left).toBeGreaterThanOrEqual(filteredRowRect.left);
  expect(filteredSettleRect.right).toBeLessThanOrEqual(filteredRowRect.right);
  await userEvent.click(screen.getByRole("radio", { name: /^All\s*4$/ }));
  await userEvent.click(screen.getByRole("button", { name: /^Pinned/ }));
  const expandedFilteredFailedRow = screen
    .getByTestId("sidebar-row-card")
    .elements()
    .find((row) => row.textContent?.includes("Failed monitor"));
  await expect
    .element(expandedFilteredFailedRow!)
    .toHaveAccessibleName("Failed monitor, Cluster Alpha");
});

it("keeps an idle hidden pin in a compact disclosure row", async () => {
  using _fixture = setup();
  const previousExpanded = localStorage.getItem("t3code:sidebar:pinned-expanded");
  localStorage.setItem("t3code:sidebar:pinned-expanded", "false");
  using _state = {
    [Symbol.dispose]: () => {
      if (previousExpanded === null) localStorage.removeItem("t3code:sidebar:pinned-expanded");
      else localStorage.setItem("t3code:sidebar:pinned-expanded", previousExpanded);
    },
  };
  const threads = [
    makeThreadFixture({
      id: ThreadId.make("collapsed-visible-idle"),
      environmentId: local,
      title: "Visible idle",
      projectId: project().id,
      pinnedAt: "2026-02-19T10:00:00.000Z",
      updatedAt: "2026-02-19T10:00:00.000Z",
    }),
    makeThreadFixture({
      id: ThreadId.make("collapsed-hidden-idle"),
      environmentId: local,
      title: "Hidden idle",
      projectId: project().id,
      pinnedAt: "2026-02-19T09:00:00.000Z",
      updatedAt: "2026-02-19T09:00:00.000Z",
    }),
  ];
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  await using screen = await mount();
  const showMore = await vi.waitFor(() => {
    const button = screen.getByRole("button", { name: "Show 2 more pins" });
    expect(button.element().className).toContain("min-h-8");
    return button;
  });
  await userEvent.click(showMore);
  await expect
    .element(screen.getByRole("button", { name: "Visible idle, No project" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Hidden idle, No project" }))
    .toBeVisible();
  expect(screen.getByRole("button", { name: "Show 2 more pins" }).query()).toBeNull();
});

it("keeps Coding project labels and thread actions on expanded organization cards", async () => {
  using _fixture = setup();
  const coding = makeThreadFixture({
    id: ThreadId.make("organization-expanded-coding"),
    environmentId: local,
    title: "Coding card",
    projectId: project().id,
    pinnedAt: "2026-02-20T10:00:00.000Z",
    updatedAt: "2026-02-20T10:00:00.000Z",
  });
  const previousExpanded = localStorage.getItem("t3code:sidebar:pinned-expanded");
  localStorage.setItem("t3code:sidebar:pinned-expanded", "true");
  using _state = {
    [Symbol.dispose]: () => {
      if (previousExpanded === null) localStorage.removeItem("t3code:sidebar:pinned-expanded");
      else localStorage.setItem("t3code:sidebar:pinned-expanded", previousExpanded);
    },
  };
  vi.mocked(useQuietThreadShells).mockReturnValue([coding]);
  await using screen = await mount();
  await expect
    .element(screen.getByRole("button", { name: "Coding card, No project" }))
    .toBeVisible();
  await userEvent.hover(screen.getByRole("button", { name: "Coding card, No project" }));
  await expect.element(screen.getByRole("button", { name: "Settle thread" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Snooze thread" })).toBeVisible();
  const settleButton = screen.getByRole("button", { name: "Settle thread" });
  const settleRect = settleButton.element().getBoundingClientRect();
  const x = settleRect.x + settleRect.width / 2;
  const y = settleRect.y + settleRect.height / 2;
  const pointer = {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    button: 0,
    buttons: 1,
    clientX: x,
    clientY: y,
  };
  await act(() => {
    settleButton.element().dispatchEvent(new PointerEvent("pointerdown", pointer));
    settleButton.element().focus();
  });
  expect(document.activeElement).toBe(settleButton.element());
  await act(() => {
    document.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: x + 12 }));
  });
  const settleBadge = screen
    .getByRole("status")
    .elements()
    .find((element) => element.textContent === "Settle");
  await expect.element(settleBadge!).toBeVisible();
  expect(screen.getByRole("button", { name: "Settle thread" }).elements()).toHaveLength(0);
  const badgeRect = settleBadge!.getBoundingClientRect();
  const rowRect = settleBadge!.closest("[data-sidebar-row]")!.getBoundingClientRect();
  expect(badgeRect.left).toBeGreaterThanOrEqual(rowRect.left);
  expect(badgeRect.right).toBeLessThanOrEqual(rowRect.right);
  await act(() => {
    document.dispatchEvent(new PointerEvent("pointercancel", pointer));
  });
  await screen.rerender(sidebarElement());
  await expect
    .element(screen.getByRole("button", { name: "Coding card, No project" }))
    .toBeVisible();
});

it("preserves the legacy 78 and 60 pixel intrinsic hints when organization is disabled", async () => {
  using _fixture = setup();
  const previousSettings = getClientSettings();
  const previousExpanded = localStorage.getItem("t3code:sidebar:pinned-expanded");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: false,
    sidebarPinnedStatusEnabled: false,
  });
  localStorage.setItem("t3code:sidebar:pinned-expanded", "true");
  using _state = {
    [Symbol.dispose]: () => {
      __setClientSettingsForTests(previousSettings);
      if (previousExpanded === null) localStorage.removeItem("t3code:sidebar:pinned-expanded");
      else localStorage.setItem("t3code:sidebar:pinned-expanded", previousExpanded);
    },
  };
  const previousIdentities = vi.mocked(useEnvironmentIdentities).getMockImplementation();
  vi.mocked(useEnvironmentIdentities).mockReturnValue([{ environmentId: local, label: "Local" }]);
  using _identities = {
    [Symbol.dispose]: () =>
      vi.mocked(useEnvironmentIdentities).mockImplementation(previousIdentities!),
  };
  const unknownEnvironment = EnvironmentId.make("legacy-unknown");
  vi.mocked(useQuietThreadShells).mockReturnValue([
    makeThreadFixture({
      id: ThreadId.make("legacy-with-meta"),
      environmentId: local,
      title: "Legacy with metadata",
      projectId: project().id,
      pinnedAt: "2026-02-20T10:00:00.000Z",
    }),
    makeThreadFixture({
      id: ThreadId.make("legacy-without-meta"),
      environmentId: unknownEnvironment,
      title: "Legacy without metadata",
      projectId: project().id,
      pinnedAt: "2026-02-20T11:00:00.000Z",
    }),
    makeThreadFixture({
      id: ThreadId.make("legacy-slim"),
      environmentId: local,
      title: "Legacy slim",
      projectId: project().id,
      snoozedUntil: "2027-01-01T00:00:00.000Z",
    }),
  ]);
  await using screen = await mount();
  const withMeta = screen
    .getByText("Legacy with metadata", { exact: true })
    .element()
    .closest("li");
  const withoutMeta = screen
    .getByText("Legacy without metadata", { exact: true })
    .element()
    .closest("li");
  expect(getComputedStyle(withMeta!).getPropertyValue("contain-intrinsic-size")).toBe("auto 78px");
  expect(getComputedStyle(withoutMeta!).getPropertyValue("contain-intrinsic-size")).toBe(
    "auto 60px",
  );
  localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");
  await screen.rerender(sidebarElement());
  const legacySlim = screen
    .getByText("Legacy slim", { exact: true })
    .element()
    .closest<HTMLElement>('[data-testid="sidebar-row-slim"]');
  expect(legacySlim).not.toBeNull();
  expect(legacySlim?.querySelector('[data-slot="project-monogram"] > svg')).not.toBeNull();
  expect(legacySlim?.textContent).not.toContain("No project");
});

it("reveals a deep-linked conversation beyond forty pinned rows with stable geometry", async () => {
  using _fixture = setup();
  const threads = Array.from({ length: 40 }, (_, index) =>
    makeThreadFixture({
      environmentId: local,
      projectId: project().id,
      id: ThreadId.make(`deep-link-${index}`),
      title: `Pinned conversation ${index}`,
      pinnedAt: new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
    }),
  );
  const target = threads[39]!;
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(local, target.id),
  });
  await using screen = await mount();
  const viewport = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  viewport.style.height = "180px";
  viewport.style.maxHeight = "180px";
  const targetKey = scopedThreadKey(scopeThreadRef(local, target.id));
  await screen.rerender(sidebarElement({ observedKey: null, pendingKey: targetKey }));

  await expect.poll(() => viewport.scrollTop).toBeGreaterThan(0);
  const rowCard = screen
    .getByTestId("sidebar-row-card")
    .elements()
    .find((row) => row.textContent?.includes("Pinned conversation 39"));
  if (!rowCard) throw new Error("Deep-linked row is missing");
  const row = rowCard.closest("li")!;
  const viewportRect = viewport.getBoundingClientRect();
  await expect
    .poll(() => row.getBoundingClientRect().top)
    .toBeGreaterThanOrEqual(viewportRect.top - 1);
  await expect.poll(() => row.getBoundingClientRect().top).toBeLessThan(viewportRect.bottom);
  expect(rowCard.classList.contains("h-9")).toBe(true);
  expect(getComputedStyle(row).getPropertyValue("contain-intrinsic-size")).toBe("auto 36px");
});
