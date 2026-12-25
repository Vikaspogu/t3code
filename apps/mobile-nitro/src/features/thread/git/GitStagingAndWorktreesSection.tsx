import type {
  EnvironmentId,
  GitStagingFile,
  GitStagingStatusResult,
  GitWorktreeInfo,
} from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useRef, useState } from "react";

import { useMessages } from "../../../i18n/messages.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { vcsEnvironment } from "../../../state/vcs.ts";
import { GroupedRow, GroupedSection } from "../../../ui/Grouped.tsx";
import { useTheme } from "../../../ui/theme.ts";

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
  const theme = useTheme();
  const m = useMessages();
  const [staging, setStaging] = useState<GitStagingStatusResult | null>(null);
  const [worktrees, setWorktrees] = useState<ReadonlyArray<GitWorktreeInfo>>([]);
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRemovePath, setConfirmRemovePath] = useState<string | null>(null);
  const seqRef = useRef(0);
  const worktreeSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const lastTokenRef = useRef<unknown>(null);

  const loadAll = async () => {
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    const wtSeq = worktreeSeqRef.current + 1;
    worktreeSeqRef.current = wtSeq;
    const [stagingRes, wtRes] = await Promise.all([
      runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.getStagingStatus,
        { environmentId, input: { cwd } },
        { reportFailure: false },
      ),
      runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.listWorktrees,
        { environmentId, input: { cwd } },
        { reportFailure: false },
      ),
    ]);
    if (!mountedRef.current) return;
    if (seqRef.current === seq) {
      if (AsyncResult.isSuccess(stagingRes)) {
        setStaging(stagingRes.value);
        setError(null);
      } else if (AsyncResult.isFailure(stagingRes)) {
        setError(errorMessage(stagingRes.cause, m(msg("Failed to read Git staging status."))));
      }
    }
    if (worktreeSeqRef.current === wtSeq) {
      if (AsyncResult.isSuccess(wtRes)) {
        setWorktrees(wtRes.value.worktrees);
      } else if (AsyncResult.isFailure(wtRes)) {
        setWorktrees([]);
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    lastTokenRef.current = [refreshToken, refreshTick];
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    const wtSeq = worktreeSeqRef.current + 1;
    worktreeSeqRef.current = wtSeq;
    void Promise.all([
      runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.getStagingStatus,
        { environmentId, input: { cwd } },
        { reportFailure: false },
      ),
      runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.listWorktrees,
        { environmentId, input: { cwd } },
        { reportFailure: false },
      ),
    ]).then(([stagingRes, wtRes]) => {
      if (cancelled || !mountedRef.current) return;
      if (seqRef.current === seq) {
        if (AsyncResult.isSuccess(stagingRes)) {
          setStaging(stagingRes.value);
          setError(null);
        } else if (AsyncResult.isFailure(stagingRes)) {
          setError(errorMessage(stagingRes.cause, m(msg("Failed to read Git staging status."))));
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
  }, [environmentId, cwd, refreshToken, refreshTick, m]);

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
    const result = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.stageFiles,
      { environmentId, input: { cwd, paths: [...paths] } },
      { reportFailure: false },
    );
    if (!mountedRef.current) return;
    setLocalBusy(false);
    if (AsyncResult.isSuccess(result)) {
      seqRef.current += 1;
      setStaging(result.value);
      onRefreshStatus();
    } else if (AsyncResult.isFailure(result)) {
      setError(errorMessage(result.cause, m(msg("Failed to stage files."))));
    }
  };

  const handleUnstage = async (paths: ReadonlyArray<string>) => {
    if (disabled || paths.length === 0) return;
    setLocalBusy(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.unstageFiles,
      { environmentId, input: { cwd, paths: [...paths] } },
      { reportFailure: false },
    );
    if (!mountedRef.current) return;
    setLocalBusy(false);
    if (AsyncResult.isSuccess(result)) {
      seqRef.current += 1;
      setStaging(result.value);
      onRefreshStatus();
    } else if (AsyncResult.isFailure(result)) {
      setError(errorMessage(result.cause, m(msg("Failed to unstage files."))));
    }
  };

  const handleRemoveWorktree = async (worktree: GitWorktreeInfo) => {
    if (disabled || worktree.isMain || worktree.isCurrent || worktree.isLocked) return;
    if (confirmRemovePath !== worktree.path) {
      setConfirmRemovePath(worktree.path);
      return;
    }
    setConfirmRemovePath(null);
    setLocalBusy(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.removeWorktree,
      {
        environmentId,
        input: {
          cwd,
          path: worktree.path,
          ...(worktree.isDirty ? { force: true } : {}),
        },
      },
      { reportFailure: false },
    );
    if (!mountedRef.current) return;
    setLocalBusy(false);
    if (AsyncResult.isSuccess(result)) {
      seqRef.current += 1;
      await loadAll();
    } else if (AsyncResult.isFailure(result)) {
      setError(errorMessage(result.cause, m(msg("Failed to remove worktree."))));
    }
  };

  return (
    <>
      {error ? (
        <GroupedSection key="staging-error" title={m(msg("Staging error"))}>
          <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
            <Text fontSize={14} color={theme.danger} numberOfLines={0}>
              {error}
            </Text>
          </View>
        </GroupedSection>
      ) : null}

      <GroupedSection key="staged-files" title={`${m(msg("Staged"))} (${stagedFiles.length})`}>
        {stagedFiles.length === 0 ? (
          <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {m(msg("No staged files. Tap an unstaged file below to stage it."))}
            </Text>
          </View>
        ) : (
          <>
            {canWrite ? (
              <GroupedRow
                icon="checkmark.circle"
                title={m(msg("Commit staged changes"))}
                subtitle={m(msg("Commits only staged files, leaving unstaged changes untouched"))}
                disabled={disabled}
                onPress={() => {
                  void onCommitStaged().then(() => loadAll());
                }}
              />
            ) : null}
            {canWrite ? (
              <GroupedRow
                icon="minus.circle"
                title={m(msg("Unstage all"))}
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
              <GroupedRow
                key={`staged:${file.path}`}
                icon="minus.circle"
                title={file.path}
                detail={fileBadge(file)}
                disabled={disabled}
                onPress={
                  canWrite
                    ? () =>
                        void handleUnstage(
                          file.indexStatus === "R" && file.previousPath
                            ? [file.path, file.previousPath]
                            : [file.path],
                        )
                    : undefined
                }
              />
            ))}
          </>
        )}
      </GroupedSection>

      <GroupedSection
        key="unstaged-files"
        title={`${m(msg("Unstaged"))} (${unstagedFiles.length})`}
      >
        {unstagedFiles.length === 0 ? (
          <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {m(msg("No unstaged changes."))}
            </Text>
          </View>
        ) : (
          <>
            {canWrite ? (
              <GroupedRow
                icon="plus.circle"
                title={m(msg("Stage all"))}
                disabled={disabled}
                onPress={() => void handleStage(unstagedFiles.map((file) => file.path))}
              />
            ) : null}
            {unstagedFiles.map((file) => (
              <GroupedRow
                key={`unstaged:${file.path}`}
                icon="plus.circle"
                title={file.path}
                detail={fileBadge(file)}
                disabled={disabled}
                onPress={canWrite ? () => void handleStage([file.path]) : undefined}
              />
            ))}
          </>
        )}
      </GroupedSection>

      {worktrees.length > 0 ? (
        <GroupedSection key="worktrees-list" title={`${m(msg("Worktrees"))} (${worktrees.length})`}>
          {worktrees.map((worktree) => {
            const removable =
              canWrite && !worktree.isMain && !worktree.isCurrent && !worktree.isLocked;
            const confirming = confirmRemovePath === worktree.path;
            const tags = [
              worktree.isMain ? m(msg("Main")) : null,
              worktree.isCurrent ? m(msg("Current")) : null,
              worktree.isDirty ? m(msg("Dirty")) : null,
              worktree.isLocked ? m(msg("Locked")) : null,
              worktree.isPrunable ? m(msg("Prunable")) : null,
            ]
              .filter((tag): tag is string => tag !== null)
              .join(" · ");
            const subtitle = confirming
              ? worktree.isDirty
                ? m(msg("Tap again to force remove (uncommitted changes will be lost)"))
                : m(msg("Tap again to confirm removal"))
              : tags.length > 0
                ? `${tags} · ${worktree.path}`
                : worktree.path;
            return (
              <GroupedRow
                key={worktree.path}
                icon={removable ? "trash" : "folder"}
                title={
                  worktree.branch ??
                  (worktree.headSha ? worktree.headSha.slice(0, 8) : m(msg("Detached HEAD")))
                }
                subtitle={subtitle}
                iconColor={confirming ? theme.danger : undefined}
                disabled={disabled || !removable}
                onPress={removable ? () => void handleRemoveWorktree(worktree) : undefined}
              />
            );
          })}
        </GroupedSection>
      ) : null}
    </>
  );
}
