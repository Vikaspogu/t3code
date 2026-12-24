import { scrubFeedback } from "@t3tools/shared/telemetryScrub";

export const sanitizerVersion = 1;
const mask = "[redacted]";
const hidden = { command: null, request: null, redacted: true };
const sensitive =
  /(?:^|\s|["'=:])(?:\S*(?:secret|password|passwd|passphrase|credential|token|api[-_]?key|access[-_]?key|subscription[-_]?key|private[-_]?key|auth(?:orization)?|bearer|cookie|signature|[-_]key\b|key[-_]?file|kubeconfig|\.env(?:\b|_)|\.netrc|\.npmrc|\.ssh|id_rsa|\.pem\b)\S*|--(?:key|pass|user|header|data|cert|config|from-file|from-literal)\b|-(?:[pPuHhKbd]|[a-zA-Z]+[pPuH])\S*|(?:[A-Za-z_]\w*|key)\s*[:=]|\S*(?::\/\/|@)\S*)[^\n]*/giu;

function redact(text: string, length: number) {
  return scrubFeedback(text.replace(/\s+/gu, " "), [], length)
    .replace(sensitive, " " + mask)
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
}

export function safeLabel(text: string | null) {
  if (!text || /-----BEGIN |\x60{3}|\\[\r\n]/u.test(text)) return "";
  const prose = text
    .normalize("NFKC")
    .replace(/\r\n?/gu, "\n")
    .replace(/\p{Cf}/gu, "");
  // Drop the rest of a risky line without discarding the surrounding request
  // or ordinary technical terms like "Token refresh" and "primary key".
  return scrubFeedback(prose, [], 2048)
    .replace(/\S*(?::\/\/|@)\S*/gu, " ")
    .replace(
      /\b(?:authorization|bearer|password|passwd|api[-_ ]?key|credentials?)\b\s*[^\n]*/giu,
      " ",
    )
    .replace(/\b[\w-]*(?:token|secret|key|pass)\b["']?\s*[:=]\s*[^\n]*/giu, " ")
    .replace(/(?:[\w-]+\s*=|--\w|[\\$|<>{}~])[^\n]*/gu, " ")
    .replaceAll(mask, " ")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
}

export function safeRequest(prompt: string | null) {
  if (!prompt || prompt.length > 8192) return null;
  const prose = prompt.normalize("NFKC").trim();
  if (/-----BEGIN |\x60{3}|[\\$|<>{}\p{Cf}]/iu.test(prose)) return null;
  return redact(prose, 8192) || null;
}

// Accept ordinary shell words and complete quoted arguments. We never try to
// evaluate a script, interpolation, redirection, or an interpreter's payload.
const singleCommand =
  /^(?:[^\s"'\\\x60$;&|<>(){}\p{C}]+|"[^"\\\x60$\p{C}]*"|'[^'\p{C}]*')(?:[ \t]+(?:[^\s"'\\\x60$;&|<>(){}\p{C}]+|"[^"\\\x60$\p{C}]*"|'[^'\p{C}]*'))*$/u;
const interpreter =
  /(?:^|[\s/])(?:eval|source|(?:ba|da|z|k|fi)?sh|cmd(?:\.exe)?|powershell|pwsh|python[\d.]*|ruby|node|php|perl|exec|printenv|xargs)(?:$|\s)/iu;

export function sanitizeExecution(input: string, prompt: string | null) {
  try {
    if (input.length > 65536 || /[\r\n]/u.test(input)) return hidden;
    const original = input.normalize("NFKC").trim();
    const shell = /^\/(?:usr\/)?bin\/(?:bash|zsh|sh) -lc (?:'([^']+)'|"([^"\\\x60$]+)")$/u.exec(
      original,
    );
    const line = shell?.[1] ?? shell?.[2] ?? original;
    if (
      !singleCommand.test(line) ||
      interpreter.test(line) ||
      /["']/u.test(line.split(/\s/u, 1)[0] ?? "")
    )
      return hidden;
    const command = redact(line, 65536);
    const request = safeRequest(prompt);
    return {
      command: command || null,
      request: request || null,
      redacted:
        !command ||
        command.includes(mask) ||
        Boolean(prompt && !request) ||
        Boolean(request?.includes(mask)),
    };
  } catch {
    return hidden;
  }
}
