import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const testHarness = vi.hoisted(() => ({
  operateScope: false,
  openScratch: vi.fn(),
}));

vi.hoisted(() => {
  vi.stubGlobal("__DEV__", false);
});

vi.mock("../../components/ui/useControlTheme", () => ({
  useControlTheme: () => ({ colorScheme: "light" }),
}));
vi.mock("expo", () => ({ requireNativeModule: () => ({}) }));
vi.mock("expo-crypto", () => ({ digestStringAsync: vi.fn() }));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: (props: {
    readonly children?: ReactNode;
    readonly accessibilityLabel?: string;
    readonly className?: string;
    readonly accessibilityHint?: string;
    readonly disabled?: boolean;
    readonly onPress?: () => void;
    readonly style?:
      | ComponentProps<"button">["style"]
      | ((state: { readonly pressed: boolean }) => ComponentProps<"button">["style"]);
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      className={props.className}
      aria-description={props.accessibilityHint}
      disabled={props.disabled}
      onClick={props.onPress}
      style={typeof props.style === "function" ? props.style({ pressed: false }) : props.style}
    >
      {props.children}
    </button>
  ),
  ScrollView: (props: { readonly children?: ReactNode; readonly horizontal?: boolean }) => (
    <div data-horizontal={String(props.horizontal)}>{props.children}</div>
  ),
  Text: (props: {
    readonly children?: ReactNode;
    readonly className?: string;
    readonly style?: ComponentProps<"span">["style"];
  }) => (
    <span data-text="react-native" className={props.className} style={props.style}>
      {props.children}
    </span>
  ),
  useWindowDimensions: () => ({ width: 390, fontScale: 1 }),
  View: (props: { readonly children?: ReactNode; readonly className?: string }) => (
    <div className={props.className}>{props.children}</div>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: {
    readonly children?: ReactNode;
    readonly className?: string;
    readonly style?: ComponentProps<"span">["style"];
  }) => (
    <span data-text="app-text" className={props.className} style={props.style}>
      {props.children}
    </span>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: (props: {
    readonly children?: ReactNode;
    readonly accessibilityLabel?: string;
    readonly accessibilityHint?: string;
    readonly className?: string;
    readonly disabled?: boolean;
    readonly onPress?: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-description={props.accessibilityHint}
      className={props.className}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("./ThreadGroupEditSheet", () => ({
  ThreadGroupIcon: () => null,
  ThreadGroupTint: () => null,
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: { readonly children?: ReactNode }) => props.children,
}));
vi.mock("../home/thread-swipe-actions", () => ({
  ThreadSwipeable: ({
    children,
  }: {
    readonly children?: ReactNode | ((methods: never) => ReactNode);
  }) => (typeof children === "function" ? children(vi.fn() as never) : (children ?? null)),
}));
vi.mock("../../components/ProjectFavicon", () => ({
  ProjectFavicon: ({ projectTitle }: { readonly projectTitle?: string }) => (
    <span data-testid="project-favicon" data-project={projectTitle ?? ""} />
  ),
}));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: () => <span data-testid="earlier-provider-icon" />,
  ProviderInstanceIcon: () => <span data-testid="provider-instance-icon" />,
  providerInstanceNameLabel: () => null,
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/copyThreadReference", () => ({ copyThreadReference: vi.fn() }));
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentPresentations: { presentationsAtom: Atom.make(new Map()) },
    threadListEnvironmentsAtom: Atom.make({ providersByEnvironmentId: new Map() }),
  };
});
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/thread-order", async () => {
  const { Atom } = await import("effect/reactivity");
  return { threadArrangementOpenAtom: Atom.make(false) };
});
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    staleThreadRowEnvironmentIdsAtom: Atom.make(new Set()),
    threadEnvironment: Object.assign(vi.fn(), { pendingSyncAtom: () => Atom.make(new Set()) }),
  };
});
vi.mock("../../state/pending-new-tasks-model", () => ({
  pendingDraftBranchNeedsRefs: vi.fn(),
  resolvePendingDraftBranch: vi.fn(),
}));
vi.mock("../../state/queries", () => ({ useBranches: () => [] }));
vi.mock("./use-new-task-project-defaults", () => ({ useNewTaskProjectDefaults: () => ({}) }));
vi.mock("./turnThreadIntoProject", () => ({
  canTurnThreadIntoProject: () => false,
  turnThreadIntoProject: vi.fn(),
}));
vi.mock("../home/threadArchive", () => ({ threadCanArchive: () => false }));
vi.mock("../../lib/runtime", () => ({ runtime: {} }));
vi.mock("./use-visible-second-clock", () => ({ useVisibleSecondClock: () => 0 }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentServerConfigsAtom: Atom.make(new Map()),
    serverEnvironment: { createGuestShare: { permissionAtom: () => Atom.make(false) } },
  };
});
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: (props: {
    readonly children?: ReactNode;
    readonly accessibilityLabel?: string;
    readonly accessibilityHint?: string;
    readonly onPress?: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-description={props.accessibilityHint}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("./thread-list-row-appearance", () => ({
  THREAD_LIST_MONO_FONT: "monospace",
  THREAD_LIST_ROW_CONTENT_CLASS_NAME: "row-content",
  THREAD_LIST_ROW_DIVIDERS: false,
  selectedThreadRowColors: {
    foregroundClassName: "selected-foreground",
    mutedForegroundClassName: "selected-muted",
    iconTintClassName: "selected-icon",
    mutedIconTintClassName: "selected-muted-icon",
  },
  getThreadListNewBranchMenuTitle: () => "New branch",
  getThreadListRowAppearance: () => ({}),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => testHarness.openScratch,
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => testHarness.operateScope,
  useEnvironmentScope: () => testHarness.operateScope,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({ fontSize: 14, lineHeight: 20 }),
}));
vi.mock("../../state/threadHandoff", () => ({ useCanMoveThreads: () => false }));
vi.mock("./useCanShareWithGuest", () => ({ useCanShareWithGuest: () => false }));
vi.mock("../../state/use-thread-pr", () => ({ useThreadPr: () => null }));
let mockRunningTerminalIds: ReadonlyArray<string> = [];
const mockUseThreadRunningTerminalIds = vi.fn(
  (input?: {
    readonly enabled?: boolean;
    readonly environmentId?: string | null;
    readonly threadId?: string | null;
  }) => (input?.enabled === false || input?.environmentId === null ? [] : mockRunningTerminalIds),
);
vi.mock("../../state/use-terminal-session", () => ({
  useThreadRunningTerminalIds: (input?: {
    readonly enabled?: boolean;
    readonly environmentId?: string | null;
    readonly threadId?: string | null;
  }) => mockUseThreadRunningTerminalIds(input),
}));
vi.mock("../home/swipe-row-activation", () => ({ useSwipeRowDormant: () => false }));
vi.mock("../../lib/clock", () => ({ useNowAfter: () => Date.parse("2026-06-02T00:00:00.000Z") }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => null }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: vi.fn() },
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("./useThreadWorkspace", () => ({ useCanMoveThreadWorkspace: () => false }));
vi.mock("../../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentCatalog: { catalogValueAtom: Atom.make([]) } };
});
vi.mock("../../state/projects", () => ({ projectEnvironment: { openScratch: {} } }));
vi.mock("../../state/shell", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentShell: { statusAtom: () => Atom.make("live") } };
});
vi.mock("../../state/use-composer-drafts", () => ({
  createNewTaskDraft: vi.fn(),
  waitForComposerDraftsLoaded: vi.fn(),
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => vi.fn(),
}));
vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.success({})),
    saveMobilePreferences: {},
    sidebarPinnedStatusEnabledAtom: Atom.make(true),
  };
});

