import { RegistryContext } from "@effect/atom-react";
import type { OpenItemWorkState } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, use, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import {
  OpenItemsBadgeContext,
  OpenItemsBadgeProvider,
} from "../layout/workspace/OpenItemsBadgeProvider";
import { OpenItemsRouteScreen } from "./OpenItemsRouteScreen";

const counts = Atom.make({ items: 2, agents: 0 });
const availability = Atom.make<"online" | "loading" | "offline">("online");
const sourceActionsEnabled = Atom.make(false).pipe(Atom.keepAlive);
const workState = Atom.make((get) =>
  AsyncResult.success<OpenItemWorkState>({
    status: "available",
    ...(get(sourceActionsEnabled) ? { sourceActions: true } : {}),
  }),
);

const { Children, Control, openURL, startWork } = vi.hoisted(() => ({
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
vi.mock("react-native", () => ({ View: Children, Linking: { openURL } }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ isFocused: () => true }) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/RelativeTime", () => ({ RelativeTime: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Button", () => ({ Button: Control }));
vi.mock("../../components/ui/Chip", () => ({ Chip: Control }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => title,
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: Control }));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: Control }));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Children }));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ children, onClose }: { children: ReactNode; onClose: () => void }) => (
    <section>
      {children}
      <button onClick={onClose}>Close</button>
    </section>
  ),
}));
vi.mock("../../components/ui/SheetScrollView", () => ({ SheetScrollView: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("./OpenItemSourceMark", () => ({ OpenItemSourceMark: () => null }));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({ children, menus }: { children: ReactNode; menus?: AppBarMenu[] }) => (
    <>
      <header>
        {menus?.[0]?.items.map((entry) =>
          "onPress" in entry ? (
            <Control key={entry.id} label={entry.title} onPress={entry.onPress} />
          ) : null,
        )}
      </header>
      {children}
    </>
  ),
}));
vi.mock("../../i18n/formattingLocale", () => ({ useFormattingLocale: () => "en-US" }));
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentThreadShells: {
      threadShellsAtom: Atom.make([]),
      visibleThreadShellsAtom: Atom.make((get) =>
        Array.from({ length: get(counts).agents }, (_, id) => ({
          id: String(id),
          title: "Review approval",
          environmentId: "home",
          hasPendingApprovals: true,
          archivedAt: null,
          deletedAt: null,
          updatedAt: new Date(0).toISOString(),
        })),
      ),
    },
  };
});
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  const config = Atom.make({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { reviewer: { driver: "hermes", enabled: true } },
    },
    providers: [
      {
        instanceId: "reviewer",
        driver: "hermes",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        status: "ready",
        models: [{ slug: "review-model", name: "Review", isDefault: true }],
      },
    ],
  });
  const denied = Atom.make(false);
  const allowed = Atom.make(true);
  const command = { permissionAtom: () => denied };
  return {
    serverEnvironment: {
      configValueAtom: () => config,
      openItemWork: () => workState,
      startOpenItemWork: { permissionAtom: () => allowed, run: startWork },
      updateOpenItem: command,
      deleteOpenItem: command,
      runScheduledTaskNow: command,
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { run?: () => void }) => command.run ?? vi.fn(),
}));
vi.mock("../settings/settings-navigation", () => ({}));
vi.mock("../threads/useMessageTimeFormatter", () => ({ useMessageTimeFormatter: () => String }));
vi.mock("../threads/useOpenLinkedThread", () => ({ useOpenLinkedThread: () => vi.fn() }));
vi.mock("./useOpenItemsClock", () => ({ useOpenItemsClock: () => new Date(0) }));
vi.mock("./open-items-state", async () => {
  const { Atom } = await import("effect/reactivity");
  const items = [
    { label: "Tasks", sourceId: "0", recordId: "42" },
    { label: "Gitea", sourceId: "1", recordId: "42", url: "https://git.example.org/issue/42" },
    ...["A", "B"].map((key, index) => ({
      label: `PDF ${key}`,
      sourceId: "files",
      recordId: `pdf-${String(index).repeat(32)}`,
      pdfReceipt: {
        received: "2026-12-15T17:04:00-05:00",
        part: "2.1",
        signature: "A".repeat(86),
        verifiedBy: key + "A".repeat(42),
      },
    })),
  ].map((source) => ({
    id: source.label,
    title: `Review ${source.label}`,
    threadId: null,
    dueAt: source.label === "Gitea" ? new Date(2026, 4, 12, 12).toISOString() : null,
    snoozedUntil: null,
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
    openItemsAtom: Atom.make((get) => ({
      items: items.slice(0, get(counts).items),
      transitions: [],
      environmentIdByItem: new Map(items.map((item) => [item, "home"])),
      isPending: false,
      failure: null,
    })),
    openItemsScopeAtom: Atom.make((get) => ({
      status: get(availability) === "loading" ? "loading" : "ready",
    })),
    openItemsEnvironmentIdsAtom: Atom.make((get) =>
      get(availability) === "online" ? ["home"] : [],
    ),
    openItemsSourceTasksAtom: Atom.make(
      ["work", "home"].map((environmentId) => ({
        environmentId,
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
              id: "files",
              label: "Files",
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
              id: "1",
              label: "Gitea",
              tool: "gitea",
              origin: "https://git.example.org",
              actions: [
                { id: "review", kind: "link", label: "Review at " + environmentId },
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
    press("Prepare reply");
    expect(startWork).not.toHaveBeenCalled();
    press("Review at home");
    expect(openURL).toHaveBeenCalledExactlyOnceWith("https://git.example.org/issue/42");
    act(() => registry.set(sourceActionsEnabled, true));
    press("Review Gitea");
    await act(async () => press("Prepare reply"));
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
    await act(async () => press("File attachment"));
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
