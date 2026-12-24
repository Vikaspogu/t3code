import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-i18n";

import type { MessageResolver as M } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { alert, confirm } from "../../ui/uikit.ts";

export function prepareLibraryRemoval(
  m: M,
  members: readonly Pick<EnvironmentProject, "id" | "environmentId">[],
  cloneTitle?: string,
) {
  return projectEnvironment.prepareRemoval(
    appAtomRegistry,
    members,
    serverEnvironment.artifactLibrary.supportedAtom,
    async (titles) => {
      if (
        cloneTitle &&
        !(await confirm({
          title: m(msg("Remove project")),
          message: cloneTitle,
          confirmText: m(msg("Remove project")),
          destructive: true,
        }))
      )
        return false;
      return confirm({
        title: m(msg`Delete permanently kept artifacts (${{ count: titles.length }})?`),
        message: [
          m(msg("Removing the project also deletes these saved items. This cannot be undone.")),
          ...titles,
        ].join("\n"),
        confirmText: m(msg("Delete kept items and remove project")),
        destructive: true,
      });
    },
    () =>
      alert(
        m(msg("Failed to remove project")),
        m(msg("Review saved items in the Library and try again.")),
      ),
  );
}

export async function threadRemovalNotice(m: M, threads: readonly EnvironmentThreadShell[]) {
  const summary = await serverEnvironment.artifactLibrary.removalSummary(appAtomRegistry, threads);
  if (!summary || summary.pending > 0) {
    alert(
      m(msg("Could not delete thread")),
      summary
        ? m(msg("Retry or cancel pending saves in the Library first."))
        : m(msg("Could not load the Library")),
    );
    return null;
  }
  if (summary.removed === 0 && summary.kept === 0) return "";
  return (
    "\n\n" +
    m(
      msg`The Library will remove ${{ removed: summary.removed }} and keep ${{ kept: summary.kept }}.`,
    )
  );
}
