import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { assert, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { ServerConfig } from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { lookupOpenItems } from "./OpenItemsLookup.ts";
import * as OpenItems from "./OpenItemsService.ts";

const openItemMethods = [
  WS_METHODS.openItemsSubscribe,
  WS_METHODS.openItemsSubscribePreferences,
  WS_METHODS.openItemsUpdatePreferences,
  WS_METHODS.openItemsLookup,
  WS_METHODS.openItemsAdd,
  WS_METHODS.openItemsUpdate,
  WS_METHODS.openItemsDelete,
] as const;
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof openItemMethods)[number]> =>
      !(openItemMethods as ReadonlyArray<string>).includes(tag),
  ),
);

// Mirrors the openItems handlers in ws.ts against the real service.
const handlers = group
  .toLayer(
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItemsService;
      return group.of({
        [WS_METHODS.openItemsSubscribe]: (input) => openItems.subscribe(input),
        [WS_METHODS.openItemsSubscribePreferences]: () => openItems.subscribePreferences(),
        [WS_METHODS.openItemsUpdatePreferences]: (input) => openItems.updatePreferences(input),
        [WS_METHODS.openItemsLookup]: (input) => lookupOpenItems(input),
        [WS_METHODS.openItemsAdd]: (input) => openItems.add(input),
        [WS_METHODS.openItemsUpdate]: (input) => openItems.update(input),
        [WS_METHODS.openItemsDelete]: (input) => openItems.delete(input),
      });
    }),
  )
  .pipe(
    Layer.provideMerge(OpenItems.layer),
    Layer.provide(Layer.merge(SqlitePersistence.layerMemory, SecureRandom.layerWebCrypto)),
    Layer.provideMerge(
      Layer.merge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-open-items-lookup-" }),
        ServerSettingsService.layerTest({ openItemsEnabled: true }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );

const clientWith = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  RpcTest.makeClient(group).pipe(Effect.provide(RpcAuthorization.layer(scopes)));
const operatorClient = clientWith([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);

const titles = (client: Effect.Success<typeof operatorClient>) =>
  client[WS_METHODS.openItemsSubscribe]({}).pipe(
    Stream.take(1),
    Stream.runCollect,
    Effect.map(([snapshot]) => snapshot?.items.map((item) => item.title)),
  );

it.layer(handlers)("Open items RPCs", (it) => {
  it.effect("shares inbox preferences across sessions without granting readers write access", () =>
    Effect.gen(function* () {
      const operator = yield* operatorClient;
      const reader = yield* clientWith([AuthOrchestrationReadScope]);
      const [snapshot] = yield* reader[WS_METHODS.openItemsSubscribe]({}).pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      expect(snapshot).toMatchObject({ preferenceSync: true });
      const write = operator[WS_METHODS.openItemsUpdatePreferences];
      const subscribe = reader[WS_METHODS.openItemsSubscribePreferences];
      const view = {
        name: "Bills",
        source: "all",
        tab: "waiting",
        deadline: "today",
        changes: "new",
      } as const;
      const rule = {
        scope: '[null,"t3"]',
        phrase: "bill",
        priority: "today",
        enabled: true,
      } as const;
      const legacy = {
        reviewed: [{ id: "a", revision: "old" }],
        priorities: [],
        rules: [rule],
        views: [view],
      };
      const rejected = yield* Effect.flip(
        reader[WS_METHODS.openItemsUpdatePreferences]({ kind: "import", preferences: legacy }),
      );
      expect(rejected).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
      const [initial, imported] = yield* subscribe({}).pipe(
        Stream.tap((prefs) =>
          prefs.views.length === 0 ? write({ kind: "import", preferences: legacy }) : Effect.void,
        ),
        Stream.take(2),
        Stream.runCollect,
      );
      expect(initial?.views).toEqual([]);
      expect(imported).toEqual(legacy);
      const second = yield* operatorClient;
      yield* Effect.all(
        [
          write({ kind: "review", reviewed: [{ id: "a", revision: "new" }] }),
          second[WS_METHODS.openItemsUpdatePreferences]({
            kind: "priority",
            id: "a",
            priority: "now",
          }),
        ],
        { concurrency: 2 },
      );
      yield* write({
        kind: "import",
        preferences: { ...legacy, reviewed: [...legacy.reviewed, { id: "b", revision: "phone" }] },
      });
      const [after] = yield* subscribe({}).pipe(Stream.take(1), Stream.runCollect);
      expect(after).toMatchObject({
        reviewed: [
          { id: "a", revision: "new" },
          { id: "b", revision: "phone" },
        ],
        priorities: [{ id: "a", priority: "now" }],
        views: [view],
        rules: [rule],
      });
      yield* write({ kind: "rules", previous: [rule], rules: [] });
      const conflict = yield* Effect.flip(
        write({ kind: "rules", previous: [rule], rules: [rule] }),
      );
      expect(conflict._tag).toBe("OpenItemError");
      yield* write({ kind: "priority", id: "a", priority: null });
      yield* write({ kind: "deleteView", view });
      const [cleared] = yield* subscribe({}).pipe(Stream.take(1), Stream.runCollect);
      expect(cleared).toMatchObject({ priorities: [], views: [], rules: [] });
    }).pipe(Effect.scoped),
  );

  it.effect("a read-only client lists items but cannot change them", () =>
    Effect.gen(function* () {
      const operator = yield* operatorClient;
      const reader = yield* clientWith([AuthOrchestrationReadScope]);
      const { item } = yield* operator[WS_METHODS.openItemsAdd]({
        title: "Review PR",
        direction: "needs_me",
      });

      const refusals = [
        yield* Effect.flip(
          reader[WS_METHODS.openItemsAdd]({ title: "Sneaky", direction: "needs_me" }),
        ),
        yield* Effect.flip(reader[WS_METHODS.openItemsUpdate]({ id: item.id, status: "done" })),
        yield* Effect.flip(reader[WS_METHODS.openItemsDelete]({ id: item.id })),
        yield* Effect.flip(reader[WS_METHODS.openItemsLookup]({ query: "trip", confirmed: true })),
      ];
      for (const error of refusals) {
        expect(error).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthOrchestrationOperateScope,
        });
      }
      assert.deepStrictEqual(yield* titles(reader), ["Review PR"]);

      yield* operator[WS_METHODS.openItemsDelete]({ id: item.id });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects a blank or overlong title or an unparseable date before it reaches the store",
    () =>
      Effect.gen(function* () {
        const operator = yield* operatorClient;
        for (const title of ["   ", "x".repeat(OPEN_ITEM_TITLE_MAX_LENGTH + 1)]) {
          const exit = yield* Effect.exit(
            operator[WS_METHODS.openItemsAdd]({ title, direction: "needs_me" }),
          );
          assert.isTrue(exit._tag === "Failure", `title of length ${title.length} was accepted`);
        }
        // "1970,01,01" parses in Node but not in every browser, and Date.parse rolls Feb 30 into March.
        for (const dueAt of ["not a date", "1970,01,01", "2026-02-30T12:00:00Z"]) {
          const badDate = yield* Effect.exit(
            operator[WS_METHODS.openItemsAdd]({ title: "Bad date", direction: "needs_me", dueAt }),
          );
          assert.isTrue(badDate._tag === "Failure", `dueAt ${dueAt} was accepted`);
        }
        assert.deepStrictEqual(yield* titles(operator), []);

        const longest = "x".repeat(OPEN_ITEM_TITLE_MAX_LENGTH);
        const { item } = yield* operator[WS_METHODS.openItemsAdd]({
          title: longest,
          direction: "needs_me",
        });
        assert.strictEqual(item.title, longest);
        yield* operator[WS_METHODS.openItemsDelete]({ id: item.id });
      }).pipe(Effect.scoped),
  );
});

it.live.skipIf(process.getuid === undefined)(
  "requires confirmation, enabled settings and an owner-only regular lookup executable",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig;
      const reader = path.join(baseDir, "open-items-lookup");
      const lookup = (yield* operatorClient)[WS_METHODS.openItemsLookup];
      const request = { query: "trip", confirmed: true } as const;
      assert.deepStrictEqual(yield* lookup(request), { status: "unsupported" });
      yield* fs.writeFileString(reader, "#!/bin/sh\ncat > invoked\nexit 1\n");
      yield* fs.chmod(reader, 0o750);
      assert.deepStrictEqual(yield* lookup(request), { status: "blocked" });
      yield* fs.chmod(reader, 0o700);
      for (const input of [{ query: "trip" }, { query: "trip", confirmed: false }]) {
        // @ts-expect-error Simulate a caller bypassing the client confirmation.
        assert.deepStrictEqual(yield* lookupOpenItems(input), { status: "invalid" });
      }
      for (const query of ["   ", "x".repeat(257)]) {
        assert.deepStrictEqual(yield* lookupOpenItems({ query, confirmed: true }), {
          status: "invalid",
        });
      }
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({ openItemsEnabled: false });
      assert.deepStrictEqual(yield* lookup(request), { status: "blocked" });
      yield* settings.updateSettings({ openItemsEnabled: true });
      const managed = ServerSettingsService.layerTest(
        { openItemsEnabled: true },
        { organization: "Example", lockedSettings: [], limits: {} },
      );
      assert.deepStrictEqual(yield* lookupOpenItems(request).pipe(Effect.provide(managed)), {
        status: "blocked",
      });
      yield* fs.rename(reader, reader + "-target");
      yield* fs.symlink(reader + "-target", reader);
      assert.deepStrictEqual(yield* lookup(request), { status: "blocked" });
      assert.isFalse(yield* fs.exists(path.join(baseDir, "invoked")));
    }).pipe(Effect.provide(handlers)),
);

it.live.skipIf(process.getuid === undefined)(
  "sends literal lookup text only on stdin and rejects failed, ambiguous or unbounded results",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig;
      const reader = path.join(baseDir, "open-items-lookup");
      const response = path.join(baseDir, "response");
      yield* fs.writeFileString(
        reader,
        '#!/bin/sh\n[ "$#" -eq 0 ] || exit 2\ncat > request\ncat response\n',
      );
      yield* fs.chmod(reader, 0o700);
      const lookup = (yield* operatorClient)[WS_METHODS.openItemsLookup];
      const query = '--flag "$(echo literal)" ; & | \\ * ☃'.padEnd(256, "x");
      const request = { query, confirmed: true } as const;
      assert.deepStrictEqual(yield* lookup(request), { status: "failed" });
      const record = { source: "Calendar", title: "Trip", occurredAt: "2028-02-29T12:00:00Z" };
      const records = Array.from({ length: 100 }, (_, i) => ({ ...record, id: String(i) }));
      const result = {
        status: "ok",
        records,
        partial: true,
        unavailableSources: ["Mail"],
      } as const;
      yield* fs.writeFileString(response, JSON.stringify(result));
      assert.deepStrictEqual(yield* lookup(request), result);
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(path.join(baseDir, "request"))), {
        query,
        limit: 100,
      });
      for (const malformed of [
        "not JSON",
        JSON.stringify({ ...result, records: [...records, { ...record, id: "100" }] }),
        JSON.stringify({
          ...result,
          records: [{ ...record, id: "1", occurredAt: "2027-02-29T12:00:00Z" }],
        }),
        JSON.stringify({ ...result, records: [{ ...record, id: "1", extra: "unexpected" }] }),
        JSON.stringify({ status: "ok", records: [] }),
        JSON.stringify({ ...result, records: [records[0], records[0]] }),
      ]) {
        yield* fs.writeFileString(response, malformed);
        assert.deepStrictEqual(yield* lookup(request), { status: "invalid" });
      }
    }).pipe(Effect.provide(handlers)),
);
