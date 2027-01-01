import {
  ARTIFACT_LIBRARY_QUERY_MAX_LENGTH,
  isArtifactWorkspaceFile,
  type ArtifactLibraryItem,
  type ArtifactLibraryManageInput,
  type ArtifactLibraryReadResult,
  type ArtifactLibrarySaveInput,
  type ThreadId,
  type MessageId,
  type AssetResource,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { EnvironmentThreadShell } from "./models.ts";
import { isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./runtime.ts";

export function makeArtifactLibrarySave(randomUUID: () => string) {
  // A disconnect can hide the action after the server commits, before it replies.
  let unanswered: { key: string; operationId: string } | undefined;
  return async (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly source: ArtifactLibrarySaveInput["source"];
    readonly enabled: () => boolean;
    readonly submit: (
      input: ArtifactLibrarySaveInput,
    ) => Promise<AtomCommandResult<ArtifactLibraryItem, unknown>>;
    readonly retry: (error: unknown) => Promise<boolean>;
  }) => {
    const { environmentId, threadId, source } = target;
    const key = JSON.stringify([environmentId, threadId, source]);
    const operationId = unanswered?.key === key ? unanswered.operationId : randomUUID();
    const input = { operationId, threadId, source };
    while (target.enabled()) {
      const result = await target.submit(input);
      unanswered = isAtomCommandOutcomeUnknown(result) ? { key, operationId } : undefined;
      if (!target.enabled()) return null;
      if (result._tag === "Success") return result.value;
      if (!(await target.retry(squashAtomCommandFailure(result)))) return null;
    }
    return null;
  };
}

export function artifactLibraryWorkspaceSource(
  cwd: string | null,
  path: string | null,
): ArtifactLibrarySaveInput["source"] | null {
  if (!cwd || !path) return null;
  const selection = isAbsolutePath(path) ? workspaceRelativeFilePath(path, cwd) : path;
  return selection && isArtifactWorkspaceFile(selection)
    ? { kind: "workspace", path: selection }
    : null;
}

export function artifactLibraryMessageSource(
  threadId: ThreadId,
  message: {
    readonly id: MessageId;
    readonly text: string;
    readonly streaming?: boolean | undefined;
    readonly projectedItem?:
      | { readonly sourceThreadId: ThreadId; readonly item: { readonly status: string } }
      | null
      | undefined;
  },
): ArtifactLibrarySaveInput["source"] | null {
  if (
    message.projectedItem?.sourceThreadId !== threadId ||
    message.projectedItem.item.status !== "completed" ||
    message.streaming ||
    !message.text.trim()
  )
    return null;
  return { kind: "message", messageId: message.id };
}

type RevisionMatch = Pick<ArtifactLibraryItem, "version" | "matchedVersions">;

export function artifactLibraryRevisionChoices({ version, matchedVersions }: RevisionMatch) {
  return [version, ...(matchedVersions?.filter((v) => v !== version) ?? [])];
}

export function artifactLibraryMatchLabel({ version, matchedVersions }: RevisionMatch) {
  const matched = matchedVersions?.[0];
  return matched ? msg`Latest v${{ version }} / Matched v${{ matched }}` : null;
}

export function artifactLibraryIndexLabel(status: ArtifactLibraryItem["indexStatus"]) {
  switch (status) {
    case "indexing":
      return msg("Indexing");
    case "full":
      return msg("Full text");
    case "partial":
      return msg("Partial");
    case "metadata":
      return msg("Metadata only");
    case "unavailable":
      return msg("Unavailable");
    default:
      return null;
  }
}

export function artifactLibraryPreviewTarget(
  environmentId: EnvironmentId,
  { id, version, matchedVersions }: Pick<ArtifactLibraryItem, "id" | "version" | "matchedVersions">,
  query?: string | null,
) {
  const bounded = query?.trim().slice(0, ARTIFACT_LIBRARY_QUERY_MAX_LENGTH).trimEnd();
  return {
    environmentId,
    input: { id, version },
    ...(matchedVersions?.length && bounded ? { matchedVersions, query: bounded } : {}),
  };
}

export type ArtifactLibraryPreviewTarget = ReturnType<typeof artifactLibraryPreviewTarget>;

export function artifactLibraryRevisionPicker(
  { input: { version: latest }, matchedVersions }: ArtifactLibraryPreviewTarget,
  selected: number,
) {
  const choices = artifactLibraryRevisionChoices({
    version: latest,
    matchedVersions: matchedVersions ?? [],
  });
  const position = Math.max(0, choices.indexOf(selected));
  return {
    latest,
    version: choices[position] ?? latest,
    match: choices[Math.max(1, position)],
    newer: position > 1 ? choices[position - 1] : undefined,
    older: position > 0 ? choices[position + 1] : undefined,
  };
}

export function artifactLibraryPreviewInput(
  target: {
    readonly input: { readonly id: string };
    readonly matchedVersions?: readonly number[] | undefined;
    readonly query?: string | undefined;
  },
  version: number,
) {
  const { query, matchedVersions } = target;
  return {
    id: target.input.id,
    version,
    ...(query && matchedVersions?.includes(version) ? { query } : {}),
  };
}

export function artifactLibraryHistory(
  { item, versions, approvedVersions }: ArtifactLibraryReadResult,
  fallback = item.version,
) {
  const index = versions?.indexOf(item.version) ?? -1;
  const latest = versions?.at(-1) ?? fallback;
  const previous = index > 0 ? versions?.[index - 1] : undefined;
  const next = index >= 0 ? versions?.[index + 1] : undefined;
  return {
    latest,
    latestApproved: approvedVersions?.at(-1),
    previous,
    next,
    compare: item.version === latest ? previous : latest,
  };
}

export function artifactLibraryRestore(result: ArtifactLibraryReadResult, hasDestination = false) {
  const { item, versions } = result;
  const latest = versions?.at(-1);
  // Hosts with revision restore and approval send this list even when it is empty.
  if (
    result.approvedVersions === undefined ||
    !latest ||
    latest <= item.version ||
    !versions?.includes(item.version) ||
    item.kind === "command" ||
    item.savePending ||
    item.keepPending ||
    (item.detached && !hasDestination) ||
    (item.saveState && item.saveState !== "saved")
  )
    return null;
  return { kind: "restore", id: item.id, version: item.version, baseVersion: latest } as const;
}

export function artifactLibraryRestoreTarget(
  result: ArtifactLibraryReadResult,
  environmentId: EnvironmentId,
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "projectId" | "id" | "title" | "archivedAt"
  >[],
) {
  const { item } = result;
  const destination = item.detached
    ? threads.find(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.projectId === item.projectId &&
          !thread.archivedAt,
      )
    : undefined;
  const source = artifactLibraryRestore(result, !!destination);
  if (!source) return null;
  return {
    source,
    threadId: destination?.id ?? item.threadId,
    title: destination?.title ?? item.title,
  };
}

export function artifactLibraryManageActions(
  { item, versions = [item.version], approvedVersions }: ArtifactLibraryReadResult,
  latestVersion = item.version,
): readonly ArtifactLibraryManageInput[] {
  if (item.kind === "command") return [];
  const actions: ArtifactLibraryManageInput["action"][] = [];
  if (
    item.kind === "plan" &&
    item.saveState === "saved" &&
    !item.savePending &&
    !item.keepPending &&
    approvedVersions !== undefined &&
    versions.includes(item.version)
  ) {
    actions.push(item.approved ? "unapprove" : "approve");
  }
  if (item.version === latestVersion && item.version === versions.at(-1)) {
    if (item.keepPending || item.savePending || item.saveState === "saving") {
      if (item.saveState !== "saving") actions.push("retry");
      actions.push("cancel");
    } else {
      if (item.saveState === "missing" || item.saveState === "failed") actions.push("retry");
      else if (!item.kept) actions.push("keep");
      else if (!item.detached) actions.push("unkeep");
      actions.push("delete");
    }
  }
  return actions.map((action) => ({ action, id: item.id, version: item.version, versions }));
}

export function artifactLibraryFile(item: ArtifactLibraryItem) {
  if (
    (item.kind !== "file" && item.kind !== "html") ||
    (item.saveState && item.saveState !== "saved")
  )
    return null;
  const mimeType =
    item.mimeType ?? (item.kind === "html" ? "text/html" : "application/octet-stream");
  const preview =
    mimeType === "text/html"
      ? "html"
      : mimeType === "application/pdf"
        ? "pdf"
        : /^image\/(?:png|jpeg|gif|webp|avif|bmp|heic|heif)$/.test(mimeType)
          ? "image"
          : null;
  const resource = {
    _tag: "artifact-version",
    id: item.id,
    version: item.version,
    disposition: preview ? "inline" : "attachment",
  } satisfies AssetResource;
  return { resource, preview, name: item.fileName ?? item.title, mimeType };
}

const INLINE_THUMBNAIL_IMAGE_MIME = /^image\/(?:png|jpeg|webp|gif|avif)$/;
const ARTIFACT_LIBRARY_THUMBNAIL_MAX_BYTES = 10 * 1024 * 1024;
const ARTIFACT_LIBRARY_VISIBLE_BATCH_SIZE = 10;

export type ArtifactLibraryThumbnail = NonNullable<ReturnType<typeof artifactLibraryThumbnail>>;
export function artifactLibraryThumbnail(item: ArtifactLibraryItem) {
  const file = artifactLibraryFile(item);
  if (
    !file ||
    !INLINE_THUMBNAIL_IMAGE_MIME.test(file.mimeType) ||
    (item.sizeBytes !== undefined && item.sizeBytes > ARTIFACT_LIBRARY_THUMBNAIL_MAX_BYTES)
  ) {
    return null;
  }
  return file;
}

export function initialArtifactLibraryVisibleCount(
  items: ReadonlyArray<Pick<ArtifactLibraryItem, "id">>,
  selectedId?: string,
) {
  const selectedIndex = selectedId ? items.findIndex((item) => item.id === selectedId) : -1;
  return Math.min(items.length, Math.max(ARTIFACT_LIBRARY_VISIBLE_BATCH_SIZE, selectedIndex + 1));
}

export function nextArtifactLibraryVisibleCount(current: number, total: number) {
  return Math.min(total, current + ARTIFACT_LIBRARY_VISIBLE_BATCH_SIZE);
}
