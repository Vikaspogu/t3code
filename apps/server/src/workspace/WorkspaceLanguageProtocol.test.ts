// oxlint-disable effecttsgo/node-builtin-import -- these fixtures exercise the Node stdio adapter against a real child.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import type { ProjectLanguageInput } from "@t3tools/contracts";

import { LanguageMessageReader, resolveLaunch, start } from "./WorkspaceLanguageProtocol.ts";

const rpc = NodeModule.createRequire(import.meta.url).resolve(
  "vscode-languageserver-protocol/node.js",
);

async function fixture(script: string, language = "python") {
  const session = start(process.cwd(), {
    binary: process.execPath,
    args: [
      "-e",
      `
        const lsp = require(${JSON.stringify(rpc)});
        const connection = lsp.createProtocolConnection(process.stdin, process.stdout);
        const range = lsp.Range.create(0, 0, 0, 1);
        const problem = { range, message: "missing field" };
        const publish = ({ uri, version }, diagnostics) =>
          connection.sendNotification("textDocument/publishDiagnostics", { uri, version, diagnostics });
        ${script}
        connection.listen();
      `,
    ],
    env: {},
    language,
  });
  try {
    await session.initialize();
  } catch (error) {
    await session.dispose();
    throw error;
  }
  const input = {
    cwd: process.cwd(),
    relativePath: "MixedCase.py",
    documentId: "one",
    version: 1,
    action: "diagnostics",
    contents: "x",
    keepOpen: true,
  } as const;
  const request = (
    options: Partial<ProjectLanguageInput> = {},
    signal = new AbortController().signal,
  ) =>
    session.request(
      { ...input, ...options },
      NodePath.resolve(input.relativePath),
      language,
      signal,
    );
  return { session, input, request, [Symbol.asyncDispose]: () => session.dispose() };
}

const hover = { action: "hover", position: { line: 0, character: 0 } } as const;

it("follows versioned corrections and clears after the first publication", async () => {
  await using host = await fixture(`
    let doc;
    let count = 0;
    connection.onRequest("initialize", () => ({ capabilities: { hoverProvider: true } }));
    connection.onNotification("textDocument/didOpen", ({ textDocument }) => {
      doc = textDocument;
      return publish(doc, []);
    });
    connection.onRequest("textDocument/hover", async () => {
      await publish(doc, ++count === 1 ? [problem] : []);
      return null;
    });
  `);
  const first = await host.request();
  expect(first.diagnostics).toEqual([]);
  const deadline = new AbortController();
  using _timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const waiting = host.request({ diagnosticRevision: first.diagnosticRevision! });
  deadline.abort();
  const quiet = await waiting;
  expect(quiet).toEqual({ version: first.version, diagnosticRevision: first.diagnosticRevision });
  await host.request(hover);
  const second = await host.request({ diagnosticRevision: quiet.diagnosticRevision! });
  expect(second.diagnostics?.[0]?.message).toBe("missing field");
  expect(second.diagnosticRevision).not.toBe(first.diagnosticRevision);
  const clear = host.request({ diagnosticRevision: second.diagnosticRevision! });
  await host.request(hover);
  expect((await clear).diagnostics).toEqual([]);
});

it("retains a pull report on unchanged and never treats a missing report as clean", async () => {
  await using host = await fixture(`
    let count = 0;
    connection.onRequest("initialize", () => ({ capabilities: { diagnosticProvider: {} } }));
    connection.onRequest("textDocument/diagnostic", ({previousResultId}) =>
      ++count === 1
        ? { kind: "full", resultId: "one", items: [problem] }
        : { kind: "unchanged", resultId: previousResultId ?? "other" });
  `);
  const first = await host.request();
  expect(first.diagnostics?.[0]?.message).toBe("missing field");
  expect(await host.request()).toEqual(first);
  expect((await host.request({ version: 2, contents: "y" })).diagnostics).toBeUndefined();
});

