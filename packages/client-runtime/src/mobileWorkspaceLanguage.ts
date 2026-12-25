import { languageForPath } from "@t3tools/shared/languageServerCommands";
import type {
  EnvironmentId,
  ProjectLanguageInput,
  ProjectLanguagePosition,
  ProjectLanguageResult,
  ProjectLanguageUnavailable,
  ProjectReadFileResult,
  ThreadId,
} from "@t3tools/contracts";
import { isHostPath } from "@t3tools/shared/path";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import type { Atom, AtomRegistry } from "effect/reactivity";
import { msg, type M } from "gt-i18n";
import { projectEntryPath, projectPanelPath } from "./projectEntryPath.ts";
import { runAtomCommand, type AtomCommand } from "./state/runtime.ts";
import {
  languageTrustMessage,
  languageUnavailableText,
  pairingPrompt,
  practiceLocationAtom,
  supportsWorkspaceLanguage,
  type WorkspaceLanguageConfig,
} from "./workspaceLanguage.ts";

type Choice = { title: string; onPress: () => void | Promise<void> };
type Lookup = "diagnostics" | "hover" | "definition" | "references";

interface MobileCodeSelection {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly cwd: string | null;
  readonly relativePath: string | null;
  readonly target: ReviewCommentTarget | null;
  readonly file: ProjectReadFileResult | null;
}

interface MobileCodeActions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly command: AtomCommand<
    { environmentId: EnvironmentId; input: ProjectLanguageInput },
    ProjectLanguageResult,
    unknown
  >;
  readonly permission: Atom.Atom<boolean>;
  readonly config: Atom.Atom<
    (WorkspaceLanguageConfig & { readonly environment?: { readonly label: string } }) | null
  >;
  readonly focused: () => boolean;
  readonly randomUUID: () => string;
  readonly addToDraft: (text: string) => boolean;
  readonly jump: (path: string, line: number) => void;
  readonly m: M;
  readonly choose: (title: string, choices: Choice[]) => void;
  readonly confirm: (request: {
    title: string;
    message: string;
    confirmText: string;
  }) => Promise<boolean>;
  readonly alert: (title: string, message: string) => void;
}

