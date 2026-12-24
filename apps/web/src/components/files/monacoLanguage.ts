import { randomUUID } from "~/lib/utils";
import type {
  ProjectLanguageDiagnostic,
  ProjectLanguageEdit,
  ProjectLanguageInput,
  ProjectLanguageLocation,
  ProjectLanguageRange,
  ProjectLanguageResult,
  ProjectLanguageUnavailable,
} from "@t3tools/contracts";
import {
  editor,
  languages,
  KeyCode,
  KeyMod,
  MarkerSeverity,
  Range,
  type CancellationToken,
  type IPosition,
} from "monaco-editor/editor/editor.api";

export function positionOf(position: IPosition) {
  return { line: position.lineNumber - 1, character: position.column - 1 };
}

function rangeOf({ start, end }: ProjectLanguageRange) {
  return new Range(start.line + 1, start.character + 1, end.line + 1, end.character + 1);
}

const severities = [
  MarkerSeverity.Error,
  MarkerSeverity.Warning,
  MarkerSeverity.Info,
  MarkerSeverity.Hint,
];

interface Host {
  cwd: string;
  relativePath: string;
  referencesLabel: string;
  openFile: (path: string, line: number) => void;
  beginReferences: () => (rows: readonly ProjectLanguageLocation[]) => void;
  setDiagnostics: (rows: readonly ProjectLanguageDiagnostic[] | undefined) => void;
  setUnavailable: (reason: ProjectLanguageUnavailable | undefined) => void;
  request: (
    input: ProjectLanguageInput,
    signal?: AbortSignal,
  ) => Promise<ProjectLanguageResult | undefined>;
}

