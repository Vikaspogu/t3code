import {
  OpenItemError,
  type OpenItemsSlackConfigureInput,
  type OpenItemsSlackSocketState,
  type OpenItemsSlackSocketStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const SLACK_SOCKET_SECRET_NAME = "open-items-slack-socket";
const SLACK_API_BASE_URL = "https://slack.com/api";
const SLACK_TEXT_MAX_LENGTH = 2000;
const NAME_CACHE_TTL_MS = 60 * 60 * 1000;
const SUBTEAM_CACHE_TTL_MS = 15 * 60 * 1000;
const SUBTEAM_RETRY_WINDOW_MS = 6 * 60 * 1000;
const MAX_PENDING_SUBTEAM_EVENTS = 64;
const SUBTEAM_MENTION_PATTERN = /<!subteam\^([^|>]+)(?:\|[^>]*)?>/g;
const NAME_CACHE_MAX_ENTRIES = 500;
const RECONNECT_INITIAL_DELAY_MS = 2_000;
const RECONNECT_MAX_DELAY_MS = 5 * 60 * 1000;
const DISCONNECT_REFRESH_DELAY_MS = 1_000;
const DEFAULT_TRIAGE_QUIET_WINDOW_MS = 2 * 60 * 1000;
const DEFAULT_TRIAGE_MAX_WAIT_MS = 5 * 60 * 1000;

const FATAL_SLACK_AUTH_ERRORS = new Set([
  "invalid_auth",
  "token_revoked",
  "account_inactive",
  "not_authed",
  "missing_scope",
  "token_expired",
  "app_not_installed",
]);

const ALLOWED_MESSAGE_SUBTYPES = new Set(["file_share", "thread_broadcast", "bot_message"]);

const StoredSlackSocketCredentials = Schema.Struct({
  appToken: Schema.String,
  userToken: Schema.String,
});
type StoredSlackSocketCredentials = typeof StoredSlackSocketCredentials.Type;
const decodeStoredCredentials = Schema.decodeUnknownSync(
  Schema.fromJsonString(StoredSlackSocketCredentials),
);
const encodeStoredCredentials = Schema.encodeSync(
  Schema.fromJsonString(StoredSlackSocketCredentials),
);
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export class SlackTransportError extends Schema.TaggedError<SlackTransportError>()(
  "SlackTransportError",
  {
    message: Schema.String,
    slackError: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface SlackWebSocketConnection {
  readonly send: (data: string) => void;
  readonly close: () => void;
}

export interface SlackWebSocketHandlers {
  readonly onMessage: (data: string) => void;
  readonly onClose: (code: number, reason: string) => void;
  readonly onError: (message: string) => void;
}

export class SlackSocketTransport extends Context.Service<
  SlackSocketTransport,
  {
    readonly apiCall: (
      method: string,
      token: string,
      params?: Readonly<Record<string, string>>,
    ) => Effect.Effect<Readonly<Record<string, unknown>>, SlackTransportError>;
    readonly connectSocket: (
      url: string,
      handlers: SlackWebSocketHandlers,
    ) => Effect.Effect<SlackWebSocketConnection, SlackTransportError>;
  }
>()("t3/openItems/OpenItemsSlackSocketService/SlackSocketTransport") {}

export const layerSlackSocketTransportLive = Layer.effect(
  SlackSocketTransport,
  Effect.gen(function* () {
    const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

    const apiCall = Effect.fn("SlackSocketTransport.apiCall")(function* (
      method: string,
      token: string,
      params?: Readonly<Record<string, string>>,
    ) {
      const isUsergroupsList = method === "usergroups.list";
      const makeRequest = isUsergroupsList ? HttpClientRequest.get : HttpClientRequest.post;
      let request = makeRequest(`${SLACK_API_BASE_URL}/${method}`).pipe(
        HttpClientRequest.bearerToken(token),
      );
      if (params) {
        request = isUsergroupsList
          ? HttpClientRequest.setUrlParams(request, params)
          : HttpClientRequest.bodyUrlParams(request, params);
      }
      const response = yield* httpClient.execute(request).pipe(
        Effect.timeout(Duration.seconds(15)),
        Effect.mapError(
          (cause) =>
            new SlackTransportError({
              message: `Slack API ${method} request failed.`,
              cause,
            }),
        ),
      );
      const json = yield* response.json.pipe(
        Effect.mapError(
          (cause) =>
            new SlackTransportError({
              message: `Slack API ${method} returned invalid JSON.`,
              cause,
            }),
        ),
      );
      if (typeof json !== "object" || json === null || Array.isArray(json)) {
        return yield* new SlackTransportError({
          message: `Slack API ${method} returned an unexpected response.`,
        });
      }
      return json as Record<string, unknown>;
    });

    const connectSocket = Effect.fn("SlackSocketTransport.connectSocket")(function* (
      url: string,
      handlers: SlackWebSocketHandlers,
    ) {
      return yield* Effect.try({
        try: () => {
          const ws = new WebSocket(url);
          ws.addEventListener("message", (event) => {
            if (typeof event.data === "string") {
              handlers.onMessage(event.data);
            }
          });
          ws.addEventListener("close", (event) => {
            handlers.onClose(event.code, event.reason);
          });
          ws.addEventListener("error", () => {
            handlers.onError("Slack Socket Mode WebSocket error.");
          });
          return {
            send: (data: string) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(data);
              }
            },
            close: () => {
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(1000, "closing");
              }
            },
          };
        },
        catch: (cause) =>
          new SlackTransportError({
            message: "Could not open Slack Socket Mode WebSocket.",
            cause,
          }),
      });
    });

    return SlackSocketTransport.of({ apiCall, connectSocket });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

export interface SlackMessageEvent {
  readonly type?: unknown;
  readonly subtype?: unknown;
  readonly bot_id?: unknown;
  readonly channel?: unknown;
  readonly channel_type?: unknown;
  readonly user?: unknown;
  readonly username?: unknown;
  readonly text?: unknown;
  readonly ts?: unknown;
  readonly thread_ts?: unknown;
}

export interface TrackedSlackOpenItem {
  readonly conversationKey: string;
  readonly messageId: string;
  readonly url: string;
  readonly fromOpenItem?: boolean;
}

export interface FilteredSlackEvent {
  readonly eventId: string;
  readonly channelId: string;
  readonly channelType: "im" | "mpim" | "group" | "channel";
  readonly userId: string;
  readonly isSelf: boolean;
  readonly text: string;
  readonly ts: string;
  readonly threadTs: string | null;
}

const SLACK_TS_SEGMENT = /^\d+\.\d+$/;

export const canonicalSlackChannel = (value: string): string => {
  const parts = value.split(":");
  const trimmed =
    parts.length > 1 && SLACK_TS_SEGMENT.test(parts[parts.length - 1]!)
      ? parts.slice(0, -1)
      : parts;
  return trimmed[trimmed.length - 1] ?? value;
};

const isBotMessage = (event: SlackMessageEvent) =>
  (typeof event.bot_id === "string" && event.bot_id.length > 0) || event.subtype === "bot_message";

const slackMessageSenderId = (event: SlackMessageEvent): string | null =>
  asNonEmptyString(event.user) ?? asNonEmptyString(event.bot_id);

const inferChannelType = (channelId: string): "im" | "mpim" | "group" | "channel" => {
  if (channelId.startsWith("D")) return "im";
  if (channelId.startsWith("G")) return "group";
  return "channel";
};

const normalizeChannelType = (
  raw: unknown,
  channelId: string,
): "im" | "mpim" | "group" | "channel" => {
  if (raw === "im" || raw === "mpim" || raw === "group" || raw === "channel") {
    return raw;
  }
  return inferChannelType(channelId);
};

const extractThreadTsFromUrl = (rawUrl: string): string | null => {
  try {
    const parsed = new URL(rawUrl);
    const threadTs = parsed.searchParams.get("thread_ts");
    return threadTs && threadTs.length > 0 ? threadTs : null;
  } catch {
    return null;
  }
};

// A reported child reply may carry its parent thread only in a composite `channel:thread_ts` key.
export const slackItemThreadTs = (item: {
  readonly url: string;
  readonly conversationKey: string;
}): string | null => {
  const urlTs = extractThreadTsFromUrl(item.url);
  if (urlTs !== null && SLACK_TS_SEGMENT.test(urlTs)) return urlTs;
  const keyTs = item.conversationKey.split(":").at(-1);
  return item.conversationKey.includes(":") && keyTs !== undefined && SLACK_TS_SEGMENT.test(keyTs)
    ? keyTs
    : null;
};

const canonicalSlackTs = (value: string) => value.replace(".", "");

export function buildSlackPermalink(input: {
  readonly workspaceUrl: string;
  readonly channelId: string;
  readonly ts: string;
  readonly threadTs: string | null;
}): string {
  const base = input.workspaceUrl.replace(/\/+$/, "");
  const pTs = `p${canonicalSlackTs(input.ts)}`;
  if (input.threadTs !== null && input.threadTs !== input.ts) {
    return `${base}/archives/${encodeURIComponent(input.channelId)}/${pTs}?thread_ts=${encodeURIComponent(input.threadTs)}&cid=${encodeURIComponent(input.channelId)}`;
  }
  return `${base}/archives/${encodeURIComponent(input.channelId)}/${pTs}`;
}
function matchesSubteamMention(text: string, selfSubteamIds: ReadonlySet<string>): boolean {
  if (selfSubteamIds.size === 0 || !text.includes("<!subteam^")) return false;
  for (const match of text.matchAll(SUBTEAM_MENTION_PATTERN)) {
    const subteamId = match[1];
    if (subteamId !== undefined && selfSubteamIds.has(subteamId)) {
      return true;
    }
  }
  return false;
}

export function filterSlackMessageEvent(input: {
  readonly eventId?: string;
  readonly event: SlackMessageEvent;
  readonly selfUserId: string;
  readonly trackedItems: ReadonlyArray<TrackedSlackOpenItem>;
  readonly selfSubteamIds?: ReadonlySet<string>;
}): FilteredSlackEvent | null {
  const { event, selfUserId, trackedItems, selfSubteamIds } = input;
  if (event.type !== "message") return null;
  const hasBotId = isBotMessage(event);
  if (event.subtype !== undefined && event.subtype !== null) {
    if (typeof event.subtype !== "string" || !ALLOWED_MESSAGE_SUBTYPES.has(event.subtype)) {
      return null;
    }
  }
  if (typeof event.channel !== "string" || event.channel.length === 0) return null;
  const senderId = slackMessageSenderId(event);
  if (senderId === null) return null;
  if (typeof event.ts !== "string" || event.ts.length === 0) return null;

  const rawText = typeof event.text === "string" ? event.text.trim() : "";
  const text =
    rawText.length > 0
      ? rawText.slice(0, SLACK_TEXT_MAX_LENGTH)
      : event.subtype === "file_share"
        ? "[shared a file]"
        : "";
  if (text.length === 0) return null;

  const channelId = event.channel;
  const channelType = normalizeChannelType(event.channel_type, channelId);
  const isSelf = asNonEmptyString(event.user) === selfUserId;
  const threadTs =
    typeof event.thread_ts === "string" && event.thread_ts.length > 0 ? event.thread_ts : null;

  const isDirect = channelType === "im" || channelType === "mpim";
  const mentionsMe =
    text.includes(`<@${selfUserId}>`) ||
    (selfSubteamIds !== undefined && matchesSubteamMention(text, selfSubteamIds));
  const isTopLevelMessage =
    threadTs === null || canonicalSlackTs(threadTs) === canonicalSlackTs(event.ts);
  const isSelfThreadReply = isSelf && !isTopLevelMessage;

  let matchesTrackedThread = false;
  let matchesOpenItemThread = false;
  let matchesTrackedChannel = false;
  if (!isDirect) {
    const incomingThreadCanonical = !isTopLevelMessage ? canonicalSlackTs(threadTs) : null;
    for (const item of trackedItems) {
      if (canonicalSlackChannel(item.conversationKey) !== channelId) continue;
      const isOpenItem = item.fromOpenItem !== false;
      if (isOpenItem) {
        matchesTrackedChannel = true;
      }
      if (incomingThreadCanonical === null) {
        if (matchesTrackedChannel) break;
        continue;
      }
      const itemThreadTs = slackItemThreadTs(item);
      if (
        canonicalSlackTs(item.messageId) === incomingThreadCanonical ||
        (itemThreadTs !== null && canonicalSlackTs(itemThreadTs) === incomingThreadCanonical)
      ) {
        matchesTrackedThread = true;
        if (isOpenItem) {
          matchesOpenItemThread = true;
          break;
        }
      }
    }
  }

  // Allow user-token app/MCP replies by self or inside a persisted open-item thread,
  // while still dropping automated bot DMs, workspace bot chatter, and bot replies in
  // buffered-only threads that never became an open item.
  if (hasBotId && !isSelf && !matchesOpenItemThread) {
    return null;
  }

  const isSelfChannelReply = isSelf && isTopLevelMessage && matchesTrackedChannel;

  if (
    !isDirect &&
    !isSelfThreadReply &&
    !isSelfChannelReply &&
    !(!isSelf && mentionsMe) &&
    !matchesTrackedThread
  ) {
    return null;
  }

  return {
    eventId: input.eventId && input.eventId.length > 0 ? input.eventId : `${channelId}:${event.ts}`,
    channelId,
    channelType,
    userId: senderId,
    isSelf,
    text,
    ts: event.ts,
    threadTs,
  };
}

interface InternalSocketState {
  readonly configured: boolean;
  readonly state: OpenItemsSlackSocketState;
  readonly teamId: string | null;
  readonly workspaceUrl: string | null;
  readonly selfUserId: string | null;
  readonly selfUserName: string | null;
  readonly lastConnectedAt: string | null;
  readonly lastEventAt: string | null;
  readonly lastError: string | null;
}

const DISABLED_STATE: InternalSocketState = {
  configured: false,
  state: "disabled",
  teamId: null,
  workspaceUrl: null,
  selfUserId: null,
  selfUserName: null,
  lastConnectedAt: null,
  lastEventAt: null,
  lastError: null,
};

const isSlackAuthError = (errorCode: string | undefined) =>
  errorCode !== undefined && FATAL_SLACK_AUTH_ERRORS.has(errorCode);

const readSlackErrorCode = (response: Readonly<Record<string, unknown>>): string | undefined =>
  typeof response.error === "string" && response.error.length > 0 ? response.error : undefined;

const asNonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

export class OpenItemsSlackSocketService extends Context.Service<
  OpenItemsSlackSocketService,
  {
    readonly getStatus: () => Effect.Effect<OpenItemsSlackSocketStatus>;
    readonly getActiveIdentity: () => Effect.Effect<{
      readonly teamId: string;
      readonly selfUserId: string;
    } | null>;
    readonly configure: (
      input: OpenItemsSlackConfigureInput,
    ) => Effect.Effect<OpenItemsSlackSocketStatus, OpenItemError>;
    readonly disconnect: () => Effect.Effect<OpenItemsSlackSocketStatus, OpenItemError>;
    readonly reconnect: () => Effect.Effect<void>;
    readonly requestTriage: () => Effect.Effect<void>;
    readonly statusChanges: Stream.Stream<void>;
    readonly triageRequests: Stream.Stream<void>;
  }
>()("t3/openItems/OpenItemsSlackSocketService") {}

interface NameCacheEntry {
  readonly value: string;
  readonly expiresAt: number;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const transport = yield* SlackSocketTransport;
  const serviceScope = yield* Scope.Scope;
  const quietWindowMs = DEFAULT_TRIAGE_QUIET_WINDOW_MS;
  const maxWaitMs = DEFAULT_TRIAGE_MAX_WAIT_MS;
  const reconnectInitialDelayMs = RECONNECT_INITIAL_DELAY_MS;
  const reconnectMaxDelayMs = RECONNECT_MAX_DELAY_MS;
  const disconnectRefreshDelayMs = DISCONNECT_REFRESH_DELAY_MS;
  const stateRef = yield* Ref.make<InternalSocketState>(DISABLED_STATE);
  const socketFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
  const triageFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
  const firstBufferedAtRef = yield* Ref.make<number | null>(null);
  const lifecycleLock = yield* Semaphore.make(1);

  const statusPubSub = yield* PubSub.sliding<void>(16);
  const triagePubSub = yield* PubSub.sliding<void>(16);

  const userNameCache = new Map<string, NameCacheEntry>();
  const channelNameCache = new Map<string, NameCacheEntry>();
  let selfSubteamIdsCache: ReadonlySet<string> | null = null;
  let selfSubteamGeneration = 0;
  const pendingSubteamThreads = new Map<
    string,
    { readonly messageTs: string; readonly expiresAt: number }
  >();
  let selfSubteamRefreshInFlight: {
    readonly generation: number;
    readonly deferred: Deferred.Deferred<ReadonlySet<string> | null>;
  } | null = null;

  const resetSelfSubteamCache = () => {
    selfSubteamGeneration += 1;
    pendingSubteamThreads.clear();
    selfSubteamIdsCache = null;
    if (selfSubteamRefreshInFlight !== null) {
      Deferred.doneUnsafe(selfSubteamRefreshInFlight.deferred, Exit.succeed(null));
      selfSubteamRefreshInFlight = null;
    }
  };

  const setCached = (
    cache: Map<string, NameCacheEntry>,
    key: string,
    value: string,
    now: number,
  ) => {
    if (cache.size >= NAME_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { value, expiresAt: now + NAME_CACHE_TTL_MS });
  };

  const getCached = (
    cache: Map<string, NameCacheEntry>,
    key: string,
    now: number,
  ): string | null => {
    const entry = cache.get(key);
    return entry !== undefined && entry.expiresAt > now ? entry.value : null;
  };

  const notifyStatus = Effect.asVoid(PubSub.publish(statusPubSub, undefined));

  const updateState = (updater: (current: InternalSocketState) => InternalSocketState) =>
    Ref.update(stateRef, updater).pipe(Effect.andThen(notifyStatus));

  const slackRetentionCutoffIso = DateTime.now.pipe(
    Effect.map((now) => DateTime.formatIso(DateTime.subtract(now, { days: 7 }))),
  );

  const pruneExpiredEvents = slackRetentionCutoffIso.pipe(
    Effect.flatMap(
      (cutoff) => sql`DELETE FROM open_item_slack_events WHERE received_at < ${cutoff}`,
    ),
    Effect.asVoid,
    Effect.ignoreCause,
  );

  const countPendingEvents = (teamId: string | null, selfUserId: string | null) => {
    if (teamId === null || selfUserId === null) {
      return Effect.succeed(0);
    }
    return Effect.gen(function* () {
      yield* pruneExpiredEvents;
      const cutoff = yield* slackRetentionCutoffIso;
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM open_item_slack_events e
        WHERE e.team_id = ${teamId}
          AND e.owner_user_id = ${selfUserId}
          AND e.received_at >= ${cutoff}
        AND (
          EXISTS (
            SELECT 1 FROM scheduled_tasks t
            WHERE t.enabled = 1
              AND t.open_items_enabled = 1
              AND t.open_items_slack_socket_enabled = 1
              AND json_extract(t.schedule_json, '$.type') IN ('interval', 'fixed_time')
              AND (t.open_items_sources_json IS NULL OR t.open_items_sources_json LIKE '%"slack"%')
              AND NOT EXISTS (
                SELECT 1 FROM open_item_slack_event_consumptions c
                WHERE c.task_id = t.task_id
                  AND c.task_created_at = t.created_at
                  AND c.event_id = e.event_id
              )
          )
          OR (
            NOT EXISTS (
              SELECT 1 FROM scheduled_tasks t
              WHERE t.enabled = 1
                AND t.open_items_enabled = 1
                AND t.open_items_slack_socket_enabled = 1
                AND json_extract(t.schedule_json, '$.type') IN ('interval', 'fixed_time')
                AND (t.open_items_sources_json IS NULL OR t.open_items_sources_json LIKE '%"slack"%')
            )
            AND NOT EXISTS (
              SELECT 1 FROM open_item_slack_event_consumptions c
              WHERE c.event_id = e.event_id
            )
          )
        )
      `;
      return rows[0]?.count ?? 0;
    }).pipe(Effect.orElseSucceed(() => 0));
  };

  const getStatus = Effect.fn("OpenItemsSlackSocketService.getStatus")(function* () {
    const current = yield* Ref.get(stateRef);
    const pendingEventsCount = yield* countPendingEvents(current.teamId, current.selfUserId);
    return {
      configured: current.configured,
      state: current.state,
      workspaceUrl: current.workspaceUrl,
      selfUserId: current.selfUserId,
      selfUserName: current.selfUserName,
      lastConnectedAt: current.lastConnectedAt,
      lastEventAt: current.lastEventAt,
      pendingEventsCount,
      lastError: current.lastError,
    } satisfies OpenItemsSlackSocketStatus;
  });

  const getActiveIdentity = () =>
    Ref.get(stateRef).pipe(
      Effect.map((current) =>
        current.state === "connected" && current.teamId !== null && current.selfUserId !== null
          ? { teamId: current.teamId, selfUserId: current.selfUserId }
          : null,
      ),
    );

  const cancelTriageTimer = Effect.gen(function* () {
    const prior = yield* Ref.getAndSet(triageFiberRef, null);
    if (prior !== null) {
      yield* Fiber.interrupt(prior);
    }
    yield* Ref.set(firstBufferedAtRef, null);
  });

  const scheduleDebouncedTriage = Effect.fn("OpenItemsSlackSocketService.scheduleDebouncedTriage")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      const firstAt = yield* Ref.modify(firstBufferedAtRef, (current) => {
        const next = current ?? now;
        return [next, next] as const;
      });
      const elapsed = Math.max(0, now - firstAt);
      const remaining = Math.max(0, maxWaitMs - elapsed);
      const delayMs = Math.min(quietWindowMs, remaining);

      const prior = yield* Ref.getAndSet(triageFiberRef, null);
      if (prior !== null) {
        yield* Fiber.interrupt(prior);
      }
      const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
        Effect.andThen(Ref.set(firstBufferedAtRef, null)),
        Effect.andThen(Ref.set(triageFiberRef, null)),
        Effect.andThen(PubSub.publish(triagePubSub, undefined)),
        Effect.asVoid,
        Effect.forkIn(serviceScope),
      );
      yield* Ref.set(triageFiberRef, fiber);
    },
  );

  const resolveUserName = Effect.fn("OpenItemsSlackSocketService.resolveUserName")(function* (
    userId: string,
    userToken: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const cached = userNameCache.get(userId);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.value;
    }
    const response = yield* transport
      .apiCall("users.info", userToken, { user: userId })
      .pipe(Effect.orElseSucceed(() => null));
    if (response === null || response.ok !== true) return null;
    const user = response.user as Record<string, unknown> | undefined;
    const profile = user?.profile as Record<string, unknown> | undefined;
    const name =
      asNonEmptyString(profile?.display_name) ??
      asNonEmptyString(profile?.real_name) ??
      asNonEmptyString(user?.real_name) ??
      asNonEmptyString(user?.name);
    if (name !== null) setCached(userNameCache, userId, name, now);
    return name;
  });

  const runSubteamFetch = Effect.fn("OpenItemsSlackSocketService.runSubteamFetch")(function* (
    selfUserId: string,
    userToken: string,
    generation: number,
  ) {
    const response = yield* transport
      .apiCall("usergroups.list", userToken, {
        include_users: "true",
        include_disabled: "false",
      })
      .pipe(
        Effect.timeout(Duration.seconds(15)),
        Effect.orElseSucceed(() => null),
      );
    if (generation !== selfSubteamGeneration) {
      return null;
    }
    if (response === null || response.ok !== true) {
      const slackError = response !== null ? readSlackErrorCode(response) : undefined;
      if (slackError !== undefined) {
        yield* Effect.logDebug("Could not refresh Slack usergroups for Open items", {
          slackError,
        });
      }
      selfSubteamIdsCache = slackError === "missing_scope" ? new Set() : null;
      return selfSubteamIdsCache;
    }
    const ids = new Set<string>();
    const groups = Array.isArray(response.usergroups) ? response.usergroups : [];
    for (const entry of groups) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      const id = asNonEmptyString(record.id);
      const users = Array.isArray(record.users) ? record.users : [];
      if (id !== null && users.includes(selfUserId)) {
        ids.add(id);
      }
    }
    selfSubteamIdsCache = ids;
    return ids;
  });

  const startOrJoinSubteamRefresh = Effect.fn(
    "OpenItemsSlackSocketService.startOrJoinSubteamRefresh",
  )(function* (selfUserId: string, userToken: string, sessionScope: Scope.Scope) {
    const generation = selfSubteamGeneration;
    if (
      selfSubteamRefreshInFlight !== null &&
      selfSubteamRefreshInFlight.generation === generation
    ) {
      return selfSubteamRefreshInFlight;
    }
    const deferred = yield* Deferred.make<ReadonlySet<string> | null>();
    const entry = { generation, deferred };
    selfSubteamRefreshInFlight = entry;
    yield* runSubteamFetch(selfUserId, userToken, generation).pipe(
      Effect.tap((ids) =>
        Effect.sync(() => {
          Deferred.doneUnsafe(deferred, Exit.succeed(ids));
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (selfSubteamRefreshInFlight === entry) {
            selfSubteamRefreshInFlight = null;
          }
          Deferred.doneUnsafe(deferred, Exit.succeed(null));
        }),
      ),
      Effect.ignoreCause,
      Effect.forkIn(sessionScope),
    );
    return entry;
  });

  const refreshSelfSubteamIds = Effect.fn("OpenItemsSlackSocketService.refreshSelfSubteamIds")(
    function* (selfUserId: string, userToken: string, sessionScope: Scope.Scope) {
      const entry = yield* startOrJoinSubteamRefresh(selfUserId, userToken, sessionScope);
      return yield* Deferred.await(entry.deferred);
    },
  );

  const resolveChannelName = Effect.fn("OpenItemsSlackSocketService.resolveChannelName")(function* (
    channelId: string,
    channelType: "im" | "mpim" | "group" | "channel",
    userToken: string,
  ) {
    if (channelType === "im") return null;
    const now = yield* Clock.currentTimeMillis;
    const cached = channelNameCache.get(channelId);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.value;
    }
    const response = yield* transport
      .apiCall("conversations.info", userToken, { channel: channelId })
      .pipe(Effect.orElseSucceed(() => null));
    if (response === null || response.ok !== true) return null;
    const channel = response.channel as Record<string, unknown> | undefined;
    const name = asNonEmptyString(channel?.name);
    if (name !== null) setCached(channelNameCache, channelId, name, now);
    return name;
  });

  const isAuthorizedForWorkspace = (
    payload: Readonly<Record<string, unknown>>,
    teamId: string,
    selfUserId: string,
  ): boolean => {
    const payloadTeamId = asNonEmptyString(payload.team_id);
    if (payloadTeamId !== null && payloadTeamId !== teamId) {
      return false;
    }
    const authorizations = payload.authorizations;
    if (Array.isArray(authorizations)) {
      return authorizations.some((entry) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
        const record = entry as Record<string, unknown>;
        return (
          asNonEmptyString(record.team_id) === teamId &&
          asNonEmptyString(record.user_id) === selfUserId
        );
      });
    }
    const authedUsers = payload.authed_users;
    if (Array.isArray(authedUsers)) {
      return authedUsers.includes(selfUserId);
    }
    return payloadTeamId === teamId;
  };

  const loadTrackedSlackOpenItems = (
    teamId: string,
    selfUserId: string,
    channelId: string,
    cutoffIso: string,
  ) =>
    Effect.all([
      sql<{
        readonly conversation_key: string | null;
        readonly message_id: string | null;
        readonly url: string | null;
      }>`
        SELECT
          json_extract(source_json, '$.conversationKey') AS conversation_key,
          json_extract(source_json, '$.messageId') AS message_id,
          json_extract(source_json, '$.url') AS url
        FROM open_items
        WHERE status = 'open'
          AND json_extract(source_json, '$.kind') = 'slack'
      `,
      sql<{
        readonly channel_id: string;
        readonly ts: string;
        readonly thread_ts: string | null;
        readonly permalink: string;
      }>`
        SELECT channel_id, ts, thread_ts, permalink
        FROM open_item_slack_events
        WHERE team_id = ${teamId}
          AND owner_user_id = ${selfUserId}
          AND channel_id = ${channelId}
          AND is_self = 0
          AND received_at >= ${cutoffIso}
      `,
    ]).pipe(
      Effect.map(([openItemRows, bufferedRows]): ReadonlyArray<TrackedSlackOpenItem> => [
        ...openItemRows
          .filter(
            (row): row is { conversation_key: string; message_id: string; url: string } =>
              typeof row.conversation_key === "string" &&
              typeof row.message_id === "string" &&
              typeof row.url === "string",
          )
          .map((row) => ({
            conversationKey: row.conversation_key,
            messageId: row.message_id,
            url: row.url,
          })),
        ...bufferedRows.map((row) => ({
          conversationKey: row.channel_id,
          messageId: row.thread_ts ?? row.ts,
          url: row.permalink,
          fromOpenItem: false,
        })),
      ]),
    );

  // Untraced per-envelope handler; Slack delivers high-volume workspace messages.
  // Returns true when it is safe to acknowledge the envelope (filtered out or persisted).
  const handleEventsApiPayload = Effect.fnUntraced(function* (input: {
    readonly payload: Record<string, unknown>;
    readonly teamId: string;
    readonly selfUserId: string;
    readonly workspaceUrl: string;
    readonly userToken: string;
    readonly sessionScope: Scope.Scope;
    readonly resolvedSubteamIds?: ReadonlySet<string>;
  }) {
    if (!isAuthorizedForWorkspace(input.payload, input.teamId, input.selfUserId)) {
      return true;
    }
    const rawEvent = input.payload.event;
    if (typeof rawEvent !== "object" || rawEvent === null || Array.isArray(rawEvent)) {
      return true;
    }
    const eventChannelId = asNonEmptyString((rawEvent as Record<string, unknown>).channel);
    if (eventChannelId === null) {
      return true;
    }
    const slackEvent = rawEvent as SlackMessageEvent;
    if (slackEvent.type !== "message") return true;
    const hasThreadTs = typeof slackEvent.thread_ts === "string" && slackEvent.thread_ts.length > 0;
    if (isBotMessage(slackEvent) && slackEvent.user !== input.selfUserId && !hasThreadTs) {
      return true;
    }
    if (slackEvent.subtype !== undefined && slackEvent.subtype !== null) {
      if (
        typeof slackEvent.subtype !== "string" ||
        !ALLOWED_MESSAGE_SUBTYPES.has(slackEvent.subtype)
      ) {
        return true;
      }
    }
    if (slackMessageSenderId(slackEvent) === null) return true;
    if (typeof slackEvent.ts !== "string" || slackEvent.ts.length === 0) return true;

    const eventId = asNonEmptyString(input.payload.event_id) ?? undefined;
    const selfSubteamIds = input.resolvedSubteamIds ?? selfSubteamIdsCache ?? undefined;
    // Fast-path DMs, direct mentions, and non-threaded channel noise without touching SQLite.
    const fastFiltered = filterSlackMessageEvent({
      ...(eventId !== undefined ? { eventId } : {}),
      event: slackEvent,
      selfUserId: input.selfUserId,
      trackedItems: [],
      ...(selfSubteamIds !== undefined ? { selfSubteamIds } : {}),
    });
    let filtered = fastFiltered;
    if (filtered === null && (hasThreadTs || slackEvent.user === input.selfUserId)) {
      const cutoffIso = yield* slackRetentionCutoffIso;
      const trackedItems = yield* loadTrackedSlackOpenItems(
        input.teamId,
        input.selfUserId,
        eventChannelId,
        cutoffIso,
      );
      filtered = filterSlackMessageEvent({
        ...(eventId !== undefined ? { eventId } : {}),
        event: slackEvent,
        selfUserId: input.selfUserId,
        trackedItems,
        ...(selfSubteamIds !== undefined ? { selfSubteamIds } : {}),
      });
    }
    const messageTs = canonicalSlackTs(slackEvent.ts);
    const threadTs = asNonEmptyString(slackEvent.thread_ts);
    const threadKey = `${eventChannelId}:${threadTs === null ? messageTs : canonicalSlackTs(threadTs)}`;
    const pending = pendingSubteamThreads.get(threadKey);
    if (filtered === null) {
      if (
        selfSubteamIds === undefined &&
        typeof slackEvent.text === "string" &&
        slackEvent.text.includes("<!subteam^")
      ) {
        return { threadKey, messageTs };
      }
      if (pending?.messageTs === messageTs) {
        pendingSubteamThreads.delete(threadKey);
      } else if (pending !== undefined && threadTs !== null) {
        // Let Slack retry replies even if the parent's first membership lookup already failed.
        if (pending.expiresAt > (yield* Clock.currentTimeMillis)) return false;
        if (pendingSubteamThreads.get(threadKey) === pending)
          pendingSubteamThreads.delete(threadKey);
      }
      return true;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const hasSlackUserId = asNonEmptyString(slackEvent.user) !== null;
    const cachedUserName = hasSlackUserId
      ? getCached(userNameCache, filtered.userId, nowMs)
      : asNonEmptyString(slackEvent.username);
    const cachedChannelName =
      filtered.channelType === "im" ? null : getCached(channelNameCache, filtered.channelId, nowMs);
    const permalink = buildSlackPermalink({
      workspaceUrl: input.workspaceUrl,
      channelId: filtered.channelId,
      ts: filtered.ts,
      threadTs: filtered.threadTs,
    });
    const receivedAt = DateTime.formatIso(yield* DateTime.now);
    const insertResult = yield* Effect.result(sql<{ readonly event_id: string }>`
      INSERT OR IGNORE INTO open_item_slack_events (
        event_id, team_id, owner_user_id, channel_id, channel_type, channel_name,
        user_id, user_name, is_self, text, ts, thread_ts, permalink, received_at
      ) VALUES (
        ${filtered.eventId}, ${input.teamId}, ${input.selfUserId}, ${filtered.channelId},
        ${filtered.channelType}, ${cachedChannelName}, ${filtered.userId}, ${cachedUserName},
        ${filtered.isSelf ? 1 : 0}, ${filtered.text}, ${filtered.ts}, ${filtered.threadTs},
        ${permalink}, ${receivedAt}
      )
      RETURNING event_id
    `);
    if (insertResult._tag === "Failure") {
      yield* Effect.logWarning("Could not buffer Slack Socket Mode event", {
        cause: insertResult.failure,
      });
      return false;
    }
    if (insertResult.success.length > 0) {
      yield* pruneExpiredEvents;
      yield* updateState((current) => ({ ...current, lastEventAt: receivedAt }));
      yield* scheduleDebouncedTriage();
      // Enrich uncached display names off the ack path so Slack's 3s ack window never waits on HTTP calls.
      if (
        (hasSlackUserId && cachedUserName === null) ||
        (filtered.channelType !== "im" && cachedChannelName === null)
      ) {
        yield* Effect.gen(function* () {
          const [resolvedUserName, resolvedChannelName] = yield* Effect.all([
            hasSlackUserId && cachedUserName === null
              ? resolveUserName(filtered.userId, input.userToken)
              : Effect.succeed(cachedUserName),
            filtered.channelType !== "im" && cachedChannelName === null
              ? resolveChannelName(filtered.channelId, filtered.channelType, input.userToken)
              : Effect.succeed(cachedChannelName),
          ]);
          if (resolvedUserName !== null || resolvedChannelName !== null) {
            yield* sql`
              UPDATE open_item_slack_events
              SET user_name = COALESCE(user_name, ${resolvedUserName}),
                  channel_name = COALESCE(channel_name, ${resolvedChannelName})
              WHERE event_id = ${filtered.eventId}
            `;
            yield* notifyStatus;
          }
        }).pipe(Effect.ignoreCause, Effect.forkIn(input.sessionScope));
      }
    }
    if (pending?.messageTs === messageTs && pendingSubteamThreads.get(threadKey) === pending) {
      pendingSubteamThreads.delete(threadKey);
    }
    return true;
  });

  const verifyAuth = Effect.fn("OpenItemsSlackSocketService.verifyAuth")(function* (
    userToken: string,
  ) {
    const auth = yield* transport.apiCall("auth.test", userToken);
    if (auth.ok !== true) {
      const slackError = readSlackErrorCode(auth);
      return yield* new SlackTransportError({
        message: `Slack auth.test failed (${slackError ?? "unknown_error"}).`,
        ...(slackError !== undefined ? { slackError } : {}),
      });
    }
    const teamId = asNonEmptyString(auth.team_id);
    const selfUserId = asNonEmptyString(auth.user_id);
    const workspaceUrl = asNonEmptyString(auth.url);
    if (teamId === null || selfUserId === null || workspaceUrl === null) {
      return yield* new SlackTransportError({
        message: "Slack auth.test did not return team_id, user_id, and workspace url.",
      });
    }
    return {
      teamId,
      selfUserId,
      selfUserName: asNonEmptyString(auth.user),
      workspaceUrl,
    };
  });

  const openConnectionUrl = Effect.fn("OpenItemsSlackSocketService.openConnectionUrl")(function* (
    appToken: string,
  ) {
    const opened = yield* transport.apiCall("apps.connections.open", appToken);
    if (opened.ok !== true) {
      const slackError = readSlackErrorCode(opened);
      return yield* new SlackTransportError({
        message: `Slack apps.connections.open failed (${slackError ?? "unknown_error"}).`,
        ...(slackError !== undefined ? { slackError } : {}),
      });
    }
    const wssUrl = asNonEmptyString(opened.url);
    if (wssUrl === null) {
      return yield* new SlackTransportError({
        message: "Slack apps.connections.open did not return a WebSocket URL.",
      });
    }
    return wssUrl;
  });

  const runSingleSocketSession = Effect.fn("OpenItemsSlackSocketService.runSingleSocketSession")(
    function* (input: {
      readonly wssUrl: string;
      readonly teamId: string;
      readonly selfUserId: string;
      readonly workspaceUrl: string;
      readonly userToken: string;
    }) {
      const done = yield* Deferred.make<"refresh" | "closed">();
      const sessionScope = yield* Scope.make();
      const frames = yield* Queue.unbounded<string>();
      let connection: SlackWebSocketConnection | null = null;
      let sawError: string | null = null;
      let receivedHello = false;
      let pendingSubteamFrames = 0;

      const finish = (outcome: "refresh" | "closed") => {
        Deferred.doneUnsafe(done, Exit.succeed(outcome));
      };

      const sendAck = (envelopeId: string | null) => {
        if (envelopeId !== null) {
          connection?.send(JSON.stringify({ envelope_id: envelopeId }));
        }
      };

      const runFrame = Effect.fn("OpenItemsSlackSocketService.runFrame")(function* (raw: string) {
        const parsedOption = decodeJsonUnknown(raw);
        if (Option.isNone(parsedOption)) {
          return;
        }
        const parsed = parsedOption.value;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
        const envelope = parsed as Record<string, unknown>;
        const envelopeId = asNonEmptyString(envelope.envelope_id);
        const type = envelope.type;
        if (type === "hello") {
          const firstHello = !receivedHello;
          receivedHello = true;
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* updateState((current) => ({
            ...current,
            state: "connected",
            lastConnectedAt: nowIso,
            lastError: null,
          }));
          const current = yield* Ref.get(stateRef);
          const pendingCount = yield* countPendingEvents(current.teamId, current.selfUserId);
          if (pendingCount > 0) {
            yield* scheduleDebouncedTriage();
          }
          if (firstHello) {
            yield* Effect.forever(
              refreshSelfSubteamIds(input.selfUserId, input.userToken, sessionScope).pipe(
                Effect.andThen(Effect.sleep(Duration.millis(SUBTEAM_CACHE_TTL_MS))),
              ),
            ).pipe(Effect.ignoreCause, Effect.forkIn(sessionScope));
          }
          return;
        }
        if (type === "disconnect") {
          yield* updateState((current) => ({
            ...current,
            state: "connecting",
          }));
          sendAck(envelopeId);
          finish("refresh");
          return;
        }
        if (
          type === "events_api" &&
          typeof envelope.payload === "object" &&
          envelope.payload !== null &&
          !Array.isArray(envelope.payload)
        ) {
          const eventInput = {
            payload: envelope.payload as Record<string, unknown>,
            teamId: input.teamId,
            selfUserId: input.selfUserId,
            workspaceUrl: input.workspaceUrl,
            userToken: input.userToken,
            sessionScope,
          };
          const disposition = yield* handleEventsApiPayload(eventInput);
          if (disposition === true) sendAck(envelopeId);
          if (typeof disposition === "object") {
            const { threadKey, messageTs } = disposition;
            const now = yield* Clock.currentTimeMillis;
            const pending = pendingSubteamThreads.get(threadKey);
            // Keep the first unresolved message so a later reply cannot clear its marker.
            if (pending === undefined || pending.expiresAt <= now) {
              pendingSubteamThreads.delete(threadKey);
              // ponytail: keep at most 64 retry markers. Older unresolved threads may lose replies.
              if (pendingSubteamThreads.size >= MAX_PENDING_SUBTEAM_EVENTS) {
                const oldest = pendingSubteamThreads.keys().next().value;
                if (oldest !== undefined) pendingSubteamThreads.delete(oldest);
              }
              pendingSubteamThreads.set(threadKey, {
                messageTs,
                expiresAt: now + SUBTEAM_RETRY_WINDOW_MS,
              });
            }
            if (pendingSubteamFrames >= MAX_PENDING_SUBTEAM_EVENTS) return;
            const { deferred, generation } = yield* startOrJoinSubteamRefresh(
              input.selfUserId,
              input.userToken,
              sessionScope,
            );
            pendingSubteamFrames += 1;
            yield* Effect.gen(function* () {
              const resolvedSubteamIds = yield* Deferred.await(deferred);
              if (resolvedSubteamIds === null || generation !== selfSubteamGeneration) return;
              const shouldAck = yield* handleEventsApiPayload({
                ...eventInput,
                resolvedSubteamIds,
              });
              if (shouldAck === true) sendAck(envelopeId);
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  pendingSubteamFrames -= 1;
                }),
              ),
              Effect.ignoreCause,
              Effect.forkIn(sessionScope),
            );
          }
          return;
        }
        sendAck(envelopeId);
      });

      const consumer = Effect.forever(
        Queue.take(frames).pipe(
          Effect.flatMap((raw) =>
            runFrame(raw).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Error handling Slack Socket Mode envelope", { cause }),
              ),
            ),
          ),
        ),
      );
      yield* Effect.forkIn(consumer, sessionScope, { startImmediately: true });

      connection = yield* transport.connectSocket(input.wssUrl, {
        onMessage: (raw) => {
          Queue.offerUnsafe(frames, raw);
        },
        onClose: (_code, reason) => {
          if (reason && !sawError) sawError = reason;
          finish("closed");
        },
        onError: (message) => {
          sawError = message;
          finish("closed");
        },
      });

      const outcome = yield* Deferred.await(done).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            connection?.close();
          }).pipe(Effect.andThen(Scope.close(sessionScope, Exit.void))),
        ),
      );
      return { outcome, receivedHello, error: sawError };
    },
  );

  const startConnectionLoop = Effect.fn("OpenItemsSlackSocketService.startConnectionLoop")(
    function* (input: {
      readonly credentials: StoredSlackSocketCredentials;
      readonly initialAuth?: {
        readonly teamId: string;
        readonly selfUserId: string;
        readonly selfUserName: string | null;
        readonly workspaceUrl: string;
      };
      readonly initialWssUrl?: string;
    }) {
      const prior = yield* Ref.getAndSet(socketFiberRef, null);
      if (prior !== null) {
        yield* Fiber.interrupt(prior);
      }

      const loop = Effect.gen(function* () {
        let backoffMs = reconnectInitialDelayMs;
        let authInfo = input.initialAuth ?? null;
        let nextWssUrl = input.initialWssUrl ?? null;

        while (true) {
          yield* updateState((current) => ({
            ...current,
            configured: true,
            state: "connecting",
            ...(authInfo !== null
              ? {
                  teamId: authInfo.teamId,
                  workspaceUrl: authInfo.workspaceUrl,
                  selfUserId: authInfo.selfUserId,
                  selfUserName: authInfo.selfUserName,
                }
              : {}),
          }));

          if (authInfo === null) {
            const authResult = yield* Effect.result(verifyAuth(input.credentials.userToken));
            if (authResult._tag === "Failure") {
              const err = authResult.failure;
              const fatal = isSlackAuthError(err.slackError);
              yield* updateState((current) => ({
                ...current,
                configured: true,
                state: fatal ? "auth_failed" : "error",
                lastError: err.message,
              }));
              if (fatal) return;
              yield* Effect.sleep(Duration.millis(backoffMs));
              backoffMs = Math.min(reconnectMaxDelayMs, backoffMs * 2);
              continue;
            }
            authInfo = authResult.success;
            yield* updateState((current) => ({
              ...current,
              teamId: authInfo!.teamId,
              workspaceUrl: authInfo!.workspaceUrl,
              selfUserId: authInfo!.selfUserId,
              selfUserName: authInfo!.selfUserName,
            }));
          }

          let wssUrl = nextWssUrl;
          nextWssUrl = null;
          if (wssUrl === null) {
            const openResult = yield* Effect.result(openConnectionUrl(input.credentials.appToken));
            if (openResult._tag === "Failure") {
              const err = openResult.failure;
              const fatal = isSlackAuthError(err.slackError);
              yield* updateState((current) => ({
                ...current,
                configured: true,
                state: fatal ? "auth_failed" : "error",
                lastError: err.message,
              }));
              if (fatal) return;
              yield* Effect.sleep(Duration.millis(backoffMs));
              backoffMs = Math.min(reconnectMaxDelayMs, backoffMs * 2);
              continue;
            }
            wssUrl = openResult.success;
          }

          const sessionResult = yield* Effect.result(
            runSingleSocketSession({
              wssUrl,
              teamId: authInfo.teamId,
              selfUserId: authInfo.selfUserId,
              workspaceUrl: authInfo.workspaceUrl,
              userToken: input.credentials.userToken,
            }),
          );
          if (sessionResult._tag === "Failure") {
            yield* updateState((current) => ({
              ...current,
              state: "error",
              lastError: sessionResult.failure.message,
            }));
            yield* Effect.sleep(Duration.millis(backoffMs));
            backoffMs = Math.min(reconnectMaxDelayMs, backoffMs * 2);
            continue;
          }

          const { outcome, receivedHello, error } = sessionResult.success;
          if (receivedHello) {
            backoffMs = reconnectInitialDelayMs;
          }
          if (outcome === "refresh") {
            yield* updateState((current) => ({ ...current, state: "connecting" }));
            yield* Effect.sleep(Duration.millis(disconnectRefreshDelayMs));
            continue;
          }
          yield* updateState((current) => ({
            ...current,
            state: "error",
            lastError: error ?? "Slack Socket Mode connection closed.",
          }));
          yield* Effect.sleep(Duration.millis(backoffMs));
          backoffMs = Math.min(reconnectMaxDelayMs, backoffMs * 2);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Slack Socket Mode loop ended unexpectedly", { cause }),
        ),
      );

      const fiber = yield* Effect.forkIn(loop, serviceScope);
      yield* Ref.set(socketFiberRef, fiber);
    },
  );

  const loadStoredCredentials = () =>
    secrets.get(SLACK_SOCKET_SECRET_NAME).pipe(
      Effect.map((maybeBytes) => {
        if (Option.isNone(maybeBytes)) return null;
        try {
          const text = new TextDecoder().decode(maybeBytes.value);
          return decodeStoredCredentials(text);
        } catch {
          return null;
        }
      }),
      Effect.orElseSucceed(() => null),
    );

  const configure = Effect.fn("OpenItemsSlackSocketService.configure")(function* (
    input: OpenItemsSlackConfigureInput,
  ) {
    const auth = yield* verifyAuth(input.userToken).pipe(
      Effect.mapError(
        (cause) =>
          new OpenItemError({
            message: `Could not verify Slack user token: ${cause.message}`,
            cause,
          }),
      ),
    );
    const wssUrl = yield* openConnectionUrl(input.appToken).pipe(
      Effect.mapError(
        (cause) =>
          new OpenItemError({
            message: `Could not verify Slack app token for Socket Mode: ${cause.message}`,
            cause,
          }),
      ),
    );
    const encoded = new TextEncoder().encode(
      encodeStoredCredentials({ appToken: input.appToken, userToken: input.userToken }),
    );
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* secrets.set(SLACK_SOCKET_SECRET_NAME, encoded).pipe(
          Effect.mapError(
            (cause) =>
              new OpenItemError({
                message: "Could not save Slack Socket Mode credentials.",
                cause,
              }),
          ),
        );
        const prior = yield* Ref.getAndSet(socketFiberRef, null);
        if (prior !== null) {
          yield* Fiber.interrupt(prior);
        }
        yield* cancelTriageTimer;
        yield* sql`
          DELETE FROM open_item_slack_events
          WHERE team_id != ${auth.teamId} OR owner_user_id != ${auth.selfUserId}
        `.pipe(
          Effect.mapError(
            (cause) =>
              new OpenItemError({
                message: "Could not clear queued Slack events for the previous workspace.",
                cause,
              }),
          ),
          Effect.tapError((error) =>
            updateState((prev) => ({
              ...prev,
              configured: true,
              state: "error",
              lastError: error.message,
            })),
          ),
        );
        userNameCache.clear();
        channelNameCache.clear();
        resetSelfSubteamCache();
        yield* updateState(() => ({
          configured: true,
          state: "connecting",
          teamId: auth.teamId,
          workspaceUrl: auth.workspaceUrl,
          selfUserId: auth.selfUserId,
          selfUserName: auth.selfUserName,
          lastConnectedAt: null,
          lastEventAt: null,
          lastError: null,
        }));
        yield* startConnectionLoop({
          credentials: { appToken: input.appToken, userToken: input.userToken },
          initialAuth: auth,
          initialWssUrl: wssUrl,
        });
      }),
    );
    return yield* getStatus();
  }, lifecycleLock.withPermits(1));

  const disconnect = Effect.fn("OpenItemsSlackSocketService.disconnect")(function* () {
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* secrets.remove(SLACK_SOCKET_SECRET_NAME).pipe(
          Effect.mapError(
            (cause) =>
              new OpenItemError({
                message: "Could not remove Slack Socket Mode credentials.",
                cause,
              }),
          ),
        );
        const prior = yield* Ref.getAndSet(socketFiberRef, null);
        if (prior !== null) {
          yield* Fiber.interrupt(prior);
        }
        yield* cancelTriageTimer;
        userNameCache.clear();
        channelNameCache.clear();
        resetSelfSubteamCache();
        yield* updateState(() => DISABLED_STATE);
        yield* sql`DELETE FROM open_item_slack_events`.pipe(
          Effect.mapError(
            (cause) =>
              new OpenItemError({
                message: "Could not clear queued Slack events.",
                cause,
              }),
          ),
        );
      }),
    );
    return yield* getStatus();
  }, lifecycleLock.withPermits(1));

  const reconnect = Effect.fn("OpenItemsSlackSocketService.reconnect")(function* () {
    const credentials = yield* loadStoredCredentials();
    if (credentials === null) return;
    yield* startConnectionLoop({ credentials });
  }, lifecycleLock.withPermits(1));

  const requestTriage = Effect.fn("OpenItemsSlackSocketService.requestTriage")(function* () {
    const current = yield* Ref.get(stateRef);
    if (current.state === "connected") {
      yield* scheduleDebouncedTriage();
    }
  });

  // Auto-start if credentials were already configured before server restart.
  yield* pruneExpiredEvents;
  const existing = yield* loadStoredCredentials();
  if (existing !== null) {
    yield* startConnectionLoop({ credentials: existing });
  }

  return OpenItemsSlackSocketService.of({
    getStatus,
    getActiveIdentity,
    configure,
    disconnect,
    reconnect,
    requestTriage,
    statusChanges: Stream.fromPubSub(statusPubSub),
    triageRequests: Stream.fromPubSub(triagePubSub),
  });
});

export const layer = Layer.effect(OpenItemsSlackSocketService, make);
