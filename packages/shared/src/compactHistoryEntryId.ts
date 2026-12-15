import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

export const MAX_INLINE_HISTORY_ENTRY_ID_LENGTH = 512;
export const MAX_INLINE_HISTORY_URL_ENTRY_ID_LENGTH = 512;
export const MAX_INLINE_HISTORY_URL_ENCODED_LENGTH = 1_536;
export const MAX_LEGACY_HISTORY_URL_ENTRY_ID_LENGTH = 4_096;
export const MAX_LEGACY_HISTORY_URL_ENCODED_LENGTH = 16_384;
export const COMPACT_HISTORY_ENTRY_ID_PREFIX = "~th1:";
export const LITERAL_HISTORY_ENTRY_ID_ESCAPE_PREFIX = "~thraw:";
export const COMPACT_HISTORY_PREFIX_CODE_POINTS = 96;
export const COMPACT_HISTORY_SUFFIX_CODE_POINTS = 32;

const COMPACT_HISTORY_ENTRY_ID_PATTERN =
  /^~th1:([0-9a-f]+):([0-9a-f]{64}):([A-Za-z0-9_-]*):([A-Za-z0-9_-]*)$/;
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface ParsedCompactHistoryEntryId {
  readonly utf8ByteLength: number;
  readonly sha256Hex: string;
  readonly prefix: string;
  readonly prefixUpperBound: string | null;
  readonly suffix: string;
  readonly suffixUtf8ByteLength: number;
  readonly suffixHexUpper: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let out = "";
  let index = 0;
  while (index + 2 < bytes.length) {
    const triple = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    out +=
      BASE64URL_ALPHABET[(triple >>> 18) & 63]! +
      BASE64URL_ALPHABET[(triple >>> 12) & 63]! +
      BASE64URL_ALPHABET[(triple >>> 6) & 63]! +
      BASE64URL_ALPHABET[triple & 63]!;
    index += 3;
  }
  const remaining = bytes.length - index;
  if (remaining === 1) {
    const byte = bytes[index]!;
    out += BASE64URL_ALPHABET[(byte >>> 2) & 63]! + BASE64URL_ALPHABET[(byte & 3) << 4]!;
  } else if (remaining === 2) {
    const pair = (bytes[index]! << 8) | bytes[index + 1]!;
    out +=
      BASE64URL_ALPHABET[(pair >>> 10) & 63]! +
      BASE64URL_ALPHABET[(pair >>> 4) & 63]! +
      BASE64URL_ALPHABET[(pair & 15) << 2]!;
  }
  return out;
}

function base64UrlValue(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 45) return 62;
  if (code === 95) return 63;
  return -1;
}

function fromBase64Url(input: string): Uint8Array | null {
  let end = input.length;
  while (end > 0 && input.charCodeAt(end - 1) === 61) end -= 1;
  const rem = end % 4;
  if (rem === 1) return null;
  const outLength = Math.floor((end * 3) / 4);
  const out = new Uint8Array(outLength);
  let outIndex = 0;
  let index = 0;
  while (index + 3 < end) {
    const a = base64UrlValue(input.charCodeAt(index));
    const b = base64UrlValue(input.charCodeAt(index + 1));
    const c = base64UrlValue(input.charCodeAt(index + 2));
    const d = base64UrlValue(input.charCodeAt(index + 3));
    if ((a | b | c | d) < 0) return null;
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    out[outIndex++] = (triple >>> 16) & 255;
    out[outIndex++] = (triple >>> 8) & 255;
    out[outIndex++] = triple & 255;
    index += 4;
  }
  if (rem === 2) {
    const a = base64UrlValue(input.charCodeAt(index));
    const b = base64UrlValue(input.charCodeAt(index + 1));
    if ((a | b) < 0) return null;
    out[outIndex++] = ((a << 2) | (b >>> 4)) & 255;
  } else if (rem === 3) {
    const a = base64UrlValue(input.charCodeAt(index));
    const b = base64UrlValue(input.charCodeAt(index + 1));
    const c = base64UrlValue(input.charCodeAt(index + 2));
    if ((a | b | c) < 0) return null;
    const pair = (a << 10) | (b << 4) | (c >>> 2);
    out[outIndex++] = (pair >>> 8) & 255;
    out[outIndex++] = pair & 255;
  }
  return out;
}

function unicodePrefixUpperBound(prefix: string): string | null {
  const cps = Array.from(prefix);
  while (cps.length > 0 && cps[cps.length - 1]!.codePointAt(0) === 0x10ffff) {
    cps.pop();
  }
  if (cps.length === 0) return null;
  const lastCp = cps[cps.length - 1]!.codePointAt(0)!;
  const nextCp = lastCp === 0xd7ff ? 0xe000 : lastCp + 1;
  return `${cps.slice(0, -1).join("")}${String.fromCodePoint(nextCp)}`;
}

export function hashHistoryEntryId(id: string): string {
  const utf8Bytes = utf8ToBytes(id);
  const codePoints = Array.from(id);
  const prefix = codePoints.slice(0, COMPACT_HISTORY_PREFIX_CODE_POINTS).join("");
  const suffix = codePoints.slice(-COMPACT_HISTORY_SUFFIX_CODE_POINTS).join("");
  const digest = bytesToHex(sha256(utf8Bytes));
  return `${COMPACT_HISTORY_ENTRY_ID_PREFIX}${utf8Bytes.length.toString(16)}:${digest}:${toBase64Url(utf8ToBytes(prefix))}:${toBase64Url(utf8ToBytes(suffix))}`;
}

