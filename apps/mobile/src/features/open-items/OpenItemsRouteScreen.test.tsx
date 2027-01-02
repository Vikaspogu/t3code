import { RegistryContext } from "@effect/atom-react";
import { openItemReviewRevision } from "@t3tools/client-runtime/state/open-items";
import { EnvironmentId, ThreadId, type OpenItemWorkState } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, use, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { AppBarMenu, AppBarAction } from "../../components/ui/AppBar.types";
import type { ConfirmDialogRequest } from "../../components/ui/Dialog.types";
import type { serverEnvironment } from "../../state/server";
import type { Preferences } from "../../persistence/mobile-preferences";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import {
  OpenItemsBadgeContext,
  OpenItemsBadgeProvider,
} from "../layout/workspace/OpenItemsBadgeProvider";
import { OpenItemsRouteScreen } from "./OpenItemsRouteScreen";

const counts = Atom.make({ items: 2, agents: 0 });
const trip = Atom.make<{
  updatedAt: string;
  checkBackAt?: string;
  watch?: { scheduledTaskId: string; sourceKey: string; condition: string };
  archivedAt?: string;
  snoozedUntil?: string;
  inProgressAt?: string;
  workThreadId?: string;
  workRevision?: string;
  checklist?: { steps: { title: string; done: boolean }[]; notes?: string; reusable?: boolean };
  status?: "open" | "done";
  closedAt?: string;
  attentionEvidence?: string;
  relatedItemIds?: readonly string[];
  excludedItemIds?: readonly string[];
} | null>(null);
const preferences = Atom.make<Preferences>({
  openItemsInbox: [
    {
      environmentId: EnvironmentId.make("home"),
      reviewed: [
        { id: "Tasks", revision: "changed" },
        { id: "Snoozed", revision: "older" },
      ],
      views: [{ name: "My deadlines", source: "all", filter: "upcoming" }],
    },
  ],
});
const syncedInboxes = Atom.make<
  Atom.Type<ReturnType<typeof serverEnvironment.openItemsPreferencesAcross>>
>(new Map());
const availability = Atom.make<"online" | "loading" | "offline">("online");
const inboxEnabled = Atom.make(false).pipe(Atom.keepAlive);
const monitoringEnabled = Atom.make(false).pipe(Atom.keepAlive);
const checklistsEnabled = Atom.make(false).pipe(Atom.keepAlive);
const agentStatus = Atom.make<"failed" | "completed" | "approval" | null>(null).pipe(
  Atom.keepAlive,
);
const questionId = Atom.make<string | null>(null).pipe(Atom.keepAlive);
const mayAnswer = Atom.make(true).pipe(Atom.keepAlive);
const reviewerInstalled = Atom.make(true);
const hasChatDraft = Atom.make(false).pipe(Atom.keepAlive);
const detailError = Atom.make<string | null>(null).pipe(Atom.keepAlive);
const detailStatus = Atom.make("live").pipe(Atom.keepAlive);
const sourceTasksStale = Atom.make(false).pipe(Atom.keepAlive);
const mayAdd = Atom.make(true).pipe(Atom.keepAlive);
const withWork = Atom.make(false).pipe(Atom.keepAlive);
const sourceActionsEnabled = Atom.make(false).pipe(Atom.keepAlive);
const recoveredWork = Atom.make(false).pipe(Atom.keepAlive);
const workState = Atom.make((get) =>
  AsyncResult.success<OpenItemWorkState>(
    get(recoveredWork)
      ? { status: "open_thread", threadId: ThreadId.make("recovered") }
      : {
          status: "available",
          ...(get(sourceActionsEnabled) ? { sourceActions: true } : {}),
        },
  ),
);

