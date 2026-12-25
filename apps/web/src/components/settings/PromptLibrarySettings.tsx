import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ProjectId,
  type PromptLibraryEntry,
  PromptLibrarySlug,
} from "@t3tools/contracts";
import { normalizePromptLibrarySlug } from "@t3tools/shared/promptLibrary";
import { T, Var, useGT } from "gt-react";
import { FileTextIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useId, useState } from "react";

import { useProjects } from "~/state/entities";
import { useEnvironments, type EnvironmentPresentation } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type PromptEditorTarget =
  | {
      readonly kind: "create";
      readonly environmentId: EnvironmentId;
    }
  | {
      readonly kind: "edit";
      readonly environmentId: EnvironmentId;
      readonly entry: PromptLibraryEntry;
    };

export function PromptLibrarySettings() {
  const { environments } = useEnvironments();
  const gt = useGT();
  const setting = useSearchableSetting();
  const connectedEnvironments = environments.filter(
    (entry) => entry.connection.phase === "connected",
  );
  const visibleEnvironments =
    connectedEnvironments.length > 0 ? connectedEnvironments : environments;
  if (visibleEnvironments.length === 0) return null;
  const { id } = setting("prompt-library");

  return (
    <SettingsSection id={id} title={gt`Prompt Library`}>
      {visibleEnvironments.map((environment) => (
        <EnvironmentPromptLibrary key={environment.environmentId} environment={environment} />
      ))}
    </SettingsSection>
  );
}

