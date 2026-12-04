import {
  OpenItem,
  OpenItemSource,
  OpenItemsSourceKind,
  OpenItemTransition,
  OpenItemError,
  OpenItemId,
  type OpenItemAddInput,
  type OpenItemDeleteInput,
  type OpenItemDeleteResult,
  type OpenItemListResult,
  type OpenItemReportInput,
  type OpenItemReportResult,
  type OpenItemMutationResult,
  type OpenItemUpdateInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Stream from "effect/Stream";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Closed items stay listed this long so recently done work stays visible and can be reopened. */
export const OPEN_ITEMS_CLOSED_WINDOW_DAYS = 14;

type SourceIdentity = { kind: OpenItemsSourceKind; host: string | null };

export class OpenItemsService extends Context.Service<
  OpenItemsService,
  {
    readonly subscribe: () => Stream.Stream<OpenItemListResult, OpenItemError>;
    readonly add: (input: OpenItemAddInput) => Effect.Effect<OpenItemMutationResult, OpenItemError>;
    readonly report: (
      input: OpenItemReportInput,
      authorize: () => Effect.Effect<SourceIdentity, OpenItemError>,
    ) => Effect.Effect<OpenItemReportResult, OpenItemError>;
    readonly update: (
      input: OpenItemUpdateInput,
    ) => Effect.Effect<OpenItemMutationResult, OpenItemError>;
    readonly delete: (
      input: OpenItemDeleteInput,
    ) => Effect.Effect<OpenItemDeleteResult, OpenItemError>;
  }
>()("t3/openItems/OpenItemsService") {}
const isOpenItemError = Schema.is(OpenItemError);
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const StoredOpenItem = Schema.Struct({
  ...OpenItem.fields,
  source: Schema.optionalKey(Schema.NullOr(Schema.fromJsonString(OpenItemSource))),
});

const canonicalSlackConversationKey = (value: string) => value.slice(value.lastIndexOf(":") + 1);
const canonicalSlackMessageId = (value: string) => value.replace(".", "");

const isSlackMessageUrl = (value: string, conversationKey: string, messageId: string) => {
  try {
    const url = new URL(value);
    const match = /^\/(?:archives\/([^/]+)|client\/[^/]+\/([^/]+))\/p(\d+)\/?$/.exec(url.pathname);
    const channel = match?.[1] ?? match?.[2];
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      (url.hostname === "app.slack.com" || url.hostname.endsWith(".slack.com")) &&
      channel === canonicalSlackConversationKey(conversationKey) &&
      match?.[3] === canonicalSlackMessageId(messageId)
    );
  } catch {
    return false;
  }
};

const isSourceMessageUrl = (
  kind: OpenItemsSourceKind,
  sourceHost: string | null,
  proposal: { url: string; conversationKey: string; messageId: string },
) => {
  if (kind === "slack")
    return isSlackMessageUrl(proposal.url, proposal.conversationKey, proposal.messageId);
  try {
    const url = new URL(proposal.url);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
    if (kind === "outlook") {
      return (
        (url.hostname === "outlook.office.com" || url.hostname === "outlook.office365.com") &&
        url.pathname.startsWith("/mail/")
      );
    }
    if (sourceHost === null) return false;
    const allowed = new URL(sourceHost);
    const match = /(?:^|\/)browse\/([^/]+)\/?$/.exec(url.pathname);
    return (
      allowed.protocol === "https:" &&
      url.origin === allowed.origin &&
      match?.[1] === encodeURIComponent(proposal.conversationKey) &&
      url.searchParams.get("focusedCommentId") === proposal.messageId
    );
  } catch {
    return false;
  }
};
const itemColumns = (sql: SqlClient.SqlClient) => sql`
  id AS "id",
  title AS "title",
  direction AS "direction",
  status AS "status",
  due_at AS "dueAt",
  snoozed_until AS "snoozedUntil",
  thread_id AS "threadId",
  source_json AS "source",
  created_at AS "createdAt",
  updated_at AS "updatedAt",
  closed_at AS "closedAt"
`;