export function createMobileCodeActions(selection: MobileCodeSelection) {
  const { environmentId, threadId, cwd, relativePath, target, file } = selection;
  if (
    !environmentId ||
    !threadId ||
    !cwd ||
    !relativePath ||
    isHostPath(relativePath) ||
    relativePath.split(/[/\\]/).includes("..") ||
    (target && target.filePath !== relativePath)
  )
    return null;
  const language = languageForPath(relativePath);
  const queryableFile =
    file !== null &&
    !file.readOnly &&
    !file.truncated &&
    projectEntryPath(relativePath) === projectEntryPath(file.relativePath) &&
    language !== undefined;
  if (!queryableFile && !target) return null;
  const canQuery = (config: WorkspaceLanguageConfig | null) =>
    queryableFile && supportsWorkspaceLanguage(config, language);
  let current: AbortController | undefined;
  const cancel = () => current?.abort();
  const open = (options: MobileCodeActions, mode: "selection" | "problems" = "selection") => {
    cancel();
    current = new AbortController();
    const { signal } = current;
    const { m, registry, alert } = options;
    const allowed = () =>
      canQuery(registry.get(options.config)) && registry.get(options.permission);
    const active = () => !signal.aborted && options.focused();
    const jump = (path: string, index: number) => {
      if (active() && allowed()) options.jump(projectPanelPath(path), index + 1);
    };
    const choose = (title: string, choices: Iterable<Choice>, openSingle = false) => {
      const entries = choices[Symbol.iterator]();
      const show = (first: IteratorResult<Choice>, direct: boolean): void | Promise<void> => {
        if (!active() || first.done) return;
        const page = [first.value];
        let more = entries.next();
        while (!more.done && page.length < 30) {
          page.push(more.value);
          more = entries.next();
        }
        if (!more.done) page.push({ title: m(msg("More…")), onPress: () => show(more, false) });
        if (direct && page.length === 1) return page[0]!.onPress();
        options.choose(title, page);
      };
      return show(entries.next(), openSingle);
    };
    const query = async (title: string, action: Lookup, position?: ProjectLanguagePosition) => {
      if (!queryableFile || !active() || !allowed()) return;
      const hostLabel = registry.get(options.config)?.environment?.label ?? environmentId;
      const trusted = await options.confirm({
        title,
        message: `${hostLabel}\n${cwd}\n\n${m(languageTrustMessage)}`,
        confirmText: m(msg("Run once")),
      });
      if (!trusted || !active() || !allowed()) return;
      const input = {
        cwd,
        relativePath,
        action,
        version: 1,
        documentId: options.randomUUID(),
        contents: file.contents,
        ...(position ? { position } : {}),
      };
      const result = await runAtomCommand(
        registry,
        options.command,
        { environmentId, input },
        {
          signal,
          reportFailure: false,
        },
      );
      if (!active() || !allowed()) return;
      const unavailable = (reason: ProjectLanguageUnavailable) =>
        alert(title, languageUnavailableText(m, reason, language, hostLabel));
      if (result._tag === "Failure") return unavailable("failed");
      const reply = result.value;
      if (reply.version !== input.version) return;
      if (reply.unavailable) return unavailable(reply.unavailable);
      if (action === "hover") return alert(title, reply.hover || m(msg("No results")));
      if (action === "diagnostics") {
        if (!reply.diagnostics) return unavailable("unsupported");
        if (!reply.diagnostics.length) return alert(title, m(msg("No problems found")));
        choose(
          title,
          reply.diagnostics.map(({ range, message }) => ({
            title: `L${range.start.line + 1}  ${message}`,
            onPress: () => jump(relativePath, range.start.line),
          })),
        );
        return;
      }
      const locations = reply.locations ?? [];
      if (!locations.length) return alert(title, m(msg("No results")));
      return choose(
        title,
        locations.map(({ relativePath: path, range }) => ({
          title: `${path}:${range.start.line + 1}:${range.start.character + 1}`,
          onPress: () => jump(path, range.start.line),
        })),
        true,
      );
    };
    if (mode === "problems") return query(m(msg("Problems")), "diagnostics");
    if (!target) return;
    const pair = (action: Parameters<typeof pairingPrompt>[0]) => {
      if (active() && options.addToDraft(pairingPrompt(action))) {
        registry.set(practiceLocationAtom({ environmentId, threadId }), {
          environmentId,
          cwd,
          relativePath,
          line: target.startIndex + 1,
        });
      }
    };
    const actions: Choice[] = [
      { title: m(msg("Explain selection")), onPress: () => pair("explain") },
      { title: m(msg("Give me a hint")), onPress: () => pair("hint") },
      { title: m(msg("Check my work")), onPress: () => pair("check") },
    ];

    if (allowed()) {
      // Native source views select lines, so let the user pick the token within that line.
      const line = target.startIndex;
      const content = target.lines[line]?.content ?? "";
      const identifier = /[$_\p{ID_Start}][$_\p{ID_Continue}]*/gu;
      const lookup = (action: Lookup, title: string): Choice => ({
        title,
        onPress: () => {
          function* symbols() {
            for (const match of content.matchAll(identifier)) {
              yield {
                title: `${match[0]}  (${match.index + 1})`,
                onPress: () => query(title, action, { line, character: match.index }),
              };
            }
          }
          return choose(m(msg("Select a symbol")), symbols(), true);
        },
      });
      if (target.startIndex === target.endIndex && content.search(identifier) >= 0) {
        actions.push(
          lookup("hover", m(msg("Type information"))),
          lookup("definition", m(msg("Go to definition"))),
          lookup("references", m(msg("Find references"))),
        );
      }
    }
    choose(m(msg("Code actions")), actions);
  };
  return { open, cancel, canQuery };
}
