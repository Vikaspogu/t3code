import type {
  OrchestrationV2ToolCapabilities,
  ProviderDriverKind,
  ServerProviderRuntimeInstructions,
} from "@t3tools/contracts";
import {
  artifactLibraryInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

// Section titles name the per-turn conditions that attach T3 instructions.

const WHEN_MCP_ATTACHED = "attached when the t3-code MCP server is connected to the thread";

const HARNESS_LABELS = {
  codex: "Codex",
  claudeAgent: "Claude Code",
} as const satisfies Record<string, string>;

/** Drivers whose turns carry T3 instructions in some form. */
const ORCHESTRATED_DRIVERS = new Set<ProviderDriverKind>([
  "codex" as ProviderDriverKind,
  "claudeAgent" as ProviderDriverKind,
  "antigravity" as ProviderDriverKind,
  "grok" as ProviderDriverKind,
]);

/** ACP drivers have no system-prompt channel, so T3 context rides the first prompt. */
const ACP_PROMPT_DRIVERS = new Set<ProviderDriverKind>([
  "antigravity" as ProviderDriverKind,
  "grok" as ProviderDriverKind,
]);

/** Drivers whose turns get the collaborative-browser instructions. */
const BROWSER_DRIVERS = new Set<ProviderDriverKind>([
  "codex" as ProviderDriverKind,
  "antigravity" as ProviderDriverKind,
  "grok" as ProviderDriverKind,
]);

export function providerRuntimeInstructionsForDriver(
  driver: ProviderDriverKind,
  libraryChannel?: OrchestrationV2ToolCapabilities["artifactLibraryChannel"],
): ServerProviderRuntimeInstructions {
  const sections = [];
  if (libraryChannel) {
    const delivery =
      libraryChannel === "system"
        ? "system prompt"
        : libraryChannel === "extension"
          ? "Pi extension"
          : "prompt";
    const exposure =
      driver === "codex"
        ? "codex"
        : driver === "pi"
          ? "deferred"
          : driver === "claudeAgent"
            ? "claude"
            : driver === "antigravity" || driver === "kiro" || driver === "fx"
              ? "deferred-proxy"
              : undefined;
    sections.push({
      id: "t3_code_artifact_library",
      title: `Artifact Library (${WHEN_MCP_ATTACHED}, ${delivery}. Start a new session if guidance hasn't refreshed.)`,
      content: artifactLibraryInstructions(exposure),
    });
  }
  if (!ORCHESTRATED_DRIVERS.has(driver)) return { sections };

  const harness = HARNESS_LABELS[driver as keyof typeof HARNESS_LABELS];
  if (harness !== undefined) {
    sections.push({
      id: "t3_code_runtime",
      title: "Runtime context (every turn)",
      content: buildRuntimeInstructions({ harness }).trim(),
    });
  }

  const channel = ACP_PROMPT_DRIVERS.has(driver)
    ? "sent in the first prompt"
    : "appended to the system prompt";
  sections.push({
    id: "t3_code_orchestration",
    title: `T3 Code orchestration (${WHEN_MCP_ATTACHED}, ${channel})`,
    content: T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
  });

  if (BROWSER_DRIVERS.has(driver)) {
    sections.push({
      id: "t3_code_browser",
      title: `Collaborative browser (${WHEN_MCP_ATTACHED}, ${channel})`,
      content: T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
    });
  }

  return { sections };
}