const { filesId, giteaId } = vi.hoisted(() => ({
  filesId: "19bf367a-79f9-434a-b302-bd8c941dad7e",
  giteaId: "19bf367a-79f9-434a-b302-bd8c941dad7f",
}));
const openThread = vi.hoisted(() => vi.fn());
const reply = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
const saveInbox = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
const scan = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
const removeItem = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
const confirmWork = vi.hoisted(() => vi.fn<(request: ConfirmDialogRequest) => void>());
const { Children, Control, openURL, startWork, lookup, add, update } = vi.hoisted(() => ({
  update: vi.fn(async () => ({ _tag: "Success" })),
  lookup: vi.fn(async () => ({
    _tag: "Success",
    value: {
      status: "ok",
      partial: true,
      unavailableSources: ["Test events"],
      records: Array.from({ length: 51 }, (_, index) => ({
        id: String(index),
        source: "Test trips",
        title: "Flight " + String(index + 1),
        cancelled: index === 0,
      })),
    },
  })),
  add: vi.fn(async () => ({ _tag: "Success" })),
  openURL: vi.fn(async (_url: string) => {}),
  startWork: vi.fn(async () => ({ _tag: "Success", value: { status: "open_thread" } })),
  Children: ({ children }: { children?: ReactNode }) => children,
  Control: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("react-native", () => ({
  View: Children,
  Linking: { openURL },
  TextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
    editable,
    maxLength,
  }: {
    editable?: boolean;
    maxLength?: number;
    value: string;
    onChangeText: (value: string) => void;
    accessibilityLabel: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      disabled={editable === false}
      maxLength={maxLength}
      onChange={(event) => onChangeText(event.currentTarget.value.slice(0, maxLength))}
    />
  ),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ isFocused: () => true }) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/RelativeTime", () => ({ RelativeTime: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Button", () => ({ Button: Control }));
vi.mock("../../components/ui/Chip", () => ({ Chip: Control }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: confirmWork }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => title,
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: Control }));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: Control }));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: Control }));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Children }));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: ({
    children,
    onPress,
    disabled,
  }: {
    children: ReactNode;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("../threads/CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({
    children,
    onClose,
    title,
  }: {
    title: string;
    children: ReactNode;
    onClose: () => void;
  }) => (
    <section>
      <h2>{title}</h2>
      {children}
      <button onClick={onClose}>Close</button>
    </section>
  ),
}));
vi.mock("../../components/ui/SheetScrollView", () => ({ SheetScrollView: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("./OpenItemSourceMark", () => ({ OpenItemSourceMark: () => null }));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    menus,
    actions,
  }: {
    children: ReactNode;
    menus?: AppBarMenu[];
    actions?: AppBarAction[];
  }) => (
    <>
      <header>
        {actions?.map((action) => (
          <Control
            key={action.accessibilityLabel}
            label={action.accessibilityLabel}
            onPress={action.onPress}
          />
        ))}
        {menus?.[0]?.items
          .flatMap((entry) => ("items" in entry ? entry.items : [entry]))
          .map((entry) =>
            "onPress" in entry ? (
              <Control
                key={entry.id}
                label={entry.title}
                onPress={entry.onPress}
                disabled={entry.disabled}
              />
            ) : null,
          )}
      </header>
      {children}
    </>
  ),
}));
vi.mock("../../i18n/formattingLocale", () => ({ useFormattingLocale: () => "en-US" }));
vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make((get) => AsyncResult.success(get(preferences))),
    saveMobilePreferences: { preferences: true },
    sidebarPinnedStatusEnabledAtom: Atom.make(true),
  };
});
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentIdentitiesAtom: Atom.make([
      { environmentId: "home", label: "Home" },
      { environmentId: "work", label: "Work" },
    ]),
  };
});
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => mayAnswer },
  sessionHasScope: (allowed: boolean) => allowed,
}));
vi.mock("../../state/shell", () => ({
  environmentShell: { statusAtom: () => Atom.make("live") },
}));
vi.mock("../../state/use-selected-thread-requests", () => ({
  hasUserInputDraft: (get: Atom.AtomContext) => get(hasChatDraft),
}));
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const questionThread = Atom.make((get) => {
    const id = get(questionId);
    return id === null
      ? null
      : {
          id: "same",
          title: "Choose version",
          environmentId: "home",
          hasPendingUserInput: true,
          source: { pendingRuntimeRequest: { id, kind: "user_input", blocking: false } },
          archivedAt: null,
          deletedAt: null,
          updatedAt: new Date(0).toISOString(),
        };
  });
  const detail = Atom.make((get) => {
    const id = get(questionId);
    return {
      environmentId: "home",
      projection: {
        thread: { id: "same", providerInstanceId: "reviewer", archivedAt: null, deletedAt: null },
        providerThreads: [],
        providerSessions: [],
        runtimeRequests: [
          {
            id,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: DateTime.makeUnsafe(0),
          },
        ],
        turnItems: [
          {
            type: "user_input_request",
            requestId: id,
            responseMode: "message",
            questions: [
              {
                id: "version",
                question: "Which version?",
                header: "Version",
                options: [{ label: "Latest", value: "v2", description: "Stable" }],
              },
            ],
          },
        ],
      },
    };
  });
  const turns = Atom.family((environmentId: string) =>
    Atom.make([
      {
        visibility: "local",
        item: {
          threadId: "same",
          runId: "finished",
          type: "assistant_message",
          status: "completed",
          text: "**" + environmentId + " findings**\nFull analysis\nProceed with `app__test`?",
        },
      },
    ]),
  );
  return {
    threadEnvironment: { respondToUserInput: { run: reply } },
    environmentThreadDetails: {
      quietThreadAtom: () => detail,
      errorAtom: () => detailError,
      statusAtom: () => detailStatus,
      visibleTurnItemsAtom: ({ environmentId }: { environmentId: string }) => turns(environmentId),
    },
    environmentThreadShells: {
      threadShellAtom: () => questionThread,
      quietThreadShellAtom: () => questionThread,
      threadShellsAtom: Atom.make((get) => {
        const thread = get(questionThread);
        if (thread) return [thread];
        const status = get(agentStatus);
        return status
          ? ["work", "home"].map((environmentId) => ({
              id: "same",
              environmentId,
              title: environmentId + " evidence",
              archivedAt: null,
              deletedAt: null,
              updatedAt: new Date(0).toISOString(),
              hasPendingApprovals: environmentId === "home" && status === "approval",
              latestRun: {
                runId: "finished",
                status: environmentId === "home" ? status : "completed",
              },
              issues: [
                { displayKey: "ABC-42", url: "https://" + environmentId + ".example.org/ABC-42" },
              ],
              runtime: null,
            }))
          : [];
      }),
      visibleThreadShellsAtom: Atom.make((get) => {
        const thread = get(questionThread);
        return thread
          ? [thread]
          : Array.from({ length: get(counts).agents }, (_, id) => ({
              id: String(id),
              title: "Review approval",
              environmentId: "home",
              hasPendingApprovals: true,
              source: { pendingRuntimeRequest: null },
              archivedAt: null,
              deletedAt: null,
              updatedAt: new Date(0).toISOString(),
            }));
      }),
    },
  };
});
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  const config = Atom.make((get) => ({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { reviewer: { driver: "hermes", enabled: true } },
    },
    providers: [
      {
        instanceId: "reviewer",
        driver: "hermes",
        enabled: true,
        installed: get(reviewerInstalled),
        auth: { status: "authenticated" },
        status: "ready",
        models: [{ slug: "review-model", name: "Review", isDefault: true }],
      },
    ],
  }));
  const allowed = Atom.make(true);
  const history = Atom.make(
    AsyncResult.success({
      inboxFeatures: true,
      items: [
        {
          id: "closed",
          title: "Earlier trip",
          status: "done",
          updatedAt: new Date(0).toISOString(),
        },
      ],
    }),
  );
  return {
    serverEnvironment: {
      openItemsPreferencesAcross: () => syncedInboxes,
      updateOpenItemsPreferences: { run: saveInbox },
      configValueAtom: () => config,
      lookupOpenItems: { permissionAtom: () => allowed, run: lookup },
      addOpenItem: { permissionAtom: () => mayAdd, run: add },
      openItemsLive: () => history,
      openItemWork: () => workState,
      startOpenItemWork: { permissionAtom: () => allowed, run: startWork },
      updateOpenItem: { permissionAtom: () => inboxEnabled, run: update },
      deleteOpenItem: { permissionAtom: () => inboxEnabled, run: removeItem },
      runScheduledTaskNow: { permissionAtom: () => inboxEnabled, run: scan },
      scheduledTasksLive: () => history,
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { preferences?: boolean; run?: () => void }) => {
    const registry = use(RegistryContext);
    if (!command.preferences) return command.run ?? vi.fn();
    return async ({ transform }: { transform: (current: Preferences) => Partial<Preferences> }) => {
      const current = registry.get(preferences);
      registry.set(preferences, { ...current, ...transform(current) });
      return { _tag: "Success" };
    };
  },
}));
vi.mock("../settings/settings-navigation", () => ({}));
vi.mock("../threads/useMessageTimeFormatter", () => ({ useMessageTimeFormatter: () => String }));
vi.mock("../threads/useOpenLinkedThread", () => ({ useOpenLinkedThread: () => openThread }));
vi.mock("./useOpenItemsClock", () => ({ useOpenItemsClock: () => new Date(0) }));
vi.mock("./open-items-state", async () => {
  const { Atom } = await import("effect/reactivity");
  const items = [
    { label: "Tasks", sourceId: "0", recordId: "42" },
    { label: "Gitea", sourceId: giteaId, recordId: "42", url: "https://git.example.org/issue/42" },
    ...["A", "B"].map((key, index) => ({
      label: `PDF ${key}`,
      sourceId: filesId,
      recordId: `pdf-${String(index).repeat(32)}`,
      pdfReceipt: {
        received: "2026-12-15T17:04:00-05:00",
        part: "2.1",
        signature: "A".repeat(86),
        verifiedBy: key + "A".repeat(42),
      },
    })),
    { label: "Snoozed", sourceId: "2", recordId: "43" },
  ].map((source) => ({
    id: source.label,
    title: `Review ${source.label}`,
    threadId: null,
    dueAt: source.label === "Gitea" ? new Date(2026, 4, 12, 12).toISOString() : null,
    snoozedUntil: source.label === "Snoozed" ? new Date(60_000).toISOString() : null,
    status: "open",
    direction: "needs_me",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(1).toISOString(),
    source: {
      kind: "custom",
      scheduledTaskId: "scan",
      excerpt: "Today",
      ...source,
    },
  }));
  return {
    openItemsAtom: Atom.make((get) => {
      const current = get(trip);
      const rows = current
        ? [
            { id: "trip", title: "Check reservation AB1234", ...current },
            { id: "ticket", title: "Boarding pass for reservation AB1234" },
            { id: "bag", title: "Pack carry-on" },
            { id: "work", title: "Pack work laptop for reservation AB1234" },
          ].map((row) => ({ ...items[0]!, source: null, ...row }))
        : items.slice(0, get(counts).items);
      return {
        items: rows,
        transitions: [],
        environmentIdByTransition: new Map(),
        preferenceEnvironments: [],
        inboxEnvironments: new Set(get(inboxEnabled) ? ["home"] : []),
        monitoringEnvironments: new Set(get(monitoringEnabled) ? ["home"] : []),
        sourceHealthByEnvironment: new Map(
          ["work", "home"].map((id) => [
            id,
            [
              {
                scheduledTaskId: "scan",
                source: "custom",
                sourceId: filesId,
                label: "Files",
                lastAttemptAt: new Date(0).toISOString(),
                lastSuccessAt: new Date(0).toISOString(),
                consecutiveFailures: 0,
                scan: {
                  examined: 80,
                  excluded: 64,
                  uncertain: 1,
                  partial: true,
                  samples: [{ title: id + " booking", reason: "uncertain" }],
                },
              },
            ],
          ]),
        ),
        checklistTemplates: new Map([
          ["work", [{ id: "a", title: "Work only", steps: ["Verify CI"] }]],
          ...(get(checklistsEnabled)
            ? [["home", [{ id: "a", title: "My holiday", steps: ["Check dates"] }]] as const]
            : []),
        ]),
        environmentIdByItem: new Map(
          rows.map((item) => [item, item.id === "work" ? "work" : "home"]),
        ),
        isPending: false,
        failure: null,
      };
    }),
    openItemsScopeAtom: Atom.make((get) => ({
      status: get(availability) === "loading" ? "loading" : "ready",
    })),
    openItemsEnvironmentIdsAtom: Atom.make((get) =>
      get(availability) === "online" ? (get(withWork) ? ["work", "home"] : ["home"]) : [],
    ),
    openItemsSourceTasksAtom: Atom.make((get) =>
      ["work", "home"].map((environmentId) => ({
        environmentId,
        stale: get(sourceTasksStale),
        task: {
          id: "scan",
          title: "Scan",
          createdAt: new Date(0).toISOString(),
          enabled: true,
          threadId: null,
          openItemsEnabled: true,
          openItemsCustomRevision: 7,
          openItemsSources: [],
          openItemsCustomSources: [
            {
              id: filesId,
              label: environmentId === "home" ? "Files" : "Work files",
              tool: "files",
              actions: [
                {
                  id: "file",
                  kind: "work",
                  label: "File attachment",
                  providerInstanceId: "reviewer",
                  instruction: "File this attachment.",
                  recordGuard: "gmail-pdf",
                  receiptPublicKey: "A".repeat(43),
                },
              ],
            },
            {
              id: giteaId,
              label: "Gitea",
              tool: "gitea",
              origin: "https://git.example.org",
              actions: [
                { id: "review", kind: "link", label: "Review at " + environmentId },
                {
                  id: "verify",
                  kind: "checklist",
                  label: "Review steps",
                  titleContains: "Gitea",
                  steps: ["Verify on " + environmentId],
                },
                {
                  id: "draft",
                  kind: "work",
                  label: "Prepare reply",
                  providerInstanceId: "reviewer",
                  instruction: "Draft a private reply.",
                },
              ],
            },
          ],
          lastRunStatus: "never",
          lastRunAt: null,
          nextRunAt: null,
        },
      })),
    ),
  };
});

