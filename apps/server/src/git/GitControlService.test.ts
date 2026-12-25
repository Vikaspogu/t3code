// oxlint-disable effecttsgo/node-builtin-import -- builds real git repositories on disk with synchronous writes and git child processes
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as GitControlService from "./GitControlService.ts";

function runGitSync(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Orbit Test",
      GIT_AUTHOR_EMAIL: "orbit@example.com",
      GIT_COMMITTER_NAME: "Orbit Test",
      GIT_COMMITTER_EMAIL: "orbit@example.com",
    },
  });
}

function makeTestLayer() {
  const base = Layer.mergeAll(
    ProcessRunner.layer,
    ServerConfig.layerTest(process.cwd(), process.cwd()),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const vcsProcess = VcsProcess.layer.pipe(Layer.provideMerge(base));
  const gitDriver = GitVcsDriver.layer.pipe(Layer.provideMerge(vcsProcess));
  return GitControlService.layer.pipe(Layer.provideMerge(gitDriver));
}

function withTempRepo<A, E, R>(
  fn: (repoDir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-git-control-"));
      runGitSync(dir, ["init", "-b", "main"]);
      runGitSync(dir, ["config", "user.name", "Orbit Test"]);
      runGitSync(dir, ["config", "user.email", "orbit@example.com"]);
      return dir;
    }),
    fn,
    (dir) =>
      Effect.sync(() => {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }),
  );
}

it("parses porcelain -z status including partial staging, untracked, and renames", () => {
  const stdout = [
    "M  staged.ts",
    " M unstaged.ts",
    "MM partial.ts",
    "?? untracked file.ts",
    "R  renamed-new.ts",
    "renamed-old.ts",
    "!! ignored.log",
    "",
  ].join("\0");

  const parsed = GitControlService.parsePorcelainV1ZStatus(stdout);
  expect(parsed.stagedCount).toBe(3);
  expect(parsed.unstagedCount).toBe(3);
  expect(parsed.files.map((file) => [file.path, file.state])).toEqual([
    ["partial.ts", "partial"],
    ["renamed-new.ts", "staged"],
    ["staged.ts", "staged"],
    ["unstaged.ts", "unstaged"],
    ["untracked file.ts", "untracked"],
  ]);
});

it("parses porcelain worktree list blocks", () => {
  const stdout = [
    "worktree /repo/main",
    "HEAD 1111111111111111111111111111111111111111",
    "branch refs/heads/main",
    "",
    "worktree /repo/wt-feature",
    "HEAD 2222222222222222222222222222222222222222",
    "branch refs/heads/feat/test",
    "locked reason here",
    "",
    "worktree /repo/wt-detached",
    "HEAD 3333333333333333333333333333333333333333",
    "detached",
    "prunable gitdir file points to non-existent location",
    "",
  ].join("\n");

  const parsed = GitControlService.parseWorktreeListPorcelain(stdout);
  expect(parsed).toEqual([
    {
      path: "/repo/main",
      headSha: "1111111111111111111111111111111111111111",
      branch: "main",
      isBare: false,
      isDetached: false,
      isLocked: false,
      isPrunable: false,
    },
    {
      path: "/repo/wt-feature",
      headSha: "2222222222222222222222222222222222222222",
      branch: "feat/test",
      isBare: false,
      isDetached: false,
      isLocked: true,
      isPrunable: false,
    },
    {
      path: "/repo/wt-detached",
      headSha: "3333333333333333333333333333333333333333",
      branch: null,
      isBare: false,
      isDetached: true,
      isLocked: false,
      isPrunable: true,
    },
  ]);
});

