import {
  PROMPT_LIBRARY_MAX_PROMPTS,
  type PromptLibraryDeleteInput,
  type PromptLibraryDeleteResult,
  type PromptLibraryEntry,
  PromptLibraryError,
  type PromptLibraryListInput,
  type PromptLibraryListResult,
  type PromptLibrarySaveInput,
  type PromptLibrarySaveResult,
  PromptLibrarySlug,
  T3_PROJECT_FILE_MAX_PROMPTS,
  T3ProjectFilePrompt,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";

const PROMPTS_FILE_NAME = "prompts.json";

const StoredUserPrompt = Schema.Struct({
  slug: PromptLibrarySlug,
  title: Schema.String.check(Schema.isNonEmpty()),
  description: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  body: Schema.String.check(Schema.isNonEmpty()),
});
type StoredUserPrompt = typeof StoredUserPrompt.Type;

const StoredPromptLibraryFile = Schema.Struct({
  version: Schema.Literal(1),
  prompts: Schema.Array(StoredUserPrompt),
});

const decodeStoredPromptFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredPromptLibraryFile),
);
const encodeStoredPromptFile = Schema.encodeUnknownEffect(
  Schema.fromJsonString(StoredPromptLibraryFile),
);

function toUserEntry(prompt: StoredUserPrompt): PromptLibraryEntry {
  return {
    id: `user:${prompt.slug}`,
    slug: prompt.slug,
    title: prompt.title,
    ...(prompt.description !== undefined ? { description: prompt.description } : {}),
    body: prompt.body,
    source: "user",
    readonly: false,
  };
}

function toProjectEntry(prompt: T3ProjectFilePrompt): PromptLibraryEntry {
  return {
    id: `project:${prompt.slug}`,
    slug: prompt.slug,
    title: prompt.title,
    ...(prompt.description !== undefined ? { description: prompt.description } : {}),
    body: prompt.body,
    source: "project",
    readonly: true,
  };
}

export class PromptLibraryService extends Context.Service<
  PromptLibraryService,
  {
    readonly list: (
      input: PromptLibraryListInput,
    ) => Effect.Effect<PromptLibraryListResult, PromptLibraryError>;
    readonly save: (
      input: PromptLibrarySaveInput,
    ) => Effect.Effect<PromptLibrarySaveResult, PromptLibraryError>;
    readonly remove: (
      input: PromptLibraryDeleteInput,
    ) => Effect.Effect<PromptLibraryDeleteResult, PromptLibraryError>;
  }
