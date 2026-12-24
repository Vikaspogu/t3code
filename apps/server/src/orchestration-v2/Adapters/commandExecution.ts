import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

export function reportedMonitorCommand(
  item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
) {
  if (item.nativeItemRef?.driver !== "claudeAgent" || item.toolName !== "Monitor") return undefined;
  const input = item.input;
  return typeof input === "object" && input !== null && "command" in input
    ? input.command
    : undefined;
}

// Some older projections used a wider definition of exitCode than an agent-reported process exit.
export function reportedCommandExitCode(
  item: Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
) {
  switch (item.nativeItemRef?.driver) {
    case "claudeAgent":
      // Chat parses a display hint from an error string.
      return undefined;
    case "cursor":
      // Nested SDK results used to supply zero for an absent code.
      if (item.exitCode === 0 && item.commandExecutionEvidence === undefined) return undefined;
      break;
    case "codex":
    case "muse":
      // Both also project userShell. Older rows do not identify the caller.
      if (item.commandExecutionEvidence === undefined) return undefined;
      break;
  }
  return item.exitCode;
}
