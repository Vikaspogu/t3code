import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ProjectId } from "./baseSchemas.ts";

const PROMPT_LIBRARY_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const PROMPT_LIBRARY_MAX_PROMPTS = 100;
const PROMPT_LIBRARY_MAX_TITLE_LENGTH = 120;
const PROMPT_LIBRARY_MAX_DESCRIPTION_LENGTH = 280;
const PROMPT_LIBRARY_MAX_BODY_LENGTH = 16_384;

const trimmedString = (maxLength: number) => {
  const encoded = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxLength));
  return encoded.pipe(Schema.decodeTo(encoded, SchemaTransformation.trim()));
};

export const PromptLibrarySlug = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(64),
  Schema.isPattern(PROMPT_LIBRARY_SLUG_REGEX),
).pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.isNonEmpty(),
      Schema.isMaxLength(64),
      Schema.isPattern(PROMPT_LIBRARY_SLUG_REGEX),
    ),
    SchemaTransformation.trim(),
  ),
);
export type PromptLibrarySlug = typeof PromptLibrarySlug.Type;

export const PromptLibrarySource = Schema.Literals(["user", "project"]);
export type PromptLibrarySource = typeof PromptLibrarySource.Type;

export const PromptLibraryEntry = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
  slug: PromptLibrarySlug,
  title: trimmedString(PROMPT_LIBRARY_MAX_TITLE_LENGTH),
  description: Schema.optionalKey(trimmedString(PROMPT_LIBRARY_MAX_DESCRIPTION_LENGTH)),
  body: trimmedString(PROMPT_LIBRARY_MAX_BODY_LENGTH),
  source: PromptLibrarySource,
  readonly: Schema.Boolean,
});
export type PromptLibraryEntry = typeof PromptLibraryEntry.Type;

export const PromptLibraryListInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
});
export type PromptLibraryListInput = typeof PromptLibraryListInput.Type;

export const PromptLibraryListResult = Schema.Struct({
  prompts: Schema.Array(PromptLibraryEntry),
});
export type PromptLibraryListResult = typeof PromptLibraryListResult.Type;

export const PromptLibrarySaveInput = Schema.Struct({
  slug: PromptLibrarySlug,
  title: trimmedString(PROMPT_LIBRARY_MAX_TITLE_LENGTH),
  description: Schema.optionalKey(trimmedString(PROMPT_LIBRARY_MAX_DESCRIPTION_LENGTH)),
  body: trimmedString(PROMPT_LIBRARY_MAX_BODY_LENGTH),
  previousSlug: Schema.optionalKey(PromptLibrarySlug),
});
export type PromptLibrarySaveInput = typeof PromptLibrarySaveInput.Type;

export const PromptLibrarySaveResult = Schema.Struct({
  prompt: PromptLibraryEntry,
});
export type PromptLibrarySaveResult = typeof PromptLibrarySaveResult.Type;

export const PromptLibraryDeleteInput = Schema.Struct({
  slug: PromptLibrarySlug,
});
export type PromptLibraryDeleteInput = typeof PromptLibraryDeleteInput.Type;

export const PromptLibraryDeleteResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type PromptLibraryDeleteResult = typeof PromptLibraryDeleteResult.Type;

export class PromptLibraryError extends Schema.TaggedError<PromptLibraryError>()(
  "PromptLibraryError",
  {
    code: Schema.Literals([
      "invalid_input",
      "limit_reached",
      "not_found",
      "slug_conflict",
      "storage_error",
    ]),
    message: Schema.String,
  },
) {}