it("keeps the badge live while the hidden tab waits to refresh its list", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  function Badge() {
    return <output>{use(OpenItemsBadgeContext)}</output>;
  }
  const badge = () => container.querySelector("output")?.textContent;
  const show = (active: boolean, headerOnly = false) =>
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <OpenItemsBadgeProvider>
            <Badge />
            <NativeWorkspaceTabActivityContext
              value={{ active, headerOnly, isActive: () => active }}
            >
              <OpenItemsRouteScreen />
            </NativeWorkspaceTabActivityContext>
          </OpenItemsBadgeProvider>
        </RegistryContext>,
      ),
    );
  try {
    show(false, true);
    expect(container.textContent).not.toContain("Review Gitea");
    show(true);
    expect(badge()).toBe("2");
    show(false);
    act(() =>
      registry.update(preferences, (saved) => ({ ...saved, hiddenNavigationTabs: ["openItems"] })),
    );
    expect(badge()).toBe(process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "" : "2");
    act(() => registry.update(preferences, (saved) => ({ ...saved, hiddenNavigationTabs: [] })));
    expect(badge()).toBe("2");
    act(() => registry.set(counts, { items: 0, agents: 0 }));
    expect(badge()).toBe("");
    expect(container.textContent).toContain("Review Gitea");
    act(() => registry.set(counts, { items: 1, agents: 99 }));
    expect(badge()).toBe("99+");
    act(() => registry.set(counts, { items: 1, agents: 1 }));
    expect(badge()).toBe("2");
    show(true);
    expect(container.textContent).not.toContain("Review Gitea");
    expect(container.textContent).toContain("Review approval");
    act(() => registry.set(counts, { items: 2, agents: 1 }));
    expect(container.textContent).toContain("Review Gitea");
    expect(badge()).toBe("3");
    act(() => registry.set(availability, "loading"));
    expect(container.textContent).toContain("Loading open items");
    act(() => registry.set(availability, "offline"));
    expect(container.textContent).toContain("Open items unavailable");
    expect(container.textContent).not.toContain("Review Gitea");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

it("scopes links and supervised work to the owning environment and server capability", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <OpenItemsRouteScreen />
        </RegistryContext>,
      ),
    );
    function press(text: string) {
      const button = [...container.querySelectorAll("button")].find((element) =>
        element.textContent?.startsWith(text),
      );
      expect(button, text).toBeDefined();
      act(() => button?.click());
    }
    expect(container.querySelector("header")?.textContent).toContain("Tasks");
    press("Review Gitea");
    expect(container.querySelector("section")?.textContent).toContain("Due May 12");
    expect(container.querySelector("section")?.textContent).toContain("Review at home");
    expect(container.querySelector("section")?.textContent).not.toContain("Review at work");
    expect(container.querySelector("section")?.textContent).not.toContain("Done");
    expect(container.querySelector("section")?.textContent).not.toContain("Prepare reply");
    press("More");
    press("Prepare reply");
    expect(confirmWork).not.toHaveBeenCalled();
    expect(startWork).not.toHaveBeenCalled();
    press("Review at home");
    expect(openURL).toHaveBeenCalledExactlyOnceWith("https://git.example.org/issue/42");
    act(() => registry.set(sourceActionsEnabled, true));
    press("Earlier");
    press("Review Gitea");
    expect(container.querySelector("section")?.textContent).not.toContain("Prepare reply");
    press("More");
    press("Prepare reply");
    expect(startWork).not.toHaveBeenCalled();
    const [preview] = confirmWork.mock.calls[0]!;
    expect(preview.title).toBe("Prepare reply");
    expect(preview.message).toContain("Draft a private reply.");
    await act(async () => preview.onConfirm());
    expect(startWork).toHaveBeenCalledExactlyOnceWith({
      environmentId: "home",
      input: {
        id: "Gitea",
        action: {
          id: "draft",
          sourceRevision: 7,
          itemUpdatedAt: new Date(1).toISOString(),
          modelSelection: { instanceId: "reviewer", model: "review-model" },
        },
      },
    });
    act(() => registry.set(counts, { items: 4, agents: 0 }));
    press("Review PDF B");
    expect(container.querySelector("section")?.textContent).not.toContain("File attachment");
    expect(container.querySelector("section")?.textContent).not.toContain("Gmail PDF received");
    press("Close");
    press("Review PDF A");
    expect(container.querySelector("section")?.textContent).toContain(
      "Gmail PDF received 2026-12-15T17:04:00-05:00 (part 2.1).",
    );
    press("File attachment");
    await act(async () => confirmWork.mock.calls[1]![0].onConfirm());
    expect(startWork).toHaveBeenLastCalledWith({
      environmentId: "home",
      input: {
        id: "PDF A",
        action: {
          id: "file",
          sourceRevision: 7,
          itemUpdatedAt: new Date(1).toISOString(),
          modelSelection: { instanceId: "reviewer", model: "review-model" },
        },
      },
    });
    press("Tasks");
    expect(container.textContent).toContain("Review Tasks");
    expect(container.textContent).not.toContain("Review Gitea");
    press("Review Tasks");
    expect(container.querySelector("section")?.textContent).toContain("Today");
    expect(container.textContent).not.toContain("Open in Tasks");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

