import * as Path from "effect/Path";

import {
  GitCommandError,
  type GitListWorktreesInput,
  type GitListWorktreesResult,
  type GitStageFilesInput,
  type GitStagingFile,
  type GitStagingFileState,
  type GitStagingStatusInput,
  type GitStagingStatusResult,
  type GitUnstageFilesInput,
  type GitWorktreeInfo,
  type VcsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as VcsProcess from "../vcs/VcsProcess.ts";

export interface GitControlServiceShape {
  readonly getStagingStatus: (
    input: GitStagingStatusInput,
  ) => Effect.Effect<GitStagingStatusResult, GitCommandError>;
  readonly stageFiles: (
    input: GitStageFilesInput,
  ) => Effect.Effect<GitStagingStatusResult, GitCommandError>;
  readonly unstageFiles: (
    input: GitUnstageFilesInput,
  ) => Effect.Effect<GitStagingStatusResult, GitCommandError>;
  readonly listWorktrees: (
    input: GitListWorktreesInput,
  ) => Effect.Effect<GitListWorktreesResult, GitCommandError>;
}

export class GitControlService extends Context.Service<GitControlService, GitControlServiceShape>()(
  "t3/git/GitControlService",
) {}

function toGitCommandError(
  operation: string,
  command: string,
  cwd: string,
  error: VcsError,
): GitCommandError {
  return new GitCommandError({
    operation,
    command,
    cwd,
    detail: error.message,
    cause: error,
  });
}

function classifyStagingState(indexStatus: string, workTreeStatus: string): GitStagingFileState {
  if (indexStatus === "?" && workTreeStatus === "?") {
    return "untracked";
  }
  const isUnmerged =
    indexStatus === "U" ||
    workTreeStatus === "U" ||
    (indexStatus === "A" && workTreeStatus === "A") ||
    (indexStatus === "D" && workTreeStatus === "D");
  if (isUnmerged) {
    return "unstaged";
  }
  const hasStaged = indexStatus !== " " && indexStatus !== "?";
  const hasUnstaged = workTreeStatus !== " " && workTreeStatus !== "?";
  if (hasStaged && hasUnstaged) {
    return "partial";
  }
  if (hasStaged) {
    return "staged";
  }
  return "unstaged";
}

export function parsePorcelainV1ZStatus(stdout: string): {
  readonly files: ReadonlyArray<GitStagingFile>;
  readonly stagedCount: number;
  readonly unstagedCount: number;
} {
  if (stdout.length === 0) {
    return { files: [], stagedCount: 0, unstagedCount: 0 };
  }
  const tokens = stdout.split("\0");
  const files: GitStagingFile[] = [];
  let stagedCount = 0;
  let unstagedCount = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) {
      continue;
    }
    const indexStatus = token[0] ?? " ";
    const workTreeStatus = token[1] ?? " ";
    if (token[2] !== " ") {
      continue;
    }
    const filePath = token.slice(3);
    const isRenameOrCopy =
      indexStatus === "R" ||
      indexStatus === "C" ||
      workTreeStatus === "R" ||
      workTreeStatus === "C";
    let previousPath: string | undefined;
    if (isRenameOrCopy) {
      // In porcelain -z format, the original path follows as the next NUL-delimited token.
      const nextToken = tokens[i + 1];
      if (nextToken && nextToken.length > 0) {
        previousPath = nextToken;
      }
      i += 1;
    }
    if (indexStatus === "!" && workTreeStatus === "!") {
      continue;
    }
    if (filePath.length === 0) {
      continue;
    }
    const state = classifyStagingState(indexStatus, workTreeStatus);
    if (state === "staged") {
      stagedCount += 1;
    } else if (state === "partial") {
      stagedCount += 1;
      unstagedCount += 1;
    } else {
      unstagedCount += 1;
    }
    files.push({
      path: filePath,
      ...(previousPath !== undefined ? { previousPath } : {}),
      state,
      indexStatus,
      workTreeStatus,
    });
  }

  files.sort((left, right) => left.path.localeCompare(right.path));
  return { files, stagedCount, unstagedCount };
}

interface ParsedWorktreeBlock {
  readonly path: string;
  readonly headSha: string | null;
  readonly branch: string | null;
  readonly isBare: boolean;
  readonly isDetached: boolean;
  readonly isLocked: boolean;
  readonly isPrunable: boolean;
}

