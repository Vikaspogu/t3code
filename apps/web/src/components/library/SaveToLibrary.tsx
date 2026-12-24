import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  artifactLibraryMessageSource,
  artifactLibraryVersionConflict,
  makeArtifactLibrarySave,
} from "@t3tools/client-runtime/state/artifact-library";
import type {
  ArtifactLibrarySaveInput,
  OrchestrationV2ProjectedTurnItem,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { LibraryIcon } from "lucide-react";
import { useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import type { ChatMessage } from "~/types";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

export function SaveMessageToLibrary({
  threadRef,
  message,
  projectedItem,
}: {
  threadRef: ScopedThreadRef | null;
  message: ChatMessage;
  projectedItem: OrchestrationV2ProjectedTurnItem | undefined;
}) {
  if (!threadRef) return null;
  const source = artifactLibraryMessageSource(threadRef.threadId, {
    id: message.id,
    text: message.text,
    streaming: message.streaming,
    projectedItem,
  });
  return source ? <SaveToLibrary threadRef={threadRef} source={source} /> : null;
}

type SaveProps = {
  threadRef: ScopedThreadRef;
  source: ArtifactLibrarySaveInput["source"];
  restore?: { title: string; onSaved: (version: number) => void } | undefined;
};

export function SaveToLibrary({ threadRef, source, restore }: SaveProps) {
  const [attempt] = useState(() => makeArtifactLibrarySave(randomUUID));
  const enabled = useAtomValue(
    serverEnvironment.artifactLibrary.enabledAtom(threadRef.environmentId),
  );
  return enabled ? (
    <SaveButton
      key={JSON.stringify([threadRef.environmentId, threadRef.threadId, source])}
      threadRef={threadRef}
      source={source}
      restore={restore}
      attempt={attempt}
    />
  ) : null;
}

function SaveButton({
  threadRef,
  source,
  restore,
  attempt,
}: SaveProps & { attempt: ReturnType<typeof makeArtifactLibrarySave> }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const library = serverEnvironment.artifactLibrary;
  const permission = library.save.permissionAtom(environmentId, { source });
  const allowed = useAtomValue(permission);
  const save = useAtomCommand(library.save, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  if (!allowed) return null;

  const onSave = async () => {
    if (
      source.kind === "restore" &&
      !(await requestConfirmDialog(
        [
          restore?.title,
          gt`Restore v${{ version: source.version }} as a new version after v${{ latest: source.baseVersion }}?`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        { confirmLabel: gt`Restore as new version` },
      ))
    )
      return;
    setSaving(true);
    const item = await attempt({
      environmentId,
      threadId,
      source,
      enabled: () =>
        appAtomRegistry.get(library.enabledAtom(environmentId)) && appAtomRegistry.get(permission),
      submit: (input) => save({ environmentId, input }),
      retry: async (error) => {
        if (artifactLibraryVersionConflict(error)) {
          toastManager.add({
            type: "error",
            title: gt`A newer version is available. Review it before restoring.`,
          });
          return false;
        }
        return (
          (await requestConfirmDialog(
            [gt`Could not save to Library`, errorDisplayMessage(error, m)]
              .filter(Boolean)
              .join("\n"),
            { confirmLabel: gt`Retry` },
          )) ?? false
        );
      },
    }).finally(() => setSaving(false));
    if (!item) return;
    const state = item.saveState;
    const failed = state === "failed" || state === "missing";
    if (state === "saved") restore?.onSaved(item.version);
    toastManager.add({
      type: failed ? "error" : state === "saved" ? "success" : "info",
      title: failed
        ? gt`Could not save to Library`
        : state === "saving"
          ? gt`Saving…`
          : state === "linked"
            ? gt`Link only`
            : gt`Saved to Library`,
    });
  };
  const label = saving
    ? gt`Saving…`
    : source.kind === "restore"
      ? gt`Restore as new version`
      : gt`Save to Library`;
  if (source.kind === "command" || source.kind === "restore") {
    return (
      <Button size="sm" variant="outline" disabled={saving} onClick={onSave}>
        <LibraryIcon />
        {label}
      </Button>
    );
  }
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          type="button"
          size={source.kind === "message" ? "xs" : "icon-sm"}
          variant="ghost-muted"
          disabled={saving}
          onClick={onSave}
        />
      }
      label={label}
    >
      <LibraryIcon className={source.kind === "message" ? "size-3" : "size-3.5"} />
    </SharedTooltipTrigger>
  );
}