function mountInbox(initialStatus: "online" | "loading" = "online") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  registry.set(availability, initialStatus);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <RegistryContext value={registry}>
        <OpenItemsRouteScreen />
      </RegistryContext>,
    ),
  );
  const button = (label: string) => {
    const buttons = [...container.querySelectorAll("button")];
    const match =
      buttons.findLast((element) => element.textContent === label) ??
      buttons.find((element) => element.textContent?.startsWith(label));
    expect(match, label).toBeDefined();
    return match!;
  };
  const press = async (label: string) => {
    const target = button(label);
    expect(target.disabled, label).toBe(false);
    await act(async () => target.click());
  };
  const input = (label: string) => {
    const target = container.querySelector<HTMLInputElement>(
      `section input[aria-label="${label}"]`,
    );
    expect(target, label).not.toBeNull();
    return target!;
  };
  const type = (label: string, text: string) =>
    act(() => {
      const field = input(label);
      expect(field.disabled, label).toBe(false);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  return {
    container,
    registry,
    button,
    press,
    input,
    type,
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      vi.unstubAllGlobals();
    },
  };
}

it("retries a scoped answer only on explicit send and drops edits when the agent asks again", async () => {
  using screen = mountInbox();
  const { registry, container, press, button, input, type } = screen;
  act(() => {
    registry.set(withWork, true);
    registry.set(questionId, "first");
  });
  expect(container.textContent).not.toContain("Which version?");
  await press("Choose version");
  expect(container.textContent).toContain("Which version?");
  expect(button("Send reply").disabled).toBe(true);
  await press("Latest");
  act(() => registry.set(reviewerInstalled, false));
  expect(container.textContent).toContain("Provider unavailable");
  expect(container.textContent).not.toContain("Send reply");
  act(() => registry.set(reviewerInstalled, true));
  expect(reply).not.toHaveBeenCalled();
  reply.mockResolvedValueOnce({ _tag: "Failure" });
  await press("Send reply");
  expect(reply).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: { threadId: "same", requestId: "first", answers: { version: "v2" } },
  });
  expect(button("Send reply").disabled).toBe(false);
  type("Your answer", "Older release");
  act(() => registry.set(questionId, "second"));
  expect(input("Your answer").value).toBe("");
  expect(button("Send reply").disabled).toBe(true);
  type("Your answer", "Use the beta");
  act(() => registry.set(hasChatDraft, true));
  expect(container.textContent).not.toContain("Send reply");
  act(() => {
    registry.set(hasChatDraft, false);
    registry.set(detailError, "disconnected");
  });
  expect(container.textContent).toContain("Open the thread to respond.");
  act(() => registry.set(detailError, null));
  act(() => registry.set(detailStatus, "cached"));
  expect(container.textContent).not.toContain("Send reply");
  act(() => {
    registry.set(detailStatus, "live");
    registry.set(mayAnswer, false);
  });
  expect(container.textContent).not.toContain("Send reply");
  expect(reply).toHaveBeenCalledOnce();
  act(() => registry.set(mayAnswer, true));
  const result = Promise.withResolvers<{ _tag: string }>();
  reply.mockReturnValueOnce(result.promise);
  const send = button("Send reply");
  act(() => {
    send.click();
    send.click();
  });
  expect(reply).toHaveBeenCalledTimes(2);
  expect(reply).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { threadId: "same", requestId: "second", answers: { version: "Use the beta" } },
  });
  expect(button("Send reply").disabled).toBe(true);
  await act(async () => result.resolve({ _tag: "Success" }));
  expect(container.textContent).not.toContain("Send reply");
  await press("Open thread");
  expect(openThread).toHaveBeenLastCalledWith({ environmentId: "home", threadId: "same" });
  openThread.mockClear();
  const now = new Date(0).toISOString();
  act(() => {
    registry.set(questionId, "linked");
    registry.set(trip, { updatedAt: now, inProgressAt: now, workThreadId: "same" });
  });
  expect(container.textContent).not.toContain("Choose version");
  await press("Check reservation");
  expect(container.querySelector("section")?.textContent).toContain("Which version?");
  expect(button("Send reply").disabled).toBe(true);
});

