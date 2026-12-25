import { describe, expect, it } from "vite-plus/test";
import {
  androidNavigationLayout,
  effectiveHiddenNavigationTabs,
  enabledNavigationTabs,
  navigationCustomizationAvailable,
  resolveSelectedNavigationTab,
  toggleNavigationTabVisibility,
  visibleNavigationTabs,
} from "./navigation-tab-order";
import { floatingTabsMetrics } from "./floating-workspace-tabs";
import {
  resolveWorkspaceTabOrder,
  workspaceTabForNativeSlot,
  workspaceUsesColumns,
} from "./workspace-tabs-state";

describe("navigation tab order", () => {
  it("keeps Library opt-in on Android and makes Open items independently hideable", () => {
    const order = resolveWorkspaceTabOrder([], true);
    const defaults = effectiveHiddenNavigationTabs([], "threads", undefined, true);
    expect(navigationCustomizationAvailable()).toBe(false);
    expect(enabledNavigationTabs(order, defaults)).toEqual([
      "threads",
      "pullRequests",
      "usage",
      "openItems",
    ]);
    const optedIn = effectiveHiddenNavigationTabs([], "library", undefined, true, true);
    expect(enabledNavigationTabs(order, optedIn)).toEqual([
      "threads",
      "pullRequests",
      "usage",
      "library",
      "openItems",
    ]);
    expect(enabledNavigationTabs(resolveWorkspaceTabOrder([]), optedIn)).not.toContain("library");
    expect(workspaceUsesColumns("library")).toBe(false);
    const hidden = toggleNavigationTabVisibility([], "openItems");
    const onlyLibrary = effectiveHiddenNavigationTabs(hidden, "openItems", "issues", true, true);
    expect(enabledNavigationTabs(order, onlyLibrary)).toEqual([
      "threads",
      "issues",
      "usage",
      "library",
    ]);
    expect(resolveSelectedNavigationTab(order, onlyLibrary, "openItems")).toBe("threads");
    expect(toggleNavigationTabVisibility(hidden, "openItems")).toEqual([]);
    expect(resolveSelectedNavigationTab(order, defaults, "library")).toBe("threads");
  });

  it("moves just the shared shortcut to Settings if six tabs and compose cannot fit", () => {
    const order = resolveWorkspaceTabOrder([], true);
    const hidden = effectiveHiddenNavigationTabs([], "threads", "issues", true, true);
    const enabled = enabledNavigationTabs(order, hidden);
    const narrow = androidNavigationLayout(enabled, 320, true);
    expect(narrow.visible).toEqual(["threads", "usage", "library", "openItems"]);
    expect(narrow.overflow).toEqual(["issues"]);
    const count = narrow.visible.length + 1;
    const metrics = floatingTabsMetrics(count, 1, 56, { paneWidth: 320, fillWidth: true });
    expect(metrics.pill / count).toBeGreaterThanOrEqual(48);
    expect(androidNavigationLayout(enabled, 336, true).visible).toEqual(enabled);
    expect(androidNavigationLayout(enabled, 320, false).visible).toEqual(enabled);
    expect(
      androidNavigationLayout(
        enabled.filter((tab) => tab !== "openItems"),
        320,
        true,
      ).overflow,
    ).toEqual([]);
  });

  it("keeps Open items beside Settings and falls back to a visible tab when disabled", () => {
    const defaults = enabledNavigationTabs(
      undefined,
      effectiveHiddenNavigationTabs(undefined, "threads", undefined, true),
    );
    expect(defaults).toEqual(["threads", "pullRequests", "usage", "openItems"]);
    expect(workspaceTabForNativeSlot(defaults, "fourth")).toBe("openItems");
    expect(workspaceTabForNativeSlot(defaults, "settings")).toBe("settings");

    const enabled = effectiveHiddenNavigationTabs([], "openItems", "issues", true);
    expect(visibleNavigationTabs(undefined, enabled)).toEqual([
      "threads",
      "issues",
      "usage",
      "openItems",
    ]);
    expect(resolveSelectedNavigationTab(undefined, enabled, "openItems")).toBe("openItems");

    const disabled = effectiveHiddenNavigationTabs([], "openItems", "issues", false);
    expect(visibleNavigationTabs(undefined, disabled)).toEqual(["threads", "issues", "usage"]);
    expect(resolveSelectedNavigationTab(undefined, disabled, "openItems")).toBe("threads");
  });

  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    const hidden = effectiveHiddenNavigationTabs(
      ["usage", "pullRequests"],
      "threads",
      "pullRequests",
    );
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["threads", "issues"]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues"], "issues", "issues");
    expect(visibleNavigationTabs(undefined, activeHidden)).toEqual([
      "threads",
      "pullRequests",
      "usage",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues"),
      ),
    ).toEqual(["threads", "usage"]);
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "threads", "issues")),
    ).toEqual(["threads", "issues", "usage"]);
  });
});
