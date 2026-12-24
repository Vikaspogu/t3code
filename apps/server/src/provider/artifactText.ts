import * as NodeBuffer from "node:buffer";

export const MAX_ARTIFACT_INPUT = 16 * 1024 * 1024;
export const MAX_ARTIFACT_TEXT = 4 * 1024 * 1024;
export interface ArtifactText {
  readonly text: string;
  readonly status: "full" | "partial" | "metadata" | "unavailable";
}

export function boundedText(bytes: Uint8Array, partial = false): ArtifactText {
  if (bytes.includes(0) || !NodeBuffer.isUtf8(bytes)) return { status: "unavailable", text: "" };
  const decoder = new TextDecoder();
  if (bytes.length <= MAX_ARTIFACT_TEXT)
    return { status: partial ? "partial" : "full", text: decoder.decode(bytes) };
  // Sample the entire file, reserving room for separators and avoiding split UTF-8 sequences.
  const count = 16;
  const width = MAX_ARTIFACT_TEXT / count - 1;
  const parts = Array.from({ length: count }, (_, i) => {
    let start = Math.floor((i * (bytes.length - width)) / (count - 1));
    let end = start + width;
    while ((bytes[start]! & 0xc0) === 0x80) start++;
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    return decoder.decode(bytes.subarray(start, end));
  });
  return { status: "partial", text: parts.join("\n") };
}

export async function readArtifactText(extension: string): Promise<ArtifactText> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Invalid document data");
    size += chunk.length;
    if (size > MAX_ARTIFACT_INPUT) throw new Error("Document exceeds input limit");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (extension === ".pdf") return pdfText(bytes);
  if (extension === ".html" || extension === ".htm") return htmlText(bytes);
  const { parseOfficeText } = await import("./officeText.ts");
  const { text, truncated, missingResults } = await parseOfficeText(
    bytes,
    extension,
    2 * MAX_ARTIFACT_TEXT,
  );
  return boundedText(Buffer.from(text), truncated || missingResults);
}

async function htmlText(bytes: Buffer): Promise<ArtifactText> {
  const { parse } = await import("parse5");
  const root = parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const stack: import("parse5").DefaultTreeAdapterTypes.Node[] = [root];
  const parts: string[] = [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node && ["script", "style", "template", "noscript"].includes(node.tagName))
      continue;
    if ("value" in node) parts.push(node.value);
    if ("childNodes" in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
    }
  }
  return boundedText(Buffer.from(parts.join(" ")));
}

async function pdfText(bytes: Buffer): Promise<ArtifactText> {
  // Runtimes without network permissions cannot safely parse untrusted PDFs.
  if (
    !process.allowedNodeEnvironmentFlags.has("--allow-net") ||
    process.permission?.has("net") !== false
  ) {
    return { status: "metadata", text: "" };
  }
  // Register the in-process PDF.js worker explicitly. SEA cannot load a worker from disk.
  // @ts-expect-error PDF.js ships the worker entry point without a declaration.
  await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({
    data: new Uint8Array(bytes),
    verbosity: 0,
    enableXfa: false,
    useWorkerFetch: false,
    useWasm: false,
    stopAtErrors: true,
    disableFontFace: true,
  });
  try {
    const doc = await task.promise;
    const pages: string[] = [];
    let size = 0;
    let partial = false;
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const { items } = await page.getTextContent();
      const text = items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .trim();
      page.cleanup();
      if (!text) continue;
      pages.push(text);
      size += Buffer.byteLength(text) + 1;
      // Compact in batches so large documents stay bounded and later pages remain searchable.
      if (size > 2 * MAX_ARTIFACT_TEXT) {
        const sample = boundedText(Buffer.from(pages.join("\n")));
        pages.length = 0;
        pages.push(sample.text);
        size = Buffer.byteLength(sample.text);
        partial = true;
      }
    }
    if (pages.length === 0) return { status: "metadata", text: "" };
    return boundedText(Buffer.from(pages.join("\n")), partial);
  } finally {
    await task.destroy();
  }
}