it("keeps item history separate from explicit, single-environment lookups and confirmed capture", async () => {
  using screen = mountInbox();
  const { container, registry, press, input, type } = screen;
  expect(container.querySelector("header")?.textContent).not.toContain("Search");
  act(() => {
    registry.set(withWork, true);
    registry.set(inboxEnabled, true);
    registry.set(counts, { items: 5, agents: 0 });
  });
  expect(container.querySelector("header")?.textContent).not.toContain("Search");
  await press("Home");
  await press("Changed");
  expect(container.textContent).not.toContain("Review Snoozed");
  expect(container.textContent).toContain("Review Tasks");
  expect(container.textContent).not.toContain("Review Gitea");
  await press("My deadlines");
  expect(container.textContent).not.toContain("Review Tasks");
  expect(container.textContent).toContain("Review Gitea");
  await press("Search");
  const query = "t".repeat(256);
  expect(input("Search").maxLength).toBe(256);
  type("Search", query);
  expect(input("Search").value).toBe(query);
  type("Search", query + "x");
  expect(input("Search").value).toBe(query);
  await press("Search item history");
  expect(container.querySelector("section")?.textContent).toContain("Earlier trip");
  expect(lookup).not.toHaveBeenCalled();
  await press("Search connected sources");
  expect(lookup).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: { query, confirmed: true },
  });
  expect(container.textContent).toContain("Test events");
  expect(container.textContent).toContain("Cancelled");
  expect(container.textContent).toContain("Flight 50");
  expect(container.textContent).not.toContain("Flight 51");
  await press("Next");
  expect(container.textContent).toContain("Flight 51");
  expect(lookup).toHaveBeenCalledTimes(1);
  await press("Close");
  await press("Search");
  expect(container.textContent).not.toContain("Flight 51");
  await press("Close");
  await press("Add item");
  type("Title", "Waiting on Lee: confirm trip 2027-03-14 every month");
  await press("Use suggested details");
  expect(add).not.toHaveBeenCalled();
  await press("Add item");
  expect(add).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: {
      title: "confirm trip",
      direction: "waiting_on_other",
      counterparty: "Lee",
      dueAt: new Date(2027, 2, 14, 23, 59, 59, 999).toISOString(),
      repeat: {
        frequency: "monthly",
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    },
  });
  await press("Work");
  expect(container.textContent).not.toContain("My deadlines");
  expect(container.textContent).not.toContain("Review Gitea");
  expect(container.querySelector("header")?.textContent).not.toContain("Search");
});

it("keeps the briefing and excluded summaries on one host and requires confirmation before recovery", async () => {
  using screen = mountInbox();
  const { registry, press, input, type, container } = screen;
  const text = () => container.textContent;
  act(() => {
    registry.set(withWork, true);
    registry.set(inboxEnabled, true);
    registry.set(trip, { updatedAt: new Date(1).toISOString() });
    registry.set(mayAdd, false);
  });
  expect(text()).not.toContain("Daily briefing");
  expect(text()).not.toContain("Scan details");
  await press("Home");
  await press("Daily briefing");
  expect(text()).toContain("New and changed");
  expect(text()).not.toContain("Check reservation AB1234");
  await press("New and changed");
  expect(text()).toContain("Check reservation AB1234");
  expect(text()).not.toContain("Pack work laptop");
  await press("Check reservation AB1234");
  expect(container.querySelector("section")?.textContent).toContain("Check reservation AB1234");
  await press("Close");
  await press("Scan details");
  expect(text()).toContain("Partial scan");
  expect(text()).toContain("Scan counts unavailable");
  expect(text()).toContain("Showing 1 of 64 excluded records");
  expect(text()).toContain("home booking");
  expect(text()).not.toContain("work booking");
  expect(text()).not.toContain("Add as item");
  act(() => registry.set(mayAdd, true));
  await press("Add as item");
  expect(input("Title").value).toBe("home booking");
  expect(add).not.toHaveBeenCalled();
  type("Title", "Check the booking");
  await press("Add item");
  expect(add).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: {
      title: "Check the booking",
      direction: "needs_me",
      dueAt: null,
      counterparty: null,
      repeat: null,
    },
  });
  expect(startWork).not.toHaveBeenCalled();
  act(() => registry.set(sourceTasksStale, true));
  expect(text()).not.toContain("home booking");
  expect(text()).not.toContain("Add as item");
  await press("Work");
  expect(text()).not.toContain("New and changed");
});

it("imports only the writable VM's local inbox once and applies its shared rules and filters", async () => {
  using screen = mountInbox();
  const { registry, container, button, press } = screen;
  const home = EnvironmentId.make("home");
  const work = EnvironmentId.make("work");
  const local = registry.get(preferences).openItemsInbox![0]!;
  const state = {
    data: {
      reviewed: [],
      priorities: [],
      rules: [
        {
          scope: JSON.stringify(["scan", "custom:" + giteaId]),
          phrase: "Review",
          priority: "today",
          enabled: true,
        },
      ],
      views: [
        { name: "Desktop", tab: "needs-you", source: "all", deadline: "upcoming", changes: "new" },
      ],
    } as const,
    priorities: new Map(),
    reviewed: new Map(),
    failed: false,
    writable: false,
  };
  saveInbox.mockClear();
  act(() => {
    registry.set(preferences, { openItemsInbox: [local, { ...local, environmentId: work }] });
    registry.set(
      syncedInboxes,
      new Map([
        [home, state],
        [work, state],
      ]),
    );
  });
  expect(saveInbox).not.toHaveBeenCalled();
  expect(container.querySelector("header")?.textContent).not.toContain("My deadlines");
  await press("Desktop");
  expect(button("Review Gitea").textContent).toContain("Today");
  expect(container.textContent).not.toContain("Review Tasks");
  const connect = () =>
    act(async () => {
      registry.set(
        syncedInboxes,
        new Map([
          [home, { ...state, writable: true }],
          [work, state],
        ]),
      );
    });
  saveInbox.mockResolvedValueOnce({ _tag: "Failure" });
  await connect();
  expect(saveInbox).toHaveBeenCalledTimes(1);
  expect(registry.get(preferences).openItemsInbox?.[0]?.imported).toBeUndefined();
  act(() =>
    registry.set(
      syncedInboxes,
      new Map([
        [home, state],
        [work, state],
      ]),
    ),
  );
  await connect();
  await connect();
  expect(saveInbox).toHaveBeenCalledTimes(2);
  expect(saveInbox).toHaveBeenLastCalledWith({
    environmentId: home,
    input: {
      kind: "import",
      preferences: {
        reviewed: local.reviewed,
        rules: [],
        priorities: [],
        views: [
          { name: "My deadlines", source: "all", tab: "all", deadline: "upcoming", changes: "all" },
        ],
      },
    },
  });
  expect(
    registry.get(preferences).openItemsInbox?.find((entry) => entry.environmentId === work)
      ?.imported,
  ).toBeUndefined();
  expect(
    registry.get(preferences).openItemsInbox?.find((entry) => entry.environmentId === home)
      ?.imported,
  ).toBe(true);
  await press("Review Gitea");
  await press("Can wait");
  expect(saveInbox).toHaveBeenLastCalledWith({
    environmentId: home,
    input: { kind: "priority", id: "Gitea", priority: "low" },
  });
  await press("Close");
  expect(saveInbox).toHaveBeenLastCalledWith({
    environmentId: home,
    input: { kind: "review", reviewed: [{ id: "Gitea", revision: expect.any(String) }] },
  });
});