function EnvironmentPromptLibrary({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const allProjects = useProjects();
  const environmentProjects = allProjects.filter(
    (project) => project.environmentId === environmentId,
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string>("all");
  const activeProjectId =
    selectedProjectId !== "all" &&
    environmentProjects.some((project) => project.id === selectedProjectId)
      ? (selectedProjectId as ProjectId)
      : null;

  const canSave = useAtomValue(serverEnvironment.promptLibrarySave.permissionAtom(environmentId));
  const canDelete = useAtomValue(
    serverEnvironment.promptLibraryDelete.permissionAtom(environmentId),
  );
  const deletePrompt = useAtomCommand(serverEnvironment.promptLibraryDelete, {
    reportFailure: false,
  });

  const listQuery = useEnvironmentQuery(
    environment.connection.phase === "connected"
      ? serverEnvironment.promptLibraryList({
          environmentId,
          input: activeProjectId ? { projectId: activeProjectId } : {},
        })
      : null,
  );
  const entries = listQuery.data?.prompts ?? [];
  const [editorTarget, setEditorTarget] = useState<PromptEditorTarget | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const handleDelete = async (entry: PromptLibraryEntry) => {
    if (entry.readonly) return;
    setDeletingId(entry.id);
    const result = await deletePrompt({
      environmentId,
      input: {
        slug: entry.slug,
      },
    });
    setDeletingId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Deleted prompt /${{ slug: entry.slug }}`,
      });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not delete prompt`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return (
    <>
      <SettingsRow
        title={environment.label}
        description={
          <T>
            Save reusable prompt templates and insert them from the composer with{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">/slug</code>. Templates support{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">{"{{branch}}"}</code>,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">{"{{project}}"}</code>,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">{"{{pr_url}}"}</code>, and{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">{"{{cwd}}"}</code>. Project
            prompts come from <code className="rounded bg-muted px-1 py-0.5 text-xs">t3.json</code>.
          </T>
        }
        control={
          <div className="flex flex-wrap items-center gap-2">
            {environmentProjects.length > 0 ? (
              <Select
                value={selectedProjectId}
                onValueChange={(value) => {
                  if (value !== null) setSelectedProjectId(value);
                }}
              >
                <SelectTrigger className="w-44" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="all">{gt`User prompts only`}</SelectItem>
                  {environmentProjects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            {canSave ? (
              <Button
                size="sm"
                onClick={() =>
                  setEditorTarget({
                    kind: "create",
                    environmentId,
                  })
                }
              >
                <PlusIcon className="size-3.5" />
                {gt`New prompt`}
              </Button>
            ) : null}
          </div>
        }
      >
        {environment.connection.phase !== "connected" ? (
          <p className="text-xs text-muted-foreground">
            {gt`Connect to this environment to view and edit saved prompts.`}
          </p>
        ) : entries.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {gt`No saved prompts yet. Create one to insert it quickly via / in the chat composer.`}
          </p>
        ) : (
          <div className="divide-y divide-border/50 rounded-lg border border-border/60 bg-background/40">
            {entries.map((entry) => {
              const isDeleting = deletingId === entry.id;
              return (
                <div
                  key={entry.id}
                  className="flex items-start justify-between gap-3 px-3.5 py-2.5 transition-colors first:rounded-t-lg last:rounded-b-lg hover:bg-muted/25"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="font-mono text-xs font-medium text-foreground">
                        /{entry.slug}
                      </span>
                      <span className="text-xs font-medium text-foreground">{entry.title}</span>
                      <Badge variant="outline" size="sm">
                        {entry.source === "project" ? gt`Project` : gt`User`}
                      </Badge>
                    </div>
                    {entry.description ? (
                      <p className="text-xs text-muted-foreground">{entry.description}</p>
                    ) : null}
                    <p className="line-clamp-2 whitespace-pre-wrap font-mono text-2xs text-muted-foreground">
                      {entry.body}
                    </p>
                  </div>
                  {!entry.readonly ? (
                    <div className="flex shrink-0 items-center gap-1">
                      {canSave ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          aria-label={gt`Edit ${{ title: entry.title }}`}
                          onClick={() =>
                            setEditorTarget({
                              kind: "edit",
                              environmentId,
                              entry,
                            })
                          }
                        >
                          <PencilIcon className="size-3.5" />
                        </Button>
                      ) : null}
                      {canDelete ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          aria-label={gt`Delete ${{ title: entry.title }}`}
                          disabled={isDeleting}
                          onClick={() => void handleDelete(entry)}
                        >
                          <Trash2Icon className="size-3.5 text-destructive" />
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </SettingsRow>

      <PromptEditorDialog
        target={editorTarget}
        onClose={(closedTarget) =>
          setEditorTarget((current) =>
            closedTarget === undefined || current === closedTarget ? null : current,
          )
        }
      />
    </>
  );
}

function PromptEditorDialog({
  target,
  onClose,
}: {
  readonly target: PromptEditorTarget | null;
  readonly onClose: (closedTarget?: PromptEditorTarget) => void;
}) {
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        {target !== null ? (
          <PromptEditorForm
            key={target.kind === "edit" ? target.entry.id : "create"}
            target={target}
            onClose={onClose}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function PromptEditorForm({
  target,
  onClose,
}: {
  readonly target: PromptEditorTarget;
  readonly onClose: (closedTarget?: PromptEditorTarget) => void;
}) {
  const gt = useGT();
  const formId = useId();
  const savePrompt = useAtomCommand(serverEnvironment.promptLibrarySave, { reportFailure: false });
  const editing = target.kind === "edit" ? target.entry : null;

  const [title, setTitle] = useState(editing?.title ?? "");
  const [slug, setSlug] = useState(editing?.slug ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [body, setBody] = useState(editing?.body ?? "");
  const [saving, setSaving] = useState(false);

  const normalizedSlug = normalizePromptLibrarySlug(slug.trim().length > 0 ? slug : title);
  const canSubmit =
    !saving && title.trim().length > 0 && body.trim().length > 0 && normalizedSlug.length > 0;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;

    setSaving(true);
    const result = await savePrompt({
      environmentId: target.environmentId,
      input: {
        slug: PromptLibrarySlug.make(normalizedSlug),
        ...(editing && editing.slug !== normalizedSlug ? { previousSlug: editing.slug } : {}),
        title: title.trim(),
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
        body: body.trim(),
      },
    });
    setSaving(false);

    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: editing
          ? gt`Updated prompt /${{ slug: normalizedSlug }}`
          : gt`Saved prompt /${{ slug: normalizedSlug }}`,
      });
      onClose(target);
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not save prompt`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col">
      <DialogHeader>
        <DialogTitle>{editing ? gt`Edit prompt` : gt`New prompt`}</DialogTitle>
        <DialogDescription>
          <T>
            Trigger this template from the composer with{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              /<Var>{normalizedSlug || "prompt-slug"}</Var>
            </code>
            .
          </T>
        </DialogDescription>
      </DialogHeader>

      <DialogPanel>
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-title`}>{gt`Title`}</Label>
              <Input
                id={`${formId}-title`}
                value={title}
                placeholder={gt`Code review checklist`}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-slug`}>{gt`Slash command`}</Label>
              <Input
                id={`${formId}-slug`}
                value={slug}
                placeholder={normalizedSlug || "review-pr"}
                onChange={(event) => setSlug(event.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-description`}>{gt`Description (optional)`}</Label>
            <Input
              id={`${formId}-description`}
              value={description}
              placeholder={gt`Short summary shown in the / command menu`}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-body`}>{gt`Prompt text`}</Label>
            <Textarea
              id={`${formId}-body`}
              value={body}
              rows={8}
              placeholder={gt`Write the prompt text to insert when you pick this slash command…`}
              onChange={(event) => setBody(event.target.value)}
            />
          </div>
        </div>
      </DialogPanel>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => onClose()}>
          {gt`Cancel`}
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          {saving ? gt`Saving…` : editing ? gt`Save changes` : gt`Save prompt`}
        </Button>
      </DialogFooter>
    </form>
  );
}
