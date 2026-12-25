// oxlint-disable effecttsgo/node-builtin-import -- vscode-jsonrpc consumes Node readable and writable streams directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import type {
  ProjectLanguageInput,
  ProjectLanguageLocation,
  ProjectLanguagePosition,
  ProjectLanguageResult,
} from "@t3tools/contracts";
import { languageServerCommands } from "@t3tools/shared/languageServerCommands";
import { isExecutableFileWithNode, type SpawnExecutableResolver } from "@t3tools/shared/shell";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Lsp from "vscode-languageserver-protocol/node.js";

import { languageProcessOptions, ownLanguageProcess } from "./WorkspaceLanguageProcess.ts";

// vscode-jsonrpc's default reader accepts an unbounded header and buffers the declared body.
export class LanguageMessageReader extends Lsp.AbstractMessageReader {
  private readonly stream: NodeStream.Readable;
  private deliver?: Lsp.DataCallback;

  constructor(stream: NodeStream.Readable) {
    super();
    this.stream = stream;
  }

  listen(callback: Lsp.DataCallback) {
    this.deliver = callback;
    const header = Buffer.alloc(8192);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let body: Buffer | undefined;
    let offset = 0;
    const onData = (chunk: Buffer) => {
      try {
        for (let index = 0; index < chunk.length;) {
          if (!body) {
            if (offset >= header.length) throw new Error();
            header[offset++] = chunk[index++]!;
            if (offset < 4 || header.readUInt32BE(offset - 4) !== 0x0d0a0d0a) continue;
            const lines = header.toString("latin1", 0, offset - 4).split("\r\n");
            if (lines.some((line) => !/^[\w-]+:[\t -~]*$/.test(line))) throw new Error();
            const lengths = lines.filter((line) => /^content-length:/i.test(line));
            const size = Number(/^content-length:[ \t]*(\d+)[ \t]*$/i.exec(lengths[0] ?? "")?.[1]);
            if (lengths.length !== 1 || !(size > 0 && size <= 8 * 1024 * 1024)) throw new Error();
            body = Buffer.allocUnsafe(size);
            offset = 0;
          } else {
            const taken = chunk.copy(body, offset, index);
            index += taken;
            offset += taken;
            if (offset < body.length) continue;
            const message: Lsp.Message = JSON.parse(decoder.decode(body));
            if (
              message?.jsonrpc !== "2.0" ||
              !(
                Lsp.Message.isRequest(message) ||
                Lsp.Message.isNotification(message) ||
                Lsp.Message.isResponse(message)
              )
            )
              throw new Error();
            callback(message);
            body = undefined;
            offset = 0;
          }
        }
      } catch {
        this.stream.off("data", onData);
        this.fireError(new Error("Invalid language server message"));
      }
    };
    this.stream.on("data", onData);
    this.stream.once("error", () => this.fireError(new Error("Language server stream failed")));
    this.stream.once("close", () => this.fireClose());
    return Lsp.Disposable.create(() => this.stream.off("data", onData));
  }

  // vscode-jsonrpc leaves a request in its map until a reply arrives, even after cancellation.
  cancel(id: Lsp.CancellationId) {
    const response: Lsp.ResponseMessage = {
      jsonrpc: "2.0",
      id,
      error: { code: Lsp.LSPErrorCodes.RequestCancelled, message: "Cancelled" },
    };
    this.deliver?.(response);
  }
}

function inside(root: string, target: string) {
  const relative = NodePath.relative(root, target);
  return (
    relative !== ".." && !relative.startsWith(".." + NodePath.sep) && !NodePath.isAbsolute(relative)
  );
}

function installedTsgo(platform: NodeJS.Platform, arch: NodeJS.Architecture) {
  // Resolve only from T3's toolchain. The CLI wrapper looks for TypeScript under process.cwd().
  try {
    const manifest = NodeModule.createRequire(import.meta.url).resolve("@effect/tsgo/package.json");
    const binary = NodeModule.createRequire(manifest).resolve(
      `@effect/tsgo-${platform}-${arch}/package.json`,
    );
    return NodePath.join(NodePath.dirname(binary), "lib", platform === "win32" ? "tsc.exe" : "tsc");
  } catch {
    return undefined;
  }
}