it("restores a single host's tools after loading and saves and deletes only its views", async () => {
  using screen = mountInbox("loading");
  const { registry, container, press, button, type } = screen;
  const home = registry.get(preferences).openItemsInbox![0]!;
  const views = [
    ...home.views,
    ...Array.from({ length: 10 }, (_, i) => ({
      name: "Other " + i,
      source: "custom:" + i,
      filter: "all" as const,
    })),
  ];
  const work = { ...home, environmentId: EnvironmentId.make("work") };
  act(() => {
    registry.set(inboxEnabled, true);
    registry.set(preferences, { openItemsInbox: [{ ...home, views }, work] });
  });
  const header = () => container.querySelector("header")?.textContent;
  expect(container.textContent).toContain("Loading open items");
  for (const label of ["Search", "Add item", "My deadlines"]) expect(header()).not.toContain(label);
  act(() => registry.set(availability, "online"));
  for (const label of ["Search", "Add item", "My deadlines"]) expect(header()).toContain(label);
  await press("No deadline");
  await press("Save view");
  type("View name", "  ");
  expect(button("Save").disabled).toBe(true);
  type("View name", " My deadlines ");
  expect(button("Save").disabled).toBe(true);
  type("View name", "  Still open  ");
  await press("Save");
  const saved = () => registry.get(preferences).openItemsInbox;
  expect(saved()).toEqual([
    work,
    { ...home, views: [...views, { name: "Still open", source: "all", filter: "undated" }] },
  ]);
  await press("Changed");
  expect(button("Save view").disabled).toBe(true);
  await press("Still open");
  expect(container.textContent).toContain("Review Tasks");
  expect(container.textContent).not.toContain("Review Gitea");
  await press("Delete view");
  expect(saved()).toEqual([work, { ...home, views }]);
  expect(header()).not.toContain("Still open");
  expect(button("Save view").disabled).toBe(false);
  await press("Changed");
  await press("Mark filtered items reviewed");
  expect(container.textContent).toContain("No items match these filters");
  expect(container.textContent).not.toContain("Review Tasks");
  expect(saved()?.[0]).toEqual(work);
  expect(saved()?.[1]?.reviewed).toEqual([
    { id: "Tasks", revision: expect.not.stringMatching(/^changed$/) },
    { id: "Snoozed", revision: "older" },
  ]);
  await press("New");
  expect(container.textContent).toContain("Review Gitea");
});

it("links only same-host records and guards links and manual edits with the reviewed revision", async () => {
  using screen = mountInbox();
  const { registry, container, press, type } = screen;
  const first = new Date(10).toISOString();
  const second = new Date(20).toISOString();
  const third = new Date(30).toISOString();
  const fourth = new Date(40).toISOString();
  act(() => {
    registry.set(withWork, true);
    registry.set(inboxEnabled, true);
    registry.set(trip, { updatedAt: first });
  });
  await press("Check reservation AB1234");
  const detail = () => container.querySelector("section")?.textContent;
  expect(detail()).toContain("Suggested");
  expect(detail()).toContain("Boarding pass");
  expect(detail()).not.toContain("Pack work laptop");
  expect(update).not.toHaveBeenCalled();
  await press("More");
  await press("Link");
  expect(update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: first, link: { id: "ticket", related: true } },
  });
  act(() => registry.set(trip, { updatedAt: second, relatedItemIds: ["ticket"] }));
  expect(detail()).not.toContain("Suggested");
  await press("Unlink");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: second, link: { id: "ticket", related: false } },
  });
  act(() => registry.set(trip, { updatedAt: third, excludedItemIds: ["ticket"] }));
  expect(detail()).not.toContain("Boarding pass");
  await press("Link another item");
  type("Search by title", "Pack");
  expect(detail()).toContain("Pack carry-on");
  expect(detail()).not.toContain("Pack work laptop");
  await press("Link");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: third, link: { id: "bag", related: true } },
  });
  await press("Edit");
  type("Title", "Check the departure gate");
  type("Person (optional)", "Lee");
  // A newer server event must not silently advance the revision captured when Edit was tapped.
  act(() => registry.set(trip, { updatedAt: fourth, relatedItemIds: ["bag"] }));
  await press("Save");
  expect(update).toHaveBeenCalledTimes(4);
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: {
      id: "trip",
      expectedUpdatedAt: third,
      title: "Check the departure gate",
      counterparty: "Lee",
      dueAt: null,
      repeat: null,
    },
  });
});

it("limits follow-ups to a supported, writable host and saves the reviewed local time and revision", async () => {
  using screen = mountInbox();
  const { registry, container, press, button, input, type } = screen;
  const first = new Date(10).toISOString();
  const second = new Date(20).toISOString();
  const checkBackAt = new Date(2099, 4, 11, 16, 35).toISOString();
  const detail = () => container.querySelector("section")?.textContent;
  act(() => {
    registry.set(withWork, true);
    registry.set(inboxEnabled, true);
    registry.set(trip, { updatedAt: first });
  });
  await press("Check reservation");
  expect(detail()).not.toContain("Set check-back");
  act(() => {
    registry.set(monitoringEnabled, true);
    registry.set(inboxEnabled, false);
  });
  expect(detail()).not.toContain("Set check-back");
  act(() => registry.set(inboxEnabled, true));
  expect(detail()).not.toContain("Archive until activity");
  await press("More");
  await press("Set check-back");
  act(() => registry.set(monitoringEnabled, false));
  expect(detail()).not.toContain("Save check-back");
  act(() => registry.set(monitoringEnabled, true));
  await press("Set check-back");
  type("Local date (YYYY-MM-DD)", "2099-02-30");
  type("Local time (HH:mm)", "16:35");
  expect(button("Save check-back").disabled).toBe(true);
  type("Local date (YYYY-MM-DD)", "2099-05-11");
  act(() => registry.set(trip, { updatedAt: second }));
  await press("Save check-back");
  expect(update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: first, checkBackAt },
  });
  act(() =>
    registry.set(trip, { updatedAt: second, checkBackAt, attentionEvidence: "Gate changed" }),
  );
  expect(detail()).toContain("Gate changed");
  await press("Edit check-back");
  expect(input("Local time (HH:mm)").value).toBe("16:35");
  expect(input("Local date (YYYY-MM-DD)").value).toBe("2099-05-11");
  await press("Cancel check-back");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: second, checkBackAt: null },
  });
  await press("Close");
  await press("Pack work laptop");
  expect(detail()).not.toContain("Set check-back");
  expect(detail()).not.toContain("Add watch");
  await press("Close");
  act(() => registry.set(trip, { updatedAt: second, inProgressAt: second }));
  await press("Check reservation");
  expect(detail()).not.toContain("Set check-back");
  expect(detail()).not.toContain("Add watch");
});