import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";

import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { useContext } from "react";
import { RegistryContext } from "@effect/atom-react";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { environmentServerConfigsAtom } from "../../state/server";
import { makeThreadShellFixture } from "../../test-fixtures";
import {
  ThreadConversationFilters,
  ThreadListHermesHomeHeader,
  useThreadConversationFilters,
} from "./ThreadConversationFilters";
import {
  ThreadListPendingRow,
  ThreadListPinnedShelfHeader,
  ThreadListRow,
} from "./thread-list-items";

function mount(node: ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(node));
  return {
    container,
    render: (next: ReactNode) => act(() => root.render(next)),
    unmount: () => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("renders the enabled pinned header with accessible counts and horizontal summary scrolling", () => {
  const onToggle = vi.fn();
  const screen = mount(
    <ThreadListPinnedShelfHeader
      count={5}
      pane="sidebar"
      expanded={false}
      hiddenCount={3}
      onToggle={onToggle}
      summary={{ attention: 1, failed: 1, done: 1, working: 1 }}
    />,
  );
  try {
    const button = screen.container.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe(
      "5 pinned threads, 1 needs you, 1 failed, 1 new, 1 working, 3 of 5 hidden",
    );
    expect(button.textContent).toContain("Pinned 5");
    const label = Array.from(screen.container.querySelectorAll("span")).find(
      (span) => span.textContent === "Pinned 5",
    );
    expect(label?.getAttribute("data-text")).toBe("react-native");
    expect(label?.className).not.toContain("font-t3");
    expect(label?.className).not.toContain("font-sans");
    expect(label?.style.fontWeight).toBe("600");
    expect(label?.style.fontFamily).toBeFalsy();
    expect(label?.className).toContain("text-drawer-foreground-muted");
    expect(button.className).toContain("px-3");
    const summaryContainer = screen.container.querySelector(
      "[data-horizontal='true']",
    ) as HTMLElement;
    const summary = summaryContainer.querySelector("span") as HTMLElement;
    expect(summary.style.fontSize).toBe("11px");
    expect(summaryContainer.textContent).toBe("1 needs you1 failed1 new1 working+3");
    expect(summaryContainer.innerHTML).toContain("border-warning-border bg-warning");
    expect(summaryContainer.innerHTML).toContain("border-danger-border bg-danger");
    expect(summaryContainer.innerHTML).toContain(
      "border-adaptive-emerald-600-400/25 bg-adaptive-emerald-600-400/6",
    );
    expect(summaryContainer.innerHTML).toContain(
      "border-adaptive-sky-500-a25-400-a25 bg-adaptive-sky-500-a10-400-a10",
    );
    expect(summaryContainer.innerHTML).toContain(
      "size-1.5 shrink-0 rounded-full bg-warning-foreground",
    );
    expect(summaryContainer.innerHTML).toContain(
      "size-1.5 shrink-0 rounded-full bg-danger-foreground",
    );
    expect(summaryContainer.innerHTML).toContain(
      "size-1.5 shrink-0 rounded-full bg-adaptive-emerald-800-300",
    );
    expect(summaryContainer.innerHTML).toContain(
      "size-1.5 shrink-0 rounded-full bg-adaptive-sky-800-300",
    );
    expect(summaryContainer.innerHTML).toContain(
      "rounded-sm border border-secondary-border bg-secondary px-1.5 py-0.5",
    );
    act(() => button.click());
    expect(onToggle).toHaveBeenCalledOnce();
    screen.render(
      <ThreadListPinnedShelfHeader
        count={5}
        expanded={false}
        hiddenCount={3}
        onToggle={onToggle}
        summary={null}
      />,
    );
    expect(button.getAttribute("aria-label")).toBe("5 pinned threads, 3 of 5 hidden");
    expect(screen.container.querySelector("[data-horizontal='true']")?.textContent).toContain("+3");
    screen.render(
      <ThreadListPinnedShelfHeader
        count={5}
        expanded
        hiddenCount={0}
        onToggle={onToggle}
        summary={{ attention: 0, failed: 0, done: 0, working: 0 }}
      />,
    );
    const expandedLabel = Array.from(screen.container.querySelectorAll("span")).find(
      (span) => span.textContent === "Pinned",
    );
    expect(expandedLabel?.getAttribute("data-text")).toBe("app-text");
    expect(expandedLabel?.className).toContain("font-t3-medium");
  } finally {
    screen.unmount();
  }
});

it("keeps Failed visible on a visited selected preview and opens it on tap", () => {
  const thread = makeThreadShellFixture({
    id: ThreadId.make("failed"),
    title: "Visited failure",
    lastVisitedAt: "2026-06-02T00:00:00.000Z",
    latestRun: {
      runId: RunId.make("failed-run"),
      status: "failed",
      requestedAt: "2026-06-01T23:59:00.000Z",
      startedAt: "2026-06-01T23:59:00.000Z",
      completedAt: "2026-06-01T23:59:30.000Z",
      assistantMessageId: null,
    },
    runtime: {
      status: "failed",
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: "Run failed",
      updatedAt: "2026-06-02T00:00:00.000Z",
    },
  });
  const onSelectThread = vi.fn();
  const props: ComponentProps<typeof ThreadListRow> = {
    thread,
    variant: "card",
    pinned: true,
    selected: true,
    wokeAt: null,
    timeLabel: "Just now",
    snoozePresetMinute: "2026-06-02T00:00:00.000Z",
    resolvedSnoozePresets: undefined,
    rowLayout: DEFAULT_SIDEBAR_ROW_LAYOUT,
    project: null,
    projectIconFallbacks: undefined,
    canOperateThread: true,
    triageOnly: false,
    canShareWithGuest: false,
    canMoveThreads: false,
    providers: undefined,
    providerInstance: null,
    environmentLabel: null,
    onSelectThread,
    onOpenThreadPullRequests: vi.fn(),
    onDeleteThread: vi.fn(),
    onNewThreadOnBranch: vi.fn(),
    onRenameThread: vi.fn(),
    onRegenerateThreadTitle: vi.fn(),
    onSettleThread: vi.fn().mockResolvedValue(true),
    onSnoozeThread: vi.fn(),
    onUnsnoozeThread: vi.fn(),
    onUnsettleThread: vi.fn(),
    onArchiveThread: vi.fn(),
    onPinThread: vi.fn(),
    onUnpinThread: vi.fn(),
    onSetThreadAutoSettle: vi.fn(),
    settlementSupported: false,
    snoozeSupported: false,
    snoozePresets: undefined,
    pinningSupported: true,
    autoSettleOptOutSupported: false,
    titleRegenerationSupported: false,
    onSwipeableWillOpen: vi.fn(),
    onSwipeableClose: vi.fn(),
  };
  const screen = mount(<ThreadListRow {...props} compactPinnedPreview preserveFailedStatus />);
  try {
    const button = screen.container.querySelector("button")!;
    expect(button.textContent).toContain("Failed");
    expect(button.textContent).toContain("agent stopped");
    expect(button.getAttribute("aria-label")).toContain("Failed, agent stopped");
    act(() => button.click());
    expect(onSelectThread).toHaveBeenCalledWith(thread);

    const approvalThread = makeThreadShellFixture({
      id: ThreadId.make("pinned-approval"),
      title: "Approve deploy",
      hasPendingApprovals: true,
    });
    screen.render(<ThreadListRow {...props} thread={approvalThread} compactPinnedPreview />);
    expect(screen.container.querySelector("button")?.textContent).toContain("approval needed");

    expect(mockUseThreadRunningTerminalIds).toHaveBeenLastCalledWith({
      environmentId: null,
      threadId: null,
      enabled: false,
    });
    mockRunningTerminalIds = ["default", "term-2"];
    screen.render(<ThreadListRow {...props} variant="slim" preserveFailedStatus={false} />);
    expect(mockUseThreadRunningTerminalIds).toHaveBeenLastCalledWith({
      environmentId: null,
      threadId: null,
      enabled: false,
    });
    screen.render(<ThreadListRow {...props} preserveFailedStatus={false} />);
    expect(mockUseThreadRunningTerminalIds).toHaveBeenLastCalledWith({
      environmentId: approvalThread.environmentId,
      threadId: thread.id,
      enabled: true,
    });
    expect(screen.container.querySelector("button")?.textContent).not.toContain("Failed");
    expect(screen.container.querySelector("button")?.textContent).toContain("2");
    mockRunningTerminalIds = [];
  } finally {
    screen.unmount();
  }
});

it("renders the 4-button conversation activity filter bar and toggles lenses", () => {
  const setLens = vi.fn();
  const controller = {
    filter: {
      homes: [],
      lens: "needs-you" as const,
      liveEnvironmentIds: new Set<EnvironmentId>(),
      collapsedHomeKeys: new Set<string>(),
    },
    homes: [],
    setLens,
    toggleHomeCollapsed: vi.fn(),
  };
  const screen = mount(
    <ThreadConversationFilters
      controller={controller}
      counts={{ all: 8, "needs-you": 2, completed: 3, running: 0, unknown: 0 }}
      pane="sidebar"
    />,
  );
  try {
    const buttons = Array.from(screen.container.querySelectorAll("button"));
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "All, 8",
      "Needs input, 2",
      "Completed, 3",
      "Running, 0",
    ]);
    expect(buttons[0]?.parentElement?.className).toContain("border-drawer-border");
    expect(buttons[0]?.parentElement?.className).toContain("bg-drawer");
    expect(buttons[0]?.className).toContain("border-transparent");
    expect(buttons[1]?.className).toContain("border-warning-foreground/40");
    expect(buttons[1]?.className).toContain("bg-warning");
    expect(buttons[1]?.className).toContain("shadow-xs");
    expect(buttons[2]?.className).toContain("border-transparent");
    expect(buttons[2]?.className).toContain("bg-transparent");
    expect(buttons[3]?.className).toContain("border-transparent");
    expect(buttons[0]?.innerHTML).toContain("bg-secondary");
    expect(buttons[1]?.innerHTML).toContain("border-warning-foreground/40 bg-warning");
    expect(buttons[1]?.innerHTML).toContain("font-t3-bold");
    expect(buttons[2]?.innerHTML).toContain("bg-adaptive-emerald-600-400/4");
    expect(buttons[2]?.innerHTML).toContain("text-adaptive-emerald-800-300");
    expect(buttons[2]?.innerHTML).toContain("text-drawer-foreground-muted");
    expect(buttons[3]?.innerHTML).toContain("bg-secondary");
    expect(buttons[3]?.innerHTML).toContain("text-drawer-foreground-muted");
    expect(buttons[3]?.textContent).toContain("0");
    act(() => buttons[2]!.click());
    expect(setLens).toHaveBeenCalledWith("completed");
    act(() => buttons[1]!.click());
    expect(setLens).toHaveBeenCalledWith("all");
    expect(buttons[1]?.style.flexBasis).toBe("48%");

    screen.render(
      <ThreadConversationFilters
        controller={{ ...controller, filter: { ...controller.filter, lens: "all" } }}
        counts={{ all: 8, "needs-you": 2, completed: 3, running: 0, unknown: 0 }}
        pane="screen"
        width={375}
      />,
    );
    const phoneButtons = Array.from(screen.container.querySelectorAll("button"));
    expect(phoneButtons[0]?.className).toContain("border-primary-text/40");
    expect(phoneButtons[0]?.className).toContain("bg-primary-text/4");
    expect(phoneButtons[0]?.innerHTML).toContain("border-primary-text/35");
    expect(phoneButtons[1]?.className).toContain("border-transparent");
    expect(phoneButtons[1]?.className).toContain("bg-transparent");
    expect(phoneButtons[1]?.innerHTML).toContain("border-warning-border bg-warning");
    expect(phoneButtons[0]?.style.flexBasis).toBe("48%");

    screen.render(
      <ThreadConversationFilters
        controller={controller}
        counts={{ all: 8, "needs-you": 2, completed: 3, running: 0, unknown: 0 }}
        pane="screen"
      />,
    );
    const wideButtons = Array.from(screen.container.querySelectorAll("button"));
    expect(wideButtons[0]?.parentElement?.className).toContain("border-border-subtle");
    expect(wideButtons[0]?.parentElement?.className).toContain("bg-subtle/40");
    expect(wideButtons[1]?.className).toContain("border-warning-foreground/40");
    expect(wideButtons[1]?.className).toContain("bg-warning");
    expect(wideButtons[1]?.style.flexBasis).toBe("0px");
  } finally {
    screen.unmount();
  }
});

