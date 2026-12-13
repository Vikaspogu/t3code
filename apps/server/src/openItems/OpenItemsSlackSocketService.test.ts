import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { OpenItemListResult, ScheduledTaskId, scheduledTaskPrompt } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OpenItems from "./OpenItemsService.ts";
import {
  OpenItemsSlackSocketService,
  SlackSocketTransport,
  type SlackWebSocketHandlers,
  buildSlackPermalink,
  filterSlackMessageEvent,
  layer as layerOpenItemsSlackSocket,
} from "./OpenItemsSlackSocketService.ts";

const encodeOpenItemListResult = Schema.encodeEffect(OpenItemListResult);
const decodeOpenItemListResult = Schema.decodeUnknownEffect(OpenItemListResult);

interface FakeSocketHandle {
  readonly url: string;
  readonly sent: Array<string>;
  readonly sentQueue: Queue.Queue<string>;
  closed: boolean;
  readonly emitMessage: (frame: unknown) => void;
  readonly emitClose: (code?: number, reason?: string) => void;
  readonly emitError: (message: string) => void;
}

const makeFakeTransport = (options?: {
  readonly authResponse?: Readonly<Record<string, unknown>>;
  readonly openResponses?: Array<Readonly<Record<string, unknown>>>;
  readonly userNames?: Readonly<Record<string, string>>;
  readonly channelNames?: Readonly<Record<string, string>>;
  readonly usergroupsResponse?: Readonly<Record<string, unknown>>;
  readonly usergroupsDelayMs?: number;
}) =>
  Effect.gen(function* () {
    const sockets: Array<FakeSocketHandle> = [];
    const socketOpened = yield* Queue.unbounded<FakeSocketHandle>();
    const apiCalls: Array<{ readonly method: string; readonly token: string }> = [];
    let openIndex = 0;

    const layer = Layer.succeed(
      SlackSocketTransport,
      SlackSocketTransport.of({
        apiCall: (method, token, params) =>
          Effect.sync(() => {
            apiCalls.push({ method, token });
            if (method === "auth.test") {
              return (
                options?.authResponse ?? {
                  ok: true,
                  team_id: "T_NV",
                  user_id: "U_SELF",
                  user: "vpogu",
                  url: "https://nvidia.slack.com/",
                }
              );
            }
            if (method === "apps.connections.open") {
              const list = options?.openResponses;
              if (list && list.length > 0) {
                const resp = list[Math.min(openIndex, list.length - 1)]!;
                openIndex += 1;
                return resp;
              }
              openIndex += 1;
              return { ok: true, url: `wss://wss-primary.slack.com/link/?ticket=${openIndex}` };
            }
            if (method === "users.info") {
              const userId = params?.user ?? "";
              const name = options?.userNames?.[userId];
              return name ? { ok: true, user: { profile: { display_name: name } } } : { ok: false };
            }
            if (method === "conversations.info") {
              const channelId = params?.channel ?? "";
              const name = options?.channelNames?.[channelId];
              return name ? { ok: true, channel: { name } } : { ok: false };
            }
            if (method === "usergroups.list") {
              return { ...(options?.usergroupsResponse ?? { ok: true, usergroups: [] }) };
            }
            return { ok: false, error: "unknown_method" };
          }).pipe(
            Effect.delay(method === "usergroups.list" ? (options?.usergroupsDelayMs ?? 0) : 0),
          ),
        connectSocket: (url, handlers: SlackWebSocketHandlers) =>
          Effect.gen(function* () {
            const sentQueue = yield* Queue.unbounded<string>();
            const handle: FakeSocketHandle = {
              url,
              sent: [],
              sentQueue,
              closed: false,
              emitMessage: (frame) => {
                handlers.onMessage(typeof frame === "string" ? frame : JSON.stringify(frame));
              },
              emitClose: (code = 1006, reason = "dropped") => {
                handle.closed = true;
                handlers.onClose(code, reason);
              },
              emitError: (message) => {
                handlers.onError(message);
              },
            };
            sockets.push(handle);
            Queue.offerUnsafe(socketOpened, handle);
            return {
              send: (data: string) => {
                handle.sent.push(data);
                Queue.offerUnsafe(sentQueue, data);
              },
              close: () => {
                handle.closed = true;
              },
            };
          }),
      }),
    );

    return { layer, sockets, socketOpened, apiCalls };
  });

