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
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OpenItems from "./OpenItemsService.ts";

const openItemMethods = [
  WS_METHODS.openItemsSubscribe,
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
        [WS_METHODS.openItemsSubscribe]: () => openItems.subscribe(),
        [WS_METHODS.openItemsAdd]: (input) => openItems.add(input),
        [WS_METHODS.openItemsUpdate]: (input) => openItems.update(input),
        [WS_METHODS.openItemsDelete]: (input) => openItems.delete(input),
      });
    }),
  )
  .pipe(
    Layer.provideMerge(OpenItems.layer),
    Layer.provide(Layer.merge(SqlitePersistence.layerMemory, SecureRandom.layerWebCrypto)),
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
