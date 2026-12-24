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
import { useEffect, useRef, useState } from "react";
import { useVisibleThreadShells } from "../../state/entities";
import { useNavigation } from "@react-navigation/native";
import { Image } from "expo-image";
import { msg, useMessages, type M } from "gt-react-native";
import { View } from "react-native";

import { PdfPreview } from "../../components/PdfPreview";
import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import { useAssetUrlState, refreshAssetUrl } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "../settings/components/SettingsSection";
import { HtmlRenderWebView } from "../threads/HtmlRenderWebView";
import { confirm } from "./removal";
import { useSaveToLibrary } from "./SaveToLibrary";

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
      Dialog.alert(
        m(msg("Could not load the Library")),
        errorDisplayMessage(squashAtomCommandFailure(response), m) ?? m(msg("Try again.")),
      );
  };
  const { usage, failedCount, metadataOnly, indexPaused, indexFailures = 0 } = result;
  return (
    <>
      {usage && (
        <AppText className="text-sm text-foreground-muted">
          {m(
            msg`Library uses ${{ used: formatArtifactBytes(usage.bytes) }}. ${{ free: formatArtifactBytes(usage.availableBytes) }} available.`,
          )}
        </AppText>
      )}
      {usage?.lowSpace && (
        <AppText className="text-sm text-foreground-muted">
          {m(msg("Low disk space. Free up space on this server to resume saving."))}
        </AppText>
      )}
      {failedCount > 0 && (
        <AppText className="text-sm text-foreground-muted">
          {m(msg`Some items could not be saved (${{ count: failedCount }}).`)}
        </AppText>
      )}
      {metadataOnly && (
        <AppText className="text-sm text-foreground-muted">
          {m(msg("Full-text search is unavailable. You can still search titles and requests."))}
        </AppText>
      )}
      {indexPaused && (
        <AppText className="text-sm text-foreground-muted">
          {m(msg("Indexing paused. Free up space to continue."))}
        </AppText>
      )}
      {indexFailures > 0 && (
        <AppText className="text-sm text-foreground-muted">
          {m(msg`Some items could not be indexed (${{ count: indexFailures }}).`)}
        </AppText>
      )}
      {canRetry && (failedCount > 0 || usage?.lowSpace || indexPaused || indexFailures > 0) && (
        <SettingsSection>
          <ListActionRow label={m(msg("Retry"))} loading={pending} onPress={() => void retry()} />
        </SettingsSection>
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
  const navigation = useNavigation();
  const { item } = result;
  const threads = useVisibleThreadShells(item.detached === true);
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
      Dialog.alert(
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
    <SettingsSection separated>
      {saveAction && (
        <ListActionRow
          label={saveAction.title}
          loading={saveAction.disabled}
          onPress={saveAction.onPress}
        />
      )}
      {available.map((input) => (
        <ListActionRow
          key={input.action}
          label={m(actions[input.action].label)}
          tone={input.action === "delete" ? "danger" : "default"}
          disabled={busy}
          onPress={() => void manage(input)}
        />
      ))}
    </SettingsSection>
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
  const shareController = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the download before it opens a share sheet for a closed preview
  useEffect(() => () => shareController.current?.abort(), []);
  if (!file) return null;
  const share = async (signal: AbortSignal) => {
    const url = await refreshAssetUrl(environmentId, {
      ...file.resource,
      disposition: "attachment",
    });
    if (signal.aborted) return;
    if (!url || !appAtomRegistry.get(library.enabledAtom(environmentId))) {
      Dialog.alert(m(msg("Could not share file")), m(msg("File unavailable")));
      return;
    }
    await downloadAndShareAttachment({ url, attachment: file, signal });
  };
  const startShare = () => {
    if (shareController.current) return;
    const controller = new AbortController();
    shareController.current = controller;
    setSharing(true);
    void share(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          Dialog.alert(m(msg("Could not share file")), m(msg("Try again.")));
      })
      .finally(() => {
        shareController.current = null;
        if (!controller.signal.aborted) setSharing(false);
      });
  };
  return (
    <>
      {file.preview &&
        (state._tag === "Failure" || failed ? (
          <AppText className="text-sm text-foreground-muted">{m(msg("File unavailable"))}</AppText>
        ) : state._tag === "Loading" ? (
          <AppText className="text-sm text-foreground-muted">{m(msg("Loading…"))}</AppText>
        ) : (
          <View style={{ height: 360 }}>
            {file.preview === "html" ? (
              <HtmlRenderWebView
                uri={state.url}
                title={item.title}
                nested
                onLoadError={() => setFailed(true)}
              />
            ) : file.preview === "pdf" ? (
              <PdfPreview uri={state.url} />
            ) : (
              <Image
                source={{ uri: state.url }}
                cachePolicy="none"
                contentFit="contain"
                accessibilityLabel={item.title}
                onError={() => setFailed(true)}
                style={{ flex: 1 }}
              />
            )}
          </View>
        ))}
      <SettingsSection>
        <ListActionRow
          icon="square.and.arrow.up"
          label={m(msg("Save or share"))}
          loading={sharing}
          onPress={startShare}
        />
      </SettingsSection>
    </>
  );
}
