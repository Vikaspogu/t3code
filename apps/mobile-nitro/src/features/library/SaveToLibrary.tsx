import {
  artifactLibraryMessageSource,
  artifactLibraryVersionConflict,
  makeArtifactLibrarySave,
} from "@t3tools/client-runtime/state/artifact-library";
import type { ThreadFeedMessage } from "@t3tools/client-runtime/work-log/thread-feed";
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { ArtifactLibrarySaveInput, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm } from "../../ui/uikit.ts";

export function useSaveToLibrary(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
  source: ArtifactLibrarySaveInput["source"] | null,
  restore?: { title: string; onSaved: (version: number) => void } | undefined,
) {
  const m = useMessages();
  const library = serverEnvironment.artifactLibrary;
  const enabled = useAtomValue(library.enabledAtom(environmentId));
  const allowed = useAtomValue(library.save.permissionAtom(environmentId, { source }));
  const pending = useRef(false);
  const [attempt] = useState(() => makeArtifactLibrarySave(randomUUID));
  const [saving, setSaving] = useState(false);
  if (!enabled || !allowed || !environmentId || !threadId || !source) return null;
  const save = async () => {
    if (pending.current) return;
    pending.current = true;
    if (
      source.kind === "restore" &&
      !(await confirm({
        title: m(msg("Restore as new version")),
        message: [
          restore?.title,
          m(
            msg`Restore v${{ version: source.version }} as a new version after v${{ latest: source.baseVersion }}?`,
          ),
        ]
          .filter(Boolean)
          .join("\n\n"),
        confirmText: m(msg("Restore as new version")),
      }))
    ) {
      pending.current = false;
      return;
    }
    setSaving(true);
    const item = await attempt({
      environmentId,
      threadId,
      source,
      enabled: () =>
        appAtomRegistry.get(library.enabledAtom(environmentId)) &&
        appAtomRegistry.get(library.save.permissionAtom(environmentId, { source })),
      submit: (input) =>
        runAtomCommand(
          appAtomRegistry,
          library.save,
          { environmentId, input },
          { reportFailure: false },
        ),
      retry: async (error) => {
        if (artifactLibraryVersionConflict(error)) {
          alert(
            m(msg("Could not save to Library")),
            m(msg("A newer version is available. Review it before restoring.")),
          );
          return false;
        }
        return confirm({
          title: m(msg("Could not save to Library")),
          message: errorDisplayMessage(error, m) ?? m(msg("Try again.")),
          confirmText: m(msg("Retry")),
        });
      },
    }).finally(() => {
      pending.current = false;
      setSaving(false);
    });
    if (!item) return;
    if (item.saveState === "saved") restore?.onSaved(item.version);
    alert(
      item.saveState === "failed" || item.saveState === "missing"
        ? m(msg("Could not save to Library"))
        : item.saveState === "saving"
          ? m(msg("Saving…"))
          : item.saveState === "linked"
            ? m(msg("Link only"))
            : m(msg("Saved to Library")),
      item.title,
    );
  };
  return {
    id: "save-to-artifact-library",
    title: saving
      ? m(msg("Saving…"))
      : source.kind === "restore"
        ? m(msg("Restore as new version"))
        : m(msg("Save to Library")),
    icon: "tray.and.arrow.down" as const,
    onPress: () => void save(),
    disabled: saving,
  };
}

export function SaveMessageButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly message: ThreadFeedMessage;
}) {
  const theme = useTheme();
  const action = useSaveToLibrary(
    props.environmentId,
    props.threadId,
    artifactLibraryMessageSource(props.threadId, props.message),
  );
  if (!action) return null;
  return (
    <Pressable
      onPress={action.onPress}
      disabled={action.disabled}
      layout={{ width: 30, height: 30, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name={action.disabled ? "ellipsis" : action.icon} size={14} color={theme.iconSubtle} />
    </Pressable>
  );
}
