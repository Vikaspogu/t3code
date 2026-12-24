const PROMPT_LIBRARY_VARIABLES = ["branch", "project", "pr_url", "cwd"] as const;
type PromptLibraryVariableName = (typeof PROMPT_LIBRARY_VARIABLES)[number];

export interface PromptLibraryVariableContext {
  readonly branch?: string | null | undefined;
  readonly project?: string | null | undefined;
  readonly prUrl?: string | null | undefined;
  readonly cwd?: string | null | undefined;
}

export interface PromptLibrarySearchableEntry {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly body: string;
  readonly source: "user" | "project";
}

const PROMPT_VARIABLE_TOKEN_REGEX = /\{\{\s*(branch|project|pr_url|cwd)\s*\}\}/g;

export function normalizePromptLibrarySlug(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+|[-_]+$/g, "")
    .slice(0, 64);
  return normalized;
}

export function expandPromptTemplate(body: string, context: PromptLibraryVariableContext): string {
  const values: Record<PromptLibraryVariableName, string | null | undefined> = {
    branch: context.branch,
    project: context.project,
    pr_url: context.prUrl,
    cwd: context.cwd,
  };
  return body.replace(PROMPT_VARIABLE_TOKEN_REGEX, (match, rawName: string) => {
    const key = rawName as PromptLibraryVariableName;
    const raw = values[key];
    if (typeof raw !== "string") {
      return match;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : match;
  });
}

export function filterPromptLibraryEntries<T extends PromptLibrarySearchableEntry>(
  entries: ReadonlyArray<T>,
  rawQuery: string,
): ReadonlyArray<T> {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) {
    return entries;
  }
  const scored: Array<{ readonly entry: T; readonly rank: number; readonly index: number }> = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    const slug = entry.slug.toLowerCase();
    const title = entry.title.toLowerCase();
    const description = entry.description?.toLowerCase() ?? "";
    const body = entry.body.toLowerCase();
    let rank: number | null = null;
    if (slug === query) {
      rank = 0;
    } else if (slug.startsWith(query)) {
      rank = 1;
    } else if (title.startsWith(query)) {
      rank = 2;
    } else if (slug.includes(query)) {
      rank = 3;
    } else if (title.includes(query)) {
      rank = 4;
    } else if (description.includes(query) || body.includes(query)) {
      rank = 5;
    }
    if (rank !== null) {
      scored.push({ entry, rank, index });
    }
  }
  scored.sort((left, right) => left.rank - right.rank || left.index - right.index);
  return scored.map((item) => item.entry);
}
