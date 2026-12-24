import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ProjectId,
  type PromptLibraryEntry,
  PromptLibrarySlug,
} from "@t3tools/contracts";
import { normalizePromptLibrarySlug } from "@t3tools/shared/promptLibrary";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption, confirm, prompt } from "../../ui/uikit.ts";

export function PromptLibrarySettings() {
  const m = useMessages();
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const connected = [...environments.values()].filter(
    (entry) => entry.connection.phase === "connected",
  );
  if (connected.length === 0) return null;

  return (
    <>
      {connected.map(({ entry: { target } }) => (
        <EnvironmentPromptLibrarySection
          key={target.environmentId}
          environmentId={target.environmentId}
          title={
            connected.length > 1
              ? `${m(msg("Prompt Library"))} · ${target.label}`
              : m(msg("Prompt Library"))
          }
        />
      ))}
    </>
  );
}

function EnvironmentPromptLibrarySection({
  environmentId,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
}) {
  const m = useMessages();
  const canSave = useAtomValue(serverEnvironment.promptLibrarySave.permissionAtom(environmentId));
  const canDelete = useAtomValue(
    serverEnvironment.promptLibraryDelete.permissionAtom(environmentId),
  );
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | null>(null);
  const activeProject =
    selectedProjectId !== null
      ? (envProjects.find((project) => project.id === selectedProjectId) ?? null)
      : null;
  const listResult = useAtomValue(
    serverEnvironment.promptLibraryList({
      environmentId,
      input: activeProject ? { projectId: activeProject.id } : {},
    }),
  );
  const entries = AsyncResult.getOrElse(listResult, () => null)?.prompts ?? [];

  const handleSelectProject = async () => {
    if (envProjects.length === 0) return;
    const picked = await chooseOption(m(msg("Project prompts")), [
      {
        title: m(msg("User prompts only")),
        selected: activeProject === null,
      },
      ...envProjects.map((project) => ({
        title: project.title,
        selected: project.id === activeProject?.id,
      })),
    ]);
    if (picked < 0) return;
    if (picked === 0) {
      setSelectedProjectId(null);
      return;
    }
    const selected = envProjects[picked - 1];
    if (selected) setSelectedProjectId(selected.id);
  };

  const handleCreate = async () => {
    const promptTitle = await prompt({
      title: m(msg("New prompt")),
      message: m(msg("Enter a title for this saved prompt.")),
      placeholder: m(msg("Code review checklist")),
      initialValue: "",
      confirmText: m(msg("Next")),
    });
    if (!promptTitle?.trim()) return;
    const slug = normalizePromptLibrarySlug(promptTitle);
    if (!slug) return;
    const body = await prompt({
      title: `/${slug}`,
      message: m(msg("Enter the prompt text to insert when you pick this slash command.")),
      placeholder: m(msg("Write the prompt template…")),
      initialValue: "",
      confirmText: m(msg("Save")),
    });
    if (!body?.trim()) return;
    await runAtomCommand(appAtomRegistry, serverEnvironment.promptLibrarySave, {
      environmentId,
      input: {
        slug: PromptLibrarySlug.make(slug),
        title: promptTitle.trim(),
        body: body.trim(),
      },
    });
  };

  const handleEntryAction = async (entry: PromptLibraryEntry) => {
    if (entry.readonly) return;
    const actions: Array<{ readonly kind: "edit" | "delete"; readonly title: string }> = [];
    if (canSave) actions.push({ kind: "edit", title: m(msg("Edit prompt")) });
    if (canDelete) actions.push({ kind: "delete", title: m(msg("Delete")) });
    if (actions.length === 0) return;

    const picked = await chooseOption(
      `/${entry.slug}`,
      actions.map((action) => ({ title: action.title, selected: false })),
    );
    const selected = actions[picked];
    if (!selected) return;

    if (selected.kind === "edit") {
      const updatedBody = await prompt({
        title: `/${entry.slug}`,
        message: entry.description ?? entry.title,
        placeholder: m(msg("Write the prompt template…")),
        initialValue: entry.body,
        confirmText: m(msg("Save")),
      });
      if (updatedBody === undefined || updatedBody.trim().length === 0) return;
      await runAtomCommand(appAtomRegistry, serverEnvironment.promptLibrarySave, {
        environmentId,
        input: {
          slug: entry.slug,
          title: entry.title,
          ...(entry.description ? { description: entry.description } : {}),
          body: updatedBody.trim(),
        },
      });
      return;
    }

    const accepted = await confirm({
      title: m(msg("Delete prompt?")),
      message: `/${entry.slug} (${entry.title})`,
      confirmText: m(msg("Delete")),
      destructive: true,
    });
    if (!accepted) return;
    await runAtomCommand(appAtomRegistry, serverEnvironment.promptLibraryDelete, {
      environmentId,
      input: {
        slug: entry.slug,
      },
    });
  };

  return (
    <GroupedSection
      title={title}
      footer={m(
        msg("Saved prompt templates for this environment. Type / in the composer to insert one."),
      )}
      separated
    >
      {envProjects.length > 0 ? (
        <GroupedRow
          icon="folder"
          title={m(msg("Project prompts"))}
          detail={activeProject ? activeProject.title : m(msg("User prompts only"))}
          onPress={() => void handleSelectProject()}
        />
      ) : null}
      {entries.map((entry) => (
        <GroupedRow
          key={entry.id}
          icon="doc.text"
          title={`/${entry.slug}`}
          detail={entry.source === "project" ? m(msg("Project")) : entry.title}
          onPress={() => void handleEntryAction(entry)}
        />
      ))}
      {canSave ? (
        <GroupedRow icon="plus" title={m(msg("New prompt"))} onPress={() => void handleCreate()} />
      ) : null}
    </GroupedSection>
  );
}
