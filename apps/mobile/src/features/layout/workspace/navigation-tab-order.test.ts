import { describe, expect, it } from "vite-plus/test";
import {
  effectiveHiddenNavigationTabs,
  enabledNavigationTabs,
  resolveSelectedNavigationTab,
  visibleNavigationTabs,
} from "./navigation-tab-order";
import { workspaceTabForNativeSlot } from "./workspace-tabs-state";

describe("navigation tab order", () => {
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
