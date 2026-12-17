import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, use, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  OpenItemsBadgeContext,
  OpenItemsBadgeProvider,
} from "../layout/workspace/OpenItemsBadgeProvider";
import { OpenItemsRouteScreen } from "./OpenItemsRouteScreen";

const counts = Atom.make({ items: 2, agents: 0 });
const availability = Atom.make<"online" | "loading" | "offline">("online");

const { Children, Control } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  Control: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("react-native", () => ({ View: Children }));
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
vi.mock("../../state/query", () => ({}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const denied = Atom.make(false);
  const command = { permissionAtom: () => denied };
  return {
    serverEnvironment: {
      updateOpenItem: command,
      deleteOpenItem: command,
      runScheduledTaskNow: command,
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../settings/settings-navigation", () => ({}));
vi.mock("../threads/useMessageTimeFormatter", () => ({ useMessageTimeFormatter: () => String }));
vi.mock("../threads/useOpenLinkedThread", () => ({ useOpenLinkedThread: () => vi.fn() }));
vi.mock("./useOpenItemsClock", () => ({ useOpenItemsClock: () => new Date(0) }));
vi.mock("./open-items-state", async () => {
  const { Atom } = await import("effect/reactivity");
  const items = ["Tasks", "Gitea"].map((label, index) => ({
    id: label,
    title: `Review ${label}`,
    threadId: null,
    dueAt: null,
    snoozedUntil: null,
    status: "open",
    direction: "needs_me",
    createdAt: new Date(0).toISOString(),
    source: {
      kind: "custom",
      sourceId: String(index),
      label,
      recordId: "42",
      excerpt: "Today",
      ...(index ? { url: "https://git.example.org/issue/42" } : {}),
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
    openItemsSourceTasksAtom: Atom.make([]),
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

it("filters two tools with the same record ID and offers only available links", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <OpenItemsRouteScreen />
        </RegistryContext.Provider>,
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
    expect(container.querySelector("section")?.textContent).toContain("Open in Gitea");
    expect(container.querySelector("section")?.textContent).not.toContain("Done");
    press("Close");
    press("Tasks");
    expect(container.textContent).toContain("Review Tasks");
    expect(container.textContent).not.toContain("Review Gitea");
    press("Review Tasks");
    expect(container.querySelector("section")?.textContent).toContain("Today");
    expect(container.textContent).not.toContain("Open in Tasks");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
