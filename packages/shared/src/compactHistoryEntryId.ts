import { sha256 } from "@noble/hashes/sha2";

export const MAX_INLINE_HISTORY_ENTRY_ID_LENGTH = 1_024;
export const MAX_RAW_HISTORY_QUERY_ENTRY_ID_LENGTH = 4_096;
export const COMPACT_HISTORY_ENTRY_ID_PREFIX = "sha256:";
const COMPACT_HISTORY_ENTRY_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sha256Hex(value: string): string {
  return Array.from(sha256(encoder.encode(value)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function isCompactHistoryEntryId(id: string): boolean {
  return COMPACT_HISTORY_ENTRY_ID_PATTERN.test(id);
}

export function hashHistoryEntryId(id: string): string {
  return `${COMPACT_HISTORY_ENTRY_ID_PREFIX}${sha256Hex(id)}`;
}

export function compactHistoryEntryId(id: string): string {
  return isCompactHistoryEntryId(id) || id.length <= MAX_INLINE_HISTORY_ENTRY_ID_LENGTH
    ? id
    : hashHistoryEntryId(id);
}

export function matchesHistoryEntryId(candidateId: string, queryId: string): boolean {
  if (!isCompactHistoryEntryId(queryId)) return candidateId === queryId;
  return candidateId === queryId || hashHistoryEntryId(candidateId) === queryId;
}

export function cursorSupportsCompactAnchor(cursor: string): boolean {
  if (cursor.length === 0 || cursor.length > MAX_RAW_HISTORY_QUERY_ENTRY_ID_LENGTH) {
    return false;
  }
  try {
    const normalized = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
    const parsed: unknown = JSON.parse(decoder.decode(bytes));
    if (typeof parsed !== "object" || parsed === null) return false;
    const record = parsed as Record<string, unknown>;
    return record.ca === true || typeof record.ao === "number";
  } catch {
    return false;
  }
}

export function resolveHistoryQueryThroughEntryId(input: {
  readonly cursor: string;
  readonly throughEntryId: string;
  readonly isWorkView: boolean;
}): string {
  if (
    input.throughEntryId.length > MAX_RAW_HISTORY_QUERY_ENTRY_ID_LENGTH ||
    (input.isWorkView && cursorSupportsCompactAnchor(input.cursor))
  ) {
    return compactHistoryEntryId(input.throughEntryId);
  }
  return input.throughEntryId;
}
