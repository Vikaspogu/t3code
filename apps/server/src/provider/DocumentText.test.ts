// oxlint-disable effecttsgo/node-builtin-import -- writes fixture attachment files synchronously in temp directories
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import { docxFixture, docxParagraph } from "../../testkit/docxFixture.ts";
import { extractedTextPath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "./DocumentText.ts";

const layer = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-document-text-" }),
  DocumentText.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

function pdfFixture(pages: string[]) {
  const kids = pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (throw 1) >> >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${kids}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pages.flatMap((text, i) => {
      const stream = text ? `BT /F1 16 Tf 50 700 Td (${text}) Tj ET` : "";
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      ];
    }),
  ];
  let pdf = "%PDF-1.7\n";
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const [index, object] of objects.entries()) {
    xref += `${String(pdf.length).padStart(10, "0")} 00000 n \n`;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF`,
  );
}

describe("DocumentText", () => {
  it.effect("extracts visible HTML text without scripts, styles, attributes or inert content", () =>
    Effect.gen(function* () {
      const html = Buffer.from(
        '<style>hidden-rule</style><script src="ignored">throw 1</script><main>Capacity &amp; cost</main>' +
          "<template>hidden-template</template><!--hidden-comment--><svg><style>hidden-color</style></svg>",
      );
      expect(yield* DocumentText.extractArtifactText(html, ".html")).toEqual({
        status: "full",
        text: "Capacity & cost",
      });
    }),
  );

  it.effect("reads PDF page 73 and distinguishes a textless PDF from a damaged one", () =>
    Effect.gen(function* () {
      const extract = (bytes: Uint8Array) => DocumentText.extractArtifactText(bytes, ".pdf");
      const pages = Array.from({ length: 80 }, (_, i) =>
        i === 72 ? "orchardneedle" : `page${i + 1}`,
      );
      expect(yield* extract(pdfFixture(pages))).toEqual({ status: "full", text: pages.join("\n") });
      expect(yield* extract(pdfFixture([""]))).toEqual({ status: "metadata", text: "" });
      expect(yield* extract(Buffer.from("%PDF-1.7\nbroken"))).toEqual({
        status: "unavailable",
        text: "",
      });
      expect((yield* extract(new Uint8Array(16 * 1024 * 1024 + 1))).status).toBe("unavailable");
    }),
  );

  it.effect(
    "extracts a managed Office document from bytes and honors the input and output limits",
    () =>
      Effect.gen(function* () {
        const extract = DocumentText.extractArtifactText;
        const docx = docxFixture(docxParagraph("Archive capacity"));
        expect(yield* extract(docx, ".docx")).toEqual({ text: "Archive capacity", status: "full" });
        expect((yield* extract(docx, ".pptx")).status).toBe("unavailable");
        const large = Buffer.from(`start ${"図 ".repeat(1_100_000)} finish`);
        const result = yield* extract(large, ".md");
        expect(result.status).toBe("partial");
        expect(result.text.startsWith("start ")).toBe(true);
        expect(result.text.endsWith(" finish")).toBe(true);
        expect(result.text.includes("\uFFFD")).toBe(false);
        expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(4 * 1024 * 1024);
        expect((yield* extract(new Uint8Array(16 * 1024 * 1024 + 1), ".txt")).status).toBe(
          "unavailable",
        );
        expect((yield* extract(new Uint8Array([255]), ".txt")).status).toBe("unavailable");
      }),
  );

  it.effect("extracts Office files as Markdown", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "report.docx");
      const row = (...cells: string[]) =>
        `<w:tr>${cells.map((cell) => `<w:tc>${docxParagraph(cell)}</w:tc>`).join("")}</w:tr>`;
      NodeFS.writeFileSync(
        path,
        docxFixture(`<w:tbl>${row("Item", "Total")}${row("North", "12")}</w:tbl>`),
      );
      expect(NodeFS.readFileSync((yield* documents.ensure(path))!, "utf8").trim()).toBe(
        "| Item | Total |\n| --- | --- |\n| North | 12 |",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps unrelated files available during extraction", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = NodePath.join(config.attachmentsDir, "blocked.docx");
      const cached = NodePath.join(config.attachmentsDir, "cached.docx");
      NodeFS.writeFileSync(path, docxFixture(docxParagraph("Available")));
      NodeFS.writeFileSync(extractedTextPath(cached), "Cached text");
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let reads = 0;
      yield* Effect.gen(function* () {
        const documents = yield* DocumentText.DocumentText;
        const extraction = yield* documents.ensure(path).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const duplicate = yield* documents.ensure(path).pipe(Effect.forkChild);
        expect(yield* documents.ensure(path + ".png")).toBeUndefined();
        expect(yield* documents.ensure(path + ".pdf")).toBeUndefined();
        expect(yield* documents.ensure(cached)).toBe(extractedTextPath(cached));
        expect(NodeFS.readFileSync(extractedTextPath(cached), "utf8")).toBe("Cached text");
        yield* Deferred.succeed(release, undefined);
        const expected = extractedTextPath(path);
        expect(yield* Fiber.join(extraction)).toBe(expected);
        expect(yield* Fiber.join(duplicate)).toBe(expected);
        expect(yield* documents.ensure(path)).toBe(expected);
        expect(reads).toBe(1);
        expect(NodeFS.readFileSync(extractedTextPath(path), "utf8").trim()).toBe("Available");
      }).pipe(
        Effect.provide(Layer.fresh(DocumentText.layer)),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) =>
            file === path
              ? Effect.gen(function* () {
                  reads++;
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                  return yield* fs.stat(file);
                })
              : fs.stat(file),
        }),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("extracts two documents at once and frees a slot when one is interrupted", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const [first, second, third] = ["first", "second", "third"].map((name) =>
        NodePath.join(config.attachmentsDir, `${name}.docx`),
      );
      NodeFS.writeFileSync(first!, docxFixture(docxParagraph("First")));
      NodeFS.writeFileSync(second!, "invalid document");
      NodeFS.writeFileSync(third!, docxFixture(docxParagraph("Third")));
      const started = yield* Queue.unbounded<string>();
      const releases = new Map<string, Deferred.Deferred<void>>();
      for (const path of [first!, second!, third!])
        releases.set(path, yield* Deferred.make<void>());
      yield* Effect.gen(function* () {
        const documents = yield* DocumentText.DocumentText;
        const leaving = yield* documents.ensure(first!).pipe(Effect.forkChild);
        const staying = yield* documents.ensure(first!).pipe(Effect.forkChild);
        const freed = yield* documents.ensure(second!).pipe(Effect.forkChild);
        expect(new Set([yield* Queue.take(started), yield* Queue.take(started)])).toEqual(
          new Set([first, second]),
        );
        const waiting = yield* documents.ensure(third!).pipe(Effect.forkChild);
        yield* Fiber.interrupt(leaving);
        yield* Fiber.interrupt(freed);
        expect(yield* Queue.take(started)).toBe(third);
        yield* Deferred.succeed(releases.get(first!)!, undefined);
        yield* Deferred.succeed(releases.get(third!)!, undefined);
        expect(yield* Fiber.join(staying)).toBe(extractedTextPath(first!));
        expect(yield* Fiber.join(waiting)).toBe(extractedTextPath(third!));
        expect(yield* Queue.size(started)).toBe(0);
        expect(NodeFS.existsSync(extractedTextPath(second!))).toBe(false);
        expect(
          NodeFS.readdirSync(config.attachmentsDir).filter((file) => file.endsWith(".part")),
        ).toEqual([]);
      }).pipe(
        Effect.provide(Layer.fresh(DocumentText.layer)),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          // An async probe can let `staying` join only after `leaving` cancelled the lookup.
          exists: (file) => Effect.sync(() => NodeFS.existsSync(file)),
          stat: (file) =>
            Effect.gen(function* () {
              yield* Queue.offer(started, file);
              yield* Deferred.await(releases.get(file)!);
              return yield* fs.stat(file);
            }),
        }),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("limits the child heap", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const probeExecutable = NodePath.join(config.attachmentsDir, "heap-probe.mjs");
      NodeFS.writeFileSync(
        probeExecutable,
        '#!/usr/bin/env node\nimport * as v8 from "node:v8";\nprocess.stdout.write(String(v8.getHeapStatistics().heap_size_limit));\n',
      );
      yield* fs.chmod(probeExecutable, 0o755);
      const path = NodePath.join(config.attachmentsDir, "heap.docx");
      NodeFS.writeFileSync(path, docxFixture(docxParagraph("hello")));
      const extracted = yield* Effect.gen(function* () {
        return yield* (yield* DocumentText.DocumentText).ensure(path);
      }).pipe(
        Effect.provide(Layer.fresh(DocumentText.layer)),
        Effect.provideService(HostProcess.ExecutablePath, probeExecutable),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Environment, {
          ...process.env,
          NODE_OPTIONS: "--max-old-space-size=1024",
        }),
      );
      expect(extracted).toBe(extractedTextPath(path));
      const heapLimit = Number(NodeFS.readFileSync(extractedTextPath(path), "utf8"));
      expect(heapLimit).toBeGreaterThan(192 * 1024 * 1024);
      // Newer V8 versions reserve up to 192 MiB for the young generation as well.
      expect(heapLimit).toBeLessThanOrEqual(384 * 1024 * 1024);
    }).pipe(Effect.provide(layer)),
  );
});
