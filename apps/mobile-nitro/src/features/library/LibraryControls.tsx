import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  artifactLibraryFile,
  artifactLibraryIndexLabel,
  artifactLibraryMatchLabel,
  artifactLibraryManageActions,
  artifactLibraryRestoreTarget,
  formatArtifactBytes,
} from "@t3tools/client-runtime/state/artifact-library";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  ArtifactLibraryListResult,
  ArtifactLibraryItem,
  ArtifactLibraryManageInput,
  ArtifactLibraryReadResult,
  EnvironmentId,
} from "@t3tools/contracts";
import { useState } from "react";
import { environmentThreadShells } from "../../state/threads.ts";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages, type MessageResolver as M } from "../../i18n/messages.ts";
import { useAssetUrlState, refreshAssetUrl } from "../../state/assets.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection, GroupedRow } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm } from "../../ui/uikit.ts";
import { shareMediaUrl, FittedImage } from "../files/FilePreviews.tsx";
import { PdfFilePreview } from "../files/PdfFilePreview.tsx";
import { HtmlRenderFrame } from "../thread/HtmlRender.tsx";
import { Note } from "../settings/controls.tsx";
import { useSaveToLibrary } from "./SaveToLibrary.tsx";

const library = serverEnvironment.artifactLibrary;

export function libraryStatus(item: ArtifactLibraryItem, m: M) {
  const match = artifactLibraryMatchLabel(item);
  const coverage = artifactLibraryIndexLabel(item.indexStatus);
  return [match && m(match), coverage && m(coverage), saveStatus(item, m)]
    .filter(Boolean)
    .join(" • ");
}

function saveStatus(item: ArtifactLibraryItem, m: M) {
  if (item.keepPending) return m(msg("Keep pending"));
  switch (item.saveState) {
    case "missing":
      return m(msg("File missing"));
    case "saving":
      return m(msg("Saving…"));
    case "linked":
      return item.kept
        ? [m(msg("Link only")), m(msg("Kept permanently"))].join(" • ")
        : m(msg("Link only"));
    case "failed":
      return m(msg("Save failed"));
  }
  if (item.kept) return m(msg("Kept permanently"));
  return item.saveState === "saved" ? m(msg("Saved")) : null;
}

export function LibraryStorage({
  environmentId,
  result,
}: {
  readonly environmentId: EnvironmentId;
  readonly result: ArtifactLibraryListResult;
}) {
  const m = useMessages();
  const canRetry = useAtomValue(library.retry.permissionAtom(environmentId));
  const [pending, setPending] = useState(false);
  const retry = async () => {
    setPending(true);
    const response = await runAtomCommand(appAtomRegistry, library.retry, {
      environmentId,
      input: {},
    });
    setPending(false);
    if (response._tag === "Failure")
      alert(
        m(msg("Could not load the Library")),
        errorDisplayMessage(squashAtomCommandFailure(response), m) ?? m(msg("Try again.")),
      );
  };
  const { usage, failedCount, metadataOnly, indexPaused, indexFailures = 0 } = result;
  return (
    <>
      {usage && (
        <Note>
          {m(
            msg`Library uses ${{ used: formatArtifactBytes(usage.bytes) }}. ${{ free: formatArtifactBytes(usage.availableBytes) }} available.`,
          )}
        </Note>
      )}
      {usage?.lowSpace && (
        <Note>{m(msg("Low disk space. Free up space on this server to resume saving."))}</Note>
      )}
      {failedCount > 0 && (
        <Note>{m(msg`Some items could not be saved (${{ count: failedCount }}).`)}</Note>
      )}
      {metadataOnly && (
        <Note>
          {m(msg("Full-text search is unavailable. You can still search titles and requests."))}
        </Note>
      )}
      {indexPaused && <Note>{m(msg("Indexing paused. Free up space to continue."))}</Note>}
      {indexFailures > 0 && (
        <Note>{m(msg`Some items could not be indexed (${{ count: indexFailures }}).`)}</Note>
      )}
      {canRetry && (failedCount > 0 || usage?.lowSpace || indexPaused || indexFailures > 0) && (
        <GroupedSection>
          <GroupedRow title={m(msg("Retry"))} disabled={pending} onPress={() => void retry()} />
        </GroupedSection>
      )}
    </>
  );
}

const actions = {
  approve: { label: msg("Approve this version"), message: null },
  unapprove: { label: msg("Remove approval"), message: null },
  keep: {
    label: msg("Keep permanently"),
    message: msg("Project readers will still have access after the thread is deleted."),
  },
  unkeep: {
    label: msg("Stop keeping"),
    message: msg("Deleting the source thread will also delete this item."),
  },
  delete: {
    label: msg("Delete from Library"),
    message: msg(
      "This removes the saved versions. The original chat and workspace files will stay.",
    ),
  },
  retry: { label: msg("Retry"), message: null },
  cancel: {
    label: msg("Cancel save"),
    message: msg("This releases the pending copy. The source will stay unchanged."),
  },
};