it("bounds fragmented stdio headers and declared bodies before decoding", () => {
  const stream = new NodeStream.PassThrough();
  const reader = new LanguageMessageReader(stream);
  const messages: unknown[] = [];
  const errors: Error[] = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));
  const notification = { jsonrpc: "2.0", method: "server/ready", params: { label: "è" } };
  const body = JSON.stringify(notification);
  const frame = Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  for (const byte of frame) stream.write(Buffer.of(byte));
  stream.write(Buffer.concat([frame, frame]));
  expect(messages).toEqual([notification, notification, notification]);
  expect(errors).toEqual([]);
  stream.write("Content-Length: 8388609\r\n\r\n");
  expect(errors).toHaveLength(1);
  stream.destroy();
  reader.dispose();
  for (const bad of [
    "x".repeat(8193),
    "Content-Length: 5\r\nContent-Length: 7\r\n\r\n",
    "Content-Length: 3\r\n\r\nabc",
  ]) {
    const source = new NodeStream.PassThrough();
    const invalid = new LanguageMessageReader(source);
    const failure = vi.fn();
    invalid.onError(failure);
    invalid.listen((message) => messages.push(message));
    source.write(bad);
    expect(failure).toHaveBeenCalledOnce();
    source.destroy();
    invalid.dispose();
  }
  expect(messages).toHaveLength(3);
});

it.each(["yaml", "ansible"])(
  "isolates unversioned %s reports across edits and reopens",
  async (language) => {
    await using host = await fixture(
      `
    let first, current;
    connection.onRequest("initialize", () => ({ capabilities: { hoverProvider: true } }));
    connection.onNotification("textDocument/didOpen", async ({ textDocument: {uri,text} }) => {
      first ??= uri;
      current = uri;
      await publish({uri}, text === "x" ? [problem] : []);
    });
    connection.onRequest("textDocument/hover", async ({textDocument}) => {
      await publish({uri:first}, [problem]);
      return { contents: current === textDocument.uri ? "opened" : "missing" };
    });
  `,
      language,
    );
    expect((await host.request()).diagnostics?.[0]?.message).toBe("missing field");
    const fixed = { version: 2, contents: "ok" };
    const [report, lookup] = await Promise.all([
      host.request(fixed),
      host.request({ ...fixed, ...hover }),
    ]);
    expect(lookup.hover).toBe("opened");
    expect(report.diagnostics).toEqual([]);
    expect((await host.request(fixed)).diagnostics).toEqual([]);
    await host.session.closeDocument(host.input);
    const reopened = { documentId: "next", contents: "ok" };
    expect((await host.request(reopened)).diagnostics).toEqual([]);
    await host.request({ ...reopened, ...hover });
    expect((await host.request(reopened)).diagnostics).toEqual([]);
  },
);

it("checks Terraform syntax against the current buffer without applying formatting or trusting late pushes", async () => {
  await using host = await fixture(
    `
    let count = 0;
    connection.onRequest("initialize", () => ({ capabilities: { documentFormattingProvider: true } }));
    connection.onNotification("textDocument/didOpen", ({textDocument}) => publish({uri:textDocument.uri}, []));
    connection.onRequest("textDocument/formatting", () => {
      if (++count === 1) throw new lsp.ResponseError(-32098, "exit status 2\\n\\nError: Unclosed block\\n\\n  on <stdin> line 2:");
      if (count === 2) return [{ range, newText:"not a diagnostic" }];
      throw new lsp.ResponseError(-32098, "formatter missing");
    });
  `,
    "terraform",
  );
  const result = await host.request({ contents: "\nx" });
  expect(result.diagnostics?.[0]).toMatchObject({
    message: "Unclosed block",
    range: { start: { line: 1 } },
  });
  expect(await host.request({ version: 2, contents: "fixed" })).toEqual({
    version: 2,
    diagnostics: [],
  });
  expect((await host.request({ version: 3, contents: "other" })).unavailable).toBe(
    "diagnostics-unavailable",
  );
});