it("resolves Hermes homes through useThreadConversationFilters when enabledEnvironmentIds yields a generator", () => {
  const envId = EnvironmentId.make("env-live");
  const hermesId = ProviderInstanceId.make("hermes-live");
  const observed: { current: ReturnType<typeof useThreadConversationFilters> } = {
    current: null,
  };
  function Probe() {
    const registry = useContext(RegistryContext);
    registry.set(
      environmentCatalog.catalogValueAtom as never,
      {
        entries: new Map([[envId, { environmentId: envId, enabled: true }]]),
        liveStatus: new Map([[envId, true]]),
      } as never,
    );
    registry.set(
      environmentServerConfigsAtom as never,
      new Map([
        [
          envId,
          {
            settings: {
              providerInstances: {
                [hermesId]: {
                  driver: ProviderDriverKind.make("hermes"),
                  conversationHome: true,
                  displayName: "Hermes Live",
                  enabled: true,
                },
              },
            },
          },
        ],
      ]) as never,
    );
    observed.current = useThreadConversationFilters(true, null);
    return null;
  }
  const screen = mount(<Probe />);
  try {
    expect(observed.current?.homes).toEqual([
      {
        environmentId: envId,
        instanceId: hermesId,
        displayName: "Hermes Live",
        enabled: true,
      },
    ]);
    expect(observed.current?.filter.liveEnvironmentIds.has(envId)).toBe(true);
  } finally {
    screen.unmount();
  }
});