export function LibraryManagement({
  environmentId,
  result,
  latestVersion,
  onVersionChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly result: ArtifactLibraryReadResult;
  readonly latestVersion: number;
  readonly onVersionChange: (version: number) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation();
  const { item } = result;
  const threads = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
  const restore = artifactLibraryRestoreTarget(result, environmentId, threads);
  const saveAction = useSaveToLibrary(
    environmentId,
    restore?.threadId ?? item.threadId,
    item.kind === "command" && result.command
      ? { kind: "command", id: item.id }
      : (restore?.source ?? null),
    restore ? { title: restore.title, onSaved: onVersionChange } : undefined,
  );
  const permitted = useAtomValue(library.manage.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const available = permitted ? artifactLibraryManageActions(result, latestVersion) : [];
  if (!saveAction && available.length === 0) return null;
  const manage = async (input: ArtifactLibraryManageInput) => {
    const { label, message } = actions[input.action];
    const title = m(label);
    const approval = input.action === "approve" || input.action === "unapprove";
    const versions = (approval ? [input.version] : input.versions)
      .map((version) => m(msg`Version ${{ version }}`))
      .join(", ");
    if (
      (message || approval) &&
      !(await confirm({
        title,
        message: [item.title, versions, message ? m(message) : null].filter(Boolean).join("\n\n"),
        confirmText: title,
        destructive: !approval && input.action !== "keep",
      }))
    )
      return;
    if (
      !appAtomRegistry.get(library.enabledAtom(environmentId)) ||
      !appAtomRegistry.get(library.manage.permissionAtom(environmentId))
    )
      return;
    setBusy(true);
    const response = await runAtomCommand(
      appAtomRegistry,
      library.manage,
      { environmentId, input },
      { reportFailure: false },
    );
    setBusy(false);
    if (!appAtomRegistry.get(library.enabledAtom(environmentId))) return;
    if (response._tag === "Failure") {
      alert(
        title,
        errorDisplayMessage(squashAtomCommandFailure(response), m) ?? m(msg("Try again.")),
      );
      return;
    }
    if (
      (input.action === "delete" || (input.action === "cancel" && !item.keepPending)) &&
      navigation.isFocused()
    )
      navigation.goBack();
  };
  return (
    <GroupedSection separated>
      {saveAction && (
        <GroupedRow
          title={saveAction.title}
          disabled={saveAction.disabled}
          onPress={saveAction.onPress}
        />
      )}
      {available.map((input) => (
        <GroupedRow
          key={input.action}
          title={m(actions[input.action].label)}
          {...(input.action === "delete" ? { tint: theme.danger } : {})}
          disabled={busy}
          onPress={() => void manage(input)}
        />
      ))}
    </GroupedSection>
  );
}

export function LibraryFile({
  environmentId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: ArtifactLibraryItem;
}) {
  const m = useMessages();
  const file = artifactLibraryFile(item);
  const state = useAssetUrlState(environmentId, file?.preview ? file.resource : null);
  const [failed, setFailed] = useState(false);
  const [sharing, setSharing] = useState(false);
  if (!file) return null;
  const share = async () => {
    setSharing(true);
    const url = await refreshAssetUrl(environmentId, {
      ...file.resource,
      disposition: "attachment",
    });
    if (!url || !appAtomRegistry.get(library.enabledAtom(environmentId))) {
      alert(m(msg("Could not share file")), m(msg("File unavailable")));
      return;
    }
    await shareMediaUrl(url, file, m);
  };
  return (
    <>
      {file.preview &&
        (state._tag === "Failure" || failed ? (
          <Note>{m(msg("File unavailable"))}</Note>
        ) : state._tag === "Loading" ? (
          <Note>{m(msg("Loading…"))}</Note>
        ) : (
          <View layout={{ height: 360 }}>
            {file.preview === "html" ? (
              <HtmlRenderFrame uri={state.url} nested onLoadError={() => setFailed(true)} />
            ) : file.preview === "pdf" ? (
              <PdfFilePreview url={state.url} />
            ) : (
              <FittedImage url={state.url} />
            )}
          </View>
        ))}
      <GroupedSection>
        <GroupedRow
          icon="square.and.arrow.up"
          title={m(msg("Save or share"))}
          disabled={sharing}
          onPress={() =>
            void share()
              .catch(() => alert(m(msg("Could not share file")), m(msg("Try again."))))
              .finally(() => setSharing(false))
          }
        />
      </GroupedSection>
    </>
  );
}
