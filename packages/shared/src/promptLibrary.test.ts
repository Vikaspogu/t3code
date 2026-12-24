import { describe, expect, it } from "vite-plus/test";

import {
  expandPromptTemplate,
  filterPromptLibraryEntries,
  normalizePromptLibrarySlug,
} from "./promptLibrary.ts";

describe("promptLibrary helpers", () => {
  it("expands supported variables in a single pass and keeps missing placeholders visible", () => {
    const expanded = expandPromptTemplate(
      "Review {{branch}} in {{ project }} (PR: {{pr_url}}, dir: {{cwd}})",
      {
        branch: "feat/prompts",
        project: "t3code",
        prUrl: null,
        cwd: "/repo/t3code",
      },
    );
    expect(expanded).toBe("Review feat/prompts in t3code (PR: {{pr_url}}, dir: /repo/t3code)");
  });

  it("does not re-expand variable tokens inside substituted values", () => {
    const expanded = expandPromptTemplate("Branch: {{branch}} Project: {{project}}", {
      branch: "{{project}}",
      project: "orbit",
    });
    expect(expanded).toBe("Branch: {{project}} Project: orbit");
  });

  it("leaves unknown template tokens untouched", () => {
    const expanded = expandPromptTemplate("Keep {{unknown}} and $(whoami)", {
      branch: "main",
    });
    expect(expanded).toBe("Keep {{unknown}} and $(whoami)");
  });

  it("normalizes user-typed slugs cleanly", () => {
    expect(normalizePromptLibrarySlug("  Review PR #1!  ")).toBe("review-pr-1");
    expect(normalizePromptLibrarySlug("code_review")).toBe("code_review");
  });

  it("ranks exact and prefix slug matches ahead of body matches", () => {
    const entries = [
      {
        id: "user:notes",
        slug: "notes",
        title: "Meeting notes",
        body: "Run a quick review of the diff.",
        source: "user" as const,
      },
      {
        id: "project:review-pr",
        slug: "review-pr",
        title: "Review PR",
        body: "Check {{pr_url}} on {{branch}}",
        source: "project" as const,
      },
      {
        id: "user:review",
        slug: "review",
        title: "Quick review",
        body: "Summarize staged changes",
        source: "user" as const,
      },
    ];
    expect(filterPromptLibraryEntries(entries, "review").map((item) => item.id)).toEqual([
      "user:review",
      "project:review-pr",
      "user:notes",
    ]);
  });
});
