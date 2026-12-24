export function languageIdForPath(relativePath: string) {
  const dot = relativePath.lastIndexOf(".");
  if (dot < 0) return undefined;
  switch (relativePath.slice(dot + 1).toLowerCase()) {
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
    default:
      return undefined;
  }
}

export function languageForPath(relativePath: string) {
  const id = languageIdForPath(relativePath);
  if (id === "typescriptreact") return "typescript";
  if (id === "javascriptreact") return "javascript";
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
    default:
      return [];
  }
}
