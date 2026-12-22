import { OpenItem, OpenItemDirection, OpenItemMutationResult } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  ThreadToolFailedError,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

const OPEN_ITEMS_CLI_CLIENT_LABEL = "t3 open-items cli";
const OPEN_ITEMS_OFF_MESSAGE =
  "Open items is off on this machine. The user can turn it on in Settings → Labs.";

const OpenItemsListResult = Schema.Struct({
  items: Schema.Array(OpenItem),
  hasMore: Schema.Boolean,
});

const openItemsOff = ({ tool }: { readonly tool: string }) =>
  Effect.fail(new ThreadToolFailedError({ tool, detail: OPEN_ITEMS_OFF_MESSAGE }));

const openItemsAddCommand = Command.make("add", {
  ...projectLocationFlags,
  json: jsonFlag,
  title: Argument.String("title").pipe(Argument.withDescription("Title of the Open item to add.")),
  direction: Flag.Literals("direction", OpenItemDirection.literals).pipe(
    Flag.withDescription("Who owns the next step (needs_me, waiting_on_other, maybe)."),
    Flag.withDefault("needs_me"),
  ),
  due: Flag.optional(
    Flag.String("due").pipe(
      Flag.withDescription(
        "Due date-time as ISO 8601 with a time zone (e.g. 2026-05-01T17:00:00Z).",
      ),
    ),
  ),
  issueUrl: Flag.optional(
    Flag.String("issue-url").pipe(
      Flag.withDescription(
        "Reuse an Open item by GitHub or GitLab issue URL, including completed items.",
      ),
    ),
  ),
  counterparty: Flag.optional(
    Flag.String("counterparty").pipe(Flag.withDescription("Person or team this item involves.")),
  ),
  threadId: Flag.optional(
    Flag.String("thread").pipe(Flag.withDescription("Thread ID to link this Open item to.")),
  ),
  projectId: Flag.optional(
    Flag.String("project").pipe(Flag.withDescription("Project ID to link this Open item to.")),
  ),
}).pipe(
  Command.withDescription("Add a manual Open item task on the running server."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const title = flags.title.trim();
      if (title.length === 0) {
        return yield* new ThreadUsageError({ detail: "The Open item title is empty." });
      }
      yield* withThreadTools(
        { baseDir: flags.baseDir, json: flags.json, clientLabel: OPEN_ITEMS_CLI_CLIENT_LABEL },
        Effect.fn("cli.openItems.add")(function* (tools) {
          const result = yield* tools.call(
            "t3_open_items_add",
            {
              title,
              direction: flags.direction,
              ...(Option.isSome(flags.due) ? { dueAt: flags.due.value } : {}),
              ...(Option.isSome(flags.issueUrl) ? { issueUrl: flags.issueUrl.value } : {}),
              ...(Option.isSome(flags.counterparty)
                ? { counterparty: flags.counterparty.value }
                : {}),
              ...(Option.isSome(flags.threadId) ? { threadId: flags.threadId.value } : {}),
              ...(Option.isSome(flags.projectId) ? { projectId: flags.projectId.value } : {}),
            },
            OpenItemMutationResult,
          );
          if (flags.json) return yield* printJson(result);
          yield* Console.log(result.item.id);
        }),
      );
    }).pipe(Effect.catchTags({ ThreadToolMissingError: openItemsOff }), reportThreadErrors),
  ),
);

const openItemsListCommand = Command.make("list", {
  ...projectLocationFlags,
  json: jsonFlag,
  query: Flag.optional(
    Flag.String("query").pipe(Flag.withDescription("Search Open items by text.")),
  ),
  status: Flag.Literals("status", ["open", "done", "all"] as const).pipe(
    Flag.withDescription("Filter by status (open, done, all)."),
    Flag.withDefault("open"),
  ),
  direction: Flag.optional(
    Flag.Literals("direction", OpenItemDirection.literals).pipe(
      Flag.withDescription("Filter by direction (needs_me, waiting_on_other, maybe)."),
    ),
  ),
  threadId: Flag.optional(
    Flag.String("thread").pipe(Flag.withDescription("Filter to items linked to a thread ID.")),
  ),
  projectId: Flag.optional(
    Flag.String("project").pipe(Flag.withDescription("Filter to items linked to a project ID.")),
  ),
  limit: Flag.optional(
    Flag.Int("limit").pipe(Flag.withDescription("Maximum items to return (1-100).")),
  ),
  offset: Flag.optional(
    Flag.Int("offset").pipe(Flag.withDescription("Number of matching items to skip (>= 0).")),
  ),
}).pipe(
  Command.withDescription("List or search Open items on the running server."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.limit) && (flags.limit.value < 1 || flags.limit.value > 100)) {
        return yield* new ThreadUsageError({ detail: "`--limit` must be between 1 and 100." });
      }
      if (Option.isSome(flags.offset) && flags.offset.value < 0) {
        return yield* new ThreadUsageError({ detail: "`--offset` must be 0 or greater." });
      }
      yield* withThreadTools(
        { baseDir: flags.baseDir, json: flags.json, clientLabel: OPEN_ITEMS_CLI_CLIENT_LABEL },
        Effect.fn("cli.openItems.list")(function* (tools) {
          const result = yield* tools.call(
            "t3_open_items_list",
            {
              status: flags.status,
              ...(Option.isSome(flags.query) ? { query: flags.query.value } : {}),
              ...(Option.isSome(flags.direction) ? { direction: flags.direction.value } : {}),
              ...(Option.isSome(flags.threadId) ? { threadId: flags.threadId.value } : {}),
              ...(Option.isSome(flags.projectId) ? { projectId: flags.projectId.value } : {}),
              ...(Option.isSome(flags.limit) ? { limit: flags.limit.value } : {}),
              ...(Option.isSome(flags.offset) ? { offset: flags.offset.value } : {}),
            },
            OpenItemsListResult,
          );
          if (flags.json) return yield* printJson(result);
          for (const item of result.items) {
            yield* Console.log(
              [item.id, item.status, item.direction, item.dueAt ?? "-", item.title].join("  "),
            );
          }
        }),
      );
    }).pipe(Effect.catchTags({ ThreadToolMissingError: openItemsOff }), reportThreadErrors),
  ),
);

export const openItemsCommand = Command.make("open-items").pipe(
  Command.withDescription("Add and list Open items on the running server."),
  Command.withSubcommands([openItemsAddCommand, openItemsListCommand]),
);
