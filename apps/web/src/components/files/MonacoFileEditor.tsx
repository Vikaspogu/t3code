import { languageForPath } from "@t3tools/shared/languageServerCommands";
import { useAtomValue } from "@effect/atom-react";
import { lineEndingOf, normalizeLineBreaks } from "@pierre/diffs";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import {
  languageUnavailableText,
  supportsWorkspaceLanguage,
} from "@t3tools/client-runtime/workspaceLanguage";
import type {
  ProjectLanguageDiagnostic,
  ProjectLanguageLocation,
  ProjectLanguageUnavailable,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, CircleAlertIcon } from "lucide-react";
import { editor, languages, Range, Uri } from "monaco-editor/editor/editor.api";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import "monaco-editor/features/bracketMatching/register";
import "monaco-editor/features/clipboard/register";
import "monaco-editor/features/codeAction/register";
import "monaco-editor/features/codicon/register";
import "monaco-editor/features/comment/register";
import "monaco-editor/features/contextmenu/register";
import "monaco-editor/features/find/register";
import "monaco-editor/features/folding/register";
import "monaco-editor/features/format/register";
import "monaco-editor/features/gotoError/register";
import "monaco-editor/features/gotoLine/register";
import "monaco-editor/features/gotoSymbol/register";
import "monaco-editor/features/hover/register";
import "monaco-editor/features/indentation/register";
import "monaco-editor/features/linesOperations/register";
import "monaco-editor/features/multicursor/register";
import "monaco-editor/features/quickCommand/register";
import "monaco-editor/features/rename/register";
import "monaco-editor/features/snippet/register";
import "monaco-editor/features/toggleTabFocusMode/register";
import "monaco-editor/features/wordOperations/register";
import "monaco-editor/editor/contrib/suggest/browser/suggestController";
import "monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands";
import "monaco-editor/languages/definitions/typescript/register";
import "monaco-editor/languages/definitions/javascript/register";
import "monaco-editor/languages/definitions/python/register";
import "monaco-editor/languages/definitions/go/register";
import "monaco-editor/languages/definitions/rust/register";
import "monaco-editor/languages/definitions/markdown/register";
import "monaco-editor/languages/definitions/yaml/register";
import "monaco-editor/languages/definitions/shell/register";
import "monaco-editor/languages/definitions/hcl/register";
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { environmentCatalog } from "~/connection/catalog";
import { useStableCallback } from "~/hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentLabel } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import type { FileCommentLineAnnotation } from "./fileCommentAnnotations";
import {
  type FileLineSelectionRange,
  resolveEditorSelectedLineRange,
} from "./FileSelectionToolbar";
import { attachLanguage, positionOf } from "./monacoLanguage";
import { createPositionMemory, PreviewPositionKey } from "./previewPosition";

globalThis.MonacoEnvironment = { getWorker: () => new EditorWorker() };
// Monaco's full JSON mode installs a second set of providers and late editor services.
languages.register({ id: "json" });
languages.registerTokensProviderFactory("json", {
  async create() {
    const { createTokenizationSupport } =
      await import("monaco-editor/languages/features/json/tokenization");
    return createTokenizationSupport(true);
  },
});
languages.setLanguageConfiguration("json", {
  comments: { lineComment: "//", blockComment: ["/*", "*/"] },
  brackets: [
    ["{", "}"],
    ["[", "]"],
  ],
});
const positions = createPositionMemory<editor.ICodeEditorViewState>();

function monacoLanguage(language: ReturnType<typeof languageForPath>) {
  switch (language) {
    case "ansible":
      return "yaml";
    case "bash":
      return "shell";
    case "terraform":
      return "hcl";
    default:
      return language;
  }
}

