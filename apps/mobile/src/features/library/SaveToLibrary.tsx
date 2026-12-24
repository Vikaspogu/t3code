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
import { msg, useMessages } from "gt-react-native";
import { Pressable, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 as randomUUID } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { confirm } from "./removal";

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
          Dialog.alert(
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
    Dialog.alert(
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
  readonly color: ColorValue;
}) {
  const action = useSaveToLibrary(
    props.environmentId,
    props.threadId,
    artifactLibraryMessageSource(props.threadId, props.message),
  );
  if (!action) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={action.title}
      disabled={action.disabled}
      onPress={action.onPress}
      hitSlop={6}
      className="size-7 items-center justify-center"
    >
      <SymbolView
        name={action.disabled ? "ellipsis" : action.icon}
        size={14}
        tintColor={props.color}
      />
    </Pressable>
  );
}