const failWith = (message: string, itemId?: OpenItemId) => (cause: unknown) =>
  new OpenItemError({ message, ...(itemId === undefined ? {} : { itemId }), cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  // Every change re-emits the full list; slow subscribers need only the newest dirty signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const listRows = SqlSchema.findAll({
    Request: Schema.Struct({ closedSince: Schema.String }),
    Result: StoredOpenItem,
    execute: ({ closedSince }) => sql`
      SELECT ${itemColumns(sql)}
      FROM open_items
      WHERE status = 'open' OR closed_at >= ${closedSince}
      ORDER BY created_at, id
    `,
  });

  const findRow = SqlSchema.findOneOption({
    Request: OpenItemId,
    Result: StoredOpenItem,
    execute: (id) => sql`SELECT ${itemColumns(sql)} FROM open_items WHERE id = ${id}`,
  });

  const listTransitions = SqlSchema.findAll({
    Request: Schema.Struct({ since: Schema.String }),
    Result: OpenItemTransition,
    execute: ({ since }) => sql`
      SELECT id, item_id AS "itemId", title, kind, created_at AS "createdAt"
      FROM open_item_transitions
      WHERE created_at >= ${since}
      ORDER BY created_at, id
    `,
  });
  const insertReport = SqlSchema.findAll({
    Request: Schema.Struct({
      scheduledTaskId: Schema.String,
      conversationKey: Schema.String,
      messageId: Schema.String,
      itemId: Schema.String,
      reportedAt: Schema.String,
    }),
    Result: Schema.Struct({ itemId: Schema.String }),
    execute: ({ scheduledTaskId, conversationKey, messageId, itemId, reportedAt }) => sql`
      INSERT INTO open_item_reports (
        scheduled_task_id, conversation_key, message_id, item_id, created_at
      ) VALUES (
        ${scheduledTaskId}, ${conversationKey}, ${messageId}, ${itemId}, ${reportedAt}
      )
      ON CONFLICT(scheduled_task_id, conversation_key, message_id) DO NOTHING
      RETURNING item_id AS "itemId"
    `,
  });

  const list = Effect.fn("OpenItemsService.list")(function* () {
    const closedSince = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { days: OPEN_ITEMS_CLOSED_WINDOW_DAYS }),
    );
    const [items, transitions] = yield* Effect.all(
      [listRows({ closedSince }), listTransitions({ since: closedSince })],
      { concurrency: 1 },
    ).pipe(Effect.mapError(failWith("Could not list open items.")));
    return { items, transitions } satisfies OpenItemListResult;
  });

  const recordTransition = (item: OpenItem, kind: OpenItemTransition["kind"], createdAt: string) =>
    Effect.map(random.uuidV4(), (uuid) => uuid).pipe(
      Effect.flatMap(
        (uuid) => sql`
        INSERT INTO open_item_transitions (id, item_id, title, kind, created_at)
        VALUES (${`open-item-transition:${uuid}`}, ${item.id}, ${item.title}, ${kind}, ${createdAt})
      `,
      ),
      Effect.mapError(failWith("Could not record the item history.", item.id)),
    );

  const requireItem = Effect.fn("OpenItemsService.requireItem")(function* (id: OpenItemId) {
    const row = yield* findRow(id).pipe(Effect.mapError(failWith("Could not read the item.", id)));
    if (row._tag === "None") {
      return yield* new OpenItemError({ message: "That item no longer exists.", itemId: id });
    }
    return row.value;
  });

  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading to buffer concurrent changes.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
        );
      }),
    );

  const add = Effect.fn("OpenItemsService.add")(function* (input: OpenItemAddInput) {
    const uuid = yield* random
      .uuidV4()
      .pipe(Effect.mapError(failWith("Could not generate an item id.")));
    const now = yield* nowIso;
    const item: OpenItem = {
      id: OpenItemId.make(`open-item:${uuid}`),
      title: input.title,
      direction: input.direction,
      status: "open",
      dueAt: input.dueAt ?? null,
      snoozedUntil: null,
      threadId: input.threadId ?? null,
      source: null,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
    };
    yield* sql`
      INSERT INTO open_items (
        id, title, direction, status, due_at, snoozed_until, thread_id, source_json,
        created_at, updated_at, closed_at
      ) VALUES (
        ${item.id}, ${item.title}, ${item.direction}, ${item.status}, ${item.dueAt},
        ${item.snoozedUntil}, ${item.threadId}, ${item.source === null || item.source === undefined ? null : encodeJson(item.source)}, ${item.createdAt}, ${item.updatedAt},
        ${item.closedAt}
      )
    `.pipe(Effect.mapError(failWith("Could not save the item.")));
    yield* notifyChanged;
    return { item };
  });

  const update = Effect.fn("OpenItemsService.update")(function* (input: OpenItemUpdateInput) {
    // One transaction so concurrent edits from other devices cannot interleave a stale row.
    const item = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* requireItem(input.id);
          const now = yield* nowIso;
          const status = input.status ?? current.status;
          const next: OpenItem = {
            ...current,
            title: input.title ?? current.title,
            direction: input.direction ?? current.direction,
            status,
            dueAt: input.dueAt === undefined ? current.dueAt : input.dueAt,
            snoozedUntil:
              input.snoozedUntil === undefined ? current.snoozedUntil : input.snoozedUntil,
            updatedAt: now,
            // Done stamps the close time once; Reopen clears it.
            closedAt: status === "open" ? null : (current.closedAt ?? now),
          };
          yield* sql`
            UPDATE open_items SET
              title = ${next.title},
              direction = ${next.direction},
              status = ${next.status},
              due_at = ${next.dueAt},
              snoozed_until = ${next.snoozedUntil},
              updated_at = ${next.updatedAt},
              closed_at = ${next.closedAt}
            WHERE id = ${next.id}
          `.pipe(Effect.mapError(failWith("Could not update the item.", next.id)));
          if (status !== current.status) {
            yield* recordTransition(next, status === "done" ? "closed" : "reopened", now);
          }
          return next;
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) => Effect.fail(failWith("Could not update the item.", input.id)(cause)),
        }),
      );
    yield* notifyChanged;
    return { item };
  });

  const report = Effect.fn("OpenItemsService.report")(function* (
    input: OpenItemReportInput,
    authorize: () => Effect.Effect<
      { kind: OpenItemsSourceKind; host: string | null },
      OpenItemError
    >,
  ) {
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rejected: Array<{ messageId: string; message: string }> = [];
          let accepted = 0;
          let duplicates = 0;
          // Authorize in the write transaction so task deletion or rebinding cannot race a report.
          const sourceIdentity = yield* authorize();
          const valid = input.proposals.filter((proposal) => {
            if (isSourceMessageUrl(sourceIdentity.kind, sourceIdentity.host, proposal)) return true;
            rejected.push({
              messageId: proposal.messageId,
              message: `Expected a ${sourceIdentity.kind} link matching the configured source and native IDs.`,
            });
            return false;
          });
          const now = yield* DateTime.now;
          const reportedAt = DateTime.formatIso(now);
          for (const proposal of valid) {
            const uuid = yield* random.uuidV4();
            const itemId = OpenItemId.make(`open-item:${uuid}`);
            const inserted = yield* insertReport({
              scheduledTaskId: input.scheduledTaskId,
              conversationKey:
                sourceIdentity.kind === "slack"
                  ? canonicalSlackConversationKey(proposal.conversationKey)
                  : sourceIdentity.kind === "jira" && sourceIdentity.host !== null
                    ? `${sourceIdentity.host} ${proposal.conversationKey}`
                    : proposal.conversationKey,
              messageId:
                sourceIdentity.kind === "slack"
                  ? canonicalSlackMessageId(proposal.messageId)
                  : proposal.messageId,
              itemId,
              reportedAt,
            });
            if (inserted.length === 0) {
              duplicates += 1;
              continue;
            }
            const source = {
              kind: sourceIdentity.kind,
              scheduledTaskId: input.scheduledTaskId,
              ...proposal,
            };
            yield* sql`
              INSERT INTO open_items (
                id, title, direction, status, due_at, snoozed_until, thread_id, source_json,
                created_at, updated_at, closed_at
              ) VALUES (
                ${itemId}, ${proposal.title}, ${proposal.direction}, 'open', NULL, NULL, NULL,
                ${encodeJson(source)}, ${reportedAt}, ${reportedAt}, NULL
              )
            `;
            accepted += 1;
          }
          return { accepted, duplicates, rejected } satisfies OpenItemReportResult;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isOpenItemError(cause) ? cause : failWith("Could not report Open items.")(cause),
        ),
      );
    if (result.accepted > 0) yield* notifyChanged;
    return result;
  });

  const remove = Effect.fn("OpenItemsService.delete")(function* (input: OpenItemDeleteInput) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* findRow(input.id).pipe(
            Effect.mapError(failWith("Could not read the item.", input.id)),
          );
          if (existing._tag === "Some") {
            const now = yield* nowIso;
            yield* recordTransition(existing.value, "dismissed", now);
            yield* sql`DELETE FROM open_items WHERE id = ${input.id}`.pipe(
              Effect.mapError(failWith("Could not delete the item.", input.id)),
            );
          }
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isOpenItemError(cause) ? cause : failWith("Could not delete the item.", input.id)(cause),
        ),
      );
    yield* notifyChanged;
    return { id: input.id };
  });

  return OpenItemsService.of({ subscribe, add, report, update, delete: remove });
});

export const layer = Layer.effect(OpenItemsService, make);