export async function resolveLaunch(
  root: string,
  language: string,
  host: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
  resolveExecutable: SpawnExecutableResolver,
) {
  const paths = (host.PATH ?? host.Path ?? "")
    .split(NodePath.delimiter)
    .filter(
      (entry) =>
        NodePath.isAbsolute(entry) &&
        !inside(root, entry) &&
        !entry.split(NodePath.sep).includes("node_modules"),
    );
  const directories = await Promise.all(
    paths.map((entry) => NodeFSP.realpath(entry).catch(() => "")),
  );
  const env: NodeJS.ProcessEnv = {
    PATH:
      directories
        .filter(
          (dir) => dir && !inside(root, dir) && !dir.split(NodePath.sep).includes("node_modules"),
        )
        .join(NodePath.delimiter) || (platform === "win32" ? "NUL" : "/dev/null"),
    GOTOOLCHAIN: "local",
    GOMAXPROCS: "2",
    GOPROXY: "off",
    CARGO_NET_OFFLINE: "true",
    RUSTUP_AUTO_INSTALL: "0",
    CHECKPOINT_DISABLE: "1",
  };
  for (const name of [
    "HOME",
    "USERPROFILE",
    "USER",
    "TMP",
    "TEMP",
    "TMPDIR",
    "LANG",
    "SystemRoot",
    "APPDATA",
    "LOCALAPPDATA",
    "GOROOT",
    "GOPATH",
    "CARGO_HOME",
    "RUSTUP_HOME",
  ]) {
    if (host[name] !== undefined) env[name] = host[name];
  }
  if (language === "typescript" || language === "javascript") {
    const binary = installedTsgo(platform, arch);
    if (binary && (await isExecutableFileWithNode(binary)))
      return { binary, args: ["--lsp", "--stdio"], env, language };
  }
  for (const [command, ...args] of languageServerCommands(language)) {
    const binary = await resolveExecutable(command, platform, env);
    if (
      binary &&
      NodePath.isAbsolute(binary) &&
      !inside(root, binary) &&
      !inside(root, await NodeFSP.realpath(binary))
    ) {
      return { binary, args, env, language };
    }
  }
  return undefined;
}

type Launch = NonNullable<Awaited<ReturnType<typeof resolveLaunch>>>;
type Document = {
  id: string;
  uri: string;
  cwd: string;
  relativePath: string;
  contents: string;
  version: number;
  wireVersion: number;
  keepOpen: boolean;
  diagnostics?: Lsp.Diagnostic[] | null;
  resultId?: string | undefined;
  revision: string;
  waiters: Set<() => void>;
  cancelled: AbortController;
};

function languageSettings(language: string, rootUri: string, section: string | undefined) {
  if (language === "yaml") {
    if (section === "http") return { proxyStrictSSL: true };
    if (section === "yaml") {
      // YAML matches full URIs, skipping hidden folders under **. Its separate Kubernetes parser
      // treats **/ as a required subdirectory and only understands * as a wildcard.
      const root = rootUri.replace(/\/$/, "").replace(/[()+|*]+/g, "*");
      return {
        format: { enable: true },
        schemaStore: { enable: false },
        kubernetesCRDStore: { enable: false },
        schemas: {
          // Patterns also match the revision fragment appended to each document URI.
          kubernetes: [
            `${root}/k8s/**`,
            `${root}/**/k8s/**`,
            `${root}/kubernetes/**`,
            `${root}/**/kubernetes/**`,
            `!${root}/**/kustomization.*`,
            `!${root}/**/values.*`,
          ],
          "https://www.schemastore.org/kustomization.json": [`${root}/**/kustomization.y*`],
          "https://www.schemastore.org/github-workflow.json": [`${root}/**/.github/workflows/*`],
        },
      };
    }
  }
  if (language === "bash" && section === "bashIde")
    return { backgroundAnalysisMaxFiles: 0, shellcheckExternalSources: false };
  if (language === "ansible" && section === "ansible")
    return { validation: { lint: { enabled: false } } };
  return null;
}

// JSON and YAML mark even literal keys as snippets. Never expand editor variables or run transforms.
function plainCompletion(text: string) {
  const plain = text.replace(
    /\$\d+|\$\{\d+(?::([^${}]*))?\}/g,
    (_match, value?: string) => value ?? "",
  );
  return plain && !plain.includes("$") && !plain.includes("\\") ? plain : undefined;
}

