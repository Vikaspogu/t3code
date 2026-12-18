import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Modal: ({ children }: { children: ReactNode }) => <article>{children}</article>,
  View: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  Keyboard: { dismiss: () => {} },
  BackHandler: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 24 }) }));
vi.mock("react-native-screens", () => ({
  FormSheet: ({ isOpen, children }: { isOpen: boolean; children: ReactNode }) =>
    isOpen ? <section>{children}</section> : null,
}));
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({}) }));
vi.mock("./AppBar", () => import("./AppBar.android"));
const useIsFocusedMock = vi.fn<() => boolean>(() => {
  throw new Error("Couldn't find a navigation object.");
});
// React Navigation throws this outside a navigator, as for the Arrange threads sheet.
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => useIsFocusedMock(),
}));
vi.mock("./AndroidScreenHeader.android", () => ({
  AndroidScreenHeader: (props: { readonly title: string; readonly leading?: ReactNode }) => (
    <>
      {props.leading}
      <h1>{props.title}</h1>
    </>
  ),
  AndroidHeaderIconButton: (props: {
    readonly accessibilityLabel: string;
    readonly onPress: () => void;
  }) => <button aria-label={props.accessibilityLabel} onClick={props.onPress} />,
}));
vi.mock("./WorkspaceAppBar.android", () => ({
  useHasWorkspaceAppBar: vi.fn(() => false),
  WorkspaceAppBar: ({
    actions,
  }: {
    actions?: { accessibilityLabel: string; onPress: () => void }[];
  }) =>
    actions?.map((action) => (
      <button key={action.accessibilityLabel} onClick={action.onPress}>
        {action.accessibilityLabel}
      </button>
    )),
}));
vi.mock("./AndroidAnchoredMenu.android", () => ({
  AndroidAnchoredMenu: (props: {
    readonly children?: ReactNode | ((open: () => void) => ReactNode);
  }) => (typeof props.children === "function" ? props.children(() => {}) : props.children),
}));
vi.mock("./ScreenHeaderButton.android", () => ({
  ScreenHeaderButton: (props: {
    readonly accessibilityLabel: string;
    readonly disabled?: boolean;
  }) => <button aria-label={props.accessibilityLabel} disabled={props.disabled} />,
}));
vi.mock("./SearchField", () => ({ SearchField: () => null }));
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("./Button", () => ({ Button: () => null }));
vi.mock("../../features/layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));
vi.mock("./useToolbarLayout", () => ({
  useToolbarLayout: () => ({ height: 48, paddingTop: 0, paddingBottom: 0 }),
}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../features/layout/useSidebarToggle", () => ({ useSidebarToggle: () => null }));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { AppBar } from "./AppBar.android";
import { BottomSheetContext } from "./BottomSheetContext";
import { Sheet } from "./Sheet.android";
import { useHasWorkspaceAppBar } from "./WorkspaceAppBar.android";

const roots: Root[] = [];

function render(node: ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  vi.mocked(useHasWorkspaceAppBar).mockReset();
  document.body.innerHTML = "";
});

it("renders a sheet bar without search outside a navigation container", () => {
  const container = render(<AppBar sheet title="Arrange threads" />);

  expect(container.textContent).toBe("Arrange threads");
});

it("closes the workspace detail sheet from its own header", () => {
  vi.mocked(useHasWorkspaceAppBar).mockReturnValue(true);
  const container = render(
    <Sheet title="Mail" onClose={() => {}}>
      Read message
    </Sheet>,
  );

  expect(container.querySelector("section h1")?.textContent).toBe("Mail");
  act(() => container.querySelector<HTMLButtonElement>('section [aria-label="Close"]')?.click());
  expect(container.querySelector("section")).toBeNull();
});

it("keeps the expanded item and its close button together outside the draggable sheet", () => {
  vi.mocked(useHasWorkspaceAppBar).mockReturnValue(true);
  const onClose = vi.fn();
  const container = render(
    <Sheet expandedOnly title="Mail" onClose={onClose}>
      Read message
    </Sheet>,
  );
  expect(container.querySelector("article")?.textContent).toContain("Read message");
  expect(container.querySelector("section")).toBeNull();
  act(() => container.querySelector<HTMLButtonElement>('article [aria-label="Close"]')?.click());
  expect(onClose).toHaveBeenCalledOnce();
});

it.each([
  { sheet: true, inBottomSheet: false },
  { sheet: false, inBottomSheet: true },
])(
  "keeps the title local with sheet=$sheet and inBottomSheet=$inBottomSheet",
  ({ sheet, inBottomSheet }) => {
    vi.mocked(useHasWorkspaceAppBar).mockReturnValue(true);
    const container = render(
      <BottomSheetContext value={inBottomSheet}>
        <AppBar sheet={sheet} title="Mail" />
      </BottomSheetContext>,
    );

    expect(container.querySelector("h1")?.textContent).toBe("Mail");
  },
);

it("keeps the refresh button while searching in a bottom sheet", () => {
  useIsFocusedMock.mockReturnValueOnce(true);
  const container = render(
    <BottomSheetContext value>
      <AppBar
        sheet
        title="Branches"
        search={{ mode: "inline", placeholder: "Search", value: "", onChangeText: () => {} }}
        refresh={{ accessibilityLabel: "Refresh branches", disabled: true, onPress: () => {} }}
      />
    </BottomSheetContext>,
  );

  const refresh = container.querySelector<HTMLButtonElement>('[aria-label="Refresh branches"]');
  expect(refresh?.disabled).toBe(true);
});

it("passes workspace actions through to the shared Android bar", () => {
  vi.mocked(useHasWorkspaceAppBar).mockReturnValue(true);
  const onPress = vi.fn();
  const container = render(
    <AppBar
      title="Open items"
      actions={[{ accessibilityLabel: "Add item", icon: "plus", onPress }]}
    />,
  );
  act(() => container.querySelector("button")?.click());
  expect(onPress).toHaveBeenCalledOnce();
});