it("keeps safe JSON property completions as plain text", async () => {
  await using host = await fixture(
    `
    connection.onRequest("initialize", ({capabilities}) => ({
      capabilities: { completionProvider: capabilities.textDocument.completion.completionItem.snippetSupport && {} }
    }));
    connection.onRequest("textDocument/completion", () => [
      { label:"bucket", insertTextFormat:2, insertText:'"bucket": "$1"' },
      { label:"variable", insertTextFormat:2, insertText:"$CLIPBOARD" },
      { label:"command", insertTextFormat:2, insertText:"property", command:{command:"run"} }
    ]);
  `,
    "json",
  );
  const result = await host.request({ ...hover, action: "completion" });
  expect(result.completions).toEqual([{ label: "bucket", insertText: '"bucket": ""' }]);
});

it("rejects unversioned and late reports after replacing the same URI", async () => {
  await using host = await fixture(`
    let previous;
    connection.onRequest("initialize", () => ({ capabilities: { hoverProvider: true } }));
    connection.onNotification("textDocument/didOpen", async ({ textDocument }) => {
      if (previous) {
        await publish(previous, []);
        await publish(textDocument, [problem]);
      } else {
        previous = textDocument;
        await publish({uri:textDocument.uri}, []);
      }
    });
    connection.onRequest("textDocument/hover", async () => {
      await publish(previous, []);
      await publish({uri:previous.uri}, []);
      return { contents: "hover still works" };
    });
  `);
  expect((await host.request()).unavailable).toBe("diagnostics-unavailable");
  await host.session.closeDocument(host.input);
  const reopened = { documentId: "second" };
  const latest = await host.request(reopened);
  expect(latest.diagnostics?.[0]?.message).toBe("missing field");
  expect((await host.request({ ...reopened, ...hover })).hover).toBe("hover still works");
  expect(await host.request(reopened)).toEqual(latest);
});

it("does not declare a file clean before rust-analyzer finishes indexing", async () => {
  await using host = await fixture(
    `
    let ready = false;
    connection.onRequest("initialize", () => ({ capabilities: { diagnosticProvider: {}, hoverProvider: true } }));
    connection.onRequest("textDocument/diagnostic", () => ({ kind: "full", items: ready ? [problem] : [] }));
    connection.onRequest("textDocument/hover", async () => {
      ready = true;
      await connection.sendNotification("experimental/serverStatus", { quiescent: true });
      return null;
    });
  `,
    "rust",
  );
  const report = host.request();
  await host.request(hover);
  expect((await report).diagnostics?.[0]?.message).toBe("missing field");
});

it("releases missing reports and ignored cancellations without restarting", async () => {
  await using host = await fixture(`
    connection.onRequest("initialize", () => ({ capabilities: { hoverProvider: true } }));
    connection.onRequest("textDocument/hover", ({position}) =>
      position.character === 1 ? new Promise(() => {}) : { contents: "ready" });
  `);
  await host.request(hover);
  const deadline = new AbortController();
  using _timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const waiting = host.request();
  deadline.abort();
  const pending = await waiting;
  expect(pending.unavailable).toBe("pending");
  expect(pending.diagnostics).toBeUndefined();
  const controller = new AbortController();
  const withheld = host.request(
    { ...hover, position: { line: 0, character: 1 } },
    controller.signal,
  );
  await host.request(hover);
  controller.abort();
  expect((await withheld).unavailable).toBe("stale");
  expect((await host.request(hover)).hover).toBe("ready");
});