function waitForDiagnostics(doc: Document, token: Lsp.CancellationToken) {
  const waiter = Promise.withResolvers<void>();
  const onCancel = token.onCancellationRequested(waiter.resolve);
  const deadline = AbortSignal.timeout(12_000);
  const onTimeout = () => waiter.resolve();
  deadline.addEventListener("abort", onTimeout, { once: true });
  doc.waiters.add(waiter.resolve);
  return waiter.promise.finally(() => {
    doc.waiters.delete(waiter.resolve);
    onCancel.dispose();
    deadline.removeEventListener("abort", onTimeout);
  });
}

function localEdits(edit: Lsp.WorkspaceEdit, uri: string, wireVersion: number) {
  if (edit.changes && !edit.documentChanges && Object.keys(edit.changes).length === 1) {
    return edit.changes[uri];
  }
  const change = edit.documentChanges?.[0];
  if (
    !edit.changes &&
    change &&
    edit.documentChanges?.length === 1 &&
    Lsp.TextDocumentEdit.is(change) &&
    change.textDocument.uri === uri &&
    (change.textDocument.version === null || change.textDocument.version === wireVersion)
  ) {
    return change.edits;
  }
  return undefined;
}

function compare(a: ProjectLanguagePosition, b: ProjectLanguagePosition) {
  return a.line - b.line || a.character - b.character;
}

function validEdits(edits: Lsp.TextEdit[], lines: string[]) {
  if (
    !Array.isArray(edits) ||
    edits.length > 5000 ||
    !edits.every((edit) => Lsp.TextEdit.is(edit) && !("annotationId" in edit))
  )
    return false;
  const insideLine = (p: Lsp.Position) => p.character <= (lines[p.line]?.length ?? -1);
  const sorted = edits.toSorted(
    (a, b) => compare(a.range.start, b.range.start) || compare(a.range.end, b.range.end),
  );
  return sorted.every(
    ({ range: { start, end } }, index) =>
      insideLine(start) &&
      insideLine(end) &&
      compare(start, end) <= 0 &&
      (index === 0 || compare(sorted[index - 1]!.range.end, start) <= 0),
  );
}

async function locations(
  root: string,
  result: Lsp.Location[] | Lsp.LocationLink[] | Lsp.Location | null,
) {
  const targets = new Map<string, string | null>();
  const output: ProjectLanguageLocation[] = [];
  for (const item of (Array.isArray(result) ? result : result ? [result] : []).slice(0, 2000)) {
    const uri = "targetUri" in item ? item.targetUri : item.uri;
    if (!targets.has(uri)) {
      targets.set(uri, null);
      if (!uri.startsWith("file:///")) continue;
      let file;
      try {
        file = NodeURL.fileURLToPath(uri);
      } catch {
        continue;
      }
      if (!inside(root, file)) continue;
      const real = await NodeFSP.realpath(file).catch(() => null);
      if (!real || !inside(root, real)) continue;
      targets.set(uri, NodePath.relative(root, real).split(NodePath.sep).join("/"));
    }
    const relativePath = targets.get(uri);
    if (relativePath)
      output.push({
        relativePath,
        range: "targetSelectionRange" in item ? item.targetSelectionRange : item.range,
      });
  }
  return output;
}