const makeTestLayer = (transportLayer: Layer.Layer<SlackSocketTransport>) => {
  const secretStoreLayer = Layer.provide(
    ServerSecretStore.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-slack-socket-test-" }),
  );
  const base = Layer.mergeAll(SqlitePersistence.layerMemory, secretStoreLayer, transportLayer);
  return Layer.provideMerge(layerOpenItemsSlackSocket, base).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

describe("filterSlackMessageEvent", () => {
  it("keeps DMs and group DMs including self replies", () => {
    const incomingDm = filterSlackMessageEvent({
      eventId: "Ev1",
      event: {
        type: "message",
        channel: "D123",
        channel_type: "im",
        user: "U_OTHER",
        text: "Can you review PR #42?",
        ts: "1710000001.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
    });
    assert.isNotNull(incomingDm);
    assert.strictEqual(incomingDm?.isSelf, false);
    assert.strictEqual(incomingDm?.channelType, "im");

    const selfReply = filterSlackMessageEvent({
      eventId: "Ev2",
      event: {
        type: "message",
        channel: "D123",
        channel_type: "im",
        user: "U_SELF",
        text: "Reviewed and approved!",
        ts: "1710000002.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
    });
    assert.isNotNull(selfReply);
    assert.strictEqual(selfReply?.isSelf, true);
  });

  it("keeps @mentions in channels and drops unrelated channel traffic and bots", () => {
    const mention = filterSlackMessageEvent({
      eventId: "Ev3",
      event: {
        type: "message",
        channel: "C100",
        channel_type: "channel",
        user: "U_OTHER",
        text: "Hey <@U_SELF> please check staging",
        ts: "1710000003.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
    });
    assert.isNotNull(mention);

    const noise = filterSlackMessageEvent({
      eventId: "Ev4",
      event: {
        type: "message",
        channel: "C100",
        channel_type: "channel",
        user: "U_OTHER",
        text: "Random chatter in channel",
        ts: "1710000004.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
    });
    assert.isNull(noise);

    const bot = filterSlackMessageEvent({
      eventId: "Ev5",
      event: {
        type: "message",
        bot_id: "B999",
        channel: "D123",
        channel_type: "im",
        user: "U_BOT",
        text: "Alert",
        ts: "1710000005.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
    });
    assert.isNull(bot);

    const edited = filterSlackMessageEvent({
      eventId: "Ev6",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "D123",
        channel_type: "im",
        user: "U_OTHER",
        text: "Edited",
        ts: "1710000006.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
    });
    assert.isNull(edited);
  });

  it("keeps thread replies for tracked open Slack items and ignores other threads in the same channel", () => {
    const tracked = [
      {
        conversationKey: "C100",
        messageId: "1710000010.000100",
        url: "https://nvidia.slack.com/archives/C100/p1710000010000100",
      },
    ];
    const matchingReply = filterSlackMessageEvent({
      eventId: "Ev7",
      event: {
        type: "message",
        channel: "C100",
        channel_type: "channel",
        user: "U_SELF",
        text: "Fixed and deployed",
        ts: "1710000020.000200",
        thread_ts: "1710000010.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: tracked,
    });
    assert.isNotNull(matchingReply);
    assert.strictEqual(matchingReply?.isSelf, true);

    const otherThread = filterSlackMessageEvent({
      eventId: "Ev8",
      event: {
        type: "message",
        channel: "C100",
        channel_type: "channel",
        user: "U_OTHER",
        text: "Unrelated thread reply",
        ts: "1710000021.000200",
        thread_ts: "1710009999.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: tracked,
    });
    assert.isNull(otherThread);
  });

  it("keeps usergroup mentions for self subteams and self channel thread replies", () => {
    const subteamMention = filterSlackMessageEvent({
      eventId: "Ev9",
      event: {
        type: "message",
        channel: "C200",
        channel_type: "channel",
        user: "U_OTHER",
        text: "<!subteam^S_ONCALL|@devinfra-oncall> node stuck in restart",
        ts: "1710000030.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
      selfSubteamIds: new Set(["S_ONCALL"]),
    });
    assert.isNotNull(subteamMention);

    const unrelatedSubteam = filterSlackMessageEvent({
      eventId: "Ev10",
      event: {
        type: "message",
        channel: "C200",
        channel_type: "channel",
        user: "U_OTHER",
        text: "<!subteam^S_OTHER|@other-team> please check",
        ts: "1710000031.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
      selfSubteamIds: new Set(["S_ONCALL"]),
    });
    assert.isNull(unrelatedSubteam);

    const selfThreadReply = filterSlackMessageEvent({
      eventId: "Ev11",
      event: {
        type: "message",
        channel: "C200",
        channel_type: "channel",
        user: "U_SELF",
        text: "Yes, approved and merged",
        ts: "1710000032.000200",
        thread_ts: "1710000030.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
    });
    assert.isNotNull(selfThreadReply);
    assert.strictEqual(selfThreadReply?.isSelf, true);

    const selfTopLevel = filterSlackMessageEvent({
      eventId: "Ev12",
      event: {
        type: "message",
        channel: "C200",
        channel_type: "channel",
        user: "U_SELF",
        text: "Posting an announcement in channel",
        ts: "1710000033.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
    });
    assert.isNull(selfTopLevel);

    const selfRootWithThreadTs = filterSlackMessageEvent({
      eventId: "Ev12b",
      event: {
        type: "message",
        channel: "C200",
        channel_type: "channel",
        user: "U_SELF",
        text: "Thread root posted by self",
        ts: "1710000034.000100",
        thread_ts: "1710000034.000100",
      },
      selfUserId: "U_SELF",
      trackedItems: [],
    });
    assert.isNull(selfRootWithThreadTs);
  });

  it("keeps self bot_id replies, tracked-thread bot_id replies, and self top-level replies in tracked channels", () => {
    const tracked = [
      {
        conversationKey: "C100:1710000010.000100",
        messageId: "1710000010.000100",
        url: "https://nvidia.slack.com/archives/C100/p1710000010000100",
      },
      {
        conversationKey: "C200",
        messageId: "1710000020.000100",
        url: "https://nvidia.slack.com/archives/C200/p1710000020000100",
        fromOpenItem: false,
      },
    ];
    const check = (
      event: Parameters<typeof filterSlackMessageEvent>[0]["event"],
      items = tracked,
    ) =>
      filterSlackMessageEvent({
        eventId: `Ev-${event.ts}`,
        event,
        selfUserId: "U_SELF",
        trackedItems: items,
      });

    assert.strictEqual(
      check(
        {
          type: "message",
          bot_id: "B_MCP",
          channel: "C100",
          channel_type: "channel",
          user: "U_SELF",
          text: "Updated CI",
          ts: "1710000011.000200",
          thread_ts: "1710000010.000100",
        },
        [],
      )?.isSelf,
      true,
    );
    assert.strictEqual(
      check(
        {
          type: "message",
          bot_id: "B_MCP",
          channel: "D123",
          channel_type: "im",
          user: "U_SELF",
          text: "LGTM",
          ts: "1710000012.000200",
        },
        [],
      )?.isSelf,
      true,
    );
    assert.strictEqual(
      check({
        type: "message",
        bot_id: "B_MCP",
        channel: "C100",
        channel_type: "channel",
        user: "U_OTHER",
        text: "Merged",
        ts: "1710000013.000200",
        thread_ts: "1710000010.000100",
      })?.isSelf,
      false,
    );
    assert.isNull(
      check({
        type: "message",
        bot_id: "B_ALERT",
        channel: "C100",
        channel_type: "channel",
        user: "U_BOT",
        text: "<@U_SELF> automated alert",
        ts: "1710000014.000100",
      }),
    );
    assert.strictEqual(
      check({
        type: "message",
        bot_id: "B_MCP",
        channel: "C100",
        channel_type: "channel",
        user: "U_SELF",
        text: "Answered top-level",
        ts: "1710000015.000100",
      })?.isSelf,
      true,
    );
    assert.isNull(
      check({
        type: "message",
        channel: "C200",
        channel_type: "channel",
        user: "U_SELF",
        text: "Unrelated later message",
        ts: "1710000025.000100",
      }),
    );
    assert.isNull(
      check({
        type: "message",
        bot_id: "B_ALERT",
        channel: "C200",
        channel_type: "channel",
        user: "U_BOT",
        text: "Bot reply in buffered-only thread",
        ts: "1710000026.000200",
        thread_ts: "1710000020.000100",
      }),
    );
    const classicBotReply = check({
      type: "message",
      subtype: "bot_message",
      bot_id: "B_JIRA",
      username: "Jira Bot",
      channel: "C100",
      channel_type: "channel",
      text: "Issue resolved",
      ts: "1710000028.000200",
      thread_ts: "1710000010.000100",
    });
    assert.strictEqual(classicBotReply?.userId, "B_JIRA");
    assert.strictEqual(classicBotReply?.isSelf, false);
    const childReplyItem = [
      {
        conversationKey: "C300:1710000030.000100",
        messageId: "1710000031.000200",
        url: "https://nvidia.slack.com/archives/C300/p1710000031000200?thread_ts=undefined&cid=C300",
      },
    ];
    assert.strictEqual(
      check(
        {
          type: "message",
          bot_id: "B_JIRA",
          channel: "C300",
          channel_type: "channel",
          user: "U_JIRA",
          text: "Ticket closed",
          ts: "1710000032.000200",
          thread_ts: "1710000030.000100",
        },
        childReplyItem,
      )?.userId,
      "U_JIRA",
    );
  });

  it("builds valid Slack permalinks for top-level messages and thread replies", () => {
    assert.strictEqual(
      buildSlackPermalink({
        workspaceUrl: "https://nvidia.slack.com/",
        channelId: "C100",
        ts: "1710000010.000100",
        threadTs: null,
      }),
      "https://nvidia.slack.com/archives/C100/p1710000010000100",
    );
    assert.strictEqual(
      buildSlackPermalink({
        workspaceUrl: "https://nvidia.slack.com",
        channelId: "C100",
        ts: "1710000020.000200",
        threadTs: "1710000010.000100",
      }),
      "https://nvidia.slack.com/archives/C100/p1710000020000200?thread_ts=1710000010.000100&cid=C100",
    );
  });
});

describe("OpenItemsSlackSocketService", () => {
  it.effect(
    "connects, persists before acking, buffers deduplicated events, enriches names off-path, and debounces triage",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeTransport({
          userNames: { U_PRIYA: "Priya" },
          channelNames: { C_ENG: "eng-ops" },
        });
        yield* Effect.gen(function* () {
          const svc = yield* OpenItemsSlackSocketService;
          const sql = yield* SqlClient.SqlClient;

          const initial = yield* svc.getStatus();
          assert.strictEqual(initial.configured, false);
          assert.strictEqual(initial.state, "disabled");

          const triageFired = yield* Queue.unbounded<void>();
          yield* svc.triageRequests.pipe(
            Stream.runForEach(() => Queue.offer(triageFired, undefined)),
            Effect.forkScoped,
          );
          const statusChanged = yield* Queue.unbounded<void>();
          yield* svc.statusChanges.pipe(
            Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
            Effect.forkScoped,
          );

          yield* svc.configure({
            appToken: "xapp-1-test-token",
            userToken: "xoxp-test-token",
          });

          const ws = yield* Queue.take(fake.socketOpened);
          ws.emitMessage({ type: "hello" });

          // Wait until status transitions to connected.
          yield* Effect.gen(function* () {
            while ((yield* svc.getStatus()).state !== "connected") {
              yield* Queue.take(statusChanged);
            }
          });

          const dmEnvelope = {
            envelope_id: "env-1",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              authorizations: [{ team_id: "T_NV", user_id: "U_SELF" }],
              event_id: "Ev_DM_1",
              event: {
                type: "message",
                channel: "D500",
                channel_type: "im",
                user: "U_PRIYA",
                text: "Can you sign off on the rollout?",
                ts: "1710000100.000100",
              },
            },
          };
          ws.emitMessage(dmEnvelope);
          // Duplicate event_id should be ignored by INSERT OR IGNORE.
          ws.emitMessage({ ...dmEnvelope, envelope_id: "env-2" });

          // Wait for event to be buffered and both envelopes to be acknowledged after persistence.
          const ack1 = yield* Queue.take(ws.sentQueue);
          const ack2 = yield* Queue.take(ws.sentQueue);
          assert.deepStrictEqual(
            [ack1, ack2],
            [JSON.stringify({ envelope_id: "env-1" }), JSON.stringify({ envelope_id: "env-2" })],
          );

          // Background enrichment populates user_name off the ack path.
          let rows: ReadonlyArray<{
            readonly event_id: string;
            readonly user_name: string | null;
            readonly permalink: string;
          }> = [];
          while (true) {
            rows = yield* sql<{
              readonly event_id: string;
              readonly user_name: string | null;
              readonly permalink: string;
            }>`SELECT event_id, user_name, permalink FROM open_item_slack_events`;
            if (rows[0]?.user_name === "Priya") break;
            yield* Queue.take(statusChanged);
          }
          assert.strictEqual(rows.length, 1);
          assert.strictEqual(rows[0]?.event_id, "Ev_DM_1");
          assert.strictEqual(rows[0]?.user_name, "Priya");
          assert.strictEqual(
            rows[0]?.permalink,
            "https://nvidia.slack.com/archives/D500/p1710000100000100",
          );

          // Advance less than quietWindowMs: triage should not fire yet.
          yield* TestClock.adjust(Duration.seconds(60));
          assert.strictEqual(yield* Queue.size(triageFired), 0);

          // Advance past quietWindowMs (120s): triage fires once!
          yield* TestClock.adjust(Duration.seconds(65));
          yield* Queue.take(triageFired);
          assert.strictEqual(yield* Queue.size(triageFired), 0);

          // Disconnect cleans up socket and resets status.
          const afterDisconnect = yield* svc.disconnect();
          assert.strictEqual(afterDisconnect.configured, false);
          assert.strictEqual(afterDisconnect.state, "disabled");
          assert.strictEqual(ws.closed, true);
        }).pipe(Effect.provide(makeTestLayer(fake.layer)));
      }),
  );

  it.effect("reconnects cleanly on Slack disconnect refresh envelope", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeTransport();
      yield* Effect.gen(function* () {
        const svc = yield* OpenItemsSlackSocketService;
        const statusChanged = yield* Queue.unbounded<void>();
        yield* svc.statusChanges.pipe(
          Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
          Effect.forkScoped,
        );

        yield* svc.configure({ appToken: "xapp-1-ok", userToken: "xoxp-ok" });
        const ws1 = yield* Queue.take(fake.socketOpened);
        ws1.emitMessage({ type: "hello" });
        yield* Effect.gen(function* () {
          while ((yield* svc.getStatus()).state !== "connected") {
            yield* Queue.take(statusChanged);
          }
        });

        ws1.emitMessage({ type: "disconnect", reason: "refresh_requested" });
        yield* TestClock.adjust(Duration.millis(1_100));
        const ws2 = yield* Queue.take(fake.socketOpened);
        assert.notStrictEqual(ws1.url, ws2.url);
        ws2.emitMessage({ type: "hello" });
        yield* Effect.gen(function* () {
          while ((yield* svc.getStatus()).state !== "connected") {
            yield* Queue.take(statusChanged);
          }
        });
        const status = yield* svc.getStatus();
        assert.strictEqual(status.state, "connected");
        assert.isNull(status.lastError);
      }).pipe(Effect.provide(makeTestLayer(fake.layer)));
    }),
  );

  it.effect("rejects invalid tokens in configure without storing credentials", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeTransport({
        authResponse: { ok: false, error: "invalid_auth" },
      });
      yield* Effect.gen(function* () {
        const svc = yield* OpenItemsSlackSocketService;
        const result = yield* Effect.exit(
          svc.configure({ appToken: "xapp-1-bad", userToken: "xoxp-bad" }),
        );
        assert.isTrue(Exit.isFailure(result));
        const status = yield* svc.getStatus();
        assert.strictEqual(status.configured, false);
        assert.strictEqual(status.state, "disabled");
      }).pipe(Effect.provide(makeTestLayer(fake.layer)));
    }),
  );

  it.effect(
    "marks auth_failed and stops retrying on fatal token_revoked error during reconnect",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeTransport({
          openResponses: [
            { ok: true, url: "wss://wss-primary.slack.com/link/?ticket=1" },
            { ok: false, error: "token_revoked" },
          ],
        });
        yield* Effect.gen(function* () {
          const svc = yield* OpenItemsSlackSocketService;
          const statusChanged = yield* Queue.unbounded<void>();
          yield* svc.statusChanges.pipe(
            Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
            Effect.forkScoped,
          );

          yield* svc.configure({ appToken: "xapp-1-ok", userToken: "xoxp-ok" });
          const ws1 = yield* Queue.take(fake.socketOpened);
          ws1.emitMessage({ type: "hello" });
          ws1.emitMessage({ type: "disconnect" });

          yield* TestClock.adjust(Duration.millis(1_100));
          yield* Effect.gen(function* () {
            while ((yield* svc.getStatus()).state !== "auth_failed") {
              yield* Queue.take(statusChanged);
            }
          });
          const status = yield* svc.getStatus();
          assert.strictEqual(status.state, "auth_failed");
          assert.include(status.lastError ?? "", "token_revoked");
        }).pipe(Effect.provide(makeTestLayer(fake.layer)));
      }),
  );
});

describe("OpenItemsService + Slack Socket Mode integration", () => {
  const makeIntegratedLayer = (transportLayer: Layer.Layer<SlackSocketTransport>) => {
    const socketLayer = layerOpenItemsSlackSocket.pipe(Layer.provide(transportLayer));
    const openItemsLayer = OpenItems.layer.pipe(Layer.provide(socketLayer));
    return Layer.mergeAll(openItemsLayer, socketLayer).pipe(
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-open-items-int-" })),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(NodeServices.layer),
    );
  };

  const insertTask = (
    sql: SqlClient.SqlClient,
    taskId: ScheduledTaskId,
    createdAt: string,
    openItemsSourcesJson: string | null = null,
  ) => sql`
    INSERT INTO scheduled_tasks (
      task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
      workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
      created_by, creation_source, created_at, updated_at, last_run_status, last_run_at,
      run_count, thread_mode, open_items_enabled, open_items_sources_json,
      open_items_slack_socket_enabled
    ) VALUES (
      ${taskId}, 'Work follow-ups', 'Check follow-ups', 1, '{"type":"interval","everyMs":900000}',
      'project:a', NULL, '{}', '{}', 'approval-required', 'default', 'user', 'settings',
      ${createdAt}, ${createdAt}, 'succeeded', ${createdAt}, 0, 'fresh_session', 1,
      ${openItemsSourcesJson}, 1
    )
  `;

  it.effect(
    "emits slackSocket through OpenItemListResult RPC schema, tracks per-task consumption, respects held reports, handles buffered self-replies, and filters foreign workspace events",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeTransport();
        yield* Effect.gen(function* () {
          const openItems = yield* OpenItems.OpenItemsService;
          const socket = yield* OpenItemsSlackSocketService;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.formatIso(yield* DateTime.now);
          const taskA = ScheduledTaskId.make("task:slack-socket-a");
          const taskB = ScheduledTaskId.make("task:slack-socket-b");

          yield* insertTask(sql, taskA, now);
          yield* insertTask(sql, taskB, now);

          const statusChanged = yield* Queue.unbounded<void>();
          yield* socket.statusChanges.pipe(
            Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
            Effect.forkScoped,
          );

          const configured = yield* openItems.configureSlackSocket({
            appToken: "xapp-1-ok",
            userToken: "xoxp-ok",
          });
          assert.strictEqual(configured.configured, true);

          const ws = yield* Queue.take(fake.socketOpened);
          ws.emitMessage({ type: "hello" });
          yield* Effect.gen(function* () {
            while ((yield* socket.getStatus()).state !== "connected") {
              yield* Queue.take(statusChanged);
            }
          });

          // S1: OpenItemListResult wire schema preserves slackSocket in list() and subscribe().
          const firstSnapshot = yield* openItems.subscribe().pipe(Stream.runHead);
          assert.strictEqual(firstSnapshot._tag, "Some");
          if (firstSnapshot._tag === "Some") {
            const encoded = yield* encodeOpenItemListResult(firstSnapshot.value);
            const decoded = yield* decodeOpenItemListResult(encoded);
            assert.strictEqual(decoded.slackSocket?.configured, true);
            assert.strictEqual(decoded.slackSocket?.state, "connected");
          }

          // S9: Connected with zero buffered events and zero open Slack items -> slack_idle skip.
          const emptyPrep = yield* openItems.prepareRun({
            taskId: taskA,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:empty",
          });
          assert.deepStrictEqual(emptyPrep, { skipped: "slack_idle" });

          // S7: Event authorized for another workspace/user is ignored.
          ws.emitMessage({
            envelope_id: "env-foreign",
            type: "events_api",
            payload: {
              team_id: "T_OTHER",
              authorizations: [{ team_id: "T_OTHER", user_id: "U_OTHER" }],
              event_id: "EvFOREIGN",
              event: {
                type: "message",
                channel: "D999",
                channel_type: "im",
                user: "U_STRANGER",
                text: "Wrong workspace DM",
                ts: "1733600000.000100",
              },
            },
          });

          // Emit a real Slack mention event -> buffered in SQLite.
          ws.emitMessage({
            envelope_id: "env-int-1",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              authorizations: [{ team_id: "T_NV", user_id: "U_SELF" }],
              event_id: "EvINT1",
              event: {
                type: "message",
                channel: "C123",
                channel_type: "channel",
                user: "UOTHER",
                text: "Hey <@U_SELF> can you review this PR?",
                ts: "1733600001.000100",
              },
            },
          });
          yield* Effect.gen(function* () {
            while ((yield* socket.getStatus()).pendingEventsCount < 1) {
              yield* Queue.take(statusChanged);
            }
          });

          // S8: Self reply in that same thread before debounce fires is kept against the buffered mention.
          ws.emitMessage({
            envelope_id: "env-int-2",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              authorizations: [{ team_id: "T_NV", user_id: "U_SELF" }],
              event_id: "EvINT2",
              event: {
                type: "message",
                channel: "C123",
                channel_type: "channel",
                user: "U_SELF",
                text: "Reviewed and approved!",
                ts: "1733600005.000200",
                thread_ts: "1733600001.000100",
              },
            },
          });
          yield* Effect.gen(function* () {
            while ((yield* socket.getStatus()).pendingEventsCount < 2) {
              yield* Queue.take(statusChanged);
            }
          });

          // prepareRun injects both buffered events (mention + self reply) and forbids slack-cli.
          const prep1 = yield* openItems.prepareRun({
            taskId: taskA,
            createdAt: now,
            startedAt: now,
            sources: ["slack", "jira"],
            runId: "run:1",
          });
          assert.isNotNull(prep1);
          assert.isTrue("contextBlock" in prep1);
          if ("contextBlock" in prep1) {
            assert.include(prep1.contextBlock, "Buffered Slack events");
            assert.include(prep1.contextBlock, "can you review this PR?");
            assert.include(prep1.contextBlock, "Reviewed and approved!");
            assert.include(prep1.contextBlock, "Do NOT call slack-cli");
            assert.notInclude(prep1.contextBlock, "Wrong workspace DM");
          }

          // Abort run:1 -> releaseRun releases the event claim so run:held still gets EvINT1.
          yield* openItems.releaseRun({ taskId: taskA, runId: "run:1" });

          // A task with useSlackSocket: false falls back to slack-cli and leaves buffered events unclaimed.
          const prepOptOut = yield* openItems.prepareRun({
            taskId: taskA,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:optout",
            useSlackSocket: false,
          });
          assert.isNotNull(prepOptOut);
          assert.isTrue("contextBlock" in prepOptOut);
          if ("contextBlock" in prepOptOut) {
            assert.notInclude(prepOptOut.contextBlock, "Buffered Slack events");
            assert.notInclude(prepOptOut.contextBlock, "Do NOT call slack-cli");
          }
          yield* openItems.releaseRun({ taskId: taskA, runId: "run:optout" });

          // S3: A held report (rejected link) must NOT consume buffered Slack events.
          const prepHeld = yield* openItems.prepareRun({
            taskId: taskA,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:held",
          });
          assert.isNotNull(prepHeld);
          yield* openItems.report(
            {
              scheduledTaskId: taskA,
              proposals: [
                {
                  title: "Bad link",
                  direction: "needs_me",
                  source: "slack",
                  conversationKey: "C123:1733600001.000100",
                  messageId: "1733600001.000100",
                  url: "https://evil.example.com/not-slack",
                  excerpt: "bad link",
                },
              ],
              sources: [{ source: "slack", status: "ok" }],
            },
            () => Effect.succeed("run:held"),
          );

          // Retry run:2 for taskA still sees EvINT1 + EvINT2 because run:held was held.
          const prep2 = yield* openItems.prepareRun({
            taskId: taskA,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:2",
          });
          assert.isNotNull(prep2);
          assert.isTrue("contextBlock" in prep2);
          if ("contextBlock" in prep2) {
            assert.include(prep2.contextBlock, "can you review this PR?");
          }

          // Final ok report without rejections marks events consumed for taskA only.
          const reportA2 = yield* openItems.report(
            {
              scheduledTaskId: taskA,
              proposals: [
                {
                  title: "Review PR",
                  direction: "needs_me",
                  source: "slack",
                  conversationKey: "C123",
                  messageId: "1733600001.000100",
                  url: "https://nv.slack.com/archives/C123/p1733600001000100",
                  excerpt: "Hey can you review this PR?",
                },
              ],
              sources: [{ source: "slack", status: "ok" }],
            },
            () => Effect.succeed("run:2"),
          );
          assert.strictEqual(reportA2.accepted, 1);
          assert.strictEqual(reportA2.rejected.length, 0);

          // S5: taskB has NOT consumed EvINT1 + EvINT2 yet, so pendingEventsCount is still 2 and taskB sees them!
          assert.strictEqual((yield* openItems.getSlackSocketStatus()).pendingEventsCount, 2);
          const prepB = yield* openItems.prepareRun({
            taskId: taskB,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:b1",
          });
          assert.isNotNull(prepB);
          assert.isTrue("contextBlock" in prepB);
          if ("contextBlock" in prepB) {
            assert.include(prepB.contextBlock, "can you review this PR?");
          }
          yield* openItems.report(
            {
              scheduledTaskId: taskB,
              proposals: [],
              sources: [{ source: "slack", status: "ok" }],
            },
            () => Effect.succeed("run:b1"),
          );
          assert.strictEqual((yield* openItems.getSlackSocketStatus()).pendingEventsCount, 0);

          const disconnected = yield* openItems.disconnectSlackSocket();
          assert.strictEqual(disconnected.configured, false);
          assert.strictEqual(disconnected.state, "disabled");
        }).pipe(Effect.provide(makeIntegratedLayer(fake.layer)));
      }),
  );

  it.effect(
    "skips Slack without advancing cursor when configured Socket Mode is auth_failed while keeping other sources running",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeTransport({
          openResponses: [
            { ok: true, url: "wss://wss-primary.slack.com/link/?ticket=1" },
            { ok: false, error: "token_revoked" },
          ],
        });
        yield* Effect.gen(function* () {
          const openItems = yield* OpenItems.OpenItemsService;
          const socket = yield* OpenItemsSlackSocketService;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.formatIso(yield* DateTime.now);
          const taskId = ScheduledTaskId.make("task:slack-auth-failed");

          yield* insertTask(sql, taskId, now);

          const statusChanged = yield* Queue.unbounded<void>();
          yield* socket.statusChanges.pipe(
            Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
            Effect.forkScoped,
          );

          yield* openItems.configureSlackSocket({ appToken: "xapp-1-ok", userToken: "xoxp-ok" });
          const ws = yield* Queue.take(fake.socketOpened);
          ws.emitMessage({ type: "hello" });
          ws.emitMessage({ type: "disconnect" });
          yield* TestClock.adjust(Duration.millis(1_100));
          yield* Effect.gen(function* () {
            while ((yield* socket.getStatus()).state !== "auth_failed") {
              yield* Queue.take(statusChanged);
            }
          });

          // S6/S9: Slack-only prepareRun returns slack_unavailable (never falls back to slack-cli or fake ok).
          const slackOnly = yield* openItems.prepareRun({
            taskId,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:auth-fail-slack",
          });
          assert.deepStrictEqual(slackOnly, { skipped: "slack_unavailable" });

          // S6: Multi-source run skips Slack and still dispatches Jira.
          const withJira = yield* openItems.prepareRun({
            taskId,
            createdAt: now,
            startedAt: now,
            sources: ["slack", "jira"],
            runId: "run:auth-fail-jira",
          });
          assert.isNotNull(withJira);
          assert.isTrue("contextBlock" in withJira);
          if ("contextBlock" in withJira) {
            assert.include(withJira.contextBlock, "Source jira:");
            assert.notInclude(withJira.contextBlock, "Source slack");
          }
        }).pipe(Effect.provide(makeIntegratedLayer(fake.layer)));
      }),
  );

  it.effect(
    "caps buffered Slack event prompt size and skips requireLiveSlack when disconnected",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeTransport();
        yield* Effect.gen(function* () {
          const openItems = yield* OpenItems.OpenItemsService;
          const socket = yield* OpenItemsSlackSocketService;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.formatIso(yield* DateTime.now);
          const taskId = ScheduledTaskId.make("task:budget-and-live");
          yield* insertTask(sql, taskId, now, '["slack"]');

          // S20: Event-triggered dispatch skips rather than polling if socket is not connected.
          const unconfigured = yield* openItems.prepareRun({
            taskId,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:require-live",
            requireLiveSlack: true,
          });
          assert.deepStrictEqual(unconfigured, { skipped: "slack_unavailable" });

          const statusChanged = yield* Queue.unbounded<void>();
          yield* socket.statusChanges.pipe(
            Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
            Effect.forkScoped,
          );
          const followUpTriage = yield* Queue.unbounded<void>();
          yield* socket.triageRequests.pipe(
            Stream.runForEach(() => Queue.offer(followUpTriage, undefined)),
            Effect.forkScoped,
          );
          yield* socket.configure({
            appToken: "xapp-1-valid",
            userToken: "xoxp-valid",
          });
          const ws = yield* Queue.take(fake.socketOpened);
          ws.emitMessage({ type: "hello" });
          yield* Effect.gen(function* () {
            while ((yield* socket.getStatus()).state !== "connected") {
              yield* Queue.take(statusChanged);
            }
          });

          // S18: Seed 120 events with 500-char messages (~75K chars total > 48K budget).
          const longText = "a".repeat(500);
          for (let i = 0; i < 120; i += 1) {
            const eventId = `EvLong${String(i).padStart(3, "0")}`;
            const ts = `1700001${String(i).padStart(3, "0")}.000100`;
            yield* sql`
              INSERT INTO open_item_slack_events (
                event_id, team_id, owner_user_id, channel_id, channel_type, channel_name,
                user_id, user_name, is_self, text, ts, thread_ts, permalink, received_at
              ) VALUES (
                ${eventId}, 'T_NV', 'U_SELF', 'D001', 'im', NULL,
                'U_OTHER', 'Priya', 0, ${longText}, ${ts}, NULL,
                ${`https://acme.slack.com/archives/D001/p${ts.replace(".", "")}`}, ${now}
              )
            `;
          }

          const prepared = yield* openItems.prepareRun({
            taskId,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:budget-1",
            requireLiveSlack: true,
          });
          assert.isNotNull(prepared);
          assert.isString(prepared.contextBlock);
          if (prepared.contextBlock !== undefined) {
            assert.isBelow(prepared.contextBlock.length, 60_000);
            assert.include(prepared.contextBlock, "messageId=1700001000.000100");
            assert.notInclude(prepared.contextBlock, "messageId=1700001119.000100");
          }

          // Finalizing run:budget-1 consumes only the included events; remaining stay queued and trigger follow-up triage (S24).
          yield* openItems.report(
            {
              scheduledTaskId: taskId,
              proposals: [],
              sources: [{ source: "slack", status: "ok" }],
            },
            () => Effect.succeed("run:budget-1"),
          );
          const remaining = (yield* socket.getStatus()).pendingEventsCount;
          assert.isAbove(remaining, 0);
          assert.isBelow(remaining, 120);
          yield* TestClock.adjust(Duration.seconds(125));
          yield* Queue.take(followUpTriage);
        }).pipe(Effect.provide(makeIntegratedLayer(fake.layer)));
      }),
  );

  it.effect(
    "completes report without FK rollback after mid-run disconnect, preserves Slack since_cursor on live runs, and expires 7-day-old events",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeTransport();
        yield* Effect.gen(function* () {
          const openItems = yield* OpenItems.OpenItemsService;
          const socket = yield* OpenItemsSlackSocketService;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.formatIso(yield* DateTime.now);
          const taskId = ScheduledTaskId.make("task:fk-and-retention");
          yield* insertTask(sql, taskId, now, '["slack","jira"]');

          const statusChanged = yield* Queue.unbounded<void>();
          yield* socket.statusChanges.pipe(
            Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
            Effect.forkScoped,
          );
          yield* socket.configure({
            appToken: "xapp-1-valid",
            userToken: "xoxp-valid",
          });
          const ws = yield* Queue.take(fake.socketOpened);
          ws.emitMessage({ type: "hello" });
          yield* Effect.gen(function* () {
            while ((yield* socket.getStatus()).state !== "connected") {
              yield* Queue.take(statusChanged);
            }
          });

          // S15: Seed an 8-day-old event directly; getStatus() prunes it even before any task report.
          const expiredIso = DateTime.formatIso(
            DateTime.subtract(yield* DateTime.now, { days: 8 }),
          );
          yield* sql`
            INSERT INTO open_item_slack_events (
              event_id, team_id, owner_user_id, channel_id, channel_type, channel_name,
              user_id, user_name, is_self, text, ts, thread_ts, permalink, received_at
            ) VALUES (
              'EvExpired', 'T_NV', 'U_SELF', 'D001', 'im', NULL,
              'U_OTHER', 'Priya', 0, 'Old message', '1700000001.000100', NULL,
              'https://acme.slack.com/archives/D001/p1700000001000100', ${expiredIso}
            )
          `;
          const statusAfterPrune = yield* socket.getStatus();
          assert.strictEqual(statusAfterPrune.pendingEventsCount, 0);
          const remainingExpired = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM open_item_slack_events WHERE event_id = 'EvExpired'
          `;
          assert.strictEqual(remainingExpired[0]?.count, 0);

          // Buffer a fresh DM and prepare a run claiming it.
          ws.emitMessage({
            envelope_id: "env-fk-1",
            type: "events_api",
            payload: {
              event_id: "EvFreshFk",
              team_id: "T_NV",
              authorizations: [{ team_id: "T_NV", user_id: "U_SELF" }],
              event: {
                type: "message",
                channel: "D001",
                channel_type: "im",
                user: "U_OTHER",
                text: "Can you approve PR #42?",
                ts: "1700000900.000100",
              },
            },
          });
          yield* Queue.take(ws.sentQueue);

          const prepared = yield* openItems.prepareRun({
            taskId,
            createdAt: now,
            startedAt: now,
            sources: ["slack", "jira"],
            runId: "run:fk-1",
          });
          assert.isNotNull(prepared);
          assert.isTrue("contextBlock" in prepared);

          const [beforeHealth] = yield* sql<{ readonly since_cursor: string | null }>`
            SELECT since_cursor FROM open_item_source_health
            WHERE task_id = ${taskId} AND source = 'slack'
          `;
          assert.isNotNull(beforeHealth?.since_cursor);

          // S14: Disconnect deletes open_item_slack_events while run:fk-1 still holds the claim.
          yield* socket.disconnect();
          yield* TestClock.adjust(Duration.seconds(10));

          const report = yield* openItems.report(
            {
              scheduledTaskId: taskId,
              proposals: [
                {
                  title: "Review Jira PLAT-99",
                  direction: "needs_me",
                  source: "jira",
                  conversationKey: "PLAT-99",
                  messageId: "c-99",
                  url: "https://jira.example.com/browse/PLAT-99?focusedCommentId=c-99",
                  excerpt: "Please review.",
                },
              ],
              sources: [
                { source: "slack", status: "ok" },
                { source: "jira", status: "ok" },
              ],
            },
            () => Effect.succeed("run:fk-1"),
          );
          assert.strictEqual(report.accepted, 1);

          // S16: Live Slack run did not advance since_cursor past its initial value.
          const [afterHealth] = yield* sql<{ readonly since_cursor: string | null }>`
            SELECT since_cursor FROM open_item_source_health
            WHERE task_id = ${taskId} AND source = 'slack'
          `;
          assert.strictEqual(afterHealth?.since_cursor, beforeHealth?.since_cursor);
        }).pipe(Effect.provide(makeIntegratedLayer(fake.layer)));
      }),
  );

  it.effect(
    "buffers Slack usergroup mentions from usergroups.list and degrades cleanly on missing_scope",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeTransport({
          usergroupsDelayMs: 1_000,
          usergroupsResponse: {
            ok: true,
            usergroups: [
              { id: "S_ONCALL", users: ["U_OTHER", "U_SELF"] },
              { id: "S_OTHER", users: ["U_OTHER"] },
            ],
          },
        });
        yield* Effect.gen(function* () {
          const socket = yield* OpenItemsSlackSocketService;
          const sql = yield* SqlClient.SqlClient;
          const statusChanged = yield* Queue.unbounded<void>();
          yield* socket.statusChanges.pipe(
            Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
            Effect.forkScoped,
          );

          yield* socket.configure({ appToken: "xapp-1-subteam", userToken: "xoxp-subteam" });
          const handle = yield* Queue.take(fake.socketOpened);
          handle.emitMessage({ type: "hello" });
          while ((yield* socket.getStatus()).state !== "connected") {
            yield* Queue.take(statusChanged);
          }

          handle.emitMessage({
            envelope_id: "env-subteam-hit",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              event_id: "EvSubteamHit",
              event: {
                type: "message",
                channel: "C_SUPPORT",
                channel_type: "channel",
                user: "U_CALLER",
                text: "<!subteam^S_ONCALL|@devinfra-oncall> host stuck in restart",
                ts: "1710000100.000100",
              },
            },
          });
          handle.emitMessage({
            envelope_id: "env-subteam-miss",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              event_id: "EvSubteamMiss",
              event: {
                type: "message",
                channel: "C_SUPPORT",
                channel_type: "channel",
                user: "U_CALLER",
                text: "<!subteam^S_OTHER|@other> unrelated ping",
                ts: "1710000101.000100",
              },
            },
          });

          const reply = {
            team_id: "T_NV",
            event_id: "EvReplyDuringLookup",
            event: {
              type: "message",
              channel: "C_SUPPORT",
              channel_type: "channel",
              user: "U_CALLER",
              text: "Here are the details",
              ts: "1710000103.000100",
              thread_ts: "1710000100.000100",
            },
          };
          handle.emitMessage({
            envelope_id: "env-early-reply",
            type: "events_api",
            payload: reply,
          });
          handle.emitMessage({
            envelope_id: "env-direct-during-lookup",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              event_id: "EvDirectDuringLookup",
              event: {
                type: "message",
                channel: "C_SUPPORT",
                channel_type: "channel",
                user: "U_CALLER",
                text: "<@U_SELF> please check this",
                ts: "1710000102.000100",
              },
            },
          });
          yield* TestClock.adjust(Duration.millis(300));
          assert.strictEqual(
            yield* Queue.take(handle.sentQueue),
            '{"envelope_id":"env-direct-during-lookup"}',
          );
          assert.strictEqual(yield* Queue.size(handle.sentQueue), 0);

          yield* TestClock.adjust(Duration.millis(700));
          yield* Queue.take(handle.sentQueue);
          yield* Queue.take(handle.sentQueue);
          handle.emitMessage({
            envelope_id: "env-retry-reply",
            type: "events_api",
            payload: reply,
          });
          assert.strictEqual(
            yield* Queue.take(handle.sentQueue),
            '{"envelope_id":"env-retry-reply"}',
          );
          assert.lengthOf(
            fake.apiCalls.filter(({ method }) => method === "usergroups.list"),
            1,
          );
          const rows = yield* sql<{ readonly event_id: string }>`
            SELECT event_id FROM open_item_slack_events ORDER BY ts ASC
          `;
          assert.deepStrictEqual(
            rows.map((row) => row.event_id),
            ["EvSubteamHit", "EvDirectDuringLookup", "EvReplyDuringLookup"],
          );
        }).pipe(Effect.provide(makeIntegratedLayer(fake.layer)));

        const missingScopeFake = yield* makeFakeTransport({
          usergroupsResponse: { ok: false, error: "missing_scope" },
        });
        yield* Effect.gen(function* () {
          const socket = yield* OpenItemsSlackSocketService;
          const sql = yield* SqlClient.SqlClient;
          const statusChanged = yield* Queue.unbounded<void>();
          yield* socket.statusChanges.pipe(
            Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
            Effect.forkScoped,
          );

          yield* socket.configure({ appToken: "xapp-1-noscope", userToken: "xoxp-noscope" });
          const handle = yield* Queue.take(missingScopeFake.socketOpened);
          handle.emitMessage({ type: "hello" });
          while ((yield* socket.getStatus()).state !== "connected") {
            yield* Queue.take(statusChanged);
          }
          handle.emitMessage({
            envelope_id: "env-direct-still-works",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              event_id: "EvDirectAfterNoScope",
              event: {
                type: "message",
                channel: "C_SUPPORT",
                channel_type: "channel",
                user: "U_CALLER",
                text: "<@U_SELF> can you check this?",
                ts: "1710000102.000100",
              },
            },
          });
          yield* Queue.take(handle.sentQueue);
          const rows = yield* sql<{ readonly event_id: string }>`
            SELECT event_id FROM open_item_slack_events
          `;
          assert.deepStrictEqual(
            rows.map((row) => row.event_id),
            ["EvDirectAfterNoScope"],
          );
        }).pipe(Effect.provide(makeIntegratedLayer(missingScopeFake.layer)));
      }),
  );

  it.effect("leaves group mentions unacknowledged until a transient lookup failure recovers", () =>
    Effect.gen(function* () {
      const usergroupsResponse: Record<string, unknown> = { ok: true, usergroups: [] };
      const fake = yield* makeFakeTransport({ usergroupsResponse, usergroupsDelayMs: 1000 });
      yield* Effect.gen(function* () {
        const socket = yield* OpenItemsSlackSocketService;
        const sql = yield* SqlClient.SqlClient;
        yield* socket.configure({ appToken: "xapp-1-subteam", userToken: "xoxp-subteam" });
        const handle = yield* Queue.take(fake.socketOpened);
        handle.emitMessage({ type: "hello" });
        handle.emitMessage({ envelope_id: "env-startup", type: "test" });
        yield* Queue.take(handle.sentQueue);
        yield* TestClock.adjust(Duration.seconds(2));

        usergroupsResponse.ok = false;
        usergroupsResponse.error = "ratelimited";
        yield* TestClock.adjust(Duration.minutes(15));
        const payload = {
          team_id: "T_NV",
          event_id: "EvSubteamRetry",
          event: {
            type: "message",
            channel: "C_SUPPORT",
            channel_type: "channel",
            user: "U_CALLER",
            text: "<!subteam^S_ONCALL> please check this",
            ts: "1710000100.000100",
          },
        };
        handle.emitMessage({ envelope_id: "env-first", type: "events_api", payload });
        handle.emitMessage({ envelope_id: "env-barrier", type: "test" });
        assert.strictEqual(yield* Queue.take(handle.sentQueue), '{"envelope_id":"env-barrier"}');
        yield* TestClock.adjust(Duration.seconds(2));
        assert.strictEqual(yield* Queue.size(handle.sentQueue), 0);

        const reply = {
          ...payload,
          event_id: "EvReplyAfterFailedLookup",
          event: {
            ...payload.event,
            text: "Here are the details",
            ts: "1710000100.000200",
            thread_ts: payload.event.ts,
          },
        };
        usergroupsResponse.ok = true;
        usergroupsResponse.usergroups = [{ id: "S_ONCALL", users: ["U_SELF"] }];
        handle.emitMessage({
          envelope_id: "env-other-group-reply",
          type: "events_api",
          payload: {
            ...reply,
            event_id: "EvOtherGroupReply",
            event: { ...reply.event, ts: "1710000100.000150", text: "<!subteam^S_OTHER> FYI" },
          },
        });
        handle.emitMessage({ envelope_id: "env-other-group-barrier", type: "test" });
        assert.strictEqual(
          yield* Queue.take(handle.sentQueue),
          '{"envelope_id":"env-other-group-barrier"}',
        );
        yield* TestClock.adjust(Duration.seconds(2));
        handle.emitMessage({ envelope_id: "env-early-reply", type: "events_api", payload: reply });
        handle.emitMessage({ envelope_id: "env-reply-barrier", type: "test" });
        const nextAck = yield* Queue.take(handle.sentQueue);
        assert.strictEqual(
          nextAck === '{"envelope_id":"env-other-group-reply"}'
            ? yield* Queue.take(handle.sentQueue)
            : nextAck,
          '{"envelope_id":"env-reply-barrier"}',
        );
        handle.emitMessage({ envelope_id: "env-retry", type: "events_api", payload });
        yield* TestClock.adjust(Duration.seconds(1));
        assert.strictEqual(yield* Queue.take(handle.sentQueue), '{"envelope_id":"env-retry"}');
        handle.emitMessage({ envelope_id: "env-retry-reply", type: "events_api", payload: reply });
        assert.strictEqual(
          yield* Queue.take(handle.sentQueue),
          '{"envelope_id":"env-retry-reply"}',
        );
        const rows = yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM open_item_slack_events ORDER BY ts ASC
        `;
        assert.deepStrictEqual(
          rows.map((row) => row.event_id),
          ["EvSubteamRetry", "EvReplyAfterFailedLookup"],
        );
      }).pipe(Effect.provide(makeIntegratedLayer(fake.layer)));
    }),
  );

  it.effect(
    "buffers self bot_id and tracked-channel top-level replies and allows targeted slack-cli re-check on interval runs",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeTransport();
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const socket = yield* OpenItemsSlackSocketService;
          const openItems = yield* OpenItems.OpenItemsService;
          const now = DateTime.formatIso(yield* DateTime.now);
          const taskId = ScheduledTaskId.make("task:slack-resolve");
          yield* insertTask(sql, taskId, now, '["slack"]');

          const statusChanged = yield* Queue.unbounded<void>();
          yield* socket.statusChanges.pipe(
            Stream.runForEach(() => Queue.offer(statusChanged, undefined)),
            Effect.forkScoped,
          );

          yield* socket.configure({
            appToken: "xapp-1-resolve",
            userToken: "xoxp-resolve",
          });
          const ws = yield* Queue.take(fake.socketOpened);
          ws.emitMessage({ type: "hello" });
          while ((yield* socket.getStatus()).state !== "connected") {
            yield* Queue.take(statusChanged);
          }

          // Seed an open Slack item in COPEN (top-level channel message).
          const seedPrep = yield* openItems.prepareRun({
            taskId,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:seed-open",
            useSlackSocket: false,
          });
          assert.isNotNull(seedPrep);
          yield* openItems.report(
            {
              scheduledTaskId: taskId,
              proposals: [
                {
                  title: "Answer channel question",
                  direction: "needs_me",
                  source: "slack",
                  conversationKey: "COPEN:1733700001.000100",
                  messageId: "1733700001000100",
                  url: "https://acme.slack.com/archives/COPEN/p1733700001000100",
                  excerpt: "Can you check this?",
                },
              ],
              sources: [{ source: "slack", status: "ok" }],
            },
            () => Effect.succeed("run:seed-open"),
          );

          // Deliver a self reply posted via MCP/app (bot_id set) and a self top-level reply in COPEN.
          ws.emitMessage({
            envelope_id: "env-mcp-self",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              event_id: "EvMcpSelf",
              event: {
                type: "message",
                bot_id: "B_MCP",
                channel: "D_SELF",
                channel_type: "im",
                user: "U_SELF",
                text: "Replied via MCP",
                ts: "1733700002.000100",
              },
            },
          });
          ws.emitMessage({
            envelope_id: "env-channel-self",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              event_id: "EvChannelSelf",
              event: {
                type: "message",
                channel: "COPEN",
                channel_type: "channel",
                user: "U_SELF",
                text: "Fixed it right now",
                ts: "1733700003.000100",
              },
            },
          });
          ws.emitMessage({
            envelope_id: "env-channel-untracked",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              event_id: "EvChannelUntracked",
              event: {
                type: "message",
                channel: "C_OTHER",
                channel_type: "channel",
                user: "U_SELF",
                text: "Random status update",
                ts: "1733700004.000100",
              },
            },
          });
          ws.emitMessage({
            envelope_id: "env-bot-thread",
            type: "events_api",
            payload: {
              team_id: "T_NV",
              event_id: "EvBotThread",
              event: {
                type: "message",
                subtype: "bot_message",
                bot_id: "B_JIRA",
                username: "Jira Bot",
                channel: "COPEN",
                channel_type: "channel",
                text: "Issue closed by Jira",
                ts: "1733700005.000100",
                thread_ts: "1733700001.000100",
              },
            },
          });

          const acks = [
            yield* Queue.take(ws.sentQueue),
            yield* Queue.take(ws.sentQueue),
            yield* Queue.take(ws.sentQueue),
            yield* Queue.take(ws.sentQueue),
          ];
          assert.deepStrictEqual(acks, [
            '{"envelope_id":"env-mcp-self"}',
            '{"envelope_id":"env-channel-self"}',
            '{"envelope_id":"env-channel-untracked"}',
            '{"envelope_id":"env-bot-thread"}',
          ]);

          const buffered = yield* sql<{ readonly event_id: string }>`
            SELECT event_id FROM open_item_slack_events ORDER BY ts ASC
          `;
          assert.deepStrictEqual(
            buffered.map((row) => row.event_id),
            ["EvMcpSelf", "EvChannelSelf", "EvBotThread"],
          );

          // Interval run (requireLiveSlack omitted) with an open Slack item permits targeted history/thread re-check.
          const intervalPrep = yield* openItems.prepareRun({
            taskId,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:interval-recheck",
          });
          assert.isNotNull(intervalPrep);
          assert.isTrue("contextBlock" in intervalPrep);
          const basePrompt = scheduledTaskPrompt({
            id: taskId,
            prompt: "Check Slack follow-ups.",
            openItemsEnabled: true,
          });
          if ("contextBlock" in intervalPrep) {
            const fullIntervalPrompt = `${basePrompt}${intervalPrep.contextBlock}`;
            assert.include(fullIntervalPrompt, "Do NOT call slack-cli to search");
            assert.include(
              fullIntervalPrompt,
              "slack-cli thread replies --channel <conversation> --ts <thread or message>",
            );
            assert.include(
              fullIntervalPrompt,
              "conversation=COPEN message=1733700001.000100 thread=1733700001.000100",
            );
            assert.include(fullIntervalPrompt, "Replied via MCP");
            assert.include(fullIntervalPrompt, "Fixed it right now");
            assert.include(fullIntervalPrompt, "Issue closed by Jira");
          }
          yield* openItems.releaseRun({ taskId, runId: "run:interval-recheck" });

          // Live debounce run (requireLiveSlack: true) keeps strict no-CLI fast path.
          const livePrep = yield* openItems.prepareRun({
            taskId,
            createdAt: now,
            startedAt: now,
            sources: ["slack"],
            runId: "run:live-fast",
            requireLiveSlack: true,
          });
          assert.isNotNull(livePrep);
          assert.isTrue("contextBlock" in livePrep);
          if ("contextBlock" in livePrep) {
            const fullLivePrompt = `${basePrompt}${livePrep.contextBlock}`;
            assert.include(fullLivePrompt, "Do NOT call slack-cli. Use ONLY");
            assert.notInclude(fullLivePrompt, "slack-cli conversation history");
            assert.notInclude(fullLivePrompt, "slack-cli thread replies");
          }
          yield* openItems.releaseRun({ taskId, runId: "run:live-fast" });
        }).pipe(Effect.provide(makeIntegratedLayer(fake.layer)));
      }),
  );
});
