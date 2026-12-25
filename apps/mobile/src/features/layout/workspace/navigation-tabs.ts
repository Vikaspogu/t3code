import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import { Platform, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  NAVIGATION_TAB_LABELS,
  androidNavigationLayout,
  effectiveHiddenNavigationTabs,
  enabledNavigationTabs,
  type NavigationTab,
} from "./navigation-tab-order";
import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { openItemsEnabledAtom } from "../../open-items/open-items-state";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import { useAndroidFloatingTabs } from "../../settings/appearance/AppearancePreferencesProvider";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import { resolveWorkspaceTabOrder } from "./workspace-tabs-state";

export const WORKSPACE_TAB_LABELS = {
  ...NAVIGATION_TAB_LABELS,
  ...(Platform.OS === "ios"
    ? {
        threads: msg({ context: "navigation tab, list of chat threads" })`Chats`,
        pullRequests: msg({ context: "navigation tab, pull requests" })`PRs`,
      }
    : {}),
};

export const NAVIGATION_TAB_ICONS = {
  threads: "text.bubble",
  pullRequests: PullRequestGlyph.pullRequest,
  issues: "git.issue",
  workflows: "point.3.connected.trianglepath.dotted",
  usage: "chart.bar.xaxis",
  library: "books.vertical",
  openItems: "checkmark.circle",
} as const satisfies Readonly<Record<NavigationTab, AppSymbolName>>;

export function useNavigationTabOrder() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences)
    ? preferences.value.navigationTabOrder
    : undefined;
  return resolveWorkspaceTabOrder(saved, Platform.OS === "android");
}

export function useHiddenNavigationTabs() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const openItemsEnabled = useAtomValue(openItemsEnabledAtom);
  const selected = useWorkspaceTabsSelector((state) => state.selectedTab) ?? "threads";
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  return effectiveHiddenNavigationTabs(
    saved?.hiddenNavigationTabs,
    selected,
    saved?.sharedSlotTab,
    openItemsEnabled,
    saved?.showLibraryTab,
  );
}

export function useEnabledNavigationTabs() {
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  return enabledNavigationTabs(order, hidden);
}

export function useSettingsNavigationTabs() {
  const enabled = useEnabledNavigationTabs();
  const { layout } = useAdaptiveWorkspaceLayout();
  const floating = useAndroidFloatingTabs();
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  if (Platform.OS !== "android")
    return { visible: enabled.slice(0, 4), overflow: enabled.slice(4) };
  const rail = layout.usesSplitView && !floating;
  const paneWidth = layout.usesSplitView ? (layout.listPaneWidth ?? width) : width;
  return androidNavigationLayout(enabled, rail ? Infinity : paneWidth - insets.left, floating);
}