it("renders the collapsible Hermes home header with counts and toggles collapse", () => {
  const onToggle = vi.fn();
  const environmentId = EnvironmentId.make("env-1");
  const instanceId = ProviderInstanceId.make("hermes-1");
  const homeKey = JSON.stringify([environmentId, instanceId]);
  const screen = mount(
    <ThreadListHermesHomeHeader
      item={{
        type: "list-hermes-home",
        key: `list-hermes-home:${homeKey}`,
        homeKey,
        home: { environmentId, instanceId, displayName: "Hermes", enabled: true },
        collapsed: false,
        loadedCount: 4,
        attentionCount: 1,
        unknownCount: 0,
        dot: "attention",
        disabled: false,
      }}
      pane="sidebar"
      environments={[{ environmentId, label: "Local" }]}
      liveEnvironmentIds={new Set([environmentId])}
      onToggle={onToggle}
    />,
  );
  try {
    const buttons = Array.from(screen.container.querySelectorAll("button"));
    expect(buttons[0]?.getAttribute("aria-label")).toBe("Hermes, Unavailable, 4, 1 needs input");
    expect(buttons[0]?.textContent).toContain("Hermes");
    expect(buttons[0]?.textContent).toContain("1 needs input");
    expect(screen.container.querySelectorAll(".bg-warning-foreground")).toHaveLength(1);
    expect(buttons[0]?.textContent).toContain("4");
    expect(buttons[1]?.getAttribute("aria-label")).toBe("New conversation in Hermes");
    act(() => buttons[0]!.click());
    expect(onToggle).toHaveBeenCalledWith(homeKey);
    screen.render(
      <ThreadListHermesHomeHeader
        item={{
          type: "list-hermes-home",
          key: `list-hermes-home:${homeKey}`,
          homeKey,
          home: { environmentId, instanceId, displayName: "Hermes", enabled: true },
          collapsed: true,
          loadedCount: 4,
          attentionCount: 0,
          unknownCount: 2,
          dot: "unread",
          disabled: false,
        }}
        pane="sidebar"
        environments={[{ environmentId, label: "Local" }]}
        liveEnvironmentIds={new Set([environmentId])}
        onToggle={onToggle}
      />,
    );
    const collapsedToggle = screen.container.querySelector("button")!;
    expect(collapsedToggle.getAttribute("aria-label")).toBe(
      "Hermes, Unavailable, 4, 2 unchecked, unread",
    );
    expect(screen.container.querySelector(".bg-adaptive-emerald-600-400")).not.toBeNull();
  } finally {
    screen.unmount();
  }
});

