import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const ARTIFACT_LIBRARY_QUERY_MAX_LENGTH = 200;
export const ARTIFACT_LIBRARY_PAGE_SIZE = 50;

const types: Readonly<Record<string, string>> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  json: "application/json",
  yaml: "text/plain",
  yml: "text/plain",
  toml: "text/plain",
  xml: "text/plain",
  html: "text/html",
  htm: "text/html",
  pdf: "application/pdf",
  png: "image/png",
  gif: "image/gif",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  sh: "text/plain",
  bash: "text/plain",
  zsh: "text/plain",
  ps1: "text/plain",
  py: "text/plain",
  js: "text/plain",
  ts: "text/plain",
  rb: "text/plain",
  sql: "text/plain",
};
export function artifactContentType(name: string) {
  const extension = /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(types, extension) ? types[extension] : undefined;
}

export function isArtifactWorkspaceFile(selection: string) {
  return (
    !!artifactContentType(selection) &&
    !selection.includes("\0") &&
    !/^[\\/]{2}/.test(selection) &&
    !selection
      .split(/[\\/]/)
      .some(
        (part) =>
          part.startsWith(".") ||
          /^(?:id_rsa|credentials?|secrets?|kubeconfig)(?:\.|$)/i.test(part),
      )
  );
}

const Query = TrimmedNonEmptyString.check(Schema.isMaxLength(ARTIFACT_LIBRARY_QUERY_MAX_LENGTH));
const ArtifactId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const Cursor = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));
const Agent = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const SearchDate = IsoDateTime.check(
  Schema.isMaxLength(30),
  Schema.makeFilter((date) =>
    Option.exists(DateTime.make(date), (value) => DateTime.formatIso(value) === date),
  ),
);
export const ArtifactCommandOutcome = Schema.Literals([
  "succeeded",
  "failed",
  "interrupted",
  "unknown",
]);
export type ArtifactCommandOutcome = typeof ArtifactCommandOutcome.Type;

export const ArtifactLibraryItem = Schema.Struct({
  id: ArtifactId,
  projectId: ProjectId,
  threadId: ThreadId,
  turnItemId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  kind: Schema.Literals(["plan", "command", "file", "message", "html"]),
  approved: Schema.optionalKey(Schema.Boolean),
  kept: Schema.optionalKey(Schema.Boolean),
  savePending: Schema.optionalKey(Schema.Boolean),
  keepPending: Schema.optionalKey(Schema.Boolean),
  detached: Schema.optionalKey(Schema.Boolean),
  sourceAvailable: Schema.optionalKey(Schema.Boolean),
  messageId: Schema.optionalKey(MessageId),
  fileName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(255))),
  mimeType: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
  sizeBytes: Schema.optionalKey(NonNegativeInt),
  saveState: Schema.optionalKey(
    Schema.Literals(["saving", "saved", "missing", "failed", "linked"]),
  ),
  agent: Schema.optionalKey(Agent),
  outcome: Schema.optionalKey(ArtifactCommandOutcome),
  exitCode: Schema.optionalKey(Schema.Int),
  redacted: Schema.optionalKey(Schema.Boolean),
  version: PositiveInt,
  matchedVersions: Schema.optionalKey(Schema.Array(PositiveInt).check(Schema.isMaxLength(2000))),
  indexStatus: Schema.optionalKey(
    Schema.Literals(["indexing", "full", "partial", "metadata", "unavailable"]),
  ),
  updatedAt: IsoDateTime,
});
export type ArtifactLibraryItem = typeof ArtifactLibraryItem.Type;

export const ArtifactLibraryListInput = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literals(["artifact", "command"])),
  agent: Schema.optionalKey(Agent),
  from: Schema.optionalKey(SearchDate),
  to: Schema.optionalKey(SearchDate),
  limit: Schema.optionalKey(
    PositiveInt.check(Schema.isLessThanOrEqualTo(ARTIFACT_LIBRARY_PAGE_SIZE)),
  ),
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
  query: Schema.optionalKey(Query),
  cursor: Schema.optionalKey(Cursor),
});
export type ArtifactLibraryListInput = typeof ArtifactLibraryListInput.Type;

