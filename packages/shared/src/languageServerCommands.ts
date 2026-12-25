import { fileBasename, isHostPath } from "./path.ts";

function isAnsibleYaml(relativePath: string, name: string) {
  if (/^(?:playbook|(?:.*\.)?ansible)\.ya?ml$/.test(name)) return true;
  // A host username or checkout directory must not turn ordinary YAML into an Ansible playbook.
  if (isHostPath(relativePath)) return false;
  return /(?:^|\/)(?:ansible|playbooks|group_vars|host_vars|roles\/[^/]+\/(?:tasks|handlers|defaults|vars|meta))\//i.test(
    relativePath.replaceAll("\\", "/"),
  );
}

export function languageIdForPath(relativePath: string) {
  const name = fileBasename(relativePath).toLowerCase();
  if (/^\.(?:bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile)$/.test(name))
    return "shellscript";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return undefined;
  switch (name.slice(dot + 1)) {
    case "tsx":
      return "typescriptreact";
    case "jsx":
      return "javascriptreact";
    case "ts":
    case "mts":
    case "cts":
      return "typescript";
    case "js":
    case "mjs":
    case "cjs":
      return "javascript";
    case "py":
    case "pyi":
      return "python";
    case "go":
      return "go";
    case "rs":
      return "rust";
    case "yaml":
    case "yml":
      return isAnsibleYaml(relativePath, name) ? "ansible" : "yaml";
    case "sh":
    case "bash":
      return "shellscript";
    case "json":
      return /^(?:ts|js)config(?:\..+)?\.json$/.test(name) ||
        /(?:^|[\\/])\.vscode[\\/][^\\/]+$/i.test(relativePath)
        ? "jsonc"
        : "json";
    case "jsonc":
      return "jsonc";
    case "tf":
      return "terraform";
    case "tfvars":
      return "terraform-vars";
    default:
      return undefined;
  }
}

export function languageForPath(relativePath: string) {
  const id = languageIdForPath(relativePath);
  if (id === "typescriptreact") return "typescript";
  if (id === "javascriptreact") return "javascript";
  if (id === "shellscript") return "bash";
  if (id === "jsonc") return "json";
  if (id === "terraform-vars") return "terraform";
  return id;
}

export function languageServerCommands(
  language: string,
): ReadonlyArray<readonly [string, ...string[]]> {
  switch (language) {
    case "javascript":
    case "typescript":
      return [
        ["tsgo", "--lsp", "--stdio"],
        ["typescript-language-server", "--stdio"],
      ];
    case "python":
      return [
        ["pyright-langserver", "--stdio"],
        ["basedpyright-langserver", "--stdio"],
      ];
    case "go":
      return [["gopls"]];
    case "rust":
      return [["rust-analyzer"]];
    case "yaml":
      return [["yaml-language-server", "--stdio"]];
    case "ansible":
      return [["ansible-language-server", "--stdio"]];
    case "bash":
      return [["bash-language-server", "start"]];
    case "json":
      return [["vscode-json-language-server", "--stdio"]];
    case "terraform":
      return [["terraform-ls", "serve"]];
    default:
      return [];
  }
}
