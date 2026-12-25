import type {
  EnvironmentId,
  GitStagingFile,
  GitStagingStatusResult,
  GitWorktreeInfo,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListRow } from "../../../components/ui/ListRow";
import { ListSection } from "../../../components/ui/ListSection";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vcsEnvironment } from "../../../state/vcs";

function errorMessage(cause: unknown, fallback: string): string {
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

function fileBadge(file: GitStagingFile): string {
  if (file.state === "untracked") return "??";
  return `${file.indexStatus}${file.workTreeStatus}`.trim() || file.state;
}

export function GitStagingAndWorktreesSection({
  environmentId,
  cwd,
  canWrite,
  busy,
  refreshToken,
  refreshTick,
  onCommitStaged,
  onRefreshStatus,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly canWrite: boolean;
  readonly busy: boolean;
  readonly refreshToken: unknown;
  readonly refreshTick: number;
  readonly onCommitStaged: () => Promise<void>;
  readonly onRefreshStatus: () => void;
}) {
  const gt = useGT();
  const getStagingStatus = useAtomCommand(vcsEnvironment.getStagingStatus, {
    reportFailure: false,
  });
  const stageFilesCmd = useAtomCommand(vcsEnvironment.stageFiles, { reportFailure: false });
  const unstageFilesCmd = useAtomCommand(vcsEnvironment.unstageFiles, { reportFailure: false });
  const listWorktrees = useAtomCommand(vcsEnvironment.listWorktrees, { reportFailure: false });
  const removeWorktreeCmd = useAtomCommand(vcsEnvironment.removeWorktree, {
    reportFailure: false,
  });

  const [staging, setStaging] = useState<GitStagingStatusResult | null>(null);
  const [worktrees, setWorktrees] = useState<ReadonlyArray<GitWorktreeInfo>>([]);
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const worktreeSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const lastTokenRef = useRef<unknown>(null);

  const loadAll = useCallback(async () => {
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    const wtSeq = worktreeSeqRef.current + 1;
    worktreeSeqRef.current = wtSeq;
    const [stagingRes, wtRes] = await Promise.all([
      getStagingStatus({ environmentId, input: { cwd } }),
      listWorktrees({ environmentId, input: { cwd } }),
    ]);
    if (!mountedRef.current) return;
    if (seqRef.current === seq) {
      if (AsyncResult.isSuccess(stagingRes)) {
        setStaging(stagingRes.value);
        setError(null);
      } else if (AsyncResult.isFailure(stagingRes)) {
        setError(errorMessage(stagingRes.cause, gt`Failed to read Git staging status.`));
      }
    }
    if (worktreeSeqRef.current === wtSeq) {
      if (AsyncResult.isSuccess(wtRes)) {
        setWorktrees(wtRes.value.worktrees);
      } else if (AsyncResult.isFailure(wtRes)) {
        setWorktrees([]);
      }
    }
  }, [cwd, environmentId, getStagingStatus, gt, listWorktrees]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime so in-flight mutations never write state after repository switch/unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads live Git staging index and worktrees from the server when repository or status changes
  useEffect(() => {
    let cancelled = false;
    lastTokenRef.current = [refreshToken, refreshTick];
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    const wtSeq = worktreeSeqRef.current + 1;
    worktreeSeqRef.current = wtSeq;
    void Promise.all([
      getStagingStatus({ environmentId, input: { cwd } }),
      listWorktrees({ environmentId, input: { cwd } }),
    ]).then(([stagingRes, wtRes]) => {
      if (cancelled || !mountedRef.current) return;
      if (seqRef.current === seq) {
        if (AsyncResult.isSuccess(stagingRes)) {
          setStaging(stagingRes.value);
          setError(null);
        } else if (AsyncResult.isFailure(stagingRes)) {
          setError(errorMessage(stagingRes.cause, gt`Failed to read Git staging status.`));
        }
      }
      if (worktreeSeqRef.current === wtSeq) {
        if (AsyncResult.isSuccess(wtRes)) {
          setWorktrees(wtRes.value.worktrees);
        } else if (AsyncResult.isFailure(wtRes)) {
          setWorktrees([]);
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cwd, environmentId, getStagingStatus, gt, listWorktrees, refreshToken, refreshTick]);

  const stagedFiles = (staging?.files ?? []).filter(
    (file) => file.state === "staged" || file.state === "partial",
  );
  const unstagedFiles = (staging?.files ?? []).filter(
    (file) => file.state === "unstaged" || file.state === "untracked" || file.state === "partial",
  );

  const disabled = busy || localBusy || !canWrite;

  const handleStage = async (paths: ReadonlyArray<string>) => {
    if (disabled || paths.length === 0) return;
    setLocalBusy(true);
    setError(null);
    const result = await stageFilesCmd({ environmentId, input: { cwd, paths: [...paths] } });
    if (!mountedRef.current) return;
    setLocalBusy(false);
    if (AsyncResult.isSuccess(result)) {
      seqRef.current += 1;
      setStaging(result.value);
      onRefreshStatus();
    } else if (AsyncResult.isFailure(result)) {
      setError(errorMessage(result.cause, gt`Failed to stage files.`));
    }
  };

  const handleUnstage = async (paths: ReadonlyArray<string>) => {
    if (disabled || paths.length === 0) return;
    setLocalBusy(true);
    setError(null);
    const result = await unstageFilesCmd({ environmentId, input: { cwd, paths: [...paths] } });
    if (!mountedRef.current) return;
    setLocalBusy(false);
    if (AsyncResult.isSuccess(result)) {
      seqRef.current += 1;
      setStaging(result.value);
      onRefreshStatus();
    } else if (AsyncResult.isFailure(result)) {
      setError(errorMessage(result.cause, gt`Failed to unstage files.`));
    }
  };

  const performRemoveWorktree = async (worktree: GitWorktreeInfo, force: boolean) => {
    if (disabled) return;
    setLocalBusy(true);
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
    setLocalBusy(false);
    if (AsyncResult.isSuccess(result)) {
      seqRef.current += 1;
      await loadAll();
    } else if (AsyncResult.isFailure(result)) {
      setError(errorMessage(result.cause, gt`Failed to remove worktree.`));
    }
  };

  const handlePressWorktree = (worktree: GitWorktreeInfo) => {
    if (disabled || worktree.isMain || worktree.isCurrent || worktree.isLocked) return;
    if (worktree.isDirty) {
      Alert.alert(
        gt`Force remove dirty worktree?`,
        gt`Uncommitted changes in ${worktree.branch ?? worktree.path} will be lost.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          {
            text: gt`Force remove`,
            style: "destructive",
            onPress: () => void performRemoveWorktree(worktree, true),
          },
        ],
      );
      return;
    }
    Alert.alert(gt`Remove worktree?`, gt`Remove ${worktree.branch ?? worktree.path}?`, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt`Remove`,
        style: "destructive",
        onPress: () => void performRemoveWorktree(worktree, false),
      },
    ]);
  };

  return (
    <>
      {error ? (
        <ListSection title={gt`Staging error`}>
          <Text textRole="footnote" className="p-4 text-destructive">
            {error}
          </Text>
        </ListSection>
      ) : null}

      <ListSection title={gt`Staged (${stagedFiles.length})`}>
        {stagedFiles.length === 0 ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            {gt`No staged files. Tap an unstaged file below to stage it.`}
          </Text>
        ) : (
          <>
            {canWrite ? (
              <ListRow
                icon="checkmark.circle"
                label={gt`Commit staged changes`}
                description={gt`Commits only staged files, leaving unstaged changes untouched`}
                disabled={disabled}
                onPress={() => {
                  void onCommitStaged().then(() => loadAll());
                }}
              />
            ) : null}
            {canWrite ? (
              <ListRow
                icon="minus"
                label={gt`Unstage all`}
                disabled={disabled}
                onPress={() =>
                  void handleUnstage(
                    stagedFiles.flatMap((file) =>
                      file.indexStatus === "R" && file.previousPath
                        ? [file.path, file.previousPath]
                        : [file.path],
                    ),
                  )
                }
              />
            ) : null}
            {stagedFiles.map((file) => (
              <ListRow
                key={`staged:${file.path}`}
                icon="minus"
                label={file.path}
                description={canWrite ? gt`Tap to unstage · ${fileBadge(file)}` : fileBadge(file)}
                disabled={disabled}
                onPress={() => {
                  if (canWrite)
                    void handleUnstage(
                      file.indexStatus === "R" && file.previousPath
                        ? [file.path, file.previousPath]
                        : [file.path],
                    );
                }}
              />
            ))}
          </>
        )}
      </ListSection>

      <ListSection title={gt`Unstaged (${unstagedFiles.length})`}>
        {unstagedFiles.length === 0 ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            {gt`No unstaged changes.`}
          </Text>
        ) : (
          <>
            {canWrite ? (
              <ListRow
                icon="plus"
                label={gt`Stage all`}
                disabled={disabled}
                onPress={() => void handleStage(unstagedFiles.map((file) => file.path))}
              />
            ) : null}
            {unstagedFiles.map((file) => (
              <ListRow
                key={`unstaged:${file.path}`}
                icon="plus"
                label={file.path}
                description={canWrite ? gt`Tap to stage · ${fileBadge(file)}` : fileBadge(file)}
                disabled={disabled}
                onPress={() => {
                  if (canWrite) void handleStage([file.path]);
                }}
              />
            ))}
          </>
        )}
      </ListSection>

      {worktrees.length > 0 ? (
        <ListSection title={gt`Worktrees (${worktrees.length})`}>
          {worktrees.map((worktree) => {
            const removable =
              canWrite && !worktree.isMain && !worktree.isCurrent && !worktree.isLocked;
            const tags = [
              worktree.isMain ? gt`Main` : null,
              worktree.isCurrent ? gt`Current` : null,
              worktree.isDirty ? gt`Dirty` : null,
              worktree.isLocked ? gt`Locked` : null,
              worktree.isPrunable ? gt`Prunable` : null,
            ]
              .filter((tag): tag is string => tag !== null)
              .join(" · ");
            const subtitle = tags.length > 0 ? `${tags} · ${worktree.path}` : worktree.path;
            return (
              <ListRow
                key={worktree.path}
                icon={removable ? "trash" : "folder"}
                label={
                  worktree.branch ??
                  (worktree.headSha ? worktree.headSha.slice(0, 8) : gt`Detached HEAD`)
                }
                description={subtitle}
                disabled={disabled || !removable}
                onPress={() => {
                  if (removable) handlePressWorktree(worktree);
                }}
              />
            );
          })}
        </ListSection>
      ) : null}
    </>
  );
}
