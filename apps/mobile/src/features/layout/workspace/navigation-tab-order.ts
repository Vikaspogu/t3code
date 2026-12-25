import { msg, type Msg } from "gt-react-native";
import { MIN_TAB_SIZE } from "./floating-workspace-tabs";

const LIST_AND_USAGE_TABS = ["threads", "pullRequests", "issues", "usage"] as const;
export const NAVIGATION_TAB_ORDER = [...LIST_AND_USAGE_TABS, "openItems"] as const;
export const ANDROID_NAVIGATION_TAB_ORDER = [
  ...LIST_AND_USAGE_TABS,
  "library",
  "openItems",
] as const;
/** Built, but left out of the tab bar while workflows are a soft launch on web. */
type UnlistedTab = "workflows";
export type NavigationTab = (typeof ANDROID_NAVIGATION_TAB_ORDER)[number] | UnlistedTab;

const SHARED_SLOT_TABS = ["pullRequests", "issues"] as const;
export type SharedSlotTab = (typeof SHARED_SLOT_TABS)[number];

export function isSharedSlotTab(value: unknown): value is SharedSlotTab {
  return SHARED_SLOT_TABS.some((tab) => tab === value);
}

/**
 * Pull requests and issues share one slot in the tab bar. The open one holds it, or else the one
 * opened last; this returns the other, which the bar leaves out.
 */
export function sharedSlotAbsentee(
  selected: NavigationTab,
  last: unknown,
  hidden: readonly unknown[] = [],
): SharedSlotTab {
  let holder = isSharedSlotTab(selected) ? selected : last === "issues" ? last : "pullRequests";
  if (hidden.includes(holder)) holder = holder === "issues" ? "pullRequests" : "issues";
  return holder === "issues" ? "pullRequests" : "issues";
}

export function effectiveHiddenNavigationTabs(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  last: unknown,
  openItemsEnabled = false,
  libraryTabEnabled = false,
) {
  const hidden = resolveHiddenNavigationTabs(saved);
  const excluded = [...hidden, sharedSlotAbsentee(selected, last, hidden)];
  if (!openItemsEnabled) excluded.push("openItems");
  if (!libraryTabEnabled) excluded.push("library");
  return excluded;
}

export function navigationCustomizationAvailable(
  registeredSections: number = NAVIGATION_TAB_ORDER.length - 1,
) {
  return registeredSections > 4;
}

export const NAVIGATION_TAB_LABELS: Readonly<Record<NavigationTab, string | Msg>> = {
  threads: msg({ context: "navigation tab, list of chat threads" })`Threads`,
  pullRequests: msg({ context: "navigation tab, pull requests" })`Pulls`,
  issues: msg({ context: "navigation tab, issues from an issue tracker" })`Issues`,
  workflows: msg({ context: "navigation tab, durable workflow runs" })`Workflows`,
  usage: msg({ context: "navigation tab, provider usage limits" })`Usage`,
  library: msg`Library`,
  openItems: msg`Open items`,
};

function isNavigationTab(value: unknown): value is NavigationTab {
  return ANDROID_NAVIGATION_TAB_ORDER.some((tab) => tab === value);
}

/** Complete older preferences without losing their order or retaining removed sections. */
export function resolveNavigationTabOrder(saved?: readonly unknown[]): readonly NavigationTab[] {
  if (!saved?.length) return NAVIGATION_TAB_ORDER;
  return [...new Set([...saved.filter(isNavigationTab), ...NAVIGATION_TAB_ORDER])];
}

export function moveNavigationTab(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
  position: number,
): readonly NavigationTab[] {
  const order = [...resolveNavigationTabOrder(saved)];
  const from = order.indexOf(tab);
  const to = Math.max(0, Math.min(order.length - 1, position));
  order.splice(from, 1);
  order.splice(to, 0, tab);
  return order;
}

export function resolveHiddenNavigationTabs(saved?: readonly unknown[]): readonly NavigationTab[] {
  return [...new Set(saved?.filter(isNavigationTab) ?? [])];
}

export function toggleNavigationTabVisibility(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
) {
  const hidden = resolveHiddenNavigationTabs(saved);
  return hidden.includes(tab) ? hidden.filter((candidate) => candidate !== tab) : [...hidden, tab];
}

export function enabledNavigationTabs(saved?: readonly unknown[], hidden?: readonly unknown[]) {
  const excluded = resolveHiddenNavigationTabs(hidden);
  return resolveNavigationTabOrder(saved).filter((tab) => !excluded.includes(tab));
}

export function visibleNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  capacity = 4,
) {
  return enabledNavigationTabs(saved, hidden).slice(0, capacity);
}

export function androidNavigationLayout(
  enabled: readonly NavigationTab[],
  availableWidth: number,
  floating: boolean,
): { visible: readonly NavigationTab[]; overflow: readonly NavigationTab[] } {
  // Reserve Settings and, in the floating layout, the separate compose button.
  const capacity = Math.max(1, Math.floor(availableWidth / MIN_TAB_SIZE) - (floating ? 2 : 1));
  if (enabled.length <= capacity) return { visible: enabled, overflow: [] };
  const ordered = [
    ...enabled.filter((tab) => !isSharedSlotTab(tab)),
    ...enabled.filter(isSharedSlotTab),
  ];
  return { visible: ordered.slice(0, capacity), overflow: ordered.slice(capacity) };
}

export function selectedNavigationTab(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  settingsOpen: boolean,
  hidden?: readonly unknown[],
  capacity = 4,
): NavigationTab | "settings" {
  return settingsOpen || !visibleNavigationTabs(saved, hidden, capacity).includes(selected)
    ? "settings"
    : selected;
}

export function resolveSelectedNavigationTab(
  saved: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  selected: NavigationTab,
) {
  const enabled = enabledNavigationTabs(saved, hidden);
  return enabled.includes(selected) ? selected : enabled[0];
}