it("rejects commands, foreign files, invalid edits and escaping definition targets", async () => {
  await using host = await fixture(`
    connection.onRequest("initialize", () => ({ capabilities: { codeActionProvider: true, definitionProvider: true, renameProvider: true, documentFormattingProvider: true } }));
    connection.onNotification("textDocument/didOpen", ({ textDocument }) => publish(textDocument, [problem]));
    const edits = [{ range, newText:"ok" }];
    const foreign = "file:///outside.ts";
    let requests = 0;
    connection.onRequest("textDocument/codeAction", ({textDocument:{uri}}) => {
      const rejected = [
        { title:"command", command:{ title:"run", command:"run" }, edit: { changes: { [uri]: edits } } },
        { title:"foreign", edit:{ changes: { [uri]: edits, [foreign]: edits } } },
        { title:"overlap", edit:{ changes: { [uri]: [...edits,...edits] } } },
        { title:"disabled", disabled:{ reason:"unavailable" }, edit:{ changes: { [uri]: edits } } },
        { title:"malformed", edit:{ documentChanges:[null] } },
      ];
      if (++requests === 1) return [{ title:"safe", edit: { changes: { [uri]: edits } } }, ...rejected];
      return requests === 2 ? rejected : [];
    });
    connection.onRequest("textDocument/rename", ({textDocument:{uri}}) => ({ changes: { [uri]: edits, [foreign]: edits } }));
    connection.onRequest("textDocument/formatting", () => [...edits, { range: lsp.Range.create(8,0,8,1), newText:"!" }]);
    connection.onRequest("textDocument/definition", () => [
      { uri:foreign, range }, { uri:"file://host/share", range }, { uri:"file:///broken%2Fname", range },
    ]);
  `);
  const position = hover.position;
  const quickFix = { action: "quickFix", position } as const;
  const reply = await host.request(quickFix);
  expect(reply.fixes?.map((fix) => fix.title)).toEqual(["safe"]);
  expect(await host.request(quickFix)).toEqual({ version: 1, unavailable: "incompatible-edit" });
  expect(await host.request(quickFix)).toEqual({ version: 1, fixes: [] });
  expect((await host.request({ action: "rename", position, newName: "next" })).unavailable).toBe(
    "multiple-files",
  );
  expect(await host.request({ action: "format" })).toEqual({
    version: 1,
    unavailable: "incompatible-edit",
  });
  expect((await host.request({ action: "definition", position })).locations).toEqual([]);
});

it("keeps workspace executables and insecure directories out of the host toolchain", async () => {
  const root = process.cwd();
  const binary = NodePath.join(root, "tools", "pyright-langserver");
  const host = {
    PATH: [".", root, NodePath.join(root, "tools"), NodePath.dirname(process.execPath)].join(
      NodePath.delimiter,
    ),
  };
  const launch = await resolveLaunch(
    root,
    "python",
    host,
    "linux",
    "x64",
    async (_command, _platform, env) => {
      expect(env.PATH?.split(NodePath.delimiter)).not.toContain(root);
      return binary;
    },
  );
  expect(launch).toBeUndefined();
});

it("settles outstanding reports when a language server exits during indexing", async () => {
  await using host = await fixture(`
    connection.onRequest("initialize", () => ({ capabilities: { hoverProvider: true } }));
    connection.onRequest("textDocument/hover", () => process.exit(0));
  `);
  const [report, symbol] = await Promise.all([host.request(), host.request(hover)]);
  expect(report.diagnostics).toBeUndefined();
  expect(symbol.hover).toBeUndefined();
  expect(host.session.isClosed()).toBe(true);
});

it("keeps high priority completions when a server returns globals in arbitrary order", async () => {
  await using host = await fixture(`
    connection.onRequest("initialize", () => ({ capabilities: { completionProvider: {} } }));
    connection.onRequest("textDocument/completion", () => [
      ...Array.from({length: 500}, (_, i) => ({ label: "global" + i, sortText: "15" })),
      { label:"answer", sortText:"11" },
      { label:"unsafe", sortText:"10", textEdit: { newText: "bad", range: lsp.Range.create(0,0,8,1) } }
    ]);
  `);
  const answer = await host.request({ action: "completion", position: hover.position });
  const labels = answer.completions?.map((item) => item.label);
  expect(labels).toContain("answer");
  expect(labels).not.toContain("unsafe");
});