export const ArtifactLibraryListResult = Schema.Struct({
  items: Schema.Array(ArtifactLibraryItem).check(Schema.isMaxLength(ARTIFACT_LIBRARY_PAGE_SIZE)),
  nextCursor: Schema.NullOr(Cursor),
  indexing: Schema.Boolean,
  failedCount: NonNegativeInt,
  indexFailures: Schema.optionalKey(NonNegativeInt),
  indexPaused: Schema.optionalKey(Schema.Boolean),
  metadataOnly: Schema.optionalKey(Schema.Boolean),
  usage: Schema.optionalKey(
    Schema.Struct({
      bytes: NonNegativeInt,
      availableBytes: NonNegativeInt,
      lowSpace: Schema.Boolean,
    }),
  ),
});
export type ArtifactLibraryListResult = typeof ArtifactLibraryListResult.Type;

export const ArtifactLibraryReadInput = Schema.Struct({
  id: ArtifactId,
  version: Schema.optionalKey(PositiveInt),
  query: Schema.optionalKey(Query),
});
export type ArtifactLibraryReadInput = typeof ArtifactLibraryReadInput.Type;

export const ArtifactLibraryReadResult = Schema.Struct({
  item: ArtifactLibraryItem,
  markdown: Schema.String,
  snippet: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  versions: Schema.optionalKey(Schema.Array(PositiveInt)),
  approvedVersions: Schema.optionalKey(Schema.Array(PositiveInt)),
  command: Schema.optionalKey(Schema.String),
  request: Schema.optionalKey(Schema.String),
});
export type ArtifactLibraryReadResult = typeof ArtifactLibraryReadResult.Type;

export const ArtifactLibrarySaveInput = Schema.Struct({
  operationId: ArtifactId,
  threadId: ThreadId,
  source: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("message"), messageId: MessageId }),
    Schema.Struct({
      kind: Schema.Literal("workspace"),
      path: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
    }),
    Schema.Struct({ kind: Schema.Literal("command"), id: ArtifactId }),
    Schema.Struct({
      kind: Schema.Literal("restore"),
      id: ArtifactId,
      version: PositiveInt,
      baseVersion: PositiveInt,
    }),
  ]),
});
export type ArtifactLibrarySaveInput = typeof ArtifactLibrarySaveInput.Type;

export const ArtifactLibraryManageInput = Schema.Struct({
  action: Schema.Literals(["keep", "unkeep", "delete", "retry", "cancel", "approve", "unapprove"]),
  id: ArtifactId,
  version: PositiveInt,
  versions: Schema.Array(PositiveInt).check(Schema.isMaxLength(10_000)),
});
export type ArtifactLibraryManageInput = typeof ArtifactLibraryManageInput.Type;

export const ArtifactLibraryRemovalInput = Schema.Struct({ threadId: ThreadId });
export type ArtifactLibraryRemovalInput = typeof ArtifactLibraryRemovalInput.Type;
export const ArtifactLibraryRemovalResult = Schema.Struct({
  removed: NonNegativeInt,
  kept: NonNegativeInt,
  pending: NonNegativeInt,
});
export type ArtifactLibraryRemovalResult = typeof ArtifactLibraryRemovalResult.Type;

export class ArtifactLibraryError extends Schema.TaggedError<ArtifactLibraryError>()(
  "ArtifactLibraryError",
  {
    code: Schema.Literals([
      "library_disabled",
      "not_found",
      "cursor_expired",
      "unavailable",
      "operation_conflict",
      "version_conflict",
      "duplicate_candidates",
      "insufficient_space",
      "invalid_source",
      "save_pending",
    ]),
    message: TrimmedNonEmptyString,
    currentVersion: Schema.optionalKey(PositiveInt),
    candidates: Schema.optionalKey(Schema.Array(ArtifactLibraryItem).check(Schema.isMaxLength(5))),
  },
) {}
