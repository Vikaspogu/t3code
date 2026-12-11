import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import {
  AuthSourceControlWriteScope,
  GitRefName,
  type EnvironmentId,
  type OpenItem,
  type OpenItemWorkDraft,
  type OpenItemStartWorkInput,
  type OpenItemWorkState,
  type ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageSquarePlusIcon } from "lucide-react";
import { useContext, useId, useState } from "react";

import { useOpenInSystemBrowser } from "../../browser/useOpenInSystemBrowser";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery, type EnvironmentQueryView } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { scheduledTaskDefaultModel } from "../settings/scheduledTasksSettings.logic";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { WorktreeBaseBranchPicker } from "../WorktreeBaseBranchPicker";
import { OpenItemThreadLink } from "./OpenItemsShared";

const openItemStartsAtom = Atom.make<ReadonlyMap<string, "starting" | number>>(new Map()).pipe(
  Atom.keepAlive,
);

export function OpenItemWorkAction({
  item,
  environmentId,
}: {
  item: OpenItem;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const canStart = useAtomValue(serverEnvironment.startOpenItemWork.permissionAtom(environmentId));
  const work = useEnvironmentQuery(
    serverEnvironment.openItemWork({
      environmentId,
      input: {
        id: item.id,
        revision: item.workRevision ? `${item.updatedAt}/${item.workRevision}` : item.updatedAt,
      },
    }),
  );
  const [open, setOpen] = useState(false);
  const registry = useContext(RegistryContext);
  const starts = useAtomValue(openItemStartsAtom);
  const key = JSON.stringify([environmentId, item.id]);
  const attempt = starts.get(key);
  const saving = attempt === "starting";
  const start = useAtomCommand(serverEnvironment.startOpenItemWork, { reportFailure: false });
  const status = work.isSuccess && !work.isPending ? work.data : null;
  const needsCheck =
    typeof attempt === "number" &&
    (status?.status !== "available" || work.dataUpdatedAt <= attempt);

  const canCreateWorktree = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const retry = status?.status === "recovery_needed" ? status.retry : undefined;
  const canRetry = canStart && retry !== undefined && (!retry.worktree || canCreateWorktree);

  const runStart = async (input: OpenItemStartWorkInput) => {
    const current = registry.get(openItemStartsAtom);
    const active = current.get(key);
    if (active === "starting" || (active !== undefined && work.dataUpdatedAt <= active)) return;
    registry.set(openItemStartsAtom, new Map(current).set(key, "starting"));
    const result = await start({ environmentId, input }).catch(() => undefined);
    registry.set(
      openItemStartsAtom,
      new Map(registry.get(openItemStartsAtom)).set(key, Date.now()),
    );
    if (result?._tag === "Success" && result.value.status === "open_thread") setOpen(false);
    work.refresh();
  };

  const submit = async (draft: OpenItemWorkDraft) => {
    if (canStart && status?.status === "available") await runStart({ id: item.id, draft });
  };
  const renderRetryStart = (size: "compact" | "sm") =>
    canRetry ? (
      <Button
        size={size}
        variant="outline"
        disabled={saving || (typeof attempt === "number" && work.dataUpdatedAt <= attempt)}
        onClick={() => void runStart({ id: item.id, retry })}
      >
        {gt`Retry start`}
      </Button>
    ) : null;

  if (!open && status?.status === "open_thread") {
    return (
      <OpenItemThreadLink
        threadId={status.threadId}
        environmentId={environmentId}
        label={gt`Open work thread`}
        className="text-sm font-medium"
      />
    );
  }
  if (
    !open &&
    (status?.status === "recovery_needed" || (!saving && (needsCheck || work.error !== null)))
  ) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span role="status">{gt`Start not confirmed`}</span>
        <Button size="compact" variant="outline" disabled={work.isPending} onClick={work.refresh}>
          {gt`Check status`}
        </Button>
        {renderRetryStart("compact")}
        {canStart ? (
          <p className="w-full">{gt`You can still mark this item Done or dismiss it.`}</p>
        ) : null}
      </div>
    );
  }
  if (!canStart || (status?.status !== "available" && !open && !saving)) return null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="compact" />}>
        <MessageSquarePlusIcon aria-hidden />
        {gt`Ask agent`}
      </DialogTrigger>
      <DialogPopup>
        {open ? (
          <OpenItemWorkForm
            item={item}
            environmentId={environmentId}
            submit={submit}
            saving={saving}
            needsCheck={needsCheck || status?.status === "recovery_needed"}
            work={work}
            retryStart={renderRetryStart("sm")}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function OpenItemWorkForm({
  item,
  environmentId,
  submit,
  saving,
  needsCheck,
  work,
  retryStart,
}: {
  item: OpenItem;
  environmentId: EnvironmentId;
  submit: (draft: OpenItemWorkDraft) => Promise<void>;
  saving: boolean;
  needsCheck: boolean;
  work: EnvironmentQueryView<OpenItemWorkState>;
  retryStart: React.ReactNode;
}) {
  const gt = useGT();
  const canCreateWorktree = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const sourceUrl = item.source?.url;
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const fieldId = useId();
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && project.archivedAt == null,
  );
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [workspace, setWorkspace] = useState<"root" | "worktree">("root");
  const [baseRef, setBaseRef] = useState("");
  const [startFromOrigin, setStartFromOrigin] = useState(true);
  const [instruction, setInstruction] = useState("");
  const [error, setError] = useState<string | null>(null);
  const project = projects.find((entry) => entry.id === projectId) ?? null;
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const modelSelection = scheduledTaskDefaultModel(settings, project, entries);
  const freshStatus = work.isSuccess && !work.isPending ? work.data : null;
  const recoveredThread = freshStatus?.status === "open_thread" ? freshStatus.threadId : null;
  const canSubmit =
    !needsCheck &&
    freshStatus?.status === "available" &&
    !saving &&
    instruction.trim().length > 0 &&
    modelSelection !== null &&
    (projectId === null || project !== null) &&
    (workspace === "root" || (canCreateWorktree && baseRef !== ""));

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Ask agent`}</DialogTitle>
        <DialogDescription>{gt`Start a thread linked to this item.`}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={fieldId}
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit || modelSelection === null) return;
            void submit({
              projectId,
              workspaceStrategy:
                workspace === "root"
                  ? { type: "root" }
                  : { type: "worktree", baseRef: GitRefName.make(baseRef), startFromOrigin },
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              instruction: instruction.trim(),
            });
          }}
        >
          <fieldset className="min-w-0 space-y-4" disabled={saving}>
            <div className="space-y-1 border-s-2 border-border ps-3">
              <p className="wrap-anywhere text-sm font-medium">{item.title}</p>
              {item.source?.excerpt ? (
                <div className="space-y-1 text-sm text-muted-foreground">
                  <p>{gt`Source excerpt`}</p>
                  <blockquote className="line-clamp-3 wrap-anywhere">
                    {item.source.excerpt}
                  </blockquote>
                </div>
              ) : null}
              {sourceUrl ? (
                <InlineButton
                  onClick={() =>
                    void openInSystemBrowser(sourceUrl).catch(() => {
                      setError(gt`Could not open link`);
                    })
                  }
                >{gt`Open source conversation`}</InlineButton>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor={`${fieldId}-instruction`}>
                {gt`What should the agent do?`}
              </label>
              <Textarea
                id={`${fieldId}-instruction`}
                value={instruction}
                onChange={(event) => setInstruction(event.target.value)}
                placeholder={gt`For example, investigate the cause and suggest next steps.`}
                rows={3}
                maxLength={8_000}
                required
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <label className="text-sm font-medium" htmlFor={`${fieldId}-project`}>
                  {gt`Project`}
                </label>
                <Select
                  value={projectId ?? ""}
                  onValueChange={(value) => {
                    setProjectId(projects.find((entry) => entry.id === value)?.id ?? null);
                    setWorkspace("root");
                    setBaseRef("");
                  }}
                >
                  <SelectTrigger id={`${fieldId}-project`} size="sm" className="w-full">
                    <SelectValue>{project?.title ?? gt`No project`}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="">{gt`No project`}</SelectItem>
                    {projects.map((entry) => (
                      <SelectItem key={entry.id} value={entry.id}>
                        {entry.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              {project ? (
                <div className="min-w-0 space-y-1.5">
                  <label className="text-sm font-medium" htmlFor={`${fieldId}-workspace`}>
                    {gt`Workspace`}
                  </label>
                  <Select
                    value={workspace}
                    onValueChange={(value) =>
                      setWorkspace(value === "worktree" ? "worktree" : "root")
                    }
                  >
                    <SelectTrigger id={`${fieldId}-workspace`} size="sm" className="w-full">
                      <SelectValue>
                        {workspace === "worktree" ? gt`New worktree` : gt`Project folder`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="root">{gt`Project folder`}</SelectItem>
                      {canCreateWorktree ? (
                        <SelectItem value="worktree">{gt`New worktree`}</SelectItem>
                      ) : null}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>
            {project && workspace === "worktree" ? (
              <div className="space-y-1.5">
                <label className="text-sm font-medium" htmlFor={`${fieldId}-base`}>
                  {gt`Base branch`}
                </label>
                <WorktreeBaseBranchPicker
                  id={`${fieldId}-base`}
                  environmentId={environmentId}
                  cwd={project.workspaceRoot}
                  value={baseRef}
                  onValueChange={setBaseRef}
                  startFromOrigin={startFromOrigin}
                  onStartFromOriginChange={setStartFromOrigin}
                />
              </div>
            ) : null}
            {modelSelection === null ? (
              <p role="status" className="text-sm text-muted-foreground">
                {gt`No agent model is available on this environment.`}
              </p>
            ) : null}
            {needsCheck && recoveredThread === null ? (
              <p role="status" className="text-sm text-muted-foreground">
                {gt`Start not confirmed`}
              </p>
            ) : null}
            {error ? (
              <p className="text-sm text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </fieldset>
        </form>
      </DialogPanel>
      <DialogFooter>
        {recoveredThread !== null ? (
          <OpenItemThreadLink
            threadId={recoveredThread}
            environmentId={environmentId}
            label={gt`Open work thread`}
            className="text-sm font-medium"
          />
        ) : needsCheck ? (
          <Button size="sm" variant="outline" disabled={work.isPending} onClick={work.refresh}>
            {gt`Check status`}
          </Button>
        ) : null}
        {retryStart}
        <DialogClose render={<Button size="sm" variant="outline" disabled={saving} />}>
          {gt`Cancel`}
        </DialogClose>
        <Button size="sm" type="submit" form={fieldId} disabled={!canSubmit}>
          {saving ? gt`Starting…` : gt`Start`}
        </Button>
      </DialogFooter>
    </>
  );
}
