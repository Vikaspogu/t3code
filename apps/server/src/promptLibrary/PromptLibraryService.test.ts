import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, PromptLibrarySlug } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as PromptLibraryService from "./PromptLibraryService.ts";

const makeTestLayer = (stateDir: string, workspaceRoot?: string) => {
  const projectId = ProjectId.make("project-1");
  const configLayer = ServerConfig.ServerConfig.layerTest(stateDir, {
    prefix: "t3-prompt-library-",
  });
  const projectLayer = Layer.succeed(ProjectService.ProjectService, {
    getById: (id: ProjectId) =>
      Effect.succeed(
        id === projectId && workspaceRoot !== undefined
          ? Option.some({
              id: projectId,
              title: "Repo",
              workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            })
          : Option.none(),
      ),
  } as unknown as ProjectService.ProjectService["Service"]);

  return PromptLibraryService.layer.pipe(
    Layer.provide(T3ProjectFileLoader.layer),
    Layer.provide(projectLayer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.layer(NodeServices.layer)("PromptLibraryService", (it) => {
  it.effect("persists user prompts and merges read-only t3.json prompts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prompts-test-" });
      const stateDir = path.join(tempDir, "state");
      const workspaceRoot = path.join(tempDir, "repo");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(workspaceRoot, { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "t3.json"),
        JSON.stringify({
          prompts: [
            {
              slug: "review-pr",
              title: "Review PR",
              description: "Check regressions",
              body: "Review {{pr_url}} on {{branch}}",
            },
          ],
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* PromptLibraryService.PromptLibraryService;
        const saved = yield* service.save({
          slug: PromptLibrarySlug.make("summarize"),
          title: "Summarize changes",
          description: "Quick summary",
          body: "Summarize {{branch}} in {{project}}",
        });
        assert.strictEqual(saved.prompt.source, "user");
        assert.strictEqual(saved.prompt.readonly, false);

        const listed = yield* service.list({ projectId: ProjectId.make("project-1") });
        assert.deepEqual(
          listed.prompts.map((entry) => ({
            id: entry.id,
            source: entry.source,
            readonly: entry.readonly,
          })),
          [
            { id: "user:summarize", source: "user", readonly: false },
            { id: "project:review-pr", source: "project", readonly: true },
          ],
        );

        const renamed = yield* service.save({
          slug: PromptLibrarySlug.make("summary"),
          previousSlug: PromptLibrarySlug.make("summarize"),
          title: "Updated summary",
          body: "Summarize {{cwd}}",
        });
        assert.strictEqual(renamed.prompt.id, "user:summary");

        const deleted = yield* service.remove({ slug: PromptLibrarySlug.make("summary") });
        assert.strictEqual(deleted.deleted, true);

        const afterDelete = yield* service.list({ projectId: ProjectId.make("project-1") });
        assert.deepEqual(
          afterDelete.prompts.map((entry) => entry.id),
          ["project:review-pr"],
        );
      }).pipe(Effect.provide(makeTestLayer(stateDir, workspaceRoot)));
    }),
  );

  it.effect("refuses to overwrite corrupt prompts.json on save and rejects rename collisions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "prompt-library-safety-" });
      const stateDir = path.join(root, "state");
      const workspaceRoot = path.join(root, "repo");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(workspaceRoot, { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "t3.json"),
        JSON.stringify({
          prompts: [
            { slug: "INVALID SLUG!", title: "", body: "" },
            { slug: "valid-prompt", title: "Valid", body: "Check {{branch}}" },
          ],
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* PromptLibraryService.PromptLibraryService;

        // Malformed prompt in t3.json is skipped without breaking valid project prompts.
        const projectOnly = yield* service.list({ projectId: ProjectId.make("project-1") });
        assert.deepEqual(
          projectOnly.prompts.map((entry) => entry.id),
          ["project:valid-prompt"],
        );

        // Save two prompts and verify renaming onto an occupied slug fails without data loss.
        yield* service.save({
          slug: PromptLibrarySlug.make("first"),
          title: "First",
          body: "First body",
        });
        yield* service.save({
          slug: PromptLibrarySlug.make("second"),
          title: "Second",
          body: "Second body",
        });
        const conflictError = yield* Effect.flip(
          service.save({
            slug: PromptLibrarySlug.make("second"),
            previousSlug: PromptLibrarySlug.make("first"),
            title: "First renamed",
            body: "Should fail",
          }),
        );
        assert.strictEqual(conflictError.code, "slug_conflict");
        const afterConflict = yield* service.list({});
        assert.deepEqual(
          afterConflict.prompts.map((entry) => entry.slug),
          ["first", "second"],
        );

        // Non-array prompts in t3.json degrades to empty project prompts without throwing.
        yield* fs.writeFileString(
          path.join(workspaceRoot, "t3.json"),
          JSON.stringify({ prompts: "not-an-array" }),
        );
        const nonArrayProjectList = yield* service.list({ projectId: ProjectId.make("project-1") });
        assert.deepEqual(
          nonArrayProjectList.prompts.filter((entry) => entry.source === "project"),
          [],
        );

        // Corrupt prompts.json: list degrades gracefully, save and delete refuse to overwrite.
        const corruptContent = "{ not valid json";
        const config = yield* ServerConfig.ServerConfig;
        const promptsPath = path.join(config.stateDir, "prompts.json");
        yield* fs.writeFileString(promptsPath, corruptContent);
        const listCorrupt = yield* service.list({});
        assert.deepEqual(listCorrupt.prompts, []);
        const saveCorruptError = yield* Effect.flip(
          service.save({
            slug: PromptLibrarySlug.make("fresh"),
            title: "Fresh",
            body: "Fresh body",
          }),
        );
        assert.strictEqual(saveCorruptError.code, "storage_error");
        const deleteCorruptError = yield* Effect.flip(
          service.remove({ slug: PromptLibrarySlug.make("first") }),
        );
        assert.strictEqual(deleteCorruptError.code, "storage_error");
        assert.strictEqual(yield* fs.readFileString(promptsPath), corruptContent);
      }).pipe(Effect.provide(makeTestLayer(stateDir, workspaceRoot)));
    }),
  );
});
