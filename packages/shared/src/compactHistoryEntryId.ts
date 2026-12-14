import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

export const MAX_INLINE_HISTORY_ENTRY_ID_LENGTH = 512;
export const MAX_INLINE_HISTORY_URL_ENTRY_ID_LENGTH = 256;
export const COMPACT_HISTORY_ENTRY_ID_PREFIX = "sha256:";
const COMPACT_HISTORY_ENTRY_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function isCompactHistoryEntryId(id: string): boolean {
  return COMPACT_HISTORY_ENTRY_ID_PATTERN.test(id);
}

export function hashHistoryEntryId(id: string): string {
  return `${COMPACT_HISTORY_ENTRY_ID_PREFIX}${bytesToHex(sha256(utf8ToBytes(id)))}`;
}

export function compactHistoryEntryId(id: string): string {
  return isCompactHistoryEntryId(id) || id.length <= MAX_INLINE_HISTORY_ENTRY_ID_LENGTH
    ? id
    : hashHistoryEntryId(id);
}

export function compactHistoryUrlEntryId(id: string): string {
  return isCompactHistoryEntryId(id) || id.length <= MAX_INLINE_HISTORY_URL_ENTRY_ID_LENGTH
    ? id
    : hashHistoryEntryId(id);
}

export function matchesHistoryEntryId(candidateId: string, queryId: string): boolean {
  if (!isCompactHistoryEntryId(queryId)) return candidateId === queryId;
  return candidateId === queryId || hashHistoryEntryId(candidateId) === queryId;
}