export function parseCompactHistoryEntryId(id: string): ParsedCompactHistoryEntryId | null {
  const match = COMPACT_HISTORY_ENTRY_ID_PATTERN.exec(id);
  if (match === null) return null;
  const utf8ByteLength = Number.parseInt(match[1]!, 16);
  if (!Number.isSafeInteger(utf8ByteLength) || utf8ByteLength <= 0) return null;
  const prefixBytes = fromBase64Url(match[3]!);
  const suffixBytes = fromBase64Url(match[4]!);
  if (
    prefixBytes === null ||
    suffixBytes === null ||
    prefixBytes.length === 0 ||
    suffixBytes.length === 0 ||
    prefixBytes.length > utf8ByteLength ||
    suffixBytes.length > utf8ByteLength
  ) {
    return null;
  }
  try {
    const prefix = utf8Decoder.decode(prefixBytes);
    const suffix = utf8Decoder.decode(suffixBytes);
    const prefixCodePoints = Array.from(prefix);
    const suffixCodePoints = Array.from(suffix);
    if (
      prefixCodePoints.length > COMPACT_HISTORY_PREFIX_CODE_POINTS ||
      suffixCodePoints.length > COMPACT_HISTORY_SUFFIX_CODE_POINTS ||
      (prefixCodePoints.length < COMPACT_HISTORY_PREFIX_CODE_POINTS &&
        prefixBytes.length !== utf8ByteLength) ||
      (suffixCodePoints.length < COMPACT_HISTORY_SUFFIX_CODE_POINTS &&
        suffixBytes.length !== utf8ByteLength)
    ) {
      return null;
    }
    return {
      utf8ByteLength,
      sha256Hex: match[2]!,
      prefix,
      prefixUpperBound: unicodePrefixUpperBound(prefix),
      suffix,
      suffixUtf8ByteLength: suffixBytes.length,
      suffixHexUpper: bytesToHex(suffixBytes).toUpperCase(),
    };
  } catch {
    return null;
  }
}

export function isCompactHistoryEntryId(id: string): boolean {
  return parseCompactHistoryEntryId(id) !== null;
}

export function unwrapLiteralHistoryEntryId(
  id: string,
  options?: { readonly compact?: boolean | undefined },
): string | null {
  if (options?.compact === false) {
    return id;
  }
  if (id.startsWith(LITERAL_HISTORY_ENTRY_ID_ESCAPE_PREFIX)) {
    return id.slice(LITERAL_HISTORY_ENTRY_ID_ESCAPE_PREFIX.length);
  }
  return parseCompactHistoryEntryId(id) !== null ? null : id;
}

export function needsSpecialHistoryEntryEncoding(rawId: string): boolean {
  return (
    rawId.startsWith(COMPACT_HISTORY_ENTRY_ID_PREFIX) ||
    rawId.startsWith(LITERAL_HISTORY_ENTRY_ID_ESCAPE_PREFIX)
  );
}

export function compactHistoryEntryId(rawId: string): string {
  if (rawId.length > MAX_INLINE_HISTORY_ENTRY_ID_LENGTH) {
    return hashHistoryEntryId(rawId);
  }
  if (needsSpecialHistoryEntryEncoding(rawId)) {
    return `${LITERAL_HISTORY_ENTRY_ID_ESCAPE_PREFIX}${rawId}`;
  }
  return rawId;
}

export function cursorSupportsCompactEntryIds(cursor: string): boolean {
  if (cursor.length === 0 || cursor.length > MAX_LEGACY_HISTORY_URL_ENTRY_ID_LENGTH) {
    return false;
  }
  const bytes = fromBase64Url(cursor);
  if (bytes === null) return false;
  try {
    const parsed = JSON.parse(utf8Decoder.decode(bytes)) as unknown;
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { readonly v?: unknown }).v === 1 &&
      (parsed as { readonly ch?: unknown }).ch === 1
    );
  } catch {
    return false;
  }
}

function serializedQueryValueLength(value: string): number {
  return new URLSearchParams([["", value]]).toString().length - 1;
}

export function compactHistoryUrlEntryId(
  rawId: string,
  options?: { readonly serverSupportsCompact?: boolean | undefined },
): string {
  const serverSupportsCompact = options?.serverSupportsCompact ?? true;
  const serializedLength = serializedQueryValueLength(rawId);
  if (!serverSupportsCompact) {
    return serializedLength <= MAX_LEGACY_HISTORY_URL_ENCODED_LENGTH
      ? rawId
      : hashHistoryEntryId(rawId);
  }
  if (
    rawId.length > MAX_INLINE_HISTORY_URL_ENTRY_ID_LENGTH ||
    serializedLength > MAX_INLINE_HISTORY_URL_ENCODED_LENGTH
  ) {
    return hashHistoryEntryId(rawId);
  }
  if (needsSpecialHistoryEntryEncoding(rawId)) {
    return `${LITERAL_HISTORY_ENTRY_ID_ESCAPE_PREFIX}${rawId}`;
  }
  return rawId;
}

export function matchesHistoryEntryId(
  candidateId: string,
  queryId: string,
  options?: { readonly compact?: boolean | undefined },
): boolean {
  const literal = unwrapLiteralHistoryEntryId(queryId, options);
  if (literal !== null) {
    return candidateId === literal;
  }
  const parsed = parseCompactHistoryEntryId(queryId);
  if (parsed === null) {
    return false;
  }
  if (!candidateId.startsWith(parsed.prefix) || !candidateId.endsWith(parsed.suffix)) {
    return false;
  }
  const candidateBytes = utf8ToBytes(candidateId);
  if (candidateBytes.length !== parsed.utf8ByteLength) {
    return false;
  }
  return bytesToHex(sha256(candidateBytes)) === parsed.sha256Hex;
}