it("isolates watch sources and restores archived items without exposing the snooze sentinel", async () => {
  using screen = mountInbox();
  const { registry, container, press, button, input, type } = screen;
  const updatedAt = new Date(10).toISOString();
  const detail = () => container.querySelector("section")?.textContent;
  act(() => {
    registry.set(withWork, true);
    registry.set(inboxEnabled, true);
    registry.set(monitoringEnabled, true);
  });
  await press("Review Gitea");
  expect(detail()).not.toContain("Archive until activity");
  await press("More");
  await press("Add watch");
  expect(detail()).not.toContain("Files");
  type("Watch condition", "Checks passed");
  await press("Watch and archive");
  expect(update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: {
      id: "Gitea",
      expectedUpdatedAt: new Date(1).toISOString(),
      archived: true,
      watch: {
        scheduledTaskId: "scan",
        sourceKey: `custom:${giteaId}`,
        condition: "Checks passed",
      },
    },
  });
  act(() => registry.set(trip, { updatedAt }));
  await press("Check reservation");
  await press("More");
  await press("Add watch");
  expect(detail()).not.toContain("Work files");
  expect(input("Watch condition").maxLength).toBe(240);
  expect(button("Watch and archive").disabled).toBe(true);
  const condition = "Refund confirmed for AB1234";
  type("Watch condition", condition);
  expect(button("Watch and archive").disabled).toBe(true);
  await press("Scan / Files");
  type("Watch condition", "Invalid\tcondition");
  expect(button("Watch and archive").disabled).toBe(true);
  type("Watch condition", " " + condition + " ");
  await press("Watch and archive");
  const watch = { scheduledTaskId: "scan", sourceKey: `custom:${filesId}`, condition };
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: updatedAt, watch, archived: true },
  });
  act(() => registry.set(trip, { updatedAt, watch }));
  await press("Edit watch");
  expect(input("Watch condition").value).toBe(condition);
  type("Watch condition", "Refund processed");
  await press("Save watch");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: {
      id: "trip",
      expectedUpdatedAt: updatedAt,
      watch: { ...watch, condition: "Refund processed" },
    },
  });
  await press("Archive until activity");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: updatedAt, archived: true },
  });
  act(() =>
    registry.set(trip, {
      updatedAt,
      archivedAt: updatedAt,
      snoozedUntil: "9999-12-31T23:59:59.999Z",
      watch,
    }),
  );
  expect(container.textContent).toContain("Archived");
  expect(container.textContent).not.toContain("9999");
  await press("Check reservation");
  expect(detail()).toContain(condition);
  expect(detail()).not.toContain("Wake");
  await press("More");
  await press("Restore");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: updatedAt, archived: false },
  });
  update.mockClear();
  await press("Check reservation");
  await press("Edit watch");
  act(() => registry.set(sourceTasksStale, true));
  expect(detail()).toContain("Watch source unavailable. Check the schedule.");
  expect(button("Save watch").disabled).toBe(true);
  expect(input("Watch condition").disabled).toBe(true);
  await press("Cancel");
  expect(update).not.toHaveBeenCalled();
  await press("Stop watching");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: updatedAt, watch: null, archived: false },
  });
});

it("previews a matching source checklist in its own environment before saving", async () => {
  using screen = mountInbox();
  const { registry, press, input, type } = screen;
  act(() => {
    registry.set(withWork, true);
    registry.set(inboxEnabled, true);
    registry.set(checklistsEnabled, true);
  });
  await press("Review Gitea");
  await press("More");
  await press("Review steps");
  expect(input("Step 1").value).toBe("Verify on home");
  await press("Discard edits");
  expect(update).not.toHaveBeenCalled();
  await press("Review steps");
  type("Step 1", "Check tests");
  await press("Save checklist");
  expect(update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: {
      id: "Gitea",
      expectedUpdatedAt: new Date(1).toISOString(),
      checklist: { steps: [{ title: "Check tests", done: false }] },
    },
  });
  expect(startWork).not.toHaveBeenCalled();
});

it("keeps checklist drafts on failure and scopes templates, revisions and progress to the owner", async () => {
  using screen = mountInbox();
  const { registry, press, input, type, button, container } = screen;
  const first = new Date(10).toISOString();
  const second = new Date(20).toISOString();
  const detail = () => container.querySelector("section")?.textContent;
  act(() => {
    registry.set(withWork, true);
    registry.set(inboxEnabled, true);
    registry.set(trip, { updatedAt: first });
  });
  await press("Check reservation");
  expect(detail()).not.toContain("Add checklist");
  act(() => {
    registry.set(checklistsEnabled, true);
    registry.set(inboxEnabled, false);
  });
  expect(detail()).not.toContain("Add checklist");
  act(() => registry.set(inboxEnabled, true));
  await press("More");
  await press("Add checklist");
  await press("Use template");
  expect(detail()).not.toContain("Work only");
  await press("My holiday");
  expect(input("Step 1").value).toBe("Check dates");
  expect(input("Step 1").maxLength).toBe(160);
  expect(input("Notes").value).toBe("");
  expect(input("Notes").maxLength).toBe(2000);
  type("Notes", "  Hotel B  ");
  expect(update).not.toHaveBeenCalled();
  update.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("conflict")));
  await press("Save checklist");
  const checklist = { steps: [{ title: "Check dates", done: false }], notes: "Hotel B" };
  expect(update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: first, checklist },
  });
  expect(input("Notes").value).toBe("  Hotel B  ");
  act(() => registry.set(trip, { updatedAt: second, checklist }));
  expect(button("Save checklist").disabled).toBe(true);
  await press("Discard edits");
  await press("Check dates");
  const finished = { ...checklist, steps: [{ title: "Check dates", done: true }] };
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: second, checklist: finished },
  });
  const third = new Date(30).toISOString();
  act(() => registry.set(trip, { updatedAt: third, checklist: finished }));
  await press("Check dates");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: third, checklist },
  });
  await press("Edit checklist");
  await press("Use template");
  await press("Rollout");
  expect(input("Step 1").value).toBe("Check dates");
  expect(input("Step 2").value).toBe("Define scope and a rollback plan");
  expect(input("Notes").value).toBe("Hotel B");
  await press("Discard edits");
  await press("Edit checklist");
  await press("Use as template");
  await press("Save checklist");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: third, checklist: { ...finished, reusable: true } },
  });
  act(() => registry.set(trip, { updatedAt: third, checklist: { ...finished, reusable: true } }));
  await press("Edit checklist");
  await press("Use as template");
  await press("Save checklist");
  expect(update).toHaveBeenLastCalledWith({
    environmentId: "home",
    input: { id: "trip", expectedUpdatedAt: third, checklist: finished },
  });
  act(() => registry.set(inboxEnabled, false));
  expect(detail()).toContain("Hotel B");
  expect(detail()).not.toContain("Edit checklist");
  expect(button("Check dates").disabled).toBe(true);
  act(() => {
    registry.set(inboxEnabled, true);
    registry.set(trip, { updatedAt: third, checklist, status: "done", closedAt: third });
  });
  await press("Check reservation");
  expect(detail()).toContain("Reopen");
  expect(detail()).not.toContain("Edit checklist");
  expect(button("Check dates").disabled).toBe(true);
});