it.layer(makeTestLayer())("GitControlService", (it) => {
  it.effect(
    "stages and unstages files on unborn HEAD and committed repos, rejecting traversal",
    () =>
      withTempRepo((repoDir) =>
        Effect.gen(function* () {
          const service = yield* GitControlService.GitControlService;

          NodeFS.writeFileSync(NodePath.join(repoDir, "a.txt"), "hello\n");
          NodeFS.writeFileSync(NodePath.join(repoDir, "b.txt"), "world\n");

          const initial = yield* service.getStagingStatus({ cwd: repoDir });
          expect(initial.isRepo).toBe(true);
          expect(initial.stagedCount).toBe(0);
          expect(initial.unstagedCount).toBe(2);

          const afterStageUnborn = yield* service.stageFiles({ cwd: repoDir, paths: ["a.txt"] });
          expect(afterStageUnborn.stagedCount).toBe(1);
          expect(afterStageUnborn.unstagedCount).toBe(1);
          expect(afterStageUnborn.files.find((f) => f.path === "a.txt")?.state).toBe("staged");

          // Unstage on unborn HEAD must use git rm --cached without deleting the working copy.
          const afterUnstageUnborn = yield* service.unstageFiles({
            cwd: repoDir,
            paths: ["a.txt"],
          });
          expect(afterUnstageUnborn.stagedCount).toBe(0);
          expect(afterUnstageUnborn.unstagedCount).toBe(2);
          expect(NodeFS.existsSync(NodePath.join(repoDir, "a.txt"))).toBe(true);

          // Commit initial files, then verify staged-only commit ignores unstaged files and hunks.
          runGitSync(repoDir, ["add", "a.txt", "b.txt"]);
          runGitSync(repoDir, ["commit", "-m", "initial"]);

          NodeFS.writeFileSync(NodePath.join(repoDir, "a.txt"), "line1-staged\n");
          NodeFS.writeFileSync(NodePath.join(repoDir, "b.txt"), "unstaged-change\n");
          yield* service.stageFiles({ cwd: repoDir, paths: ["a.txt"] });
          // Modify a.txt again after staging so it is partially staged.
          NodeFS.writeFileSync(NodePath.join(repoDir, "a.txt"), "line1-staged\nline2-unstaged\n");

          const partialStatus = yield* service.getStagingStatus({ cwd: repoDir });
          expect(partialStatus.files.find((f) => f.path === "a.txt")?.state).toBe("partial");
          expect(partialStatus.files.find((f) => f.path === "b.txt")?.state).toBe("unstaged");

          // prepareCommitContext with stagedOnly: true sees ONLY staged content of a.txt, never b.txt or line2-unstaged.
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const stagedContext = yield* driver.prepareCommitContext(repoDir, undefined, {
            stagedOnly: true,
          });
          expect(stagedContext).not.toBeNull();
          expect(stagedContext?.stagedSummary).toContain("a.txt");
          expect(stagedContext?.stagedSummary).not.toContain("b.txt");
          expect(stagedContext?.stagedPatch).toContain("line1-staged");
          expect(stagedContext?.stagedPatch).not.toContain("line2-unstaged");

          // Commit without `stage:` option commits ONLY what is staged in the index.
          yield* driver.commit(repoDir, "staged only", "", {});
          const committedA = runGitSync(repoDir, ["show", "HEAD:a.txt"]);
          expect(committedA).toBe("line1-staged\n");
          const committedB = runGitSync(repoDir, ["show", "HEAD:b.txt"]);
          expect(committedB).toBe("world\n");

          // Path traversal is rejected cleanly.
          const traversalExit = yield* Effect.exit(
            service.stageFiles({ cwd: repoDir, paths: ["../outside.txt"] }),
          );
          expect(traversalExit._tag).toBe("Failure");
        }),
      ),
  );

  it.effect("lists main and secondary worktrees with dirty state detection", () =>
    withTempRepo((repoDir) =>
      Effect.gen(function* () {
        const service = yield* GitControlService.GitControlService;

        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "base\n");
        runGitSync(repoDir, ["add", "README.md"]);
        runGitSync(repoDir, ["commit", "-m", "init"]);

        const cleanWtDir = NodePath.join(
          NodePath.dirname(repoDir),
          `${NodePath.basename(repoDir)}-wt-clean`,
        );
        const dirtyWtDir = NodePath.join(
          NodePath.dirname(repoDir),
          `${NodePath.basename(repoDir)}-wt-dirty`,
        );

        try {
          runGitSync(repoDir, ["worktree", "add", "-b", "feat/clean", cleanWtDir]);
          runGitSync(repoDir, ["worktree", "add", "-b", "feat/dirty", dirtyWtDir]);
          NodeFS.writeFileSync(NodePath.join(dirtyWtDir, "untracked.txt"), "dirty\n");

          const result = yield* service.listWorktrees({ cwd: repoDir });
          expect(result.isRepo).toBe(true);
          expect(result.worktrees.length).toBe(3);

          const mainWt = result.worktrees.find((wt) => wt.isMain);
          expect(mainWt?.isCurrent).toBe(true);
          expect(mainWt?.branch).toBe("main");
          expect(mainWt?.isDirty).toBe(false);

          const cleanWt = result.worktrees.find((wt) => wt.branch === "feat/clean");
          expect(cleanWt?.isMain).toBe(false);
          expect(cleanWt?.isCurrent).toBe(false);
          expect(cleanWt?.isDirty).toBe(false);

          const dirtyWt = result.worktrees.find((wt) => wt.branch === "feat/dirty");
          expect(dirtyWt?.isMain).toBe(false);
          expect(dirtyWt?.isDirty).toBe(true);
        } finally {
          NodeFS.rmSync(cleanWtDir, { recursive: true, force: true });
          NodeFS.rmSync(dirtyWtDir, { recursive: true, force: true });
        }
      }),
    ),
  );
});