export function attachLanguage(view: editor.IStandaloneCodeEditor, host: Host) {
  const model = view.getModel();
  if (!model) return;
  const { cwd, relativePath } = host;
  const documentId = randomUUID();
  const selector = { language: model.getLanguageId(), scheme: model.uri.scheme };
  const document = { cwd, relativePath, documentId, keepOpen: true };
  const lifetime = new AbortController();
  let revision = new AbortController();
  let lastVersion: number | undefined;
  let syncedVersion: number | undefined;
  const query = async (
    action: ProjectLanguageInput["action"],
    token?: CancellationToken,
    position?: IPosition,
    options?: Pick<
      ProjectLanguageInput,
      "newName" | "tabSize" | "insertSpaces" | "diagnosticRevision"
    >,
  ) => {
    if (lifetime.signal.aborted || token?.isCancellationRequested) return;
    const version = model.getVersionId();
    const controller = new AbortController();
    const cancel = token?.onCancellationRequested(() => controller.abort());
    const signal = AbortSignal.any([lifetime.signal, revision.signal, controller.signal]);
    lastVersion = version;
    const input = {
      ...document,
      action,
      version,
      ...(position ? { position: positionOf(position) } : {}),
      ...options,
    };
    const current = () =>
      !signal.aborted && !model.isDisposed() && model.getVersionId() === version;
    const sendContents = () => host.request({ ...input, contents: model.getValue() }, signal);
    try {
      const reuse = syncedVersion === version;
      let response = await (reuse ? host.request(input, signal) : sendContents());
      // Idle eviction or a reconnect can drop the host's copy of an unchanged buffer.
      if (reuse && response?.unavailable === "stale" && response.version === version && current())
        response = await sendContents();
      if (!current() || (response && response.version !== version)) return;
      if (response && (!response.unavailable || response.diagnosticRevision))
        syncedVersion = version;
      if (action === "diagnostics" || !response || response.unavailable)
        host.setUnavailable(response ? response.unavailable : "failed");
      return response;
    } finally {
      cancel?.dispose();
    }
  };

  const edit = ({ range, newText }: ProjectLanguageEdit) => ({
    range: rangeOf(range),
    text: newText,
  });
  const workspace = (edits: readonly ProjectLanguageEdit[], versionId: number) => ({
    edits: edits.map((item) => ({ resource: model.uri, versionId, textEdit: edit(item) })),
  });
  let checked = false;
  const mark = (rows: readonly ProjectLanguageDiagnostic[] | undefined) => {
    checked = rows !== undefined;
    host.setDiagnostics(rows);
    editor.setModelMarkers(
      model,
      documentId,
      (rows ?? []).map(({ message, range, severity }) => ({
        ...rangeOf(range),
        message,
        severity: severities[severity - 1] ?? MarkerSeverity.Info,
      })),
    );
  };
  let timer: ReturnType<typeof setTimeout>;
  const refresh = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const signal = revision.signal;
      const deadline = Date.now() + 90_000;
      let report = await query("diagnostics");
      while (report && !signal.aborted && !lifetime.signal.aborted) {
        if (report.diagnostics) mark(report.diagnostics);
        if (!report.diagnosticRevision || Date.now() >= deadline) {
          if (report.unavailable === "pending") host.setUnavailable("diagnostics-unavailable");
          break;
        }
        report = await query("diagnostics", undefined, undefined, {
          diagnosticRevision: report.diagnosticRevision,
        });
      }
    }, 350);
  };
  refresh();
  // Monaco's provider registry is global, including editors in other environments.
  const subscriptions = [
    model.onDidChangeContent(() => {
      revision.abort();
      revision = new AbortController();
      if (checked) mark(undefined);
      refresh();
    }),
    languages.registerCompletionItemProvider(selector, {
      triggerCharacters: [".", ":", '"', "'"],
      async provideCompletionItems(source, position, _context, token) {
        if (source !== model) return;
        const answer = await query("completion", token, position);
        if (!answer?.completions) return;
        const word = source.getWordUntilPosition(position);
        const fallback = new Range(
          position.lineNumber,
          word.startColumn,
          position.lineNumber,
          position.column,
        );
        return {
          suggestions: answer.completions.map((item) => ({
            ...item,
            kind: languages.CompletionItemKind.Text,
            range: item.range ? rangeOf(item.range) : fallback,
          })),
        };
      },
    }),
    languages.registerHoverProvider(selector, {
      async provideHover(source, position, token) {
        if (source !== model) return;
        const answer = await query("hover", token, position);
        if (!answer?.hover) return;
        // Treat project documentation as literal text, including Markdown links and images.
        const fence = "`".repeat(
          Math.max(3, ...Array.from(answer.hover.matchAll(/`+/g), (match) => match[0].length + 1)),
        );
        return { contents: [{ value: `${fence}\n${answer.hover}\n${fence}`, isTrusted: false }] };
      },
    }),
    languages.registerDefinitionProvider(selector, {
      async provideDefinition(source, position, token) {
        if (source !== model) return;
        const answer = await query("definition", token, position);
        return answer?.locations?.map((location) => ({
          uri: model.uri.with({ path: "/" + location.relativePath }),
          range: rangeOf(location.range),
        }));
      },
    }),
    editor.registerEditorOpener({
      openCodeEditor(source, uri, target) {
        if (
          source !== view ||
          uri.scheme !== model.uri.scheme ||
          uri.authority !== model.uri.authority
        )
          return false;
        const line =
          target && ("lineNumber" in target ? target.lineNumber : target.startLineNumber);
        host.openFile(uri.path.slice(1), line ?? 1);
        return true;
      },
    }),
    view.addAction({
      id: "t3.references",
      label: host.referencesLabel,
      keybindings: [KeyMod.Shift | KeyCode.F12],
      contextMenuGroupId: "navigation",
      async run() {
        const position = view.getPosition();
        if (!position) return;
        const show = host.beginReferences();
        const result = await query("references", undefined, position);
        if (result?.locations) show(result.locations);
      },
    }),
    languages.registerDocumentFormattingEditProvider(selector, {
      async provideDocumentFormattingEdits(source, options, token) {
        if (source !== model) return;
        const { tabSize, insertSpaces } = options;
        const answer = await query("format", token, undefined, { tabSize, insertSpaces });
        return answer?.edits?.map(edit);
      },
    }),
    languages.registerRenameProvider(selector, {
      async provideRenameEdits(source, position, newName, token) {
        if (source !== model) return;
        const result = await query("rename", token, position, { newName });
        return result?.edits ? workspace(result.edits, result.version) : undefined;
      },
    }),
    languages.registerCodeActionProvider(
      selector,
      {
        async provideCodeActions(source, range, context, token) {
          if (source !== model || context.trigger === languages.CodeActionTriggerType.Auto) return;
          const result = await query("quickFix", token, range.getStartPosition());
          if (!result?.fixes) return;
          return {
            actions: result.fixes.map((fix) => ({
              title: fix.title,
              kind: "quickfix",
              edit: workspace(fix.edits, result.version),
            })),
            dispose() {},
          };
        },
      },
      { providedCodeActionKinds: ["quickfix"] },
    ),
  ];
  return () => {
    lifetime.abort();
    clearTimeout(timer);
    for (const subscription of subscriptions) subscription.dispose();
    if (!model.isDisposed()) editor.setModelMarkers(model, documentId, []);
    if (lastVersion !== undefined)
      void host.request({
        ...document,
        action: "close",
        version: lastVersion,
        contents: "",
      });
  };
}