interface Props {
  threadRef: ScopedThreadRef;
  cwd: string;
  relativePath: string;
  initialContents: string;
  theme: "light" | "dark";
  wordWrap: boolean;
  trusted: boolean;
  onToggleLanguageTools: () => void;
  revealLine: number | null;
  revealRequestId: number;
  onEditorChange: (focus: ((line: number | null) => void) | null) => void;
  onChange: (contents: string, annotations: readonly FileCommentLineAnnotation[]) => void;
  annotations: readonly FileCommentLineAnnotation[];
  renderAnnotation: (annotation: FileCommentLineAnnotation) => ReactNode;
  onComment: (range: FileLineSelectionRange) => void;
  onQuote: (range: FileLineSelectionRange) => void;
  onPair: (range: FileLineSelectionRange, action: "explain" | "hint" | "check") => void;
}

function selectedLines(view: editor.IStandaloneCodeEditor) {
  const selections = (view.getSelections() ?? []).map((range) => ({
    start: positionOf(range.getStartPosition()),
    end: positionOf(range.getEndPosition()),
  }));
  return resolveEditorSelectedLineRange(selections, view.getModel()?.getLineCount() ?? 1);
}

export default function MonacoFileEditor(props: Props) {
  const {
    threadRef,
    initialContents,
    cwd,
    relativePath,
    theme,
    onEditorChange,
    annotations,
    revealLine,
    revealRequestId,
    wordWrap,
  } = props;
  const { environmentId } = threadRef;
  const hostLabel = useEnvironmentLabel(environmentId) ?? environmentId;
  const gt = useGT();
  const m = useMessages();
  const positionKey = useContext(PreviewPositionKey);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<editor.IStandaloneCodeEditor | null>(null);
  const comments = useRef<editor.IEditorDecorationsCollection | null>(null);
  const [hasSelection, setHasSelection] = useState(false);
  const [diagnostics, setDiagnostics] = useState<readonly ProjectLanguageDiagnostic[]>();
  const [unavailable, setUnavailable] = useState<ProjectLanguageUnavailable>();
  const [references, setReferences] = useState<readonly ProjectLanguageLocation[] | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const referenceRequest = useRef(0);
  const allowed = useAtomValue(projectEnvironment.language.permissionAtom(environmentId));
  const language = languageForPath(relativePath);
  const supported = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    supportsWorkspaceLanguage(config, language),
  );
  const session = useAtomValue(environmentCatalog.sessionGenerationAtom(environmentId));
  const canUseLanguageTools = supported && allowed;
  const enabled = canUseLanguageTools && props.trusted;
  const run = useAtomCommand(projectEnvironment.language, { reportFailure: false });
  const request = useStableCallback(run);
  const openFile = useStableCallback((path: string, line: number) => {
    useRightPanelStore.getState().openFile(threadRef, projectPanelPath(path), line);
  });
  const onEdit = useStableCallback((model: editor.ITextModel) => {
    const next = annotations.map((entry, index) => ({
      ...entry,
      lineNumber: comments.current?.getRange(index)?.startLineNumber ?? entry.lineNumber,
    }));
    const text = model.getValue(editor.EndOfLinePreference.LF, true);
    const ending = lineEndingOf(initialContents);
    props.onChange(ending === "\n" ? text : text.replaceAll("\n", ending), next);
    setReferences(null);
  });
  const ariaLabel = gt`File contents`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- own one editor and model per mounted file revision, discarding undo history on external reload
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const id = randomUUID();
    const uri = Uri.from({
      scheme: `t3-workspace-${id}`,
      authority: id,
      path: "/" + relativePath,
    });
    const model = editor.createModel(
      normalizeLineBreaks(initialContents),
      monacoLanguage(language),
      uri,
    );
    const instance = editor.create(element, {
      model,
      automaticLayout: true,
      quickSuggestionsDelay: 180,
      fontSize: 13,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordBasedSuggestions: "currentDocument",
      inlineSuggest: { enabled: false },
      lineNumbersMinChars: 3,
      padding: { top: 8 },
      fixedOverflowWidgets: true,
      stickyScroll: { enabled: false },
      links: false,
    });
    view.current = instance;
    comments.current = instance.createDecorationsCollection();
    instance.onDidChangeCursorSelection(() => setHasSelection(Boolean(selectedLines(instance))));
    const previous = positions.get(positionKey);
    if (previous) instance.restoreViewState(previous);
    instance.onDidChangeModelContent(() => onEdit(model));
    onEditorChange(() => instance.focus());
    return () => {
      onEditorChange(null);
      const state = instance.saveViewState();
      if (state) positions.set(positionKey, state);
      view.current = null;
      comments.current = null;
      instance.dispose();
      model.dispose();
    };
  }, [initialContents, language, onEdit, onEditorChange, positionKey, relativePath]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- presentation changes must preserve the editor's model and undo history
  useLayoutEffect(() => {
    view.current?.updateOptions({ ariaLabel, wordWrap: wordWrap ? "on" : "off" });
    editor.setTheme(theme === "dark" ? "vs-dark" : "vs");
  }, [ariaLabel, wordWrap, theme]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal T3 file links in the mounted editor
  useLayoutEffect(() => {
    const instance = view.current;
    if (!instance) return;
    if (revealLine !== null) {
      instance.setPosition({ lineNumber: revealLine, column: 1 });
      instance.revealLineInCenter(revealLine);
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- repeat a link to the same line when T3 issues another reveal
  }, [revealLine, revealRequestId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Monaco tracks comment anchors through edits and undo
  useLayoutEffect(() => {
    comments.current?.set(
      annotations.map(({ lineNumber }) => ({
        range: new Range(lineNumber, 1, lineNumber, 1),
        options: {
          stickiness: editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
          isWholeLine: true,
          className: "rangeHighlight",
        },
      })),
    );
  }, [annotations]);

  const referencesLabel = m(msg("Find references"));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register scoped providers and release the host document when access or identity changes
  useLayoutEffect(() => {
    const instance = view.current;
    if (!enabled || !instance || !session) return;
    setDiagnostics(undefined);
    setUnavailable(undefined);
    setReferences(null);
    return attachLanguage(instance, {
      cwd,
      relativePath,
      openFile,
      referencesLabel,
      beginReferences() {
        const id = ++referenceRequest.current;
        return (rows) => {
          if (id === referenceRequest.current) setReferences(rows);
        };
      },
      setDiagnostics,
      setUnavailable,
      request: async (input, signal) => {
        const result = await request({ environmentId, input }, signal ? { signal } : undefined);
        return result._tag === "Success" ? result.value : undefined;
      },
    });
  }, [cwd, enabled, environmentId, openFile, referencesLabel, relativePath, request, session]);

  const act = (action: "comment" | "quote" | "explain" | "hint" | "check") => {
    const instance = view.current;
    if (!instance) return;
    const selection = selectedLines(instance);
    const line = instance.getPosition()?.lineNumber ?? 1;
    const range = selection ?? { startLine: line, endLine: line };
    if (action === "comment") props.onComment(range);
    else if (action === "quote") props.onQuote(range);
    else props.onPair(range, action);
  };
  const command = (id: string) => {
    view.current?.focus();
    void view.current?.getAction(id)?.run();
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" dir="ltr">
      <div ref={host} className="min-h-0 flex-1 overflow-hidden" />
      {annotations.length > 0 && (
        <div className="max-h-[40%] overflow-auto">
          {annotations.map((annotation) => (
            <div key={annotation.metadata.entries[0]?.id}>{props.renderAnnotation(annotation)}</div>
          ))}
        </div>
      )}
      {enabled && (showProblems || references) && (
        <div
          className="max-h-[35%] overflow-auto border-t border-border/60 text-xs"
          aria-live="polite"
        >
          {references ? (
            <>
              <div className="flex items-center justify-between px-2">
                {referencesLabel} ({references.length})
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    referenceRequest.current++;
                    setReferences(null);
                  }}
                >{gt`Close`}</Button>
              </div>
              {references.map(({ relativePath: path, range }) => (
                <button
                  type="button"
                  key={JSON.stringify([path, range])}
                  className="block w-full px-3 py-1 text-left hover:bg-muted"
                  onClick={() => openFile(path, range.start.line + 1)}
                >
                  {path}:{range.start.line + 1}:{range.start.character + 1}
                </button>
              ))}
            </>
          ) : (
            <>
              {!diagnostics?.length && !unavailable && (
                <p className="px-3 py-2">
                  {diagnostics ? m(msg("No problems found")) : m(msg("Checking…"))}
                </p>
              )}
              {diagnostics?.map(({ message, range, severity }) => (
                <button
                  type="button"
                  key={JSON.stringify([message, range])}
                  className="flex w-full items-start gap-2 px-3 py-1 text-left hover:bg-muted"
                  onClick={() => {
                    const lineNumber = range.start.line + 1;
                    view.current?.setPosition({ lineNumber, column: range.start.character + 1 });
                    view.current?.revealLineInCenter(lineNumber);
                    view.current?.focus();
                  }}
                >
                  <CircleAlertIcon
                    className={
                      severity === 1
                        ? "size-3.5 shrink-0 text-destructive"
                        : "size-3.5 shrink-0 text-warning-foreground"
                    }
                  />
                  <span>
                    {range.start.line + 1}:{range.start.character + 1} {message}
                  </span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-border/60 px-2 py-1 text-xs">
        {enabled && unavailable && (
          <span
            role="status"
            className="min-w-0 basis-full px-1 wrap-anywhere text-muted-foreground"
          >
            {languageUnavailableText(m, unavailable, language, hostLabel)}
          </span>
        )}
        {canUseLanguageTools && !props.trusted && (
          <Button variant="ghost" size="xs" onClick={props.onToggleLanguageTools}>
            {gt`Enable language tools`}
          </Button>
        )}
        {enabled && (
          <Button
            variant="ghost"
            size="xs"
            aria-pressed={showProblems}
            onClick={() => {
              referenceRequest.current++;
              setShowProblems(references !== null || !showProblems);
              setReferences(null);
            }}
          >
            <CircleAlertIcon />
            {m(msg("Problems"))}
            {diagnostics && ` (${diagnostics.length})`}
          </Button>
        )}
        <div className="ms-auto flex flex-wrap items-center justify-end gap-1">
          {hasSelection && (
            <>
              <Button size="xs" variant="ghost" onClick={() => act("quote")}>{gt`Quote`}</Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => act("comment")}
              >{gt`Comment`}</Button>
            </>
          )}
          <Menu>
            <MenuTrigger render={<Button variant="ghost" size="xs" />}>
              {m(msg("Code actions"))}
              <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup side="top" align="end">
              <MenuItem onClick={() => act("comment")}>{gt`Comment`}</MenuItem>
              <MenuItem onClick={() => act("quote")}>{gt`Quote`}</MenuItem>
              <MenuSeparator />
              <MenuItem onClick={() => act("explain")}>{m(msg("Explain selection"))}</MenuItem>
              <MenuItem onClick={() => act("hint")}>{m(msg("Give me a hint"))}</MenuItem>
              <MenuItem onClick={() => act("check")}>{m(msg("Check my work"))}</MenuItem>
              {enabled && (
                <>
                  <MenuSeparator />
                  <MenuItem onClick={() => command("editor.action.revealDefinition")}>
                    {m(msg("Go to definition"))}
                  </MenuItem>
                  <MenuItem onClick={() => command("t3.references")}>{referencesLabel}</MenuItem>
                  <MenuItem
                    onClick={() => command("editor.action.rename")}
                  >{gt`Rename symbol`}</MenuItem>
                  <MenuItem
                    onClick={() => command("editor.action.quickFix")}
                  >{gt`Quick fix`}</MenuItem>
                  <MenuItem
                    onClick={() => command("editor.action.formatDocument")}
                  >{gt`Format document`}</MenuItem>
                  <MenuSeparator />
                  <MenuItem onClick={props.onToggleLanguageTools}>
                    {gt`Disable language tools`}
                  </MenuItem>
                </>
              )}
            </MenuPopup>
          </Menu>
        </div>
      </div>
    </div>
  );
}
