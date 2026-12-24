import type { AgentToolsList, McpServerName, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildContextInventorySummary,
  estimateTokensFromBytes,
  formatContextBytes,
} from "./contextInventory.ts";

describe("contextInventory", () => {
  it("estimates tokens conservatively at ~4 bytes/token and formats bytes", () => {
    expect(estimateTokensFromBytes(0)).toBe(0);
    expect(estimateTokensFromBytes(1)).toBe(1);
    expect(estimateTokensFromBytes(400)).toBe(100);
    expect(formatContextBytes(0)).toBe("0 B");
    expect(formatContextBytes(512)).toBe("512 B");
    expect(formatContextBytes(2048)).toBe("2.0 KB");
  });

  it("summarizes enabled MCP schema bytes and skill metadata bytes while flagging uncached/unmeasured items", () => {
    const list: AgentToolsList = {
      mcpServers: [
        {
          name: "github" as McpServerName,
          summary: "npx github-mcp",
          definedBy: "settings",
          settingsEnabled: true,
          enabled: true,
          cachedToolCount: 12,
          cachedSchemaBytes: 4000,
        },
        {
          name: "figma" as McpServerName,
          summary: "https://mcp.figma.com",
          definedBy: "project",
          settingsEnabled: true,
          enabled: true,
        },
        {
          name: "disabled-srv" as McpServerName,
          summary: "npx disabled-mcp",
          definedBy: "settings",
          settingsEnabled: false,
          enabled: false,
          cachedToolCount: 50,
          cachedSchemaBytes: 20000,
        },
      ],
      skills: [
        {
          name: "review",
          description: "Review diffs",
          providers: ["claude:default" as ProviderInstanceId],
          settingsEnabled: true,
          enabled: true,
          metadataBytes: 400,
        },
        {
          name: "legacy-skill",
          description: "From older server without metadataBytes",
          providers: ["claude:default" as ProviderInstanceId],
          settingsEnabled: true,
          enabled: true,
        },
        {
          name: "off-skill",
          description: "Disabled skill",
          providers: ["claude:default" as ProviderInstanceId],
          settingsEnabled: false,
          enabled: false,
          metadataBytes: 800,
        },
      ],
    };

    const summary = buildContextInventorySummary(list);
    expect(summary.enabledMcpCount).toBe(2);
    expect(summary.totalMcpCount).toBe(3);
    expect(summary.cachedMcpCount).toBe(1);
    expect(summary.cachedMcpToolCount).toBe(12);
    expect(summary.enabledMcpSchemaBytes).toBe(4000);
    expect(summary.hasUncachedEnabledMcp).toBe(true);
    expect(summary.hasUnmeasuredEnabledSkills).toBe(true);
    expect(summary.enabledSkillCount).toBe(2);
    expect(summary.totalSkillCount).toBe(3);
    expect(summary.enabledSkillMetadataBytes).toBe(400);
    expect(summary.totalEstimatedBytes).toBe(4400);
    expect(summary.estimatedTokens).toBe(1100);

    // Enabled items sort before disabled items, measured largest bytes first
    expect(summary.mcpServers.map((entry) => entry.server.name)).toEqual([
      "github",
      "figma",
      "disabled-srv",
    ]);
    expect(summary.skills.map((entry) => entry.skill.name)).toEqual([
      "review",
      "legacy-skill",
      "off-skill",
    ]);
    expect(summary.skills[1]?.metadataBytes).toBeNull();
    expect(summary.skills[1]?.estimatedTokens).toBeNull();
  });
});
