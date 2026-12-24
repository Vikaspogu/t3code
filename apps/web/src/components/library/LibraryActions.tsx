import { useAtomValue } from "@effect/atom-react";
import {
  artifactLibraryIndexLabel,
  artifactLibraryManageActions,
  formatArtifactBytes,
} from "@t3tools/client-runtime/state/artifact-library";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ArtifactLibraryItem,
  ArtifactLibraryListResult,
  ArtifactLibraryManageInput,
  ArtifactLibraryReadResult,
  EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

export function LibraryCoverage({ item }: { item: ArtifactLibraryItem }) {
  const gt = useGT();
  const m = useMessages();
  const label = artifactLibraryIndexLabel(item.indexStatus);
  return label ? (
    <span className="inline-flex items-center gap-1">
      <SearchIcon className="size-3" aria-label={gt`Search`} />
      {m(label)}
    </span>
  ) : null;
}

export function LibraryStatus({ item }: { item: ArtifactLibraryItem }) {
  const gt = useGT();
  if (item.keepPending) return <Badge variant="warning">{gt`Keep pending`}</Badge>;
  if (item.saveState === "missing") return <Badge variant="error">{gt`File missing`}</Badge>;
  if (item.saveState === "failed") return <Badge variant="error">{gt`Save failed`}</Badge>;
  if (item.saveState === "saving") return <Badge variant="secondary">{gt`Saving…`}</Badge>;
  if (item.saveState === "linked") return <Badge variant="secondary">{gt`Link only`}</Badge>;
  if (item.kept) return <Badge variant="success">{gt`Kept permanently`}</Badge>;
  return null;
}

export function LibraryActions({
  environmentId,
  result,
  latestVersion,
  onDeleted,
}: {
  environmentId: EnvironmentId;
  result: ArtifactLibraryReadResult;
  latestVersion: number;
  onDeleted: () => void;
}) {
  const { item } = result;
  const gt = useGT();
  const m = useMessages();
  const command = serverEnvironment.artifactLibrary.manage;
  const allowed = useAtomValue(command.permissionAtom(environmentId));
  const manage = useAtomCommand(command, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const actions = allowed ? artifactLibraryManageActions(result, latestVersion) : [];
  const labels = {
    approve: gt`Approve this version`,
    unapprove: gt`Remove approval`,
    keep: gt`Keep permanently`,
    unkeep: gt`Stop keeping`,
    delete: gt`Delete from Library`,
    retry: gt`Retry`,
    cancel: gt`Cancel save`,
  };
  const apply = async (input: ArtifactLibraryManageInput) => {
    const { action, versions } = input;
    if (action === "approve" || action === "unapprove") {
      const confirmed = await requestConfirmDialog(
        [
          gt`${{ action: labels[action] }}?`,
          item.title,
          gt`Version ${{ version: input.version }}`,
        ].join("\n"),
        { confirmLabel: labels[action] },
      );
      if (!confirmed) return;
    } else if (action !== "retry") {
      const reason =
        action === "keep"
          ? gt`People with access to this project can still read this copy after the source thread is deleted.`
          : action === "unkeep"
            ? gt`Deleting the source thread will also remove these versions.`
            : action === "cancel"
              ? gt`Cancel this pending save?`
              : gt`These versions will be removed from the Library. The original chat and files will stay where they are.`;
      const confirmed = await requestConfirmDialog(
        [
          gt`${{ action: labels[action] }}?`,
          item.title,
          versions.map((version) => `v${version}`).join(", "),
          "",
          reason,
        ].join("\n"),
        { variant: action === "keep" ? "default" : "destructive", confirmLabel: labels[action] },
      );
      if (!confirmed) return;
    }
    setBusy(true);
    const outcome = await manage({ environmentId, input });
    setBusy(false);
    if (outcome._tag === "Failure") {
      if (!isAtomCommandInterrupted(outcome))
        toastManager.add({
          type: "error",
          title: gt`Could not update the Library`,
          description: atomCommandFailureMessage(outcome, m),
        });
    } else if (action === "delete" || (action === "cancel" && !item.keepPending)) onDeleted();
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-t px-4 py-2 text-xs text-muted-foreground">
      <span className="flex flex-wrap items-center gap-2">
        <span>{`v${item.version}`}</span>
        {item.saveState === "saved" && !item.kept && !item.keepPending ? (
          gt`Saved`
        ) : (
          <LibraryStatus item={item} />
        )}
        <LibraryCoverage item={item} />
      </span>
      {actions.length ? (
        <div className="ms-auto flex flex-wrap gap-1">
          {actions.map((input) => (
            <Button
              key={input.action}
              size="sm"
              variant={input.action === "delete" ? "ghost-destructive" : "ghost"}
              disabled={busy}
              onClick={() => apply(input)}
            >
              {labels[input.action]}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function LibraryUsage({
  environmentId,
  list,
  searching,
}: {
  environmentId: EnvironmentId;
  list: ArtifactLibraryListResult;
  searching: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { usage, indexing, failedCount, indexFailures = 0, indexPaused, metadataOnly } = list;
  const command = serverEnvironment.artifactLibrary.retry;
  const allowed = useAtomValue(command.permissionAtom(environmentId));
  const retry = useAtomCommand(command, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const canRetry = failedCount > 0 || indexFailures > 0 || usage?.lowSpace || indexPaused;
  if (!usage && !indexing && !canRetry && !metadataOnly && !searching) return null;
  const resume = async () => {
    setBusy(true);
    const outcome = await retry({ environmentId, input: {} });
    setBusy(false);
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome))
      toastManager.add({
        type: "error",
        title: gt`Could not update the Library`,
        description: atomCommandFailureMessage(outcome, m),
      });
  };
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/40 px-5 py-2 text-xs text-muted-foreground"
    >
      {usage ? (
        <span>{gt`Library uses ${{ used: formatArtifactBytes(usage.bytes) }}. ${{ available: formatArtifactBytes(usage.availableBytes) }} available.`}</span>
      ) : null}
      {indexPaused ? (
        <span className="text-warning-foreground">{gt`Indexing paused. Free up space to continue.`}</span>
      ) : usage?.lowSpace ? (
        <span className="text-warning-foreground">{gt`Low disk space. Free up space to resume saving.`}</span>
      ) : null}
      {indexing && !indexPaused ? <span>{gt`Importing history…`}</span> : null}
      {metadataOnly ? (
        <span>{gt`Full-text search is unavailable. You can still search titles and requests.`}</span>
      ) : null}
      {indexFailures > 0 ? (
        <span>{gt`Some items could not be indexed (${{ count: indexFailures }}).`}</span>
      ) : null}
      {failedCount > 0 ? (
        <span>{gt`Some items could not be saved (${{ count: failedCount }}).`}</span>
      ) : null}
      {allowed && canRetry ? (
        <Button size="xs" variant="outline" disabled={busy} onClick={resume}>{gt`Retry`}</Button>
      ) : null}
      {searching ? <span>{gt`Narrow your search to find older matches.`}</span> : null}
    </div>
  );
}
