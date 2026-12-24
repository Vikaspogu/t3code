import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { requestConfirmDialog } from "~/confirmDialog";
import type { MessageResolver } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { toastManager } from "../ui/toast";

export async function prepareProjectRemoval(
  members: readonly { environmentId: EnvironmentId; id: ProjectId }[],
  m: MessageResolver,
  cloneTitle?: string,
) {
  return projectEnvironment.prepareRemoval(
    appAtomRegistry,
    members,
    serverEnvironment.artifactLibrary.supportedAtom,
    async (titles: readonly string[]) => {
      if (
        cloneTitle !== undefined &&
        !(await readLocalApi()?.dialogs.confirm(
          m(msg`Remove project "${{ label: cloneTitle }}"?`),
          { variant: "destructive" },
        ))
      )
        return false;
      return (
        (await requestConfirmDialog(
          [
            m(msg`Delete permanently kept artifacts (${{ count: titles.length }})?`),
            m(msg("Removing this project also deletes these saved items. This cannot be undone.")),
            "",
            ...titles.map((title) => `• ${title}`),
          ].join("\n"),
          { variant: "destructive", confirmLabel: m(msg("Delete kept items and remove project")) },
        )) ?? false
      );
    },
    () => {
      toastManager.add({ type: "error", title: m(msg("Could not check the Library. Try again.")) });
    },
  );
}

export async function confirmThreadRemoval(
  threads: readonly { environmentId: EnvironmentId; id: ThreadId }[],
  ask: boolean,
  message: string,
  m: MessageResolver,
) {
  const summary = await serverEnvironment.artifactLibrary.removalSummary(appAtomRegistry, threads);
  if (!summary || summary.pending > 0) {
    toastManager.add({
      type: "error",
      title: summary
        ? m(msg("Retry or cancel pending saves in the Library before deleting this thread."))
        : m(msg("Could not check the Library. Try again.")),
    });
    return false;
  }
  const { removed, kept } = summary;
  if (removed + kept === 0 && !ask) return true;
  const warning =
    removed + kept > 0
      ? message + "\n" + m(msg`Library items to remove (${{ removed }}) and keep (${{ kept }}).`)
      : message;
  return (await readLocalApi()?.dialogs.confirm(warning, { variant: "destructive" })) ?? false;
}