it("alerts Could not open draft when the Hermes + button fails to open Scratch", async () => {
  const environmentId = EnvironmentId.make("env-scratch-fail");
  const instanceId = ProviderInstanceId.make("hermes-scratch-fail");
  const homeKey = JSON.stringify([environmentId, instanceId]);
  testHarness.operateScope = true;
  testHarness.openScratch.mockReset().mockResolvedValue({ _tag: "Failure", cause: null });
  vi.mocked(Dialog.alert).mockClear();
  function ConfiguredHeader() {
    const registry = useContext(RegistryContext);
    registry.set(
      environmentServerConfigsAtom as never,
      new Map([
        [
          environmentId,
          {
            providers: [
              {
                driver: "hermes",
                instanceId,
                displayName: "Hermes",
                enabled: true,
                installed: true,
                auth: { status: "authenticated" },
                availability: "available",
                status: "ready",
                models: [{ slug: "hermes-default", name: "Hermes Default", isCustom: false }],
              },
            ],
            settings: {
              providerInstances: {
                [instanceId]: {
                  driver: ProviderDriverKind.make("hermes"),
                  conversationHome: true,
                  displayName: "Hermes",
                  enabled: true,
                },
              },
            },
          },
        ],
      ]) as never,
    );
    return (
      <ThreadListHermesHomeHeader
        item={{
          type: "list-hermes-home",
          key: `list-hermes-home:${homeKey}`,
          homeKey,
          home: { environmentId, instanceId, displayName: "Hermes", enabled: true },
          collapsed: false,
          loadedCount: 1,
          attentionCount: 0,
          unknownCount: 0,
          dot: null,
          disabled: false,
        }}
        pane="sidebar"
        environments={[{ environmentId, label: "Local" }]}
        liveEnvironmentIds={new Set([environmentId])}
        onToggle={vi.fn()}
      />
    );
  }
  const screen = mount(<ConfiguredHeader />);
  try {
    const plusButton = screen.container.querySelector<HTMLButtonElement>(
      '[aria-label="New conversation in Hermes"]',
    )!;
    expect(plusButton.disabled).toBe(false);
    await act(async () => {
      plusButton.click();
    });
    expect(Dialog.alert).toHaveBeenCalledWith("Could not open draft");
  } finally {
    testHarness.operateScope = false;
    screen.unmount();
  }
});

