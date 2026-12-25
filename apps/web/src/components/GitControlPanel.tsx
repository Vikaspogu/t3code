import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type GitStagingFile,
  type GitStagingStatusResult,
  type GitWorktreeInfo,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  FolderGit2Icon,
  MinusIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { randomUUID } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsActionManager, vcsEnvironment } from "~/state/vcs";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { toastManager } from "./ui/toast";

interface GitControlPanelProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly statusRevision?: string | undefined;
  readonly onRefreshDiff?: () => void;
}

function errorMessageFromCause(cause: unknown, fallback: string): string {
  if (
    cause &&
    typeof cause === "object" &&
    "message" in cause &&
    typeof cause.message === "string"
  ) {
    return cause.message;
  }
  return fallback;
}

function statusBadgeLabel(file: GitStagingFile): string {
  if (file.state === "untracked") return "??";
  return `${file.indexStatus}${file.workTreeStatus}`.trim() || file.state;
}

export function GitControlPanel({
  environmentId,
  cwd,
  threadId,
  projectId,
  statusRevision,
  onRefreshDiff,
}: GitControlPanelProps) {
  const gt = useGT();
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);

  const getStagingStatus = useAtomCommand(vcsEnvironment.getStagingStatus, {
    reportFailure: false,
  });
  const stageFilesCmd = useAtomCommand(vcsEnvironment.stageFiles, { reportFailure: false });
  const unstageFilesCmd = useAtomCommand(vcsEnvironment.unstageFiles, { reportFailure: false });
  const listWorktrees = useAtomCommand(vcsEnvironment.listWorktrees, { reportFailure: false });
  const removeWorktreeCmd = useAtomCommand(vcsEnvironment.removeWorktree, {
    reportFailure: false,
  });
  const runStackedAction = useAtomCommand(
    vcsActionManager.runStackedAction({ environmentId, cwd }),
    { reportFailure: false },
  );

  const [staging, setStaging] = useState<GitStagingStatusResult | null>(null);
  const [worktrees, setWorktrees] = useState<ReadonlyArray<GitWorktreeInfo>>([]);
  const [refreshTick, setRefreshTick] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [confirmDirtyRemovePath, setConfirmDirtyRemovePath] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const worktreeSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const loadAll = async () => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const wtSeq = worktreeSeqRef.current + 1;
    worktreeSeqRef.current = wtSeq;
    const [stagingResult, worktreesResult] = await Promise.all([
      getStagingStatus({ environmentId, input: { cwd } }),
      listWorktrees({ environmentId, input: { cwd } }),
    ]);
    if (!mountedRef.current) return;

    if (requestSeqRef.current === seq) {
      if (AsyncResult.isSuccess(stagingResult)) {
        setStaging(stagingResult.value);
        setError(null);
      } else if (AsyncResult.isFailure(stagingResult)) {
        setError(
          errorMessageFromCause(stagingResult.cause, gt`Failed to read Git staging status.`),
        );
      }
    }
    if (worktreeSeqRef.current === wtSeq) {
      if (AsyncResult.isSuccess(worktreesResult)) {
        setWorktrees(worktreesResult.value.worktrees);
      } else if (AsyncResult.isFailure(worktreesResult)) {
        setWorktrees([]);
      }
    }
  };

  const lastStatusKeyRef = useRef("");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime so in-flight RPC mutations never write state after repository switch/unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches live Git staging index from the server when repository target or VCS revision changes
  useEffect(() => {
    let cancelled = false;
    lastStatusKeyRef.current = `${statusRevision ?? ""}:${refreshTick}`;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    void getStagingStatus({ environmentId, input: { cwd } }).then((stagingResult) => {
      if (cancelled || !mountedRef.current || requestSeqRef.current !== seq) return;
      if (AsyncResult.isSuccess(stagingResult)) {
        setStaging(stagingResult.value);
        setError(null);
      } else if (AsyncResult.isFailure(stagingResult)) {
        setError(
          errorMessageFromCause(stagingResult.cause, gt`Failed to read Git staging status.`),
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, cwd, statusRevision, refreshTick, getStagingStatus, gt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads repository worktrees on mount or explicit refresh without re-scanning every worktree on file edits
  useEffect(() => {
    let cancelled = false;
    const seq = worktreeSeqRef.current + 1 + refreshTick;
    worktreeSeqRef.current = seq;
    void listWorktrees({ environmentId, input: { cwd } }).then((worktreesResult) => {
      if (cancelled || !mountedRef.current || worktreeSeqRef.current !== seq) return;
      if (AsyncResult.isSuccess(worktreesResult)) {
        setWorktrees(worktreesResult.value.worktrees);
      } else if (AsyncResult.isFailure(worktreesResult)) {
        setWorktrees([]);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, cwd, refreshTick, listWorktrees]);

  const stagedFiles = (staging?.files ?? []).filter(
    (file) => file.state === "staged" || file.state === "partial",
  );
  const unstagedFiles = (staging?.files ?? []).filter(
    (file) => file.state === "unstaged" || file.state === "untracked" || file.state === "partial",
  );

  const handleStage = async (paths: ReadonlyArray<string>) => {
    if (!canWrite || paths.length === 0 || busyAction !== null) return;
    setBusyAction("stage");
    setError(null);
    const result = await stageFilesCmd({ environmentId, input: { cwd, paths: [...paths] } });
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (AsyncResult.isSuccess(result)) {
      requestSeqRef.current += 1;
      setStaging(result.value);
      onRefreshDiff?.();
    } else if (AsyncResult.isFailure(result)) {
      const msg = errorMessageFromCause(result.cause, gt`Failed to stage files.`);
      setError(msg);
      toastManager.add({ type: "error", title: gt`Stage failed`, description: msg });
    }
  };

  const handleUnstage = async (paths: ReadonlyArray<string>) => {
    if (!canWrite || paths.length === 0 || busyAction !== null) return;
    setBusyAction("unstage");
    setError(null);
    const result = await unstageFilesCmd({ environmentId, input: { cwd, paths: [...paths] } });
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (AsyncResult.isSuccess(result)) {
      requestSeqRef.current += 1;
      setStaging(result.value);
      onRefreshDiff?.();
    } else if (AsyncResult.isFailure(result)) {
      const msg = errorMessageFromCause(result.cause, gt`Failed to unstage files.`);
      setError(msg);
      toastManager.add({ type: "error", title: gt`Unstage failed`, description: msg });
    }
  };

  const handleCommitStaged = async () => {
    if (!canWrite || stagedFiles.length === 0 || busyAction !== null) return;
    setBusyAction("commit");
    setError(null);
    const trimmed = commitMessage.trim();
    const result = await runStackedAction({
      actionId: randomUUID(),
      action: "commit",
      stagedOnly: true,
      ...(trimmed.length > 0 ? { commitMessage: trimmed } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
    });
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (AsyncResult.isSuccess(result)) {
      setCommitMessage("");
      toastManager.add({
        type: "success",
        title: gt`Committed staged changes`,
      });
      await loadAll();
      onRefreshDiff?.();
    } else if (AsyncResult.isFailure(result)) {
      const msg = errorMessageFromCause(result.cause, gt`Failed to commit staged changes.`);
      setError(msg);
      toastManager.add({ type: "error", title: gt`Commit failed`, description: msg });
    }
  };

  const handleRemoveWorktree = async (worktree: GitWorktreeInfo, force: boolean) => {
    if (!canWrite || busyAction !== null) return;
    if (worktree.isDirty && !force) {
      setConfirmDirtyRemovePath(worktree.path);
      return;
    }
    setConfirmDirtyRemovePath(null);
    setBusyAction(`remove:${worktree.path}`);
    setError(null);
    const result = await removeWorktreeCmd({
      environmentId,
      input: {
        cwd,
        path: worktree.path,
        ...(force ? { force: true } : {}),
      },
    });
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "success",
        title: gt`Removed worktree`,
        description: worktree.branch ?? worktree.path,
      });
      await loadAll();
    } else if (AsyncResult.isFailure(result)) {
      const msg = errorMessageFromCause(result.cause, gt`Failed to remove worktree.`);
      setError(msg);
      toastManager.add({ type: "error", title: gt`Worktree removal failed`, description: msg });
    }
  };

  const isBusy = busyAction !== null;

  return (
    <div className="shrink-0 border-b border-border/70 bg-muted/20 px-3 py-2.5 text-xs">
      <div className="flex items-center justify-between gap-2 pb-2">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <FolderGit2Icon className="size-3.5 text-muted-foreground" />
          <span>
            <T>Staging & Worktrees</T>
          </span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={isBusy}
          onClick={() => setRefreshTick((tick) => tick + 1)}
        >
          <RefreshCwIcon className="size-3" />
          <T>Refresh</T>
        </Button>
      </div>

      {error ? (
        <p className="mb-2 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-2xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              <T>
                Staged (<Var>{stagedFiles.length}</Var>)
              </T>
            </span>
            {stagedFiles.length > 0 && canWrite ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={isBusy}
                onClick={() =>
                  void handleUnstage(
                    stagedFiles.flatMap((file) =>
                      file.indexStatus === "R" && file.previousPath
                        ? [file.path, file.previousPath]
                        : [file.path],
                    ),
                  )
                }
              >
                <T>Unstage all</T>
              </Button>
            ) : null}
          </div>

          {stagedFiles.length === 0 ? (
            <p className="text-2xs text-muted-foreground">
              <T>No staged files. Stage files below to commit only selected changes.</T>
            </p>
          ) : (
            <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
              {stagedFiles.map((file) => (
                <div
                  key={`staged:${file.path}`}
                  className="flex items-center justify-between gap-2 rounded border border-border/60 bg-background/70 px-2 py-1"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Badge variant="outline" size="sm">
                      {statusBadgeLabel(file)}
                    </Badge>
                    <span className="truncate font-mono text-2xs text-foreground">{file.path}</span>
                  </div>
                  {canWrite ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={isBusy}
                      aria-label={gt`Unstage ${file.path}`}
                      onClick={() =>
                        void handleUnstage(
                          file.indexStatus === "R" && file.previousPath
                            ? [file.path, file.previousPath]
                            : [file.path],
                        )
                      }
                    >
                      <MinusIcon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {stagedFiles.length > 0 && canWrite ? (
            <div className="flex items-center gap-1.5 pt-1">
              <Input
                size="sm"
                value={commitMessage}
                onChange={(event) => setCommitMessage(event.target.value)}
                placeholder={gt`Commit message (optional, auto-generated if empty)`}
                disabled={isBusy}
              />
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={isBusy}
                onClick={() => void handleCommitStaged()}
              >
                <CheckIcon className="size-3.5" />
                {busyAction === "commit" ? <T>Committing…</T> : <T>Commit staged</T>}
              </Button>
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="font-medium text-foreground">
              <T>
                Unstaged (<Var>{unstagedFiles.length}</Var>)
              </T>
            </span>
            {unstagedFiles.length > 0 && canWrite ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={isBusy}
                onClick={() => void handleStage(unstagedFiles.map((file) => file.path))}
              >
                <T>Stage all</T>
              </Button>
            ) : null}
          </div>

          {unstagedFiles.length === 0 ? (
            <p className="text-2xs text-muted-foreground">
              <T>No unstaged changes.</T>
            </p>
          ) : (
            <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
              {unstagedFiles.map((file) => (
                <div
                  key={`unstaged:${file.path}`}
                  className="flex items-center justify-between gap-2 rounded border border-border/60 bg-background/70 px-2 py-1"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Badge variant="outline" size="sm">
                      {statusBadgeLabel(file)}
                    </Badge>
                    <span className="truncate font-mono text-2xs text-foreground">{file.path}</span>
                  </div>
                  {canWrite ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={isBusy}
                      aria-label={gt`Stage ${file.path}`}
                      onClick={() => void handleStage([file.path])}
                    >
                      <PlusIcon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              <T>
                Worktrees (<Var>{worktrees.length}</Var>)
              </T>
            </span>
          </div>

          {worktrees.length === 0 ? (
            <p className="text-2xs text-muted-foreground">
              <T>No worktrees found.</T>
            </p>
          ) : (
            <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
              {worktrees.map((worktree) => {
                const removable =
                  canWrite && !worktree.isMain && !worktree.isCurrent && !worktree.isLocked;
                const confirmingForce = confirmDirtyRemovePath === worktree.path;
                return (
                  <div
                    key={worktree.path}
                    className="rounded border border-border/60 bg-background/70 px-2 py-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="truncate font-medium text-foreground">
                            {worktree.branch ??
                              (worktree.headSha ? worktree.headSha.slice(0, 8) : gt`Detached HEAD`)}
                          </span>
                          {worktree.isMain ? (
                            <Badge variant="outline" size="sm">
                              <T>Main</T>
                            </Badge>
                          ) : null}
                          {worktree.isCurrent ? (
                            <Badge variant="secondary" size="sm">
                              <T>Current</T>
                            </Badge>
                          ) : null}
                          {worktree.isDirty ? (
                            <Badge variant="warning" size="sm">
                              <T>Dirty</T>
                            </Badge>
                          ) : null}
                          {worktree.isLocked ? (
                            <Badge variant="outline" size="sm">
                              <T>Locked</T>
                            </Badge>
                          ) : null}
                          {worktree.isPrunable ? (
                            <Badge variant="outline" size="sm">
                              <T>Prunable</T>
                            </Badge>
                          ) : null}
                        </div>
                        <p className="truncate font-mono text-2xs text-muted-foreground">
                          {worktree.path}
                        </p>
                      </div>
                      {removable && !confirmingForce ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={isBusy}
                          aria-label={gt`Remove worktree ${worktree.branch ?? worktree.path}`}
                          onClick={() => void handleRemoveWorktree(worktree, false)}
                        >
                          <Trash2Icon className="size-3" />
                        </Button>
                      ) : null}
                    </div>
                    {confirmingForce ? (
                      <div className="mt-1.5 flex items-center justify-between gap-2 rounded bg-warning/10 px-2 py-1 text-2xs">
                        <span className="text-foreground">
                          <T>Uncommitted changes will be lost.</T>
                        </span>
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={isBusy}
                            onClick={() => setConfirmDirtyRemovePath(null)}
                          >
                            <T>Cancel</T>
                          </Button>
                          <Button
                            type="button"
                            variant="destructive"
                            size="xs"
                            disabled={isBusy}
                            onClick={() => void handleRemoveWorktree(worktree, true)}
                          >
                            <T>Force remove</T>
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