export function parseWorktreeListPorcelain(stdout: string): ReadonlyArray<ParsedWorktreeBlock> {
  if (stdout.trim().length === 0) {
    return [];
  }
  const blocks: ParsedWorktreeBlock[] = [];
  let currentPath: string | null = null;
  let headSha: string | null = null;
  let branch: string | null = null;
  let isBare = false;
  let isDetached = false;
  let isLocked = false;
  let isPrunable = false;

  const flush = () => {
    if (currentPath !== null) {
      blocks.push({
        path: currentPath,
        headSha,
        branch,
        isBare,
        isDetached,
        isLocked,
        isPrunable,
      });
    }
    currentPath = null;
    headSha = null;
    branch = null;
    isBare = false;
    isDetached = false;
    isLocked = false;
    isPrunable = false;
  };

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      const rawPath = line.slice("worktree ".length);
      currentPath = rawPath.length > 0 ? rawPath : null;
    } else if (line.startsWith("HEAD ")) {
      const value = line.slice("HEAD ".length).trim();
      headSha = value.length > 0 ? value : null;
    } else if (line.startsWith("branch ")) {
      const rawRef = line.slice("branch ".length).trim();
      const normalized = rawRef.startsWith("refs/heads/")
        ? rawRef.slice("refs/heads/".length)
        : rawRef;
      branch = normalized.length > 0 ? normalized : null;
    } else if (line === "bare") {
      isBare = true;
    } else if (line === "detached") {
      isDetached = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      isLocked = true;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      isPrunable = true;
    }
  }
  flush();

  return blocks;
}

