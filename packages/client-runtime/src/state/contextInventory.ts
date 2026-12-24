import type { AgentToolsList, AgentToolsMcpServer, AgentToolsSkill } from "@t3tools/contracts";

export interface ContextInventoryMcpEntry {
  readonly server: AgentToolsMcpServer;
  readonly cachedToolCount: number | null;
  readonly cachedSchemaBytes: number | null;
  readonly estimatedTokens: number | null;
}

export interface ContextInventorySkillEntry {
  readonly skill: AgentToolsSkill;
  readonly metadataBytes: number | null;
  readonly estimatedTokens: number | null;
}

export interface ContextInventorySummary {
  readonly enabledMcpCount: number;
  readonly totalMcpCount: number;
  readonly cachedMcpCount: number;
  readonly cachedMcpToolCount: number;
  readonly enabledMcpSchemaBytes: number;
  readonly enabledSkillCount: number;
  readonly totalSkillCount: number;
  readonly enabledSkillMetadataBytes: number;
  readonly totalEstimatedBytes: number;
  readonly estimatedTokens: number;
  readonly hasUncachedEnabledMcp: boolean;
  readonly hasUnmeasuredEnabledSkills: boolean;
  readonly mcpServers: ReadonlyArray<ContextInventoryMcpEntry>;
  readonly skills: ReadonlyArray<ContextInventorySkillEntry>;
}

/**
 * Rough byte-to-token estimate (~4 UTF-8 bytes/token). Always labeled as an estimate
 * because real token counts depend on the model's tokenizer and provider prompt format.
 */
export function estimateTokensFromBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

export function formatContextBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function buildContextInventorySummary(list: AgentToolsList): ContextInventorySummary {
  let enabledMcpCount = 0;
  let cachedMcpCount = 0;
  let cachedMcpToolCount = 0;
  let enabledMcpSchemaBytes = 0;
  let hasUncachedEnabledMcp = false;

  const mcpServers: ContextInventoryMcpEntry[] = list.mcpServers.map((server) => {
    const cachedSchemaBytes =
      typeof server.cachedSchemaBytes === "number" && server.cachedSchemaBytes >= 0
        ? server.cachedSchemaBytes
        : null;
    const cachedToolCount =
      typeof server.cachedToolCount === "number" && server.cachedToolCount >= 0
        ? server.cachedToolCount
        : null;

    if (server.enabled) {
      enabledMcpCount += 1;
      if (cachedSchemaBytes !== null) {
        cachedMcpCount += 1;
        enabledMcpSchemaBytes += cachedSchemaBytes;
        cachedMcpToolCount += cachedToolCount ?? 0;
      } else {
        hasUncachedEnabledMcp = true;
      }
    }

    return {
      server,
      cachedToolCount,
      cachedSchemaBytes,
      estimatedTokens:
        cachedSchemaBytes === null ? null : estimateTokensFromBytes(cachedSchemaBytes),
    };
  });

  mcpServers.sort((left, right) => {
    if (left.server.enabled !== right.server.enabled) {
      return left.server.enabled ? -1 : 1;
    }
    const leftBytes = left.cachedSchemaBytes ?? -1;
    const rightBytes = right.cachedSchemaBytes ?? -1;
    if (rightBytes !== leftBytes) {
      return rightBytes - leftBytes;
    }
    return left.server.name.localeCompare(right.server.name);
  });

  let enabledSkillCount = 0;
  let enabledSkillMetadataBytes = 0;
  let hasUnmeasuredEnabledSkills = false;

  const skills: ContextInventorySkillEntry[] = list.skills.map((skill) => {
    const metadataBytes =
      typeof skill.metadataBytes === "number" && skill.metadataBytes >= 0
        ? skill.metadataBytes
        : null;
    if (skill.enabled) {
      enabledSkillCount += 1;
      if (metadataBytes !== null) {
        enabledSkillMetadataBytes += metadataBytes;
      } else {
        hasUnmeasuredEnabledSkills = true;
      }
    }
    return {
      skill,
      metadataBytes,
      estimatedTokens: metadataBytes === null ? null : estimateTokensFromBytes(metadataBytes),
    };
  });

  skills.sort((left, right) => {
    if (left.skill.enabled !== right.skill.enabled) {
      return left.skill.enabled ? -1 : 1;
    }
    const leftBytes = left.metadataBytes ?? -1;
    const rightBytes = right.metadataBytes ?? -1;
    if (rightBytes !== leftBytes) {
      return rightBytes - leftBytes;
    }
    return left.skill.name.localeCompare(right.skill.name);
  });

  const totalEstimatedBytes = enabledMcpSchemaBytes + enabledSkillMetadataBytes;

  return {
    enabledMcpCount,
    totalMcpCount: list.mcpServers.length,
    cachedMcpCount,
    cachedMcpToolCount,
    enabledMcpSchemaBytes,
    enabledSkillCount,
    totalSkillCount: list.skills.length,
    enabledSkillMetadataBytes,
    totalEstimatedBytes,
    estimatedTokens: estimateTokensFromBytes(totalEstimatedBytes),
    hasUncachedEnabledMcp,
    hasUnmeasuredEnabledSkills,
    mcpServers,
    skills,
  };
}
