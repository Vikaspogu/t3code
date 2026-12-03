import {
  OpenItem,
  OpenItemError,
  OpenItemId,
  type OpenItemAddInput,
  type OpenItemDeleteInput,
  type OpenItemDeleteResult,
  type OpenItemListResult,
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

/** Closed items stay listed this long so recently done work stays visible and can be reopened. */
export const OPEN_ITEMS_CLOSED_WINDOW_DAYS = 14;

export class OpenItemsService extends Context.Service<
  OpenItemsService,
  {
    readonly subscribe: () => Stream.Stream<OpenItemListResult, OpenItemError>;
    readonly add: (input: OpenItemAddInput) => Effect.Effect<OpenItemMutationResult, OpenItemError>;
    readonly update: (
      input: OpenItemUpdateInput,
    ) => Effect.Effect<OpenItemMutationResult, OpenItemError>;
    readonly delete: (
      input: OpenItemDeleteInput,
    ) => Effect.Effect<OpenItemDeleteResult, OpenItemError>;
  }
>()("t3/openItems/OpenItemsService") {}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const itemColumns = (sql: SqlClient.SqlClient) => sql`
  id AS "id",
  title AS "title",
  direction AS "direction",
  status AS "status",
  due_at AS "dueAt",
  snoozed_until AS "snoozedUntil",
  thread_id AS "threadId",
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
    Result: OpenItem,
    execute: ({ closedSince }) => sql`
      SELECT ${itemColumns(sql)}
      FROM open_items
      WHERE status = 'open' OR closed_at >= ${closedSince}
      ORDER BY created_at, id
    `,
  });

  const findRow = SqlSchema.findOneOption({
    Request: OpenItemId,
    Result: OpenItem,
    execute: (id) => sql`SELECT ${itemColumns(sql)} FROM open_items WHERE id = ${id}`,
  });

  const list = Effect.fn("OpenItemsService.list")(function* () {
    const closedSince = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { days: OPEN_ITEMS_CLOSED_WINDOW_DAYS }),
    );
    const items = yield* listRows({ closedSince }).pipe(
      Effect.mapError(failWith("Could not list open items.")),
    );
    return { items } satisfies OpenItemListResult;
  });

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
      createdAt: now,
      updatedAt: now,
      closedAt: null,
    };
    yield* sql`
      INSERT INTO open_items (
        id, title, direction, status, due_at, snoozed_until, thread_id,
        created_at, updated_at, closed_at
      ) VALUES (
        ${item.id}, ${item.title}, ${item.direction}, ${item.status}, ${item.dueAt},
        ${item.snoozedUntil}, ${item.threadId}, ${item.createdAt}, ${item.updatedAt},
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

  const remove = Effect.fn("OpenItemsService.delete")(function* (input: OpenItemDeleteInput) {
    yield* sql`DELETE FROM open_items WHERE id = ${input.id}`.pipe(
      Effect.mapError(failWith("Could not delete the item.", input.id)),
    );
    yield* notifyChanged;
    return { id: input.id };
  });

  return OpenItemsService.of({ subscribe, add, update, delete: remove });
});

export const layer = Layer.effect(OpenItemsService, make);