function validateRepoRelativePaths(
  operation: string,
  command: string,
  cwd: string,
  rawPaths: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, GitCommandError> {
  const unique: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of rawPaths) {
    const candidate = rawPath;
    if (
      candidate.length === 0 ||
      candidate.includes("\0") ||
      candidate.startsWith("/") ||
      candidate.startsWith("\\") ||
      /^[A-Za-z]:[\\/]/.test(candidate)
    ) {
      return Effect.fail(
        new GitCommandError({
          operation,
          command,
          cwd,
          detail: `Invalid repository-relative path: "${rawPath}".`,
        }),
      );
    }
    const segments = candidate.split(/[\\/]/);
    if (segments.some((segment) => segment === "..")) {
      return Effect.fail(
        new GitCommandError({
          operation,
          command,
          cwd,
          detail: `Path traversal is not allowed: "${rawPath}".`,
        }),
      );
    }
    if (!seen.has(candidate)) {
      seen.add(candidate);
      unique.push(candidate);
    }
  }

  if (unique.length === 0) {
    return Effect.fail(
      new GitCommandError({
        operation,
        command,
        cwd,
        detail: "At least one file path is required.",
      }),
    );
  }

  return Effect.succeed(unique);
}

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;

  const runGit = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options?: { readonly allowNonZeroExit?: boolean },
  ) =>
    vcsProcess
      .run({
        operation,
        command: "git",
        args,
        cwd,
        ...(options?.allowNonZeroExit !== undefined
          ? { allowNonZeroExit: options.allowNonZeroExit }
          : {}),
      })
      .pipe(
        Effect.mapError((error) =>
          toGitCommandError(operation, `git ${args.join(" ")}`, cwd, error),
        ),
      );

  const resolveRepoRoot = (operation: string, cwd: string) =>
    runGit(operation, cwd, ["rev-parse", "--show-toplevel"], { allowNonZeroExit: true }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        const root = result.stdout.trim();
        return root.length > 0 ? root : null;
      }),
    );

  const readStagingStatusForRoot = Effect.fn("GitControlService.readStagingStatusForRoot")(
    function* (rootPath: string) {
      const statusResult = yield* runGit("GitControlService.getStagingStatus", rootPath, [
        "status",
        "--porcelain=v1",
        "-z",
        "-uall",
      ]);
      const parsed = parsePorcelainV1ZStatus(statusResult.stdout);
      return {
        isRepo: true,
        rootPath,
        files: [...parsed.files],
        stagedCount: parsed.stagedCount,
        unstagedCount: parsed.unstagedCount,
      } satisfies GitStagingStatusResult;
    },
  );

  const getStagingStatus: GitControlServiceShape["getStagingStatus"] = Effect.fn(
    "GitControlService.getStagingStatus",
  )(function* (input) {
    const rootPath = yield* resolveRepoRoot("GitControlService.getStagingStatus.root", input.cwd);
    if (rootPath === null) {
      return {
        isRepo: false,
        rootPath: null,
        files: [],
        stagedCount: 0,
        unstagedCount: 0,
      };
    }
    return yield* readStagingStatusForRoot(rootPath);
  });

  const stageFiles: GitControlServiceShape["stageFiles"] = Effect.fn(
    "GitControlService.stageFiles",
  )(function* (input) {
    const paths = yield* validateRepoRelativePaths(
      "GitControlService.stageFiles",
      "git add",
      input.cwd,
      input.paths,
    );
    const rootPath = yield* resolveRepoRoot("GitControlService.stageFiles.root", input.cwd);
    if (rootPath === null) {
      return yield* new GitCommandError({
        operation: "GitControlService.stageFiles",
        command: "git add",
        cwd: input.cwd,
        detail: "Directory is not inside a Git repository.",
      });
    }
    yield* runGit("GitControlService.stageFiles.add", rootPath, [
      "--literal-pathspecs",
      "add",
      "-A",
      "--",
      ...paths,
    ]);
    return yield* readStagingStatusForRoot(rootPath);
  });

  const unstageFiles: GitControlServiceShape["unstageFiles"] = Effect.fn(
    "GitControlService.unstageFiles",
  )(function* (input) {
    const paths = yield* validateRepoRelativePaths(
      "GitControlService.unstageFiles",
      "git reset",
      input.cwd,
      input.paths,
    );
    const rootPath = yield* resolveRepoRoot("GitControlService.unstageFiles.root", input.cwd);
    if (rootPath === null) {
      return yield* new GitCommandError({
        operation: "GitControlService.unstageFiles",
        command: "git reset",
        cwd: input.cwd,
        detail: "Directory is not inside a Git repository.",
      });
    }
    const headCheck = yield* runGit(
      "GitControlService.unstageFiles.headCheck",
      rootPath,
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      { allowNonZeroExit: true },
    );
    if (headCheck.exitCode === 0) {
      yield* runGit("GitControlService.unstageFiles.reset", rootPath, [
        "--literal-pathspecs",
        "reset",
        "-q",
        "HEAD",
        "--",
        ...paths,
      ]);
    } else {
      yield* runGit("GitControlService.unstageFiles.rmCached", rootPath, [
        "--literal-pathspecs",
        "rm",
        "--cached",
        "-f",
        "--quiet",
        "--ignore-unmatch",
        "-r",
        "--",
        ...paths,
      ]);
    }
    return yield* readStagingStatusForRoot(rootPath);
  });

  const listWorktrees: GitControlServiceShape["listWorktrees"] = Effect.fn(
    "GitControlService.listWorktrees",
  )(function* (input) {
    const rootPath = yield* resolveRepoRoot("GitControlService.listWorktrees.root", input.cwd);
    if (rootPath === null) {
      return {
        isRepo: false,
        worktrees: [],
      };
    }

    const canonicalCurrent = yield* fileSystem
      .realPath(rootPath)
      .pipe(Effect.orElseSucceed(() => path.resolve(rootPath)));

    const listResult = yield* runGit("GitControlService.listWorktrees.list", rootPath, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    const parsedBlocks = parseWorktreeListPorcelain(listResult.stdout);

    const worktrees = yield* Effect.forEach(
      parsedBlocks,
      (block, index) =>
        Effect.gen(function* () {
          const exists = yield* fileSystem
            .exists(block.path)
            .pipe(Effect.orElseSucceed(() => false));
          const canonicalBlockPath = exists
            ? yield* fileSystem
                .realPath(block.path)
                .pipe(Effect.orElseSucceed(() => path.resolve(block.path)))
            : path.resolve(block.path);

          let isDirty = false;
          if (!block.isBare && !block.isPrunable && exists) {
            const status = yield* runGit(
              "GitControlService.listWorktrees.status",
              block.path,
              ["status", "--porcelain=v1", "-uall"],
              { allowNonZeroExit: true },
            ).pipe(Effect.orElseSucceed(() => null));
            // Fail closed on status errors so an unreadable worktree is treated as dirty before removal.
            isDirty = status === null || status.exitCode !== 0 || status.stdout.trim().length > 0;
          }

          return {
            path: block.path,
            headSha: block.headSha,
            branch: block.branch,
            isMain: index === 0,
            isCurrent: canonicalBlockPath === canonicalCurrent,
            isDetached: block.isDetached,
            isLocked: block.isLocked,
            isPrunable: block.isPrunable || !exists,
            isDirty,
          } satisfies GitWorktreeInfo;
        }),
      { concurrency: 2 },
    );

    return {
      isRepo: true,
      worktrees,
    };
  });

  return {
    getStagingStatus,
    stageFiles,
    unstageFiles,
    listWorktrees,
  } satisfies GitControlServiceShape;
});

export const layer = Layer.effect(GitControlService, make);