it("opens the owning work thread even with a partial shell and never resubmits work on failure", async () => {
  using screen = mountInbox();
  const { registry, press, container } = screen;
  const updatedAt = new Date(10).toISOString();
  act(() => {
    registry.set(withWork, true);
    registry.set(trip, { updatedAt, workThreadId: "same" });
  });
  await press("Check reservation");
  await press("Open work thread");
  expect(openThread).toHaveBeenCalledExactlyOnceWith({ environmentId: "home", threadId: "same" });
  act(() => registry.set(agentStatus, "approval"));
  await press("Earlier");
  expect(container.textContent).toContain("Needs approval");
  act(() => registry.set(agentStatus, "failed"));
  expect(container.textContent).toContain("Agent failed");
  act(() => registry.set(agentStatus, "completed"));
  expect(container.textContent).toContain("Ready for review");
  act(() => registry.set(inboxEnabled, true));
  await press("Check reservation");
  const detail = () => container.querySelector("section")?.textContent;
  expect(detail()).toContain("home findings");
  expect(detail()).toContain("Proceed with app__test?");
  expect(detail()).not.toContain("**");
  expect(detail()).not.toContain("work findings");
  expect(detail()).not.toContain("Full analysis");
  await press("Full findings");
  expect(detail()).toContain("Full analysis");
  await press("ABC-42");
  expect(openURL).toHaveBeenLastCalledWith("https://home.example.org/ABC-42");
  await press("Done in T3");
  expect(update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: { id: "trip", status: "done" },
  });
  update.mockClear();
  act(() => {
    registry.set(trip, { updatedAt, workRevision: "pending" });
    registry.set(recoveredWork, true);
  });
  await press("Check reservation");
  await press("Open work thread");
  expect(openThread).toHaveBeenLastCalledWith({ environmentId: "home", threadId: "recovered" });
  expect(startWork).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it("only starts an explicit scan and keeps snoozing and dismissal cancellable", async () => {
  using screen = mountInbox();
  const { registry, container, press, button } = screen;
  act(() => registry.set(inboxEnabled, true));
  await press("Refresh");
  expect(scan).not.toHaveBeenCalled();
  await press("Run scan now");
  expect(scan).toHaveBeenCalledExactlyOnceWith({ environmentId: "home", input: { id: "scan" } });
  act(() => registry.set(sourceTasksStale, true));
  expect(button("Run scan now").disabled).toBe(true);
  await press("Review Gitea");
  expect(container.querySelector("section h2")?.textContent).toBe("Review Gitea");
  expect(container.querySelector("section")?.textContent).not.toContain("Dismiss");
  await press("More");
  await press("Dismiss");
  expect(removeItem).not.toHaveBeenCalled();
  const confirmation = confirmWork.mock.calls.at(-1)![0];
  expect(confirmation.destructive).toBe(true);
  await press("Snooze");
  await press("Cancel");
  expect(update).not.toHaveBeenCalled();
  await press("Snooze");
  await press("Tomorrow");
  expect(update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "home",
    input: {
      id: "Gitea",
      expectedUpdatedAt: new Date(1).toISOString(),
      snoozedUntil: expect.any(String),
    },
  });
});

it("aligns the mobile badge and collapsible sections with desktop inboxAttention", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  const home = EnvironmentId.make("home");
  const work = EnvironmentId.make("work");
  const updatedAt = new Date(10).toISOString();
  const bagRevision = openItemReviewRevision({
    id: "bag" as never,
    title: "Pack carry-on",
    direction: "needs_me",
    status: "open",
    dueAt: null,
    snoozedUntil: null,
    threadId: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    closedAt: null,
    source: null,
  });
  function Badge() {
    return <output>{use(OpenItemsBadgeContext)}</output>;
  }
  const badge = () => container.querySelector("output")?.textContent;
  try {
    act(() => {
      registry.set(withWork, true);
      registry.set(agentStatus, "completed");
      registry.set(trip, {
        updatedAt,
        inProgressAt: updatedAt,
        workThreadId: "same",
      });
      registry.set(
        syncedInboxes,
        new Map([
          [
            home,
            {
              data: {
                reviewed: [{ id: "bag" as never, revision: bagRevision }],
                priorities: [],
                rules: [],
                views: [],
              },
              priorities: new Map(),
              reviewed: new Map([["bag" as never, bagRevision]]),
              failed: false,
              writable: false,
            },
          ],
          [
            work,
            {
              data: { reviewed: [], priorities: [], rules: [], views: [] },
              priorities: new Map(),
              reviewed: new Map(),
              failed: false,
              writable: false,
            },
          ],
        ]),
      );
      root.render(
        <RegistryContext value={registry}>
          <OpenItemsBadgeProvider>
            <Badge />
            <OpenItemsRouteScreen />
          </OpenItemsBadgeProvider>
        </RegistryContext>,
      );
    });
    // Ready-for-review work item ("trip") + 2 unreviewed items ("ticket", "work") = 3;
    // reviewed undated "bag" moves into collapsed Earlier and does not count in the badge.
    expect(badge()).toBe("3");
    expect(container.textContent).toContain("Decisions & reviews");
    expect(container.textContent).toContain("Check reservation AB1234");
    expect(container.textContent).toContain("Still unread");
    expect(container.textContent).toContain("Earlier");
    expect(container.textContent).not.toContain("Pack carry-on");
    expect(container.textContent).not.toContain("In progress");
    const earlierButton = Array.from(container.querySelectorAll("button")).find((element) =>
      element.textContent?.startsWith("Earlier"),
    );
    expect(earlierButton).toBeDefined();
    act(() => earlierButton?.click());
    expect(container.textContent).toContain("Pack carry-on");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