>()("t3/promptLibrary/PromptLibraryService") {}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const projectFileLoader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
  const writeMutex = Semaphore.makeUnsafe(1);

  const filePath = path.join(stateDir, PROMPTS_FILE_NAME);

  const readUserPrompts = Effect.fn("PromptLibraryService.readUserPrompts")(function* (options?: {
    readonly strict?: boolean;
  }) {
    const raw = yield* fs.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(
                new PromptLibraryError({
                  code: "storage_error",
                  message: `Failed to read prompts file: ${error.message}`,
                }),
              ),
      }),
    );
    if (Option.isNone(raw)) {
      return [] as ReadonlyArray<StoredUserPrompt>;
    }
    const decoded = yield* decodeStoredPromptFile(raw.value).pipe(
      Effect.catchCause((cause) => {
        if (options?.strict) {
          return Effect.fail(
            new PromptLibraryError({
              code: "storage_error",
              message:
                "Existing prompts.json could not be parsed; fix or remove it before modifying prompts.",
            }),
          );
        }
        return Effect.logWarning("PromptLibraryService: ignoring invalid prompts.json", {
          filePath,
          cause: String(cause),
        }).pipe(Effect.as({ version: 1 as const, prompts: [] as ReadonlyArray<StoredUserPrompt> }));
      }),
    );
    return decoded.prompts;
  });

  const writeUserPrompts = Effect.fn("PromptLibraryService.writeUserPrompts")(function* (
    prompts: ReadonlyArray<StoredUserPrompt>,
  ) {
    const encoded = yield* encodeStoredPromptFile({
      version: 1,
      prompts: [...prompts],
    }).pipe(
      Effect.mapError(
        (error) =>
          new PromptLibraryError({
            code: "storage_error",
            message: `Failed to encode prompts file: ${String(error)}`,
          }),
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    const tempPath = `${filePath}.tmp.${process.pid}.${now}`;
    yield* fs.makeDirectory(stateDir, { recursive: true }).pipe(
      Effect.mapError(
        (error) =>
          new PromptLibraryError({
            code: "storage_error",
            message: `Failed to ensure state directory: ${error.message}`,
          }),
      ),
    );
    yield* fs.writeFileString(tempPath, `${encoded}\n`).pipe(
      Effect.andThen(fs.rename(tempPath, filePath)),
      Effect.mapError(
        (error) =>
          new PromptLibraryError({
            code: "storage_error",
            message: `Failed to save prompts file: ${error.message}`,
          }),
      ),
      Effect.onError(() => fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
    );
  });

  const readProjectPrompts = Effect.fn("PromptLibraryService.readProjectPrompts")(function* (
    projectId: PromptLibraryListInput["projectId"],
  ) {
    if (projectId === undefined) {
      return [] as ReadonlyArray<PromptLibraryEntry>;
    }
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.catchCause(() => Effect.succeedNone));
    if (Option.isNone(project)) {
      return [] as ReadonlyArray<PromptLibraryEntry>;
    }
    const projectFile = yield* projectFileLoader.load(project.value.workspaceRoot);
    if (Option.isNone(projectFile) || !Array.isArray(projectFile.value.prompts)) {
      return [] as ReadonlyArray<PromptLibraryEntry>;
    }
    const decodeProjectPrompt = Schema.decodeUnknownOption(T3ProjectFilePrompt);
    const seen = new Set<string>();
    const entries: Array<PromptLibraryEntry> = [];
    const maxScanned = T3_PROJECT_FILE_MAX_PROMPTS * 4;
    let scanned = 0;
    for (const rawPrompt of projectFile.value.prompts) {
      if (entries.length >= T3_PROJECT_FILE_MAX_PROMPTS || scanned >= maxScanned) break;
      scanned += 1;
      const decoded = decodeProjectPrompt(rawPrompt);
      if (Option.isNone(decoded)) continue;
      if (seen.has(decoded.value.slug)) continue;
      seen.add(decoded.value.slug);
      entries.push(toProjectEntry(decoded.value));
    }
    return entries;
  });

  const list: PromptLibraryService["Service"]["list"] = Effect.fn("PromptLibraryService.list")(
    function* (input) {
      const [userPrompts, projectPrompts] = yield* Effect.all([
        readUserPrompts(),
        readProjectPrompts(input.projectId),
      ]);
      return {
        prompts: [...userPrompts.map(toUserEntry), ...projectPrompts],
      };
    },
  );

  const save: PromptLibraryService["Service"]["save"] = Effect.fn("PromptLibraryService.save")(
    function* (input) {
      return yield* writeMutex.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* readUserPrompts({ strict: true });
          if (
            input.previousSlug !== undefined &&
            input.previousSlug !== input.slug &&
            existing.some((item) => item.slug === input.slug)
          ) {
            return yield* new PromptLibraryError({
              code: "slug_conflict",
              message: `A user prompt with slug "/${input.slug}" already exists.`,
            });
          }
          const replaceSlug = input.previousSlug ?? input.slug;
          const filtered = existing.filter((item) => item.slug !== replaceSlug);
          if (filtered.length >= PROMPT_LIBRARY_MAX_PROMPTS) {
            return yield* new PromptLibraryError({
              code: "limit_reached",
              message: `Prompt library limit of ${PROMPT_LIBRARY_MAX_PROMPTS} user prompts reached.`,
            });
          }
          const next: StoredUserPrompt = {
            slug: input.slug,
            title: input.title,
            ...(input.description !== undefined ? { description: input.description } : {}),
            body: input.body,
          };
          const previousIndex = existing.findIndex((item) => item.slug === replaceSlug);
          const updated = [...filtered];
          if (previousIndex >= 0 && previousIndex <= updated.length) {
            updated.splice(previousIndex, 0, next);
          } else {
            updated.push(next);
          }
          yield* writeUserPrompts(updated);
          return { prompt: toUserEntry(next) };
        }),
      );
    },
  );

  const remove: PromptLibraryService["Service"]["remove"] = Effect.fn(
    "PromptLibraryService.remove",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* readUserPrompts({ strict: true });
        const updated = existing.filter((item) => item.slug !== input.slug);
        if (updated.length === existing.length) {
          return { deleted: false };
        }
        yield* writeUserPrompts(updated);
        return { deleted: true };
      }),
    );
  });

  return PromptLibraryService.of({ list, save, remove });
});

export const layer = Layer.effect(PromptLibraryService, make);
