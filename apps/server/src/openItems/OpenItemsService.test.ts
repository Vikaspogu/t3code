import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OpenItems from "./OpenItemsService.ts";

const layer = OpenItems.layer.pipe(
  Layer.provide(Layer.merge(SqlitePersistence.layerMemory, SecureRandom.layerWebCrypto)),
);

const listTitles = Effect.gen(function* () {
  const service = yield* OpenItems.OpenItemsService;
  const [first] = yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
  return first?.items.map((item) => `${item.title}:${item.status}`) ?? [];
});

it.layer(layer)("OpenItemsService", (it) => {
  it.effect("Done stamps closedAt once and Reopen clears it", () =>
    Effect.gen(function* () {
      const service = yield* OpenItems.OpenItemsService;
      const { item } = yield* service.add({ title: "Reply to Alex", direction: "needs_me" });
      assert.strictEqual(item.closedAt, null);

      const done = yield* service.update({ id: item.id, status: "done" });
      assert.isNotNull(done.item.closedAt);

      yield* TestClock.adjust(Duration.minutes(5));
      const renamed = yield* service.update({ id: item.id, title: "Reply to Alex today" });
      assert.strictEqual(renamed.item.closedAt, done.item.closedAt);

      const reopened = yield* service.update({ id: item.id, status: "open" });
      assert.strictEqual(reopened.item.closedAt, null);

      yield* service.delete({ id: item.id });
      assert.deepStrictEqual(yield* listTitles, []);

      const missing = yield* service.update({ id: item.id, status: "done" }).pipe(Effect.flip);
      assert.strictEqual(missing._tag, "OpenItemError");
      assert.strictEqual(missing.itemId, item.id);
    }),
  );

  it.effect("closed items leave the list after the closed window", () =>
    Effect.gen(function* () {
      const service = yield* OpenItems.OpenItemsService;
      const kept = yield* service.add({ title: "Still open", direction: "waiting_on_other" });
      yield* TestClock.adjust(Duration.minutes(1));
      const closed = yield* service.add({ title: "Finished", direction: "needs_me" });
      yield* service.update({ id: closed.item.id, status: "done" });
      assert.deepStrictEqual(yield* listTitles, ["Still open:open", "Finished:done"]);

      yield* TestClock.adjust(Duration.days(OpenItems.OPEN_ITEMS_CLOSED_WINDOW_DAYS + 1));
      assert.deepStrictEqual(yield* listTitles, ["Still open:open"]);

      yield* service.delete({ id: kept.item.id });
    }),
  );

  it.effect("every live subscriber sees a change and a late subscriber starts from it", () =>
    Effect.gen(function* () {
      const service = yield* OpenItems.OpenItemsService;
      const watch = Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const fiber = yield* service.subscribe().pipe(
          Stream.tap(() => Deferred.succeed(ready, undefined)),
          Stream.take(2),
          Stream.map(({ items }) => items.map((item) => item.title)),
          Stream.runCollect,
          Effect.forkScoped,
        );
        // The first snapshot proves the subscription exists before the write.
        yield* Deferred.await(ready);
        return fiber;
      });
      const first = yield* watch;
      const second = yield* watch;

      const { item } = yield* service.add({ title: "Ping Sam", direction: "waiting_on_other" });
      assert.deepStrictEqual(yield* Fiber.join(first), [[], ["Ping Sam"]]);
      assert.deepStrictEqual(yield* Fiber.join(second), [[], ["Ping Sam"]]);
      assert.deepStrictEqual(yield* listTitles, ["Ping Sam:open"]);

      yield* service.delete({ id: item.id });
    }).pipe(Effect.scoped),
  );
});

it.effect("items survive a restart and keep a link to a thread that no longer exists", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(yield* fs.makeTempDirectoryScoped(), "state.sqlite");
    // A fresh layer per run opens the same file the way a restarted server would.
    const run = <A, E>(effect: Effect.Effect<A, E, OpenItems.OpenItemsService>) =>
      effect.pipe(
        Effect.provide(
          OpenItems.layer.pipe(
            Layer.provide(
              Layer.merge(SqlitePersistence.layerFromPath(dbPath), SecureRandom.layerWebCrypto),
            ),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
    // No thread with this id was ever created on this server.
    const threadId = ThreadId.make("thread:deleted");

    const added = yield* run(
      Effect.gen(function* () {
        const service = yield* OpenItems.OpenItemsService;
        return yield* service.add({ title: "Follow up", direction: "needs_me", threadId });
      }),
    );
    const [afterRestart] = yield* run(
      Effect.gen(function* () {
        const service = yield* OpenItems.OpenItemsService;
        return yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
      }),
    );

    assert.deepStrictEqual(afterRestart?.items, [added.item]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
