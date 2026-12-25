import type {
  EnvironmentId,
  ProjectLanguageUnavailable,
  ScopedThreadRef,
  ServerConfig,
} from "@t3tools/contracts";
import {
  type languageForPath,
  languageServerCommands,
} from "@t3tools/shared/languageServerCommands";
import { Atom } from "effect/reactivity";
import { msg, type M } from "gt-i18n";
import { scopedThreadKey } from "./environment/scoped.ts";

export const languageTrustMessage = msg(
  "Language tools can run project code on this host. Only continue if you trust this workspace.",
);

export type WorkspaceLanguageConfig = Pick<
  ServerConfig,
  "projectLanguage" | "projectInfrastructureLanguages"
>;

export function supportsWorkspaceLanguage(
  config: WorkspaceLanguageConfig | null,
  language: ReturnType<typeof languageForPath>,
) {
  if (!config?.projectLanguage || !language) return false;
  // Older hosts reject newer language literals on the agent approval RPC.
  switch (language) {
    case "typescript":
    case "javascript":
    case "python":
    case "go":
    case "rust":
      return true;
    default:
      return config.projectInfrastructureLanguages === true;
  }
}

export function languageUnavailableText(
  m: M,
  reason: ProjectLanguageUnavailable,
  language: ReturnType<typeof languageForPath>,
  hostLabel: string,
) {
  const message = m(languageUnavailableMessage(reason));
  if (reason !== "missing" || !language) return message;
  const tools = languageServerCommands(language).map(([name]) => name);
  return `${message}\n${hostLabel}: ${tools.join(" / ")}`;
}

function languageUnavailableMessage(reason: ProjectLanguageUnavailable) {
  switch (reason) {
    case "pending":
      return msg("Checking…");
    case "diagnostics-unavailable":
      return msg("This server cannot confirm diagnostics for the current version.");
    case "missing":
      return msg("The language server is missing on this host.");
    case "busy":
      return msg("The language server is busy. Try again later.");
    case "stale":
      return msg("The file changed. Try again.");
    case "multiple-files":
      return msg("This change affects multiple files. No changes were made.");
    case "incompatible-edit":
      return msg("Only valid edits to the current file can be applied.");
    case "outside-workspace":
      return msg("The file is outside this workspace.");
    case "unsupported":
      return msg("This language server does not support that action.");
    case "inactive":
      return msg("Open this workspace in Monaco first.");
    case "failed":
      return msg("The language server could not complete this request.");
  }
}

// oxlint-disable t3code/no-untranslated-copy -- editable prompts sent to the agent stay in English
export function pairingPrompt(action: "explain" | "hint" | "check") {
  switch (action) {
    case "explain":
      return "Explain this selection in plain language. Walk me through the types and control flow without editing the code.";
    case "hint":
      return "Give me one hint about this selection. Leave the solution and edits to me.";
    case "check":
      return "Check my work in this selection. Point out the first issue and how I can verify it. Do not edit the code.";
  }
}

// oxlint-enable t3code/no-untranslated-copy

const practiceLocations = Atom.family((_threadKey: string) =>
  Atom.make<{
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly relativePath: string;
    readonly line: number;
  } | null>(null).pipe(Atom.keepAlive),
);

export function practiceLocationAtom(threadRef: ScopedThreadRef) {
  return practiceLocations(scopedThreadKey(threadRef));
}
