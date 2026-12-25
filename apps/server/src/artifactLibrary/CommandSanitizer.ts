import { scrubFeedback } from "@t3tools/shared/telemetryScrub";

export const sanitizerVersion = 2;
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

// Accept ordinary shell words and complete quoted arguments. Never evaluate shell input.
const singleCommand =
  /^(?:[^\s"'\\\x60$;&|<>(){}\p{C}]+|"[^"\\\x60$\p{C}]*"|'[^'\p{C}]*')(?:[ \t]+(?:[^\s"'\\\x60$;&|<>(){}\p{C}]+|"[^"\\\x60$\p{C}]*"|'[^'\p{C}]*'))*$/u;
const interpreter =
  /(?:^|[\s/])(?:eval|source|(?:ba|da|z|k|fi)?sh|cmd(?:\.exe)?|powershell|pwsh|python[\d.]*|ruby|node|php|perl|exec|printenv|xargs)(?:$|\s)/iu;

const infrastructureTools = new Set([
  "ansible",
  "ansible-playbook",
  "argocd",
  "aws",
  "az",
  "azd",
  "bq",
  "docker",
  "docker-compose",
  "doctl",
  "eksctl",
  "flux",
  "gcloud",
  "gsutil",
  "helm",
  "kind",
  "kubectl",
  "kubectx",
  "kubens",
  "kustomize",
  "minikube",
  "oc",
  "oci",
  "packer",
  "podman",
  "pulumi",
  "talosctl",
  "terraform",
  "terragrunt",
  "tofu",
  "virtctl",
]);

// Match the executable after simple wrappers, never a tool mentioned in an argument.
const invocation = /^(?:(?:sudo|env|command|rtk(?:[ \t]+proxy)?)[ \t]+)*(\S+)[ \t]+/u;
const outputFilter = /^(?:awk|column|cut|grep|head|jq|rg|sed|sort|tail|tr|uniq|wc|yq)(?:\s|$)/u;

export function infrastructureCommand(input: string) {
  if (input.length > 65536 || /[\r\n]/u.test(input)) return null;
  const original = input.normalize("NFKC").trim();
  const shell = /^\/(?:usr\/)?bin\/(?:bash|zsh|sh) -lc (?:'([^']+)'|"([^"\\\x60$]+)")$/u.exec(
    original,
  );
  const line = shell?.[1] ?? shell?.[2] ?? original;
  const executable = invocation.exec(line)?.[1];
  if (!executable) return null;
  const tool = executable.replace(/^\/(?:usr\/(?:local\/)?)?bin\//u, "");
  return infrastructureTools.has(tool) ? line.replace(executable, tool) : null;
}

export function sanitizeExecution(input: string, prompt: string | null) {
  try {
    const line = infrastructureCommand(input);
    if (!line) return hidden;
    // Agents often redirect stderr or filter CLI output. Keep only the first
    // invocation and literal stderr redirects. Filter arguments may contain secrets.
    const [first, ...filters] = line.split(" | ");
    if (!first || filters.some((part) => !outputFilter.test(part) || !singleCommand.test(part)))
      return hidden;
    const action = first.replace(/ 2>(?:&1|\/dev\/null)$/u, "");
    if (!singleCommand.test(action) || interpreter.test(action)) return hidden;
    const visible = redact(action, 65536);
    const prefix = invocation.exec(visible);
    if (!prefix || !/[\p{L}\p{N}]/u.test(visible.slice(prefix[0].length).replaceAll(mask, "")))
      return hidden;
    const command = visible + first.slice(action.length) + (filters.length ? " | " + mask : "");
    const request = safeRequest(prompt);
    return {
      command,
      request,
      redacted:
        command.includes(mask) || Boolean(prompt && !request) || Boolean(request?.includes(mask)),
    };
  } catch {
    return hidden;
  }
}