export function start(root: string, launch: Launch) {
  const child = NodeChildProcess.spawn(launch.binary, launch.args, {
    cwd: root,
    env: launch.env,
    ...languageProcessOptions,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const stop = ownLanguageProcess(child);
  const reader = new LanguageMessageReader(child.stdout);
  const connection = Lsp.createProtocolConnection(
    reader,
    new Lsp.StreamMessageWriter(child.stdin),
    undefined,
    {
      cancellationStrategy: {
        receiver: Lsp.CancellationStrategy.Message.receiver,
        sender: {
          ...Lsp.CancellationStrategy.Message.sender,
          async sendCancellation(conn, id) {
            await Lsp.CancellationStrategy.Message.sender.sendCancellation(conn, id);
            reader.cancel(id);
          },
        },
      },
    },
  );
  const rootUri = NodeURL.pathToFileURL(root).href;
  const workspaceFolders = [{ uri: rootUri, name: NodePath.basename(root) }];
  const documents = new Map<string, Document>();
  // These servers echo the URI but omit the version. Never reuse one URI across revisions.
  const revisionUri = launch.language === "yaml" || launch.language === "ansible";
  let sequence = 0;
  let inFlight = 0;
  let indexing = launch.language === "rust";
  let capabilities: Lsp.ServerCapabilities;
  let exiting: Promise<void> | undefined;
  const dispose = () => {
    if (exiting) return exiting;
    for (const document of documents.values()) document.cancelled.abort();
    documents.clear();
    connection.dispose();
    exiting = stop();
    return exiting;
  };
  child.once("error", dispose);
  child.once("exit", dispose);
  connection.onClose(dispose);
  connection.onError(dispose);
  connection.onRequest(Lsp.WorkspaceFoldersRequest.type, () => workspaceFolders);
  connection.onRequest(Lsp.ConfigurationRequest.type, ({ items }) =>
    items.map(({ section }) => languageSettings(launch.language, rootUri, section)),
  );
  connection.onRequest(Lsp.RegistrationRequest.type, () => undefined);
  if (indexing) {
    // rust-analyzer returns a full empty report until its crate graph is ready.
    connection.onNotification("experimental/serverStatus", (status: { quiescent?: boolean }) => {
      indexing = status.quiescent !== true;
      if (!indexing) {
        for (const doc of documents.values()) for (const wake of doc.waiters) wake();
      }
    });
  }
  connection.onNotification(
    Lsp.PublishDiagnosticsNotification.type,
    ({ uri, version, diagnostics }) => {
      const doc = documents.get(revisionUri ? uri.split("#", 1)[0]! : uri);
      if (!doc || doc.uri !== uri || capabilities?.diagnosticProvider) return;
      // An unversioned push can describe a previous owner of the same URI.
      if (version == null && !revisionUri) {
        if (doc.diagnostics !== undefined) return;
        doc.diagnostics = null;
      } else if (version == null || version === doc.wireVersion) {
        if (!Array.isArray(diagnostics) || !diagnostics.every(Lsp.Diagnostic.is)) {
          void dispose();
          return;
        }
        doc.diagnostics = diagnostics;
      } else return;
      doc.revision = SecureRandom.uuidV4Unsafe();
      for (const wake of doc.waiters) wake();
    },
  );
  connection.listen();
  const initialize = async () => {
    const response = await connection.sendRequest(Lsp.InitializeRequest.type, {
      processId: process.pid,
      rootUri,
      workspaceFolders,
      capabilities: {
        ...(launch.language === "rust" ? { experimental: { serverStatusNotification: true } } : {}),
        general: { positionEncodings: ["utf-16"] },
        workspace: {
          workspaceFolders: true,
          configuration: true,
          workspaceEdit: { documentChanges: true },
        },
        textDocument: {
          hover: { contentFormat: ["plaintext"] },
          diagnostic: {},
          publishDiagnostics: { versionSupport: true },
          completion: { completionItem: { snippetSupport: launch.language === "json" } },
          codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ["quickfix"] } } },
        },
      },
      ...(launch.language === "json" ? { initializationOptions: { provideFormatter: true } } : {}),
      ...(launch.language === "rust"
        ? {
            initializationOptions: {
              cargo: { buildScripts: { enable: false } },
              procMacro: { enable: false },
              checkOnSave: false,
            },
          }
        : {}),
    });
    capabilities = response.capabilities;
    if (capabilities.positionEncoding && capabilities.positionEncoding !== "utf-16") {
      throw new Error("Unsupported language server offset encoding");
    }
    await connection.sendNotification(Lsp.InitializedNotification.type, {});
  };

  const dispatch = async (
    input: ProjectLanguageInput,
    uri: string,
    doc: Document,
    token: Lsp.CancellationToken,
  ): Promise<ProjectLanguageResult> => {
    const { version, action, position, newName } = input;
    const textDocument = { uri };
    const unsupported = { version, unavailable: "unsupported" } as const;
    const incompatibleEdit = { version, unavailable: "incompatible-edit" } as const;
    if (action === "diagnostics" || action === "quickFix") {
      if (action === "quickFix" && (!position || !capabilities.codeActionProvider))
        return unsupported;
      const pull = capabilities.diagnosticProvider;
      // terraform-ls strips URI fragments and omits versions. Its formatter parses the current
      // buffer on stdin. Discard all edits and report only syntax errors tied to this request.
      if (launch.language === "terraform" && !pull && action === "diagnostics") {
        if (!capabilities.documentFormattingProvider)
          return { version, unavailable: "diagnostics-unavailable" };
        try {
          await connection.sendRequest(
            Lsp.DocumentFormattingRequest.type,
            {
              textDocument,
              options: { tabSize: 2, insertSpaces: true },
            },
            token,
          );
          return { version, diagnostics: [] };
        } catch (error) {
          if (!(error instanceof Lsp.ResponseError) || token.isCancellationRequested) throw error;
          const matches = error.message.matchAll(/^Error: ([^\r\n]+)\s+on <stdin> line (\d+)/gm);
          const lines = doc.contents.split(/\r\n|\r|\n/);
          const diagnostics = Array.from(matches)
            .slice(0, 250)
            .map((match) => {
              const line = Math.min(lines.length - 1, Math.max(0, Number(match[2]) - 1));
              return {
                message: match[1]!.slice(0, 4096),
                severity: 1,
                range: Lsp.Range.create(line, 0, line, lines[line]!.length),
              };
            });
          return diagnostics.length
            ? { version, diagnostics }
            : { version, unavailable: "diagnostics-unavailable" };
        }
      }
      const pending = {
        version,
        unavailable: "pending",
        ...(doc.keepOpen ? { diagnosticRevision: doc.revision } : {}),
      } as const;
      if (indexing) {
        await waitForDiagnostics(doc, token);
        if (token.isCancellationRequested) return { version, unavailable: "stale" };
        if (indexing) return pending;
      }
      if (pull) {
        const current = doc.revision;
        const report = await connection.sendRequest(
          Lsp.DocumentDiagnosticRequest.type,
          {
            textDocument,
            ...(pull.identifier ? { identifier: pull.identifier } : {}),
            ...(doc.resultId !== undefined ? { previousResultId: doc.resultId } : {}),
          },
          token,
        );
        if (token.isCancellationRequested || current !== doc.revision)
          return { version, unavailable: "stale" };
        if (indexing) return pending;
        if (
          report?.kind === "full" &&
          Array.isArray(report.items) &&
          report.items.every(Lsp.Diagnostic.is)
        ) {
          doc.diagnostics = report.items;
          doc.revision = SecureRandom.uuidV4Unsafe();
        } else if (report?.kind !== "unchanged" || doc.resultId === undefined) {
          return { version, unavailable: "diagnostics-unavailable" };
        }
        doc.resultId = report.resultId;
      } else if (
        doc.diagnostics === undefined ||
        (action === "diagnostics" && doc.revision === input.diagnosticRevision)
      ) {
        await waitForDiagnostics(doc, token);
        if (token.isCancellationRequested) return { version, unavailable: "stale" };
        if (doc.diagnostics === undefined) return pending;
        if (doc.revision === input.diagnosticRevision)
          return doc.keepOpen ? { version, diagnosticRevision: doc.revision } : { version };
      }
      const diagnostics = doc.diagnostics;
      if (!diagnostics) return { version, unavailable: "diagnostics-unavailable" };
      if (action === "diagnostics") {
        return {
          version,
          ...(!pull && doc.keepOpen ? { diagnosticRevision: doc.revision } : {}),
          diagnostics: diagnostics.slice(0, 250).map(({ range, message, severity }) => ({
            range,
            message: message.slice(0, 4096),
            severity: severity ?? 1,
          })),
        };
      }
      if (!position) return unsupported;
      const relevant = diagnostics.filter(
        ({ range }) => compare(range.start, position) <= 0 && compare(position, range.end) <= 0,
      );
      const range = relevant[0]?.range ?? { start: position, end: position };
      const actions = await connection.sendRequest(
        Lsp.CodeActionRequest.type,
        {
          textDocument,
          range,
          context: { diagnostics: relevant, only: ["quickfix"] },
        },
        token,
      );
      if (doc.diagnostics !== diagnostics) return { version, unavailable: "stale" };
      const lines = doc.contents.split(/\r\n|\r|\n/);
      if (actions !== null && !Array.isArray(actions)) return incompatibleEdit;
      const fixes = (actions ?? []).slice(0, 30).flatMap((action) => {
        try {
          if (!Lsp.CodeAction.is(action) || !action.edit || action.command || action.disabled)
            return [];
          const edits = localEdits(action.edit, uri, doc.wireVersion);
          return edits?.length && validEdits(edits, lines) ? [{ title: action.title, edits }] : [];
        } catch {
          // The LSP guard can throw on malformed documentChanges. Keep other valid fixes.
          return [];
        }
      });
      return actions?.length && fixes.length === 0 ? incompatibleEdit : { version, fixes };
    }
    if (action === "format" && capabilities.documentFormattingProvider) {
      const options = { tabSize: input.tabSize ?? 2, insertSpaces: input.insertSpaces ?? true };
      const edits = await connection.sendRequest(
        Lsp.DocumentFormattingRequest.type,
        { textDocument, options },
        token,
      );
      return edits && !validEdits(edits, doc.contents.split(/\r\n|\r|\n/))
        ? incompatibleEdit
        : { version, edits: edits ?? [] };
    }
    if (!position) return unsupported;
    const params = { textDocument, position };
    if (action === "hover" && capabilities.hoverProvider) {
      const hover = await connection.sendRequest(Lsp.HoverRequest.type, params, token);
      const contents = hover?.contents ?? [];
      const text = (Array.isArray(contents) ? contents : [contents])
        .map((value) => (typeof value === "string" ? value : value.value))
        .join("\n");
      return { version, hover: text.slice(0, 65536) };
    }
    if (action === "completion" && capabilities.completionProvider) {
      const result = await connection.sendRequest(Lsp.CompletionRequest.type, params, token);
      const items = Array.isArray(result) ? result : (result?.items ?? []);
      const line = doc.contents.split(/\r\n|\r|\n/, position.line + 1)[position.line];
      if (line === undefined || position.character > line.length) return unsupported;
      // tsgo sends globals in arbitrary order. Truncating before ranking drops local symbols.
      if (items.length > 500) {
        const before = line.slice(Math.max(0, position.character - 128), position.character);
        const prefix = /[\w$]+$/.exec(before)?.[0] ?? "";
        items.sort(
          (a, b) =>
            Number(b.label.startsWith(prefix)) - Number(a.label.startsWith(prefix)) ||
            (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label),
        );
      }
      return {
        version,
        completions: items
          .slice(0, 500)
          .flatMap(
            ({
              label,
              textEdit,
              insertText,
              insertTextFormat,
              detail,
              sortText,
              additionalTextEdits,
              command,
            }) => {
              if (additionalTextEdits?.length || command) return [];
              const raw = textEdit?.newText ?? insertText ?? label;
              const text =
                insertTextFormat === Lsp.InsertTextFormat.Snippet ? plainCompletion(raw) : raw;
              if (!text) return [];
              const range = textEdit && ("range" in textEdit ? textEdit.range : textEdit.replace);
              if (
                textEdit &&
                (!Lsp.Range.is(range) ||
                  range.start.line !== position.line ||
                  range.end.line !== position.line ||
                  range.start.character > position.character ||
                  range.end.character < position.character ||
                  range.end.character > line.length)
              )
                return [];
              return [
                {
                  label,
                  insertText: text,
                  ...(range ? { range } : {}),
                  ...(detail ? { detail } : {}),
                  ...(sortText ? { sortText } : {}),
                },
              ];
            },
          ),
      };
    }
    if (action === "definition" && capabilities.definitionProvider) {
      const result = await connection.sendRequest(Lsp.DefinitionRequest.type, params, token);
      return { version, locations: await locations(root, result) };
    }
    if (action === "references" && capabilities.referencesProvider) {
      const result = await connection.sendRequest(
        Lsp.ReferencesRequest.type,
        { ...params, context: { includeDeclaration: true } },
        token,
      );
      return { version, locations: await locations(root, result) };
    }
    if (action === "rename" && newName && capabilities.renameProvider) {
      const result = await connection.sendRequest(
        Lsp.RenameRequest.type,
        { ...params, newName },
        token,
      );
      const edits = result ? localEdits(result, uri, doc.wireVersion) : [];
      if (!edits) return { version, unavailable: "multiple-files" };
      return validEdits(edits, doc.contents.split(/\r\n|\r|\n/))
        ? { version, edits }
        : incompatibleEdit;
    }
    return unsupported;
  };

  const close = async (uri: string) => {
    const doc = documents.get(uri);
    if (!doc) return;
    doc.cancelled.abort();
    documents.delete(uri);
    await connection.sendNotification(Lsp.DidCloseTextDocumentNotification.type, {
      textDocument: { uri: doc.uri },
    });
  };

  const closeDocument = async (input: ProjectLanguageInput) => {
    for (const [uri, doc] of documents) {
      if (
        doc.id === input.documentId &&
        doc.cwd === input.cwd &&
        doc.relativePath === input.relativePath
      ) {
        await close(uri);
      }
    }
  };

  const request = async (
    input: ProjectLanguageInput,
    file: string,
    languageId: string,
    signal: AbortSignal,
  ): Promise<ProjectLanguageResult> => {
    const uri = NodeURL.pathToFileURL(file).href;
    const { version, documentId: id } = input;
    if (signal.aborted || exiting) return { version, unavailable: "stale" };
    const previous = documents.get(uri);
    if (previous && previous.id !== id) return { version, unavailable: "busy" };
    const contents =
      input.contents ??
      (previous?.keepOpen &&
      previous.version === version &&
      previous.cwd === input.cwd &&
      previous.relativePath === input.relativePath
        ? previous.contents
        : undefined);
    if (contents === undefined) return { version, unavailable: "stale" };
    if (
      previous &&
      (version < previous.version ||
        (version === previous.version && contents !== previous.contents))
    ) {
      return { version, unavailable: "stale" };
    }
    if (inFlight >= 16 || (!previous && documents.size >= 16))
      return { version, unavailable: "busy" };
    const changed = !previous || previous.version !== version;
    if (changed) sequence++;
    const doc: Document = changed
      ? {
          id,
          uri: revisionUri ? `${uri}#t3-${sequence}` : uri,
          cwd: input.cwd,
          relativePath: input.relativePath,
          version,
          contents,
          wireVersion: sequence,
          keepOpen: input.keepOpen === true,
          revision: SecureRandom.uuidV4Unsafe(),
          waiters: new Set(),
          cancelled: new AbortController(),
        }
      : previous;
    const cancel = new Lsp.CancellationTokenSource();
    const onAbort = () => cancel.cancel();
    const abort = AbortSignal.any([signal, doc.cancelled.signal]);
    abort.addEventListener("abort", onAbort, { once: true });
    inFlight++;
    try {
      if (changed) {
        previous?.cancelled.abort();
        documents.set(uri, doc);
        const textDocument = { uri: doc.uri, version: doc.wireVersion };
        if (previous && !revisionUri) {
          await connection.sendNotification(Lsp.DidChangeTextDocumentNotification.type, {
            textDocument,
            contentChanges: [{ text: contents }],
          });
        } else {
          // Queue both writes before a concurrent lookup can use the replacement URI.
          await Promise.all([
            previous &&
              connection.sendNotification(Lsp.DidCloseTextDocumentNotification.type, {
                textDocument: { uri: previous.uri },
              }),
            connection.sendNotification(Lsp.DidOpenTextDocumentNotification.type, {
              textDocument: { ...textDocument, languageId, text: contents },
            }),
          ]);
        }
      }
      if (signal.aborted || documents.get(uri) !== doc) return { version, unavailable: "stale" };
      const result = await dispatch(input, doc.uri, doc, cancel.token);
      if (signal.aborted || documents.get(uri) !== doc) return { version, unavailable: "stale" };
      return Buffer.byteLength(JSON.stringify(result)) <= 1024 * 1024
        ? result
        : { version, unavailable: "failed" };
    } catch (error) {
      if (!(error instanceof Lsp.ResponseError)) throw error;
      const stale =
        signal.aborted ||
        documents.get(uri) !== doc ||
        error.code === Lsp.LSPErrorCodes.ContentModified ||
        error.code === Lsp.LSPErrorCodes.ServerCancelled ||
        error.code === Lsp.LSPErrorCodes.RequestCancelled;
      return { version, unavailable: stale ? "stale" : "failed" };
    } finally {
      inFlight--;
      abort.removeEventListener("abort", onAbort);
      cancel.dispose();
      if (!doc.keepOpen && documents.get(uri) === doc) await close(uri);
    }
  };
  return {
    pid: child.pid,
    isClosed: () => exiting !== undefined,
    initialize,
    dispose,
    request,
    closeDocument,
    hasEditor: () => Array.from(documents.values()).some((doc) => doc.keepOpen),
  };
}
