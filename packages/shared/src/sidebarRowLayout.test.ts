import { describe, expect, it } from "vite-plus/test";

import {
  COMPACT_STORED_SIDEBAR_ROW_LAYOUT,
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  sidebarRowLayoutProblem,
} from "./sidebarRowLayout.ts";

describe("sidebarRowLayoutProblem", () => {
  it.each([
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, side: [] }, '"side" is not a line'],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, keep: ["bottom,middle"] }, "`keep` must be"],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, middle: ["title:bold"] }, 'not "bold"'],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, middle: ["title", "time"] }, '"time" appears more'],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, middle: [], hidden: ["title"] }, "title cannot"],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, hidden: [] }, "Missing: branch"],
    [{ ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, middle: Array(7).fill("spacer") }, "at most 6"],
  ])("refuses %j", (layout, problem) => {
    expect(sidebarRowLayoutProblem(layout)).toContain(problem);
  });

  it("accepts the default and compact presets", () => {
    expect(sidebarRowLayoutProblem(DEFAULT_STORED_SIDEBAR_ROW_LAYOUT)).toBeNull();
    expect(sidebarRowLayoutProblem(COMPACT_STORED_SIDEBAR_ROW_LAYOUT)).toBeNull();
  });
});
