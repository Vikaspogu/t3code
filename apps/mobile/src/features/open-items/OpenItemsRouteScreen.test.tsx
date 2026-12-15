import { RegistryContext } from "@effect/atom-react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { OpenItemsRouteScreen } from "./OpenItemsRouteScreen";

const { Children, Control } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  Control: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("react-native", () => ({ View: Children, ScrollView: Children }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/RelativeTime", () => ({ RelativeTime: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Button", () => ({ Button: Control }));
vi.mock("../../components/ui/Chip", () => ({ Chip: Control }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: Children }));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: Control }));
vi.mock("../../components/ui/ListRowLayout", () => ({ ListRowLayout: Control }));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Children }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: Children }));
vi.mock("../../i18n/formattingLocale", () => ({ useFormattingLocale: () => "en-US" }));
vi.mock("../../state/entities", () => ({
  useThreadShells: () => [],
  useVisibleThreadShells: () => [],
}));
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
    openItemsAtom: Atom.make({
      items,
      transitions: [],
      environmentIdByItem: new Map(items.map((item) => [item, "home"])),
      isPending: false,
      failure: null,
    }),
    openItemsScopeAtom: Atom.make({ status: "ready" }),
    openItemsEnvironmentIdsAtom: Atom.make(["home"]),
    openItemsSourceTasksAtom: Atom.make([]),
  };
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
    expect(container.textContent).toContain("Open in Gitea");
    expect(container.textContent).not.toContain("Open in Tasks");
    const tasks = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Tasks",
    );
    expect(tasks).toBeDefined();
    act(() => tasks?.click());
    expect(container.textContent).toContain("Review Tasks");
    expect(container.textContent).not.toContain("Review Gitea");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