it("omits scratch project and provider icons inside Hermes home sections and folds empty metadata lines", () => {
  const mobileLayout = resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT);
  const thread = makeThreadShellFixture({
    id: ThreadId.make("hermes-thread"),
    title: "Powell Landscaping and Lawn Care",
  });
  const baseProps: ComponentProps<typeof ThreadListRow> = {
    thread,
    variant: "card",
    pinned: false,
    hermesHome: true,
    selected: false,
    wokeAt: null,
    timeLabel: "20h",
    snoozePresetMinute: "2026-06-02T00:00:00.000Z",
    resolvedSnoozePresets: undefined,
    rowLayout: mobileLayout,
    projectIconFallbacks: undefined,
    canOperateThread: true,
    triageOnly: false,
    canShareWithGuest: false,
    canMoveThreads: false,
    project: {
      id: ProjectId.make("scratch-local"),
      environmentId: thread.environmentId,
      title: "No project",
      workspaceRoot: "/local/scratch",
      isScratch: true,
      faviconPath: null,
      projectIcon: null,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    },
    providers: undefined,
    providerInstance: {
      driverKind: ProviderDriverKind.make("hermes"),
      displayName: "Hermes",
      accentColor: undefined,
      showBadge: false,
    },
    environmentLabel: null,
    onSelectThread: vi.fn(),
    onOpenThreadPullRequests: vi.fn(),
    onDeleteThread: vi.fn(),
    onNewThreadOnBranch: vi.fn(),
    onRenameThread: vi.fn(),
    onRegenerateThreadTitle: vi.fn(),
    onSettleThread: vi.fn().mockResolvedValue(true),
    onSnoozeThread: vi.fn(),
    onUnsnoozeThread: vi.fn(),
    onUnsettleThread: vi.fn(),
    onArchiveThread: vi.fn(),
    onPinThread: vi.fn(),
    onUnpinThread: vi.fn(),
    onSetThreadAutoSettle: vi.fn(),
    settlementSupported: false,
    snoozeSupported: false,
    snoozePresets: undefined,
    pinningSupported: true,
    autoSettleOptOutSupported: false,
    titleRegenerationSupported: false,
    onSwipeableWillOpen: vi.fn(),
    onSwipeableClose: vi.fn(),
  };
  const screen = mount(<ThreadListRow {...baseProps} />);
  try {
    expect(screen.container.textContent).toContain("Powell Landscaping and Lawn Care");
    expect(screen.container.textContent).not.toContain("No project");
    expect(screen.container.querySelector('[data-testid="project-favicon"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="provider-instance-icon"]')).toBeNull();
    expect(screen.container.querySelectorAll(".mt-1")).toHaveLength(0);

    const handedOffHermesThread = makeThreadShellFixture({
      id: ThreadId.make("hermes-handed-off"),
      title: "Handed off to Hermes",
      modelSelection: {
        model: "hermes-4",
        instanceId: ProviderInstanceId.make("hermes-default"),
      },
      providerInstanceHistory: [
        ProviderInstanceId.make("codex"),
        ProviderInstanceId.make("hermes-default"),
      ],
    });
    screen.render(
      <ThreadListRow
        {...baseProps}
        thread={handedOffHermesThread}
        providers={[
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex",
            enabled: true,
          },
          {
            instanceId: ProviderInstanceId.make("hermes-default"),
            driver: ProviderDriverKind.make("hermes"),
            displayName: "Hermes",
            enabled: true,
          },
        ]}
      />,
    );
    expect(screen.container.querySelector('[data-testid="earlier-provider-icon"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-testid="provider-instance-icon"]')).toBeNull();

    screen.render(<ThreadListRow {...baseProps} hermesHome={false} />);
    expect(screen.container.textContent).toContain("No project");
    expect(screen.container.querySelector('[data-testid="project-favicon"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-testid="provider-instance-icon"]')).not.toBeNull();
    expect(screen.container.querySelectorAll(".mt-1")).toHaveLength(1);

    const failedProjectThread = makeThreadShellFixture({
      id: ThreadId.make("failed-project-thread"),
      title: "Failed project card",
      lastVisitedAt: null,
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: "Build failed",
        updatedAt: "2026-06-02T00:00:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-failed-project"),
        status: "failed",
        assistantMessageId: null,
        requestedAt: "2026-06-02T00:00:00.000Z",
        startedAt: "2026-06-02T00:00:00.000Z",
        completedAt: "2026-06-02T00:00:00.000Z",
      },
    });
    mockRunningTerminalIds = ["default", "term-2", "term-3"];
    screen.render(
      <ThreadListRow
        {...baseProps}
        thread={failedProjectThread}
        hermesHome={false}
        preserveFailedStatus
        project={{
          ...baseProps.project!,
          id: ProjectId.make("home-ops"),
          title: "home-ops",
          workspaceRoot: "/local/home-ops",
          isScratch: undefined,
        }}
      />,
    );
    expect(screen.container.textContent).toContain("Failed project card");
    expect(screen.container.textContent).toContain("Build failed");
    expect(screen.container.textContent).toContain("3");
    expect(screen.container.textContent).not.toContain("home-ops");
    expect(screen.container.querySelectorAll(".mt-1")).toHaveLength(1);

    const customTopTitleLayout = resolveSidebarRowLayout(
      {
        top: ["title", "spacer", "time"],
        middle: ["projectName", "spacer", "terminals"],
        bottom: ["branch:wide"],
      },
      MOBILE_DEFAULT_STORED_LAYOUT,
    );
    screen.render(
      <ThreadListRow
        {...baseProps}
        thread={failedProjectThread}
        rowLayout={customTopTitleLayout}
        hermesHome={false}
        preserveFailedStatus
        project={{
          ...baseProps.project!,
          id: ProjectId.make("home-ops"),
          title: "home-ops",
          workspaceRoot: "/local/home-ops",
          isScratch: undefined,
        }}
      />,
    );
    expect(screen.container.textContent).toContain("Build failed");
    expect(screen.container.textContent).toContain("3");
    expect(screen.container.textContent).not.toContain("home-ops");
    expect(screen.container.querySelectorAll(".mt-1")).toHaveLength(1);
    mockRunningTerminalIds = [];
    const pendingTask = {
      kind: "draft" as const,
      key: "draft-task:hermes",
      environmentId: thread.environmentId,
      projectId: baseProps.project!.id,
      projectTitle: undefined,
      projectCwd: undefined,
      title: "Hermes draft",
      createdAt: "2026-06-02T00:00:00.000Z",
      draftKey: "hermes",
      draft: {
        text: "Hermes draft",
        attachments: [],
        updatedAt: 1,
      },
    };
    screen.render(
      <ThreadListPendingRow
        pendingTask={pendingTask}
        rowLayout={baseProps.rowLayout}
        project={baseProps.project!}
        projectIconFallbacks={undefined}
        environmentLabel={null}
        hermesHome
        showPendingDivider={false}
        onSelectPendingTask={vi.fn()}
        onDeletePendingTask={vi.fn()}
        onSwipeableWillOpen={vi.fn()}
        onSwipeableClose={vi.fn()}
      />,
    );
    expect(screen.container.textContent).toContain("Hermes draft");
    expect(screen.container.querySelector('[data-testid="project-favicon"]')).toBeNull();

    screen.render(
      <ThreadListPendingRow
        pendingTask={pendingTask}
        rowLayout={baseProps.rowLayout}
        project={baseProps.project!}
        projectIconFallbacks={undefined}
        environmentLabel={null}
        hermesHome={false}
        showPendingDivider={false}
        onSelectPendingTask={vi.fn()}
        onDeletePendingTask={vi.fn()}
        onSwipeableWillOpen={vi.fn()}
        onSwipeableClose={vi.fn()}
      />,
    );
    expect(screen.container.querySelector('[data-testid="project-favicon"]')).not.toBeNull();
  } finally {
    screen.unmount();
  }
});
