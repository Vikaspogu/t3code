// oxlint-disable effecttsgo/node-builtin-import -- The adapter owns the Hermes subprocess, its environment, and its files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  ProviderDriverKind,
  ProviderThreadId,
  RuntimeRequestId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES,
} from "@t3tools/contracts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isProviderNativeImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { HermesSettings, type HermesSettings as HermesSettingsValue } from "../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  HermesGateway,
  HermesSessionStore,
  decodeTextTurnReceipt,
  hermesOrigin,
  HERMES_IMAGE_MIMES,
  HERMES_VIDEO_MIME_BY_EXTENSION,
  decodeImageAttachResult,
  decodeMediaAttachResult,
  type HermesAttachmentMime,
  type HermesImageMime,
  type HermesVideoExtension,
  type HermesVideoMime,
  type HermesTextTurnReceipt,
  type HermesThreadRecord,
  isHermesGatewayError,
  type HermesGatewayError,
} from "./gateway.ts";

export const HERMES_PROVIDER = ProviderDriverKind.make("hermes");
const AcpCapabilities = structuredClone(AcpProviderCapabilities);
const HermesProviderCapabilitiesV2 = {
  ...AcpCapabilities,
  sessions: { ...AcpCapabilities.sessions, supportsProviderSwitchingViaHandoff: false },
  threads: { ...AcpCapabilities.threads, canReadThreadSnapshot: false, canRollbackThread: false },
  turns: {
    ...AcpCapabilities.turns,
    emitsTurnStarted: false,
    emitsTurnCompleted: false,
    supportsInterrupt: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "weak" as const,
  },
  streaming: {
    streamsAssistantText: false,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: false,
  },
  tools: {
    ...AcpCapabilities.tools,
    artifactLibraryChannel: undefined,
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    ...AcpCapabilities.planning,
    emitsPlanUpdated: false,
    emitsTodoList: false,
    supportsStructuredQuestions: false,
  },
  context: {
    ...AcpCapabilities.context,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
};
const DEFAULT_SETTINGS = Schema.decodeSync(HermesSettings)({});

export const sessionCreateToolsets = (
  settings: HermesSettingsValue,
): ReadonlyArray<string> | undefined => {
  if (!settings.pluginsEnabled) return [];
  const toolsets = settings.toolsets
    .split(",")
    .map((toolset) => toolset.trim())
    .filter((toolset) => toolset.length > 0);
  return toolsets.length > 0 ? toolsets : undefined;
};
export const advanceHermesReplayCursor = (
  current: { epoch: string; sequence: number } | null,
  incoming: { epoch: string; sequence: number },
) =>
  current?.epoch === incoming.epoch && incoming.sequence <= current.sequence ? current : incoming;
const restartRecoveryPending = "gateway_restart_recovery_pending";
export const HERMES_MAX_IMAGE_ATTACHMENTS = 10;
const HERMES_MAX_TOTAL_MEDIA_BYTES = 128 * 1024 * 1024;
const HERMES_UNSUPPORTED_ATTACHMENT_DETAIL =
  "Hermes only supports PNG, JPEG, GIF, and WebP images and video attachments (MP4, M4V, MOV, WebM, MKV, AVI, MPEG, 3GP, WMV, FLV)";
const HERMES_IMAGE_MIME_SET: ReadonlySet<string> = new Set(HERMES_IMAGE_MIMES);
const isHermesImageMime = (mime: string): mime is HermesImageMime =>
  HERMES_IMAGE_MIME_SET.has(mime);
const HERMES_VIDEO_EXTENSION_BY_MIME: Readonly<Record<string, HermesVideoExtension>> = {
  "video/mp4": ".mp4",
  "video/x-m4v": ".m4v",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "video/matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "video/avi": ".avi",
  "video/mpeg": ".mpeg",
  "video/3gpp": ".3gp",
  "video/x-ms-wmv": ".wmv",
  "video/x-flv": ".flv",
  "video/webm": ".webm",
};
const resolveHermesVideoAttachment = (
  attachment: ProviderAdapter.ProviderAdapterTurnMessage["attachments"][number],
): { readonly extension: HermesVideoExtension; readonly mime: HermesVideoMime } | null => {
  if (attachment.type !== "file") return null;
  const mimeType = attachment.mimeType.trim().toLowerCase().split(";", 1)[0]?.trim() ?? "";
  if (
    mimeType.length > 0 &&
    mimeType !== "application/octet-stream" &&
    !mimeType.startsWith("video/")
  ) {
    return null;
  }
  const nameExt = NodePath.extname(attachment.name).toLowerCase();
  if (Object.hasOwn(HERMES_VIDEO_MIME_BY_EXTENSION, nameExt)) {
    const extension = nameExt as HermesVideoExtension;
    return { extension, mime: HERMES_VIDEO_MIME_BY_EXTENSION[extension] };
  }
  const mimeExt = HERMES_VIDEO_EXTENSION_BY_MIME[mimeType];
  if (mimeExt !== undefined) {
    return { extension: mimeExt, mime: HERMES_VIDEO_MIME_BY_EXTENSION[mimeExt] };
  }
  return null;
};
const isHermesSupportedAttachment = (
  attachment: ProviderAdapter.ProviderAdapterTurnMessage["attachments"][number],
): boolean =>
  isProviderNativeImageAttachment(attachment) || resolveHermesVideoAttachment(attachment) !== null;
const isHermesMethodNotFoundError = (error: ProviderAdapter.ProviderAdapterError): boolean => {
  const gatewayError = error._tag === "ProviderAdapterProtocolError" ? error.cause : error;
  return (
    isHermesGatewayError(gatewayError) &&
    gatewayError.operation === "rpc-response" &&
    gatewayError.detail.includes("(code -32601)")
  );
};
const NON_DOMAIN_JSON_RPC_ERROR_CODES = new Set([-32700, -32600, -32601, -32602, -32603]);
const isHermesSessionNotFoundError = (error: ProviderAdapter.ProviderAdapterError): boolean => {
  const gatewayError = error._tag === "ProviderAdapterProtocolError" ? error.cause : error;
  if (!isHermesGatewayError(gatewayError) || gatewayError.operation !== "rpc-response") {
    return false;
  }
  const match = /^(.*?)\s*\(code (-?\d+)\)$/.exec(gatewayError.detail);
  if (!match) return false;
  const message = match[1]?.trim() ?? "";
  const code = Number(match[2]);
  if (NON_DOMAIN_JSON_RPC_ERROR_CODES.has(code)) return false;
  return /^(?:session[\s_-]*not[\s_-]*found|unknown[\s_-]*session|no[\s_-]*such[\s_-]*session)(?:$|\s*[:(])/i.test(
    message,
  );
};
const protocolError = (
  detail: string,
  cause?: unknown,
  reason?: ProviderAdapter.ProviderAdapterFailureReason,
): ProviderAdapter.ProviderAdapterError =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver: HERMES_PROVIDER,
    detail,
    ...(reason === undefined ? {} : { reason }),
    ...(cause === undefined ? {} : { cause }),
  });

type RuntimeDescription = {
  readonly profile_id: string;
  readonly instance_id: string;
  readonly authority_epoch: number;
  readonly capabilities: ReadonlyArray<string>;
};

const decodeHermesSessionAttachment = Schema.decodeUnknownEffect(
  Schema.Struct({ session_id: Schema.String }),
);
const decodeHermesToolsShow = Schema.decodeUnknownEffect(
  Schema.Struct({
    sections: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
      }),
    ),
  }),
);

export const asRuntimeDescription = (value: unknown): RuntimeDescription => {
  const runtime = value as Partial<RuntimeDescription>;
  if (
    typeof runtime.profile_id !== "string" ||
    !NodePath.posix.isAbsolute(runtime.profile_id) ||
    typeof runtime.instance_id !== "string" ||
    typeof runtime.authority_epoch !== "number" ||
    !Array.isArray(runtime.capabilities)
  ) {
    throw new Error("Invalid runtime.describe response");
  }
  for (const capability of ["durable-admission-v1", "event-replay-v1"]) {
    if (!runtime.capabilities.includes(capability))
      throw new Error(`Missing Hermes capability: ${capability}`);
  }
  return runtime as RuntimeDescription;
};

const sessionIdOf = (value: unknown): string => {
  const id = (value as { session_id?: unknown }).session_id;
  if (typeof id !== "string" || id.length === 0) throw new Error("Hermes returned no session_id");
  return id;
};

const resumedSessionIdOf = (value: unknown, expectedEpoch: number): string => {
  const id = sessionIdOf(value);
  if ((value as { authority_epoch?: unknown }).authority_epoch !== expectedEpoch) {
    throw new Error("Hermes session.resume authority epoch does not match runtime.describe");
  }
  return id;
};

interface ActiveHermesTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly authorityEpoch: number;
  readonly instanceId: string;
  readonly sessionId: string;
  readonly inputId: string;
  readonly startedAt: DateTime.Utc;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  receipt: HermesTextTurnReceipt | null;
  observedAdmissionId: string | null;
  observedGeneration: number | null;
  cursor: { epoch: string; sequence: number } | null;
  text: string;
  finalText: string | null;
  completionStatus: "complete" | "interrupted" | "error" | "queued-cancelled" | null;
  admitted: boolean;
  settled: boolean;
  request:
    | ((
        method: string,
        params: Record<string, unknown>,
      ) => Effect.Effect<unknown, ProviderAdapter.ProviderAdapterError>)
    | null;
  readonly submission: {
    readonly session_id: string;
    readonly input_id: string;
    readonly text: string;
  };
  readonly prompts: Map<string, ActiveHermesPrompt>;
  resumedPrompts: ReadonlyArray<unknown> | null;
  replaying: boolean;
}

interface ActiveHermesPrompt {
  readonly turn: ActiveHermesTurn;
  readonly promptId: string;
  readonly kind: "approval" | "clarify";
  readonly node: OrchestrationV2ExecutionNode;
  readonly item: OrchestrationV2TurnItem;
  runtimeRequest: OrchestrationV2RuntimeRequest;
  responding: boolean;
}

const recordField = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const stringField = (value: unknown, key: string): string | undefined => {
  const field = recordField(value, key);
  return typeof field === "string" ? field : undefined;
};

const integerField = (value: unknown, key: string): number | undefined => {
  const field = recordField(value, key);
  return typeof field === "number" && Number.isInteger(field) ? field : undefined;
};

const customSelectionUnavailable =
  "Hermes model and reasoning changes are unavailable in T3. Use the configured Hermes profile defaults.";

const isProfileSelection = (
  selection: ProviderAdapter.ProviderAdapterTurnInput["modelSelection"],
) =>
  selection.model === "default" &&
  (selection.options ?? []).every((option) => option.value === "default");

export const makeHermesAdapterV2 = (input: {
  readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
  readonly settings?: HermesSettingsValue;
  readonly environment?: NodeJS.ProcessEnv;
  // HermesDriver opts in; direct adapter consumers keep the conservative default.
  readonly enableTextTurns?: boolean;
  readonly resolveAttachmentPath?: (
    attachment: ProviderAdapter.ProviderAdapterTurnMessage["attachments"][number],
  ) => string | null;
}): ProviderAdapter.ProviderAdapter["Service"] => {
  const settings = { ...DEFAULT_SETTINGS, ...input.settings };
  const textTurnsEnabled = input.enableTextTurns === true;
  const environment = input.environment ?? process.env;
  return ProviderAdapter.ProviderAdapter.of({
    instanceId: input.instanceId,
    driver: HERMES_PROVIDER,
    getCapabilities: Effect.fn("HermesAdapterV2.getCapabilities")(function () {
      return Effect.succeed(HermesProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("HermesAdapterV2.planSelectionTransition")(function ({
      target,
    }) {
      return Effect.succeed(
        isProfileSelection(target)
          ? turnScopedSelectionTransition()
          : { type: "reject" as const, reason: customSelectionUnavailable },
      );
    }),
    openSession: Effect.fn("HermesAdapterV2.openSession")(function* (
      openInput: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      const cwd = openInput.runtimePolicy.cwd;
      const endpoint = settings.endpoint;
      const configuredEndpoint = environment.HERMES_GATEWAY_URL;
      const token = environment.HERMES_SESSION_TOKEN;
      const stateDirectory = HermesSessionStore.stateDirectoryFromEnv(environment);
      const profileId = settings.profileId;
      const principalId = settings.principalId;
      const stateRelative = stateDirectory && cwd ? NodePath.relative(cwd, stateDirectory) : "";
      const stateIsExternal =
        !!stateDirectory &&
        NodePath.isAbsolute(stateDirectory) &&
        (stateRelative === ".." || stateRelative.startsWith(`..${NodePath.sep}`)) &&
        !NodePath.isAbsolute(stateRelative);
      if (
        !cwd ||
        !endpoint ||
        configuredEndpoint !== endpoint ||
        !token ||
        !stateIsExternal ||
        !profileId ||
        !principalId.startsWith("uid:")
      ) {
        return yield* protocolError(
          "Hermes requires cwd, matching HERMES_GATEWAY_URL, session token, absolute external HERMES_STATE_DIR, profile ID, and pinned gateway UID",
        );
      }
      const gateway = yield* HermesGateway.connect(
        endpoint,
        token,
        hermesOrigin(endpoint),
        environment,
      ).pipe(
        Effect.mapError((cause) =>
          protocolError("Could not open canonical Hermes listener", cause),
        ),
      );
      const requestOn =
        (connection: Effect.Success<typeof gateway.connection>) =>
        (method: string, params: Record<string, unknown>) =>
          connection
            .request(method, params)
            .pipe(Effect.mapError((cause) => protocolError(`Hermes ${method} failed`, cause)));
      const connectRequest = gateway.connection.pipe(
        Effect.mapError((cause) =>
          protocolError("Could not acquire canonical Hermes connection", cause),
        ),
        Effect.map(requestOn),
      );
      const store = yield* Effect.acquireRelease(
        Effect.try({
          try: () => new HermesSessionStore(NodePath.join(stateDirectory!, "sessions.sqlite3")),
          catch: (cause) => protocolError("Could not open project-local Hermes state", cause),
        }),
        (value) => Effect.sync(() => value.close()),
      );
      const describe = Effect.fnUntraced(function* (
        request: Effect.Success<typeof connectRequest>,
      ) {
        const raw = yield* request("runtime.describe", {});
        return yield* Effect.try({
          try: () => asRuntimeDescription(raw),
          catch: (cause) => protocolError("Invalid Hermes runtime identity", cause),
        });
      });
      yield* describe(yield* connectRequest);
      const now = yield* DateTime.now;

      const scope = yield* Scope.Scope;
      const output = yield* Effect.acquireRelease(
        Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>(),
        (queue) => Queue.shutdown(queue),
      );
      const activeTurns = new Map<string, ActiveHermesTurn>();
      const ordinaryLostTurns = new Set<string>();
      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(output, event).pipe(Effect.asVoid);
      const settledPrompts = new Map<string, ActiveHermesPrompt>();

      type NativeHermesThread = {
        readonly providerThreadId: ProviderThreadId;
        readonly threadId: NonNullable<OrchestrationV2ProviderThread["appThreadId"]>;
        readonly sessionId: string;
        cursor: { epoch: string; sequence: number } | null;
        retryAttempt: number;
        active: boolean;
        stop: Deferred.Deferred<void>;
        stopped: Deferred.Deferred<void>;
      };
      const nativeThreads = new Map<ProviderThreadId, NativeHermesThread>();
      const pluginEventSequences = new Map<string, { epoch: string; sequence: number }>();
      const projectPluginEvent = Effect.fnUntraced(function* (
        native: NativeHermesThread,
        frame: unknown,
        listenerCursor = false,
      ) {
        if (
          nativeThreads.get(native.providerThreadId) !== native ||
          stringField(frame, "session_id") !== native.sessionId
        ) {
          return;
        }
        const epoch = stringField(frame, "replay_epoch");
        const sequence = integerField(frame, "seq");
        if (!epoch || sequence === undefined) {
          return yield* protocolError("Hermes plugin event has no valid replay identity");
        }
        if (listenerCursor) {
          const cursor = native.cursor;
          if (cursor && epoch === cursor.epoch && sequence <= cursor.sequence) return;
          if (cursor && (epoch !== cursor.epoch || sequence !== cursor.sequence + 1)) {
            return yield* protocolError("Hermes plugin event stream is not contiguous with replay");
          }
          native.cursor = advanceHermesReplayCursor(cursor, { epoch, sequence });
        }
        const eventType = stringField(frame, "type");
        if (!eventType?.startsWith("plugin.") || !settings.pluginsEnabled) return;
        const receiptKey = `${native.sessionId}:${eventType}`;
        const previousReceipt = pluginEventSequences.get(receiptKey);
        if (previousReceipt?.epoch === epoch && sequence <= previousReceipt.sequence) return;
        pluginEventSequences.set(receiptKey, { epoch, sequence });
        const occurredAt = yield* DateTime.now;
        const nativeItemId = `plugin:${native.sessionId}:${epoch}:${sequence}:${eventType}`;
        yield* emit({
          type: "turn_item.updated",
          driver: HERMES_PROVIDER,
          turnItem: {
            id: IdAllocator.derive.turnItemFromProviderItem({
              driver: HERMES_PROVIDER,
              nativeItemId,
            }),
            threadId: native.threadId,
            runId: null,
            nodeId: null,
            providerThreadId: native.providerThreadId,
            providerTurnId: null,
            nativeItemRef: {
              driver: HERMES_PROVIDER,
              nativeId: nativeItemId,
              strength: "strong",
            },
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: eventType,
            startedAt: occurredAt,
            completedAt: occurredAt,
            updatedAt: occurredAt,
            type: "plugin_event",
            eventType,
            payload: recordField(frame, "payload") ?? {},
          },
        });
      });
      const stopPluginEvents = Effect.fnUntraced(function* (providerThreadId: ProviderThreadId) {
        const native = nativeThreads.get(providerThreadId);
        if (!native) return;
        native.active = false;
        Deferred.doneUnsafe(native.stop, Effect.void);
        if (settings.pluginsEnabled) yield* Deferred.await(native.stopped);
      });
      const activatePluginEvents = Effect.fnUntraced(function* (
        providerThread: OrchestrationV2ProviderThread,
      ) {
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        const threadId = providerThread.appThreadId;
        if (!sessionId || !threadId)
          return yield* protocolError("Hermes plugin events require a native session");
        const previous = nativeThreads.get(providerThread.id);
        if (previous?.sessionId === sessionId && previous.active) return;
        if (previous) yield* stopPluginEvents(providerThread.id);
        const native: NativeHermesThread =
          previous?.sessionId === sessionId
            ? previous
            : {
                providerThreadId: providerThread.id,
                threadId,
                sessionId,
                cursor: null,
                retryAttempt: 0,
                active: true,
                stop: Deferred.makeUnsafe<void>(),
                stopped: Deferred.makeUnsafe<void>(),
              };
        native.active = true;
        nativeThreads.set(providerThread.id, native);
        if (!settings.pluginsEnabled) return;
        const stop = Deferred.makeUnsafe<void>();
        const stopped = Deferred.makeUnsafe<void>();
        native.stop = stop;
        native.stopped = stopped;
        const listen: Effect.Effect<void, never> = Effect.suspend(() => {
          if (!native.active) return Effect.void;
          return Effect.scoped(
            Effect.gen(function* () {
              const connection = yield* gateway.connection;
              const request = requestOn(connection);
              const stored = store.get(native.threadId);
              if (!stored || stored.sessionId !== native.sessionId) {
                return yield* protocolError(
                  "Hermes plugin events do not match the durable session",
                );
              }
              yield* verifyTurnRuntime(request, stored);
              const events = yield* connection.subscribeEvents(native.sessionId);
              const resumed = yield* request("session.resume", {
                session_id: native.sessionId,
                omit_messages: true,
              });
              const attachment = yield* decodeHermesSessionAttachment(resumed);
              if (attachment.session_id !== native.sessionId) {
                return yield* protocolError("Hermes plugin event resume returned another session");
              }
              if (native.cursor) {
                const replayed = yield* connection.replayEvents(native.sessionId, native.cursor);
                for (const frame of replayed) yield* projectPluginEvent(native, frame, true);
              }
              native.retryAttempt = 0;
              yield* Stream.runForEach(events, (frame) => projectPluginEvent(native, frame, true));
            }),
          ).pipe(
            Effect.catch((cause) => {
              native.active = false;
              const attempt = native.retryAttempt;
              if (attempt >= 5) {
                return Effect.logWarning(
                  `Hermes plugin event subscription stopped after retries: ${String(cause)}`,
                );
              }
              native.retryAttempt = attempt + 1;
              const delay = Math.min(1000 * 2 ** attempt, 30_000);
              return Effect.logWarning(
                `Hermes plugin event subscription interrupted: ${String(cause)}`,
              ).pipe(
                Effect.andThen(Effect.sleep(delay)),
                Effect.andThen(
                  Effect.sync(() => {
                    native.active = true;
                  }),
                ),
                Effect.andThen(listen),
              );
            }),
          );
        });
        yield* Effect.forkIn(scope)(
          Effect.race(listen, Deferred.await(stop)).pipe(
            Effect.ensuring(Deferred.succeed(stopped, undefined)),
          ),
        );
      });
      const verifyTurnRuntime = Effect.fnUntraced(function* (
        request: ReturnType<typeof requestOn>,
        stored: HermesThreadRecord,
      ) {
        const runtime = yield* describe(request);
        if (
          runtime.profile_id !== stored.profileId ||
          runtime.instance_id !== stored.instanceId ||
          runtime.authority_epoch !== stored.authorityEpoch ||
          principalId !== stored.principalId
        ) {
          return yield* protocolError(
            "Hermes runtime identity changed; recovery must fence this session",
          );
        }
        return runtime;
      });
      const verifiedPluginRequest = Effect.fnUntraced(function* (
        providerThread: OrchestrationV2ProviderThread,
      ) {
        const connection = yield* gateway.connection.pipe(
          Effect.mapError((cause) =>
            protocolError("Could not acquire canonical Hermes connection", cause),
          ),
        );
        const request = requestOn(connection);
        const appThreadId = providerThread.appThreadId;
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (!appThreadId || !sessionId) {
          return yield* protocolError("Hermes plugins require an app thread and native session");
        }
        const stored = store.get(appThreadId);
        if (!stored || stored.sessionId !== sessionId) {
          return yield* protocolError("Hermes plugin request does not match the durable session");
        }
        const runtime = yield* verifyTurnRuntime(request, stored);
        return { request, sessionId, runtime };
      });

      const currentProviderTurn = (
        turn: ActiveHermesTurn,
        status: OrchestrationV2ProviderTurn["status"],
        completedAt: DateTime.Utc | null,
      ): OrchestrationV2ProviderTurn => ({
        ...turn.providerTurn,
        nativeTurnRef: {
          driver: HERMES_PROVIDER,
          nativeId: turn.receipt?.admission_id ?? turn.inputId,
          strength: turn.receipt ? "strong" : "weak",
        },
        status,
        completedAt,
      });

      const emitRunning = Effect.fnUntraced(function* (turn: ActiveHermesTurn) {
        const updatedAt = yield* DateTime.now;
        yield* emit({
          type: "provider_turn.updated",
          driver: HERMES_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: currentProviderTurn(turn, "running", null),
        });
        yield* emit({
          type: "provider_thread.updated",
          driver: HERMES_PROVIDER,
          providerThread: {
            ...turn.input.providerThread,
            status: "active",
            firstRunOrdinal: turn.input.providerThread.firstRunOrdinal ?? turn.input.runOrdinal,
            lastRunOrdinal: turn.input.runOrdinal,
            updatedAt,
          },
        });
      });

      const emitAssistant = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        text: string,
        streaming: boolean,
      ) {
        if (!turn.admitted) return;
        const admissionId = turn.receipt?.admission_id;
        if (!admissionId) return yield* protocolError("Hermes output has no admission identity");
        const nativeItemId = `${admissionId}:assistant`;
        const messageId = IdAllocator.derive.messageFromProviderItem({
          driver: HERMES_PROVIDER,
          nativeItemId,
        });
        const itemId = IdAllocator.derive.turnItemFromProviderItem({
          driver: HERMES_PROVIDER,
          nativeItemId,
        });
        const nativeItemRef = {
          driver: HERMES_PROVIDER,
          nativeId: nativeItemId,
          strength: "strong",
        } as const;
        const ordinal = turn.input.providerTurnOrdinal * 100 + 1;
        const updatedAt = yield* DateTime.now;
        yield* emit({
          type: "turn_item.updated",
          driver: HERMES_PROVIDER,
          turnItem: {
            id: itemId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.input.rootNodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: streaming ? "running" : "completed",
            title: null,
            startedAt: turn.startedAt,
            completedAt: streaming ? null : updatedAt,
            updatedAt,
            type: "assistant_message",
            messageId,
            text,
            streaming,
          },
        });
        yield* emit({
          type: "message.updated",
          driver: HERMES_PROVIDER,
          message: {
            id: messageId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.input.rootNodeId,
            role: "assistant",
            text,
            attachments: [],
            streaming,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: turn.startedAt,
            updatedAt,
          },
        });
      });

      const updatePrompt = Effect.fnUntraced(function* (
        prompt: ActiveHermesPrompt,
        requestedStatus: "resolved" | "expired",
        decision?: "accept" | "acceptForSession" | "acceptAlways" | "decline",
        answers?: Record<string, unknown>,
      ) {
        if (prompt.runtimeRequest.status !== "pending") return;
        const status = yield* Effect.try({
          try: () =>
            store.settleTextTurnInteraction(prompt.turn.inputId, prompt.promptId, requestedStatus),
          catch: (cause) => protocolError("Could not persist Hermes prompt settlement", cause),
        });
        const resolvedAt = yield* DateTime.now;
        prompt.runtimeRequest = {
          ...prompt.runtimeRequest,
          status,
          responseCapability: {
            type: "not_resumable" as const,
            reason: "Hermes prompt is settled",
          },
          ...(status === "resolved"
            ? prompt.kind === "approval"
              ? decision
                ? { decision }
                : {}
              : { answers: answers ?? {} }
            : {}),
          resolvedAt,
        };
        yield* emit({
          type: "runtime_request.updated",
          driver: HERMES_PROVIDER,
          threadId: prompt.turn.input.threadId,
          runtimeRequest: prompt.runtimeRequest,
        });
        const itemStatus = status === "resolved" ? "completed" : "cancelled";
        yield* emit({
          type: "node.updated",
          driver: HERMES_PROVIDER,
          node: { ...prompt.node, status: itemStatus, completedAt: resolvedAt },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: HERMES_PROVIDER,
          turnItem: {
            ...prompt.item,
            status: itemStatus,
            completedAt: resolvedAt,
            updatedAt: resolvedAt,
          },
        });
        settledPrompts.set(prompt.runtimeRequest.id, prompt);
      });

      const responseUncertain = Effect.fnUntraced(function* (
        prompt: ActiveHermesPrompt,
        cause: unknown,
      ) {
        if (prompt.runtimeRequest.status === "pending") {
          prompt.runtimeRequest = {
            ...prompt.runtimeRequest,
            responseCapability: {
              type: "not_resumable",
              reason: "Hermes response requires verified recovery before another answer",
            },
          };
          yield* emit({
            type: "runtime_request.updated",
            driver: HERMES_PROVIDER,
            threadId: prompt.turn.input.threadId,
            runtimeRequest: prompt.runtimeRequest,
          });
        }
        return yield* protocolError("Hermes response outcome is uncertain", cause);
      });

      const expirePrompts = Effect.fnUntraced(function* (turn: ActiveHermesTurn) {
        for (const prompt of turn.prompts.values()) yield* updatePrompt(prompt, "expired");
      });

      const projectPrompt = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        raw: unknown,
        admissionId: string,
        reverified = false,
        publish: typeof emit = emit,
      ) {
        const receipt = turn.receipt;
        if (turn.replaying) return;
        if (!receipt) return;
        const kind = recordField(raw, "kind");
        const promptId = stringField(raw, "prompt_id");
        const generation = integerField(raw, "execution_generation");
        if (
          (kind !== "approval" && kind !== "clarify") ||
          !promptId ||
          receipt.status !== "started" ||
          receipt.admission_id !== admissionId ||
          receipt.execution_generation === null ||
          generation !== receipt.execution_generation
        ) {
          return yield* protocolError(
            "Hermes prompt does not match the provider-owned started turn",
          );
        }
        const existing = turn.prompts.get(promptId);
        if (existing) {
          if (existing.kind !== kind || existing.runtimeRequest.status !== "pending") return;
          // A live duplicate must not fence or rearm an in-flight response.
          if (!reverified || !existing.responding) return;
        }
        const interaction = yield* Effect.try({
          try: () => store.recordTextTurnInteraction(turn.inputId, admissionId, raw),
          catch: (cause) => protocolError("Could not journal Hermes prompt identity", cause),
        });
        if (interaction.state !== "pending") {
          if (existing) {
            existing.runtimeRequest = {
              ...existing.runtimeRequest,
              responseCapability: {
                type: "not_resumable",
                reason: "Hermes prompt is no longer open in durable state",
              },
            };
            yield* publish({
              type: "runtime_request.updated",
              driver: HERMES_PROVIDER,
              threadId: turn.input.threadId,
              runtimeRequest: existing.runtimeRequest,
            });
          }
          return;
        }
        const createdAt = yield* DateTime.now;
        const requestId = RuntimeRequestId.make(
          `runtime-request:hermes:${encodeURIComponent(turn.inputId)}:${encodeURIComponent(promptId)}`,
        );
        const nodeId = IdAllocator.derive.approvalNode({ requestId });
        const nativeItemRef = {
          driver: HERMES_PROVIDER,
          nativeId: promptId,
          strength: "strong" as const,
        };
        let runtimeRequest: OrchestrationV2RuntimeRequest;
        let item: OrchestrationV2TurnItem;
        const baseItem = {
          id: IdAllocator.derive.approvalTurnItem({ requestId }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef,
          parentItemId: null,
          ordinal: turn.input.providerTurnOrdinal * 100 + 3 + turn.prompts.size,
          status: "waiting" as const,
          startedAt: existing?.item.startedAt ?? createdAt,
          completedAt: null,
          updatedAt: createdAt,
        };
        if (kind === "approval") {
          const command = stringField(raw, "command");
          const rawChoices = recordField(raw, "choices");
          if (
            !command ||
            !Array.isArray(rawChoices) ||
            !rawChoices.every((v) => typeof v === "string")
          ) {
            return yield* protocolError("Invalid Hermes approval request");
          }
          const decisionFor = {
            once: "accept",
            session: "acceptForSession",
            always: "acceptAlways",
            deny: "decline",
          } as const;
          const options = rawChoices.map((choice) => {
            const decision = decisionFor[choice as keyof typeof decisionFor];
            return decision ? { decision, label: choice } : null;
          });
          if (options.some((option) => option === null)) {
            return yield* protocolError("Hermes approval contains an unsupported choice");
          }
          runtimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurn.id,
            status: "pending",
            nativeRequestRef: nativeItemRef,
            createdAt: existing?.runtimeRequest.createdAt ?? createdAt,
            resolvedAt: null,
            responseCapability: {
              type: "live",
              providerSessionId: turn.input.providerThread.providerSessionId!,
            },
            kind: "command",
          };
          item = {
            ...baseItem,
            title: null,
            type: "approval_request",
            requestId,
            requestKind: "command",
            prompt: command,
            options: options as NonNullable<
              Extract<OrchestrationV2TurnItem, { type: "approval_request" }>["options"]
            >,
          };
        } else {
          const question = stringField(raw, "question");
          const rawChoices = recordField(raw, "choices");
          if (
            !question ||
            !Array.isArray(rawChoices) ||
            !rawChoices.every((v) => typeof v === "string")
          ) {
            return yield* protocolError("Invalid Hermes clarification request");
          }
          runtimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurn.id,
            status: "pending",
            nativeRequestRef: nativeItemRef,
            createdAt: existing?.runtimeRequest.createdAt ?? createdAt,
            resolvedAt: null,
            responseCapability: {
              type: "live",
              providerSessionId: turn.input.providerThread.providerSessionId!,
            },
            kind: "user_input",
          };
          item = {
            ...baseItem,
            title: "User input",
            type: "user_input_request",
            requestId,
            questions: [
              {
                id: promptId,
                header: "Hermes",
                question,
                options: rawChoices.map((choice) => ({ label: choice, description: choice })),
                multiSelect: recordField(raw, "multi_select") === true,
              },
            ],
          };
        }
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          rootNodeId: turn.input.rootNodeId,
          kind: kind === "approval" ? "approval_request" : "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: existing?.node.startedAt ?? createdAt,
          completedAt: null,
        };
        const prompt: ActiveHermesPrompt = {
          turn,
          promptId,
          kind,
          node,
          item,
          runtimeRequest,
          responding: false,
        };
        turn.prompts.set(promptId, prompt);
        yield* publish({ type: "node.updated", driver: HERMES_PROVIDER, node });
        yield* publish({ type: "turn_item.updated", driver: HERMES_PROVIDER, turnItem: item });
        yield* publish({
          type: "runtime_request.updated",
          driver: HERMES_PROVIDER,
          threadId: turn.input.threadId,
          runtimeRequest,
        });
      });

      const projectFrame = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        frame: unknown,
        request?: ReturnType<typeof requestOn>,
      ) {
        if (stringField(frame, "session_id") !== turn.sessionId) return;
        const epoch = stringField(frame, "replay_epoch");
        const sequence = integerField(frame, "seq");
        const cursor = turn.cursor;
        if (!cursor || !epoch || sequence === undefined) {
          return yield* protocolError("Hermes event has no valid replay identity");
        }
        if (epoch === cursor.epoch && sequence <= cursor.sequence) return;
        if (epoch !== cursor.epoch || sequence !== cursor.sequence + 1) {
          return yield* protocolError("Hermes live event stream is not contiguous with replay");
        }
        turn.cursor = { epoch, sequence };
        const authorityEpoch = integerField(frame, "authority_epoch");
        if (authorityEpoch !== undefined && authorityEpoch !== turn.authorityEpoch) {
          return yield* protocolError("Hermes event authority does not match the active turn");
        }

        const type = stringField(frame, "type");
        const native = nativeThreads.get(turn.input.providerThread.id);
        if (type?.startsWith("plugin.")) {
          if (native) yield* projectPluginEvent(native, frame);
          return;
        }
        if (
          ![
            "message.start",
            "message.delta",
            "message.complete",
            "approval.request",
            "clarify.request",
            "approval.settled",
            "clarify.settled",
          ].includes(type ?? "")
        )
          return;
        const admissionId = stringField(frame, "admission_id");
        if (!admissionId) return yield* protocolError(`Hermes ${type} has no admission ID`);
        if (turn.receipt && admissionId !== turn.receipt.admission_id) {
          return yield* protocolError("Hermes event admission does not match the active turn");
        }
        if (turn.observedAdmissionId && admissionId !== turn.observedAdmissionId) {
          return yield* protocolError("Hermes replay contains more than one turn admission");
        }
        turn.observedAdmissionId = admissionId;
        const generation = integerField(frame, "execution_generation");
        if (generation !== undefined) {
          if (
            turn.receipt?.execution_generation != null &&
            generation !== turn.receipt.execution_generation
          ) {
            return yield* protocolError(
              "Hermes event execution generation does not match the receipt",
            );
          }
          if (turn.observedGeneration != null && generation !== turn.observedGeneration) {
            return yield* protocolError(
              "Hermes replay contains more than one execution generation",
            );
          }
          turn.observedGeneration = generation;
        }
        const payload = recordField(frame, "payload");
        if (type === "message.start") {
          if (request) yield* promoteStartedReceipt(turn, request);
          return;
        }
        if (type === "approval.request" || type === "clarify.request") {
          yield* projectPrompt(turn, payload, admissionId);
          return;
        }
        if (type === "approval.settled" || type === "clarify.settled") {
          const promptId = stringField(payload, "prompt_id");
          const prompt = promptId ? turn.prompts.get(promptId) : undefined;
          if (prompt) yield* updatePrompt(prompt, "resolved");
          return;
        }
        if (turn.completionStatus !== null) {
          return yield* protocolError("Hermes emitted output after message.complete");
        }
        if (type === "message.delta") {
          const delta = recordField(payload, "text");
          if (delta === null) return;
          if (typeof delta !== "string")
            return yield* protocolError("Invalid Hermes message.delta payload");
          turn.text += delta;
          if (turn.admitted) yield* emitAssistant(turn, turn.text, true);
          return;
        }
        const status = stringField(payload, "status");
        // Hermes v0.23.3's queued cancellation has no status or execution generation.
        if (
          recordField(payload, "status") === undefined &&
          stringField(payload, "outcome") === "cancelled" &&
          generation === undefined &&
          turn.observedGeneration === null &&
          turn.receipt?.execution_generation == null &&
          !turn.text
        ) {
          turn.completionStatus = "queued-cancelled";
          return;
        }
        if (status !== "complete" && status !== "interrupted" && status !== "error") {
          return yield* protocolError("Invalid Hermes message.complete status");
        }
        turn.finalText = stringField(payload, "text") ?? turn.text;
        turn.completionStatus = status;
      });

      const matchesPendingIdentity = (entry: unknown, inputId: string, admissionId: string) =>
        stringField(entry, "input_id") === inputId ||
        stringField(entry, "admission_id") === admissionId;
      const verifyResumeAdmission = (
        turn: ActiveHermesTurn,
        resumed: unknown,
        requireCanonicalSnapshot: boolean,
      ): void => {
        const receipt = turn.receipt;
        const pending = recordField(resumed, "pending");
        const prompts = recordField(resumed, "prompts");
        if (!receipt || receipt.status !== "started" || receipt.execution_generation === null) {
          turn.resumedPrompts = Array.isArray(prompts) ? prompts : null;
          return;
        }
        if (!Array.isArray(pending) || !Array.isArray(prompts)) {
          if (!requireCanonicalSnapshot && turn.prompts.size === 0 && prompts === undefined) {
            turn.resumedPrompts = [];
            return;
          }
          throw new Error("Hermes resume has no canonical pending prompt state");
        }
        const matches = pending.filter((entry) =>
          matchesPendingIdentity(entry, turn.inputId, receipt.admission_id),
        );
        if (
          matches.length !== 1 ||
          stringField(matches[0], "input_id") !== turn.inputId ||
          stringField(matches[0], "admission_id") !== receipt.admission_id ||
          stringField(matches[0], "status") !== "started" ||
          integerField(matches[0], "execution_generation") !== receipt.execution_generation ||
          integerField(matches[0], "authority_epoch") !== turn.authorityEpoch ||
          stringField(recordField(matches[0], "ref"), "session_id") !== turn.sessionId ||
          stringField(recordField(matches[0], "ref"), "profile_id") !== receipt.ref.profile_id
        ) {
          throw new Error("Hermes resume admission is foreign or ambiguous");
        }
        turn.resumedPrompts = prompts;
      };

      const reconcileResumedPrompts = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        resumed: unknown,
        requireCanonicalSnapshot = false,
        publish: typeof emit = emit,
      ) {
        // Terminal admissions are absent from pending; finalize verifies their exact receipt.
        if (turn.completionStatus !== null || turn.receipt?.status === "terminal") return;
        yield* Effect.try({
          try: () => verifyResumeAdmission(turn, resumed, requireCanonicalSnapshot),
          catch: (cause) => protocolError("Invalid Hermes pending prompt resume", cause),
        });
        if (!turn.resumedPrompts || !turn.receipt) return;
        const seen = new Set<string>();
        for (const raw of turn.resumedPrompts) {
          const promptId = stringField(raw, "prompt_id");
          if (!promptId || seen.has(promptId)) {
            return yield* protocolError("Hermes resumed prompts are ambiguous");
          }
          seen.add(promptId);
          yield* projectPrompt(turn, raw, turn.receipt.admission_id, true, publish);
        }
        for (const prompt of turn.prompts.values()) {
          if (prompt.runtimeRequest.status === "pending" && !seen.has(prompt.promptId)) {
            yield* updatePrompt(prompt, "expired");
          }
        }
      });

      const attach = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        connection: Effect.Success<typeof gateway.connection>,
        stored: HermesThreadRecord,
      ) {
        const request = requestOn(connection);
        yield* verifyTurnRuntime(request, stored);
        const events = yield* connection
          .subscribeEvents(turn.sessionId)
          .pipe(
            Effect.mapError((cause) =>
              protocolError("Could not subscribe to Hermes events", cause),
            ),
          );
        const resumed = yield* request("session.resume", {
          session_id: turn.sessionId,
          omit_messages: true,
        });
        const resumedId = yield* Effect.try({
          try: () => resumedSessionIdOf(resumed, stored.authorityEpoch),
          catch: (cause) => protocolError("Invalid Hermes session.resume response", cause),
        });
        const epoch = stringField(resumed, "replay_epoch");
        const sequence = integerField(resumed, "last_sequence");
        if (resumedId !== turn.sessionId || !epoch || sequence === undefined) {
          return yield* protocolError("Hermes resume did not return the canonical replay cursor");
        }
        turn.cursor = { epoch, sequence };
        return { request, events, resumed };
      });

      const recoverJournalOnlyTurn = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        stored: HermesThreadRecord,
        resumed: unknown,
        request: ReturnType<typeof requestOn>,
      ) {
        const pending = recordField(resumed, "pending");
        if (!Array.isArray(pending)) {
          return yield* protocolError("Hermes resume has no canonical pending admission state");
        }
        const matches = pending.filter((entry) => stringField(entry, "input_id") === turn.inputId);
        if (matches.length > 1) {
          return yield* protocolError("Hermes resume admission is ambiguous; refusing to resubmit");
        }
        if (matches.length === 1) {
          const receipt = yield* Effect.try({
            try: () => decodeTextTurnReceipt(matches[0]),
            catch: (cause) => protocolError("Invalid Hermes pending admission", cause),
          });
          if (!(
            (receipt.status === "started" && receipt.execution_generation !== null) ||
            (receipt.status === "queued" && receipt.execution_generation === null)
          )) {
            return yield* protocolError(
              "Hermes pending admission is not recoverable; refusing to resubmit",
            );
          }
          turn.receipt = receipt;
          yield* Effect.try({
            try: () => verifyResumeAdmission(turn, resumed, true),
            catch: (cause) => protocolError("Invalid Hermes pending prompt resume", cause),
          });
          yield* recordReceipt(turn, receipt);
          return receipt.status === "started";
        }
        // A submit failure is ambiguous: never retry it during journal-only recovery.
        yield* attachImage(request, turn.sessionId, turn.inputId);
        const raw = yield* request("prompt.submit", yield* promptSubmission(turn));
        const submitted = yield* Effect.try({
          try: () => decodeTextTurnReceipt(raw),
          catch: (cause) => protocolError("Invalid Hermes submit receipt", cause),
        });
        if (
          submitted.ref.session_id !== turn.sessionId ||
          submitted.ref.profile_id !== stored.profileId ||
          submitted.authority_epoch !== turn.authorityEpoch
        ) {
          return yield* protocolError("Hermes submit receipt does not match the recovering turn");
        }
        yield* recordReceipt(
          turn,
          submitted.status === "terminal" && submitted.result === undefined
            ? yield* readRecoveryTerminalReceipt(turn, request, submitted)
            : submitted,
        );
        return false;
      });
      const recover = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        stored: HermesThreadRecord,
      ) {
        turn.request = null;
        if (!turn.cursor) return yield* protocolError("Hermes recovery has no replay cursor");
        const connection = yield* gateway.connection.pipe(
          // A crashed Gateway can be briefly offline before its successor is ready.
          Effect.retry({
            schedule: Schedule.spaced("1 second"),
            times: 12,
            while: (gatewayError) => {
              const transportCause = gatewayError.cause;
              return (
                integerField(transportCause, "status") === 503 ||
                stringField(transportCause, "code") === "ECONNREFUSED" ||
                stringField(recordField(transportCause, "cause"), "code") === "ECONNREFUSED"
              );
            },
          }),
          Effect.timeout("15 seconds"),
          Effect.mapError((cause) =>
            protocolError("Could not reacquire canonical Hermes connection", cause),
          ),
        );
        const request = requestOn(connection);
        const runtime = yield* describe(request);
        if (
          runtime.profile_id !== stored.profileId ||
          runtime.instance_id !== stored.instanceId ||
          runtime.authority_epoch !== stored.authorityEpoch ||
          principalId !== stored.principalId
        ) {
          yield* recoverRestarted(turn, stored, connection, runtime);
          return { request, events: Stream.empty, resumed: null };
        }
        const events = yield* connection
          .subscribeEvents(turn.sessionId)
          .pipe(
            Effect.mapError((cause) =>
              protocolError("Could not resubscribe to Hermes events", cause),
            ),
          );
        const replayed = yield* connection
          .replayEvents(turn.sessionId, turn.cursor)
          .pipe(
            Effect.mapError((cause) =>
              protocolError("Hermes replay failed; refusing to re-execute", cause),
            ),
          );
        turn.replaying = true;
        for (const frame of replayed) yield* projectFrame(turn, frame);
        turn.replaying = false;
        const resumed = yield* request("session.resume", {
          session_id: turn.sessionId,
          omit_messages: true,
        });
        const resumedId = yield* Effect.try({
          try: () => resumedSessionIdOf(resumed, stored.authorityEpoch),
          catch: (cause) => protocolError("Invalid Hermes recovery resume response", cause),
        });
        if (
          resumedId !== turn.sessionId ||
          stringField(resumed, "replay_epoch") !== turn.cursor.epoch ||
          (integerField(resumed, "last_sequence") ?? -1) < turn.cursor.sequence
        ) {
          return yield* protocolError("Hermes resume is not contiguous with the recovered replay");
        }
        yield* recoverAbsentPendingReceipt(turn, resumed, request);
        yield* promoteStartedReceipt(turn, request);
        yield* reconcileResumedPrompts(turn, resumed);
        turn.request = request;
        return { request, events, resumed };
      });

      const recoverRestarted = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        stored: HermesThreadRecord,
        connection: Effect.Success<typeof gateway.connection>,
        runtime: RuntimeDescription,
      ) {
        if (
          runtime.profile_id !== stored.profileId ||
          principalId !== stored.principalId ||
          runtime.authority_epoch <= stored.authorityEpoch ||
          runtime.instance_id === stored.instanceId
        ) {
          return yield* protocolError("Hermes restart is not a verified later authority");
        }
        const request = requestOn(connection);
        const resumed = yield* request("session.resume", {
          session_id: turn.sessionId,
          omit_messages: true,
        });
        const original = yield* Effect.try({
          try: () => store.getTextTurnReceipt(turn.inputId),
          catch: (cause) => protocolError("Could not read the journaled Hermes admission", cause),
        });
        if (
          !original ||
          original.status !== "started" ||
          original.execution_generation === null ||
          (yield* Effect.try({
            try: () => resumedSessionIdOf(resumed, runtime.authority_epoch),
            catch: (cause) => protocolError("Invalid Hermes restart resume response", cause),
          })) !== turn.sessionId
        ) {
          return yield* protocolError("Hermes restart has no exact started admission");
        }
        turn.receipt = original;
        const resumedPrompts = recordField(resumed, "prompts");
        const readReceipt = (raw: unknown) =>
          Effect.try({
            try: () => {
              const receipt = decodeTextTurnReceipt(raw);
              if (
                receipt.ref.session_id !== original.ref.session_id ||
                receipt.ref.profile_id !== original.ref.profile_id ||
                receipt.authority_epoch !== original.authority_epoch ||
                receipt.admission_id !== original.admission_id ||
                receipt.execution_generation !== original.execution_generation ||
                receipt.sequence !== original.sequence
              ) {
                throw new Error("Hermes restart receipt has the wrong wire identity");
              }
              return receipt;
            },
            catch: (cause) => protocolError("Invalid Hermes restart receipt", cause),
          });
        let receipt = yield* readReceipt(
          yield* request("prompt.receipt", {
            session_id: turn.sessionId,
            admission_id: original.admission_id,
            include_result: true,
          }),
        );
        const oldPrompts = [...turn.prompts.values()].filter(
          (prompt) => prompt.runtimeRequest.status === "pending",
        );
        const alreadyTerminal = receipt.status === "terminal";
        if (!alreadyTerminal) {
          const admissions = recordField(resumed, "pending");
          const matches = Array.isArray(admissions)
            ? admissions.filter((entry) => stringField(entry, "input_id") === turn.inputId)
            : [];
          const match = matches[0];
          const exactAdmission =
            Array.isArray(resumedPrompts) &&
            resumedPrompts.length === 0 &&
            matches.length === 1 &&
            stringField(match, "admission_id") === receipt.admission_id &&
            stringField(match, "status") === receipt.status &&
            integerField(match, "execution_generation") === receipt.execution_generation &&
            integerField(match, "authority_epoch") === receipt.authority_epoch &&
            integerField(match, "sequence") === receipt.sequence &&
            stringField(recordField(match, "ref"), "session_id") === receipt.ref.session_id &&
            stringField(recordField(match, "ref"), "profile_id") === receipt.ref.profile_id;
          if (receipt.status === "unknown" && oldPrompts.length === 0 && exactAdmission) {
            // An ordinary lost turn may still need an external discard if automatic cleanup fails.
            ordinaryLostTurns.add(turn.inputId);
          }
          if (
            !exactAdmission ||
            oldPrompts.length > 1 ||
            (oldPrompts.length === 0 && receipt.status !== "unknown")
          ) {
            return yield* protocolError(
              `${restartRecoveryPending}: no exact lost Hermes prompt and admission`,
            );
          }
        }
        const cleanupStatus = receipt.status;
        for (let attempt = 0; attempt < 2 && receipt.status !== "terminal"; attempt += 1) {
          if (
            receipt.status !== cleanupStatus ||
            (receipt.status !== "started" && receipt.status !== "unknown")
          ) {
            return yield* protocolError(
              `${restartRecoveryPending}: Hermes admission is unresolved: ${receipt.status}`,
            );
          }
          const method =
            receipt.status === "started" ? "session.interrupt" : "prompt.resolve_unknown";
          const params =
            receipt.status === "started"
              ? {
                  session_id: turn.sessionId,
                  execution_generation: original.execution_generation,
                }
              : {
                  session_id: turn.sessionId,
                  admission_id: original.admission_id,
                  execution_generation: original.execution_generation,
                };
          const cleaned = yield* Effect.result(request(method, params));
          if (cleaned._tag === "Success") {
            if (method === "prompt.resolve_unknown") {
              yield* readReceipt(cleaned.success);
            } else {
              const handle = cleaned.success;
              const ref = recordField(handle, "ref");
              if (
                stringField(ref, "session_id") !== turn.sessionId ||
                stringField(ref, "profile_id") !== original.ref.profile_id ||
                stringField(handle, "instance_id") !== runtime.instance_id ||
                integerField(handle, "authority_epoch") !== runtime.authority_epoch ||
                integerField(handle, "execution_generation") !== original.execution_generation
              ) {
                return yield* protocolError("Hermes restart interrupted a different authority");
              }
            }
          }
          // A lost cleanup response is resolved by an exact receipt read before any bounded retry.
          receipt = yield* readReceipt(
            yield* request("prompt.receipt", {
              session_id: turn.sessionId,
              admission_id: original.admission_id,
              include_result: true,
            }),
          );
        }
        if (receipt.status !== "terminal" || !receipt.outcome) {
          return yield* protocolError(
            `${restartRecoveryPending}: cleanup did not reach a terminal receipt`,
          );
        }
        const terminal = yield* Effect.try({
          try: () =>
            store.migrateTextTurnAuthority(
              {
                threadId: turn.input.threadId,
                inputId: turn.inputId,
                profileId: stored.profileId,
                principalId: stored.principalId,
                instanceId: runtime.instance_id,
                authorityEpoch: runtime.authority_epoch,
              },
              receipt,
            ),
          catch: (cause) => protocolError("Could not durably settle the Hermes restart", cause),
        });
        turn.receipt = terminal;
        ordinaryLostTurns.delete(turn.inputId);
        if (alreadyTerminal || terminal.outcome !== "interrupted") {
          turn.completionStatus = null;
          turn.finalText = null;
          yield* finalize(turn, request);
          return;
        }
        const reason =
          oldPrompts.length > 0
            ? "Hermes restarted while waiting for approval or clarification."
            : "Hermes restarted before this turn completed.";
        const message =
          `gateway_restart_lost_prompt: ${reason} ` +
          "The old admission was interrupted and the original prompt was not re-executed.";
        yield* emitFailure(turn, message, "reusable", message);
      });

      const reconcileDiscardedBeforeReservation = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        stored: HermesThreadRecord,
        reservationCause: unknown,
      ) {
        const failure = (cause: unknown) =>
          protocolError("Could not reserve exact Hermes turn input", cause);
        const candidates = yield* Effect.try({
          try: () =>
            store.getUnresolvedTextTurns({
              threadId: turnInput.threadId,
              sessionId: stored.sessionId!,
              profileId: stored.profileId,
              principalId: stored.principalId,
            }),
          catch: failure,
        });
        const original =
          candidates.length === 1 && ordinaryLostTurns.has(candidates[0]!.inputId)
            ? candidates[0]!.receipt
            : null;
        if (
          !original ||
          original.status !== "started" ||
          original.execution_generation === null ||
          original.authority_epoch !== stored.authorityEpoch ||
          original.ref.session_id !== stored.sessionId ||
          original.ref.profile_id !== stored.profileId
        ) {
          return yield* failure(reservationCause);
        }

        const connection = yield* gateway.connection.pipe(Effect.mapError(failure));
        const request = requestOn(connection);
        const runtime = yield* describe(request).pipe(Effect.mapError(failure));
        if (
          runtime.profile_id !== stored.profileId ||
          principalId !== stored.principalId ||
          runtime.authority_epoch <= stored.authorityEpoch ||
          runtime.instance_id === stored.instanceId
        ) {
          return yield* failure(reservationCause);
        }
        const resumed = yield* request("session.resume", {
          session_id: stored.sessionId,
          omit_messages: true,
        }).pipe(Effect.mapError(failure));
        const resumedId = yield* Effect.try({
          try: () => resumedSessionIdOf(resumed, runtime.authority_epoch),
          catch: failure,
        });
        const pending = recordField(resumed, "pending");
        if (
          resumedId !== stored.sessionId ||
          integerField(resumed, "execution_generation") !== original.execution_generation ||
          !Array.isArray(pending) ||
          pending.length !== 0
        ) {
          return yield* failure(new Error("Hermes discard resume is not exact and quiescent"));
        }
        const raw = yield* request("prompt.receipt", {
          session_id: stored.sessionId,
          admission_id: original.admission_id,
          include_result: true,
        }).pipe(Effect.mapError(failure));
        const receipt = yield* Effect.try({
          try: () => {
            const decoded = decodeTextTurnReceipt(raw);
            if (
              decoded.status !== "terminal" ||
              !decoded.outcome ||
              decoded.ref.session_id !== original.ref.session_id ||
              decoded.ref.profile_id !== original.ref.profile_id ||
              decoded.authority_epoch !== original.authority_epoch ||
              decoded.admission_id !== original.admission_id ||
              decoded.execution_generation !== original.execution_generation ||
              decoded.sequence !== original.sequence
            ) {
              throw new Error("Hermes discard receipt does not match the original admission");
            }
            return decoded;
          },
          catch: failure,
        });
        return yield* Effect.try({
          try: () => {
            store.migrateTextTurnAuthority(
              {
                threadId: turnInput.threadId,
                inputId: candidates[0]!.inputId,
                profileId: stored.profileId,
                principalId: stored.principalId,
                instanceId: runtime.instance_id,
                authorityEpoch: runtime.authority_epoch,
              },
              receipt,
            );
            ordinaryLostTurns.delete(candidates[0]!.inputId);
            const migrated = store.get(turnInput.threadId);
            if (!migrated) throw new Error("Hermes discarded turn migration lost the session");
            return migrated;
          },
          catch: failure,
        });
      });
      const readHermesImage = Effect.fnUntraced(function* (
        attachment: ProviderAdapter.ProviderAdapterTurnMessage["attachments"][number],
      ) {
        const isImage = isProviderNativeImageAttachment(attachment);
        const video = isImage ? null : resolveHermesVideoAttachment(attachment);
        if (!isImage && video === null) {
          return yield* protocolError(
            HERMES_UNSUPPORTED_ATTACHMENT_DETAIL,
            undefined,
            "unsupported_attachment",
          );
        }
        const maxBytes = isImage
          ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
          : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
        if (attachment.sizeBytes > maxBytes) {
          return yield* protocolError(
            isImage
              ? "Hermes image exceeds the 10 MiB T3 limit"
              : "Hermes video exceeds the 50 MiB T3 limit",
            undefined,
            "attachment_too_large",
          );
        }
        const path = input.resolveAttachmentPath?.(attachment);
        if (!path) {
          return yield* protocolError(
            isImage ? "Hermes image attachment is missing" : "Hermes video attachment is missing",
            undefined,
            "attachment_unreadable",
          );
        }
        return yield* Effect.tryPromise({
          try: async () => {
            const file = await NodeFS.promises.open(path, "r");
            try {
              const stat = await file.stat();
              if (
                !stat.isFile() ||
                stat.size < 1 ||
                stat.size > maxBytes ||
                stat.size !== attachment.sizeBytes
              ) {
                throw new Error("Hermes attachment size does not match its declared size");
              }
              const buffer = Buffer.alloc(stat.size + 1);
              const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
              if (bytesRead !== stat.size) {
                throw new Error("Hermes attachment changed or exceeds its declared size");
              }
              const diskName = NodePath.basename(path);
              const filename =
                video === null || NodePath.extname(diskName).toLowerCase() === video.extension
                  ? diskName
                  : `${NodePath.parse(diskName).name || attachment.id}${video.extension}`;
              const mime: HermesAttachmentMime =
                video === null ? (attachment.mimeType as HermesImageMime) : video.mime;
              return {
                attachmentId: attachment.id,
                filename,
                mime,
                contentBase64: buffer.subarray(0, bytesRead).toString("base64"),
              };
            } finally {
              await file.close();
            }
          },
          catch: (cause) =>
            protocolError(
              isImage
                ? "Could not read the bounded Hermes image"
                : "Could not read the bounded Hermes video",
              cause,
              "attachment_unreadable",
            ),
        });
      });

      const readHermesImages = Effect.fnUntraced(function* (
        attachments: ReadonlyArray<
          ProviderAdapter.ProviderAdapterTurnMessage["attachments"][number]
        >,
      ) {
        return yield* Effect.forEach(attachments, readHermesImage);
      });

      const attachImage = Effect.fnUntraced(function* (
        request: ReturnType<typeof requestOn>,
        sessionId: string,
        inputId: string,
      ) {
        const pending = yield* Effect.try({
          try: () => store.getPendingImages(inputId),
          catch: (cause) => protocolError("Could not read the durable Hermes image", cause),
        });
        for (const item of pending) {
          if (item.uploadClaimed) {
            return yield* protocolError(
              "Hermes image attach has an ambiguous prior result; refusing a duplicate upload",
            );
          }
          const contentBase64 = item.contentBase64;
          const bytes = Buffer.from(contentBase64, "base64");
          const isImage = isHermesImageMime(item.mime);
          const maxBytes = isImage
            ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
            : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
          if (bytes.length < 1 || bytes.length > maxBytes) {
            return yield* protocolError("Hermes durable attachment bytes are invalid");
          }
          yield* Effect.try({
            try: () => store.claimPendingImage(inputId, item.attachmentId),
            catch: (cause) =>
              protocolError("Could not claim the durable Hermes attachment upload", cause),
          });
          if (isImage) {
            const raw = yield* request("image.attach_bytes", {
              session_id: sessionId,
              content_base64: contentBase64,
              filename: item.filename,
            });
            const result = yield* Effect.try({
              try: () => decodeImageAttachResult(raw),
              catch: (cause) =>
                protocolError("Hermes returned an invalid image.attach_bytes response", cause),
            });
            if (result.bytes !== bytes.length) {
              return yield* protocolError("Hermes image attachment byte count does not match");
            }
            if (result.mime !== item.mime) {
              return yield* protocolError("Hermes image attachment MIME does not match");
            }
            yield* Effect.try({
              try: () =>
                store.recordAttachedImage({
                  inputId,
                  attachmentId: item.attachmentId,
                  path: result.path,
                  mime: result.mime,
                  bytes: bytes.length,
                }),
              catch: (cause) =>
                protocolError("Could not journal the Hermes attachment identity", cause),
            });
          } else {
            const raw = yield* request("media.attach_bytes", {
              session_id: sessionId,
              content_base64: contentBase64,
              filename: item.filename,
            }).pipe(
              Effect.catchIf(isHermesMethodNotFoundError, (cause) =>
                Effect.try({
                  try: () => store.discardUnsubmittedTextTurn(inputId),
                  catch: (discardCause) =>
                    protocolError("Could not discard rejected Hermes video turn", discardCause),
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      protocolError(
                        "Hermes server does not support video attachments (media.attach_bytes unavailable)",
                        cause,
                        "unsupported_attachment",
                      ),
                    ),
                  ),
                ),
              ),
            );
            const result = yield* Effect.try({
              try: () => decodeMediaAttachResult(raw),
              catch: (cause) =>
                protocolError("Hermes returned an invalid media.attach_bytes response", cause),
            });
            if (result.bytes !== bytes.length) {
              return yield* protocolError("Hermes media attachment byte count does not match");
            }
            const ext = NodePath.extname(item.filename).toLowerCase();
            const mimeMatches =
              result.mime === item.mime
                ? result.kind === undefined || result.kind === "video"
                : result.kind === "audio" &&
                  ext.length > 1 &&
                  result.mime === `audio/${ext.slice(1)}`;
            if (!mimeMatches) {
              return yield* protocolError("Hermes media attachment MIME does not match");
            }
            yield* Effect.try({
              try: () =>
                store.recordAttachedImage({
                  inputId,
                  attachmentId: item.attachmentId,
                  path: result.path,
                  mime: result.mime as HermesAttachmentMime,
                  bytes: bytes.length,
                }),
              catch: (cause) =>
                protocolError("Could not journal the Hermes attachment identity", cause),
            });
          }
        }
      });

      const promptSubmission = Effect.fnUntraced(function* (turn: ActiveHermesTurn) {
        const state = yield* Effect.try({
          try: () => ({
            pending: store.getPendingImages(turn.inputId),
            attached: store.getAttachedImages(turn.inputId),
          }),
          catch: (cause) => protocolError("Could not read the durable Hermes image", cause),
        });
        if (state.pending.length > 0) {
          return yield* protocolError("Hermes prompt submission still has unattached images");
        }
        return state.attached.length > 0
          ? {
              ...turn.submission,
              attachments: state.attached.map((image) => ({
                path: image.path,
                mime: image.mime,
              })),
            }
          : turn.submission;
      });

      const recordReceipt = Effect.fnUntraced(function* (turn: ActiveHermesTurn, raw: unknown) {
        const decoded = yield* Effect.try({
          try: () => decodeTextTurnReceipt(raw),
          catch: (cause) =>
            protocolError("Hermes returned an invalid or foreign turn receipt", cause),
        });
        if (
          (turn.observedAdmissionId && decoded.admission_id !== turn.observedAdmissionId) ||
          (turn.observedGeneration != null &&
            decoded.execution_generation !== turn.observedGeneration)
        ) {
          return yield* protocolError("Hermes receipt does not match the replayed turn");
        }
        const receipt = yield* Effect.try({
          try: () => store.recordTextTurnReceipt(turn.inputId, decoded),
          catch: (cause) =>
            protocolError("Hermes returned an invalid or foreign turn receipt", cause),
        });
        turn.receipt = receipt;
        return receipt;
      });

      const readRecoveryTerminalReceipt = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        request: ReturnType<typeof requestOn>,
        original: ReturnType<typeof decodeTextTurnReceipt>,
      ) {
        const raw = yield* request("prompt.receipt", {
          session_id: turn.sessionId,
          admission_id: original.admission_id,
          include_result: true,
        });
        const receipt = yield* Effect.try({
          try: () => decodeTextTurnReceipt(raw),
          catch: (cause) => protocolError("Invalid Hermes recovery receipt", cause),
        });
        if (
          receipt.status !== "terminal" ||
          !["completed", "interrupted", "cancelled", "failed"].includes(receipt.outcome ?? "")
        ) {
          return yield* protocolError(
            "Hermes recovery did not return a supported terminal receipt",
          );
        }
        if (
          receipt.ref.session_id !== original.ref.session_id ||
          receipt.ref.profile_id !== original.ref.profile_id ||
          receipt.authority_epoch !== original.authority_epoch ||
          receipt.admission_id !== original.admission_id ||
          receipt.execution_generation !== original.execution_generation ||
          receipt.sequence !== original.sequence ||
          (original.status === "terminal" && receipt.outcome !== original.outcome)
        ) {
          return yield* protocolError(
            "Hermes recovery receipt does not match the original admission",
          );
        }
        return receipt;
      });
      const recoverAbsentPendingReceipt = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        resumed: unknown,
        request: ReturnType<typeof requestOn>,
      ) {
        const original = turn.receipt;
        if (turn.completionStatus !== null || original?.status !== "started") return;
        const pending = recordField(resumed, "pending");
        if (
          !Array.isArray(pending) ||
          pending.some((entry) =>
            matchesPendingIdentity(entry, turn.inputId, original.admission_id),
          )
        ) {
          return;
        }
        const receipt = yield* readRecoveryTerminalReceipt(turn, request, original);
        yield* recordReceipt(turn, receipt);
      });

      const promoteStartedReceipt = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        request: ReturnType<typeof requestOn>,
      ) {
        const queued = turn.receipt;
        if (queued?.status !== "queued" || turn.observedGeneration == null) return;
        const raw = yield* request("prompt.receipt", {
          session_id: turn.sessionId,
          admission_id: queued.admission_id,
          include_result: true,
        });
        const receipt = yield* Effect.try({
          try: () => decodeTextTurnReceipt(raw),
          catch: (cause) => protocolError("Invalid Hermes started receipt", cause),
        });
        if (
          (receipt.status !== "started" && receipt.status !== "terminal") ||
          receipt.execution_generation !== turn.observedGeneration
        ) {
          return yield* protocolError("Hermes started receipt does not match the execution event");
        }
        yield* recordReceipt(turn, receipt);
      });

      const emitFailure = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        cause: unknown,
        threadDisposition: "reusable" | "broken",
        message?: string,
      ) {
        if (turn.settled) return;
        yield* expirePrompts(turn);
        const occurredAt = yield* DateTime.now;
        const failure: OrchestrationV2ProviderFailure = makeProviderFailure({
          cause,
          class: "provider_error",
          message,
          retryable: false,
        });
        const failureItemOrdinal = turn.input.providerTurnOrdinal * 100 + 2;
        yield* emit({
          type: "provider_turn.updated",
          driver: HERMES_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: currentProviderTurn(turn, "failed", occurredAt),
        });
        yield* emit({
          type: "provider_thread.updated",
          driver: HERMES_PROVIDER,
          providerThread: { ...turn.input.providerThread, status: "idle", updatedAt: occurredAt },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: HERMES_PROVIDER,
          turnItem: makeProviderFailureTurnItem({
            driver: HERMES_PROVIDER,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.input.rootNodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            itemOrdinal: failureItemOrdinal,
            failure,
            occurredAt,
          }),
        });
        turn.settled = true;
        yield* emit({
          type: "turn.terminal",
          driver: HERMES_PROVIDER,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          runOrdinal: turn.input.runOrdinal,
          failureItemOrdinal,
          status: "failed",
          failure,
          threadDisposition,
        });
      });

      const finalize = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        request: ReturnType<typeof requestOn>,
      ) {
        if (turn.settled) return;
        yield* expirePrompts(turn);
        const receipt =
          turn.receipt?.status === "terminal"
            ? turn.receipt
            : yield* recordReceipt(
                turn,
                yield* request("prompt.receipt", {
                  session_id: turn.sessionId,
                  admission_id: turn.receipt!.admission_id,
                  include_result: true,
                }),
              );
        if (receipt.status !== "terminal" || !receipt.outcome) {
          return yield* protocolError("Hermes message.complete has no terminal receipt");
        }
        yield* Effect.try({
          try: () => store.clearPendingImage(turn.inputId),
          catch: (cause) => protocolError("Could not clear the durable Hermes image", cause),
        });
        const completionStatus =
          receipt.outcome === "completed"
            ? "complete"
            : receipt.outcome === "interrupted"
              ? "interrupted"
              : receipt.outcome === "cancelled"
                ? "queued-cancelled"
                : "error";
        if (turn.completionStatus && completionStatus !== turn.completionStatus) {
          return yield* protocolError(
            "Hermes message.complete status does not match the terminal receipt",
          );
        }
        const finalText = turn.finalText ?? stringField(receipt.result, "final_response");
        if (finalText || turn.text) {
          yield* emitAssistant(turn, finalText ?? turn.text, false);
        }
        const completedAt = yield* DateTime.now;
        if (receipt.outcome === "failed") {
          yield* emitFailure(
            turn,
            stringField(receipt.result, "error") ?? "Hermes turn failed",
            "reusable",
          );
          return;
        }
        const status =
          receipt.outcome === "completed"
            ? "completed"
            : receipt.outcome === "cancelled" || receipt.outcome === "interrupted"
              ? "cancelled"
              : null;
        if (!status)
          return yield* protocolError(`Unsupported Hermes turn outcome: ${receipt.outcome}`);
        yield* emit({
          type: "provider_turn.updated",
          driver: HERMES_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: currentProviderTurn(turn, status, completedAt),
        });
        yield* emit({
          type: "provider_thread.updated",
          driver: HERMES_PROVIDER,
          providerThread: { ...turn.input.providerThread, status: "idle", updatedAt: completedAt },
        });
        yield* emit({
          type: "turn.terminal",
          driver: HERMES_PROVIDER,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          runOrdinal: turn.input.runOrdinal,
          status,
          failure: null,
          threadDisposition: "reusable",
        });
        turn.settled = true;
      });

      const monitor = Effect.fnUntraced(function* (
        turn: ActiveHermesTurn,
        stored: HermesThreadRecord,
        initial: {
          request: ReturnType<typeof requestOn>;
          events: Stream.Stream<unknown, HermesGatewayError>;
        },
      ) {
        let attached = initial;
        let recovered = false;
        while (!turn.settled) {
          if (turn.receipt?.status === "terminal" || turn.completionStatus !== null) {
            yield* finalize(turn, attached.request);
            break;
          }
          const result = yield* Stream.runForEachWhile(attached.events, (frame) =>
            Effect.gen(function* () {
              yield* projectFrame(turn, frame, attached.request);
              if (turn.completionStatus !== null) {
                yield* finalize(turn, attached.request);
                return false;
              }
              return true;
            }),
          ).pipe(Effect.result);
          if (turn.settled) break;
          if (result._tag === "Failure") {
            if (result.failure._tag !== "HermesGatewayError") return yield* result.failure;
            if (recovered)
              return yield* protocolError(
                "Hermes stream disconnected again after replay",
                result.failure,
              );
            recovered = true;
            attached = yield* recover(turn, stored);
          } else {
            return yield* protocolError("Hermes event stream ended before the turn settled");
          }
        }
      });
      const pluginRequest = Effect.fn("HermesAdapterV2.pluginRequest")(function* (
        providerThread: OrchestrationV2ProviderThread,
      ) {
        if (!settings.pluginsEnabled || !settings.pluginRpcEnabled) {
          return yield* protocolError("Hermes plugin RPC is disabled");
        }
        const { request, sessionId, runtime } = yield* verifiedPluginRequest(providerThread);
        if (!runtime.capabilities.includes("plugin-rpc-v1")) {
          return yield* protocolError("Hermes runtime does not support plugin RPC");
        }
        return { request, sessionId };
      });
      const hermesPlugins: ProviderAdapter.ProviderAdapterHermesPlugins = {
        listTools: Effect.fn("HermesAdapterV2.listPluginTools")(function* ({ providerThread }) {
          if (!settings.pluginsEnabled) {
            return yield* protocolError("Hermes plugins are disabled");
          }
          const { request, sessionId } = yield* verifiedPluginRequest(providerThread);
          const raw = yield* request("tools.show", { session_id: sessionId });
          const decoded = yield* decodeHermesToolsShow(raw).pipe(
            Effect.mapError((cause) => protocolError("Invalid Hermes tools.show response", cause)),
          );
          return decoded.sections.flatMap((section) =>
            section.tools.map((tool) => ({ ...tool, toolset: section.name })),
          );
        }),
        invoke: Effect.fn("HermesAdapterV2.invokePlugin")(function* ({
          providerThread,
          method,
          params,
        }) {
          if (
            method.length > 200 ||
            !/^plugin\.[a-z0-9_-]{1,64}\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(method)
          ) {
            return yield* protocolError("Invalid Hermes plugin method");
          }
          if (typeof params !== "object" || params === null || Array.isArray(params)) {
            return yield* protocolError("Hermes plugin parameters must be an object");
          }
          const { request, sessionId } = yield* pluginRequest(providerThread);
          return yield* request(method, {
            ...(params as Record<string, unknown>),
            session_id: sessionId,
          });
        }),
      };
      const reconcileUnresolvedTurnsBeforeReplace = Effect.fnUntraced(function* (
        request: ReturnType<typeof requestOn>,
        runtime: RuntimeDescription,
        identity: Omit<HermesThreadRecord, "requestId" | "sessionId">,
      ) {
        const hasActiveTurn = () => {
          const active = activeTurns.get(identity.threadId);
          return active !== undefined && !active.settled;
        };
        if (hasActiveTurn()) return;
        const existing = yield* Effect.try({
          try: () => store.get(identity.threadId),
          catch: (cause) => protocolError("Could not read durable Hermes session mapping", cause),
        });
        if (!existing?.sessionId) return;
        const isSameAuthority =
          runtime.instance_id === existing.instanceId &&
          runtime.authority_epoch === existing.authorityEpoch;
        const isNewerAuthority =
          runtime.instance_id !== existing.instanceId &&
          runtime.authority_epoch > existing.authorityEpoch;
        if (
          existing.profileId !== identity.profileId ||
          existing.principalId !== identity.principalId ||
          (!isSameAuthority && !isNewerAuthority)
        ) {
          return;
        }
        const sessionId = existing.sessionId;
        const unresolved = yield* Effect.try({
          try: () =>
            store.getUnresolvedTextTurns({
              threadId: identity.threadId,
              sessionId,
              profileId: existing.profileId,
              principalId: existing.principalId,
            }),
          catch: (cause) => protocolError("Could not read unresolved Hermes turns", cause),
        });
        if (unresolved.length === 0) return;

        const resumeResult = yield* Effect.result(
          request("session.resume", {
            session_id: sessionId,
            omit_messages: true,
          }),
        );
        if (hasActiveTurn()) return;
        if (resumeResult._tag === "Failure") {
          if (isHermesSessionNotFoundError(resumeResult.failure)) {
            yield* Effect.try({
              try: () => {
                store.retireMissingSessionTurns({
                  threadId: identity.threadId,
                  sessionId,
                  profileId: existing.profileId,
                  principalId: existing.principalId,
                });
                for (const turn of unresolved) {
                  ordinaryLostTurns.delete(turn.inputId);
                }
              },
              catch: (cause) =>
                protocolError("Could not retire turns for missing Hermes session", cause),
            });
            return;
          }
          return yield* resumeResult.failure;
        }

        const resumed = resumeResult.success;
        const resumedId = yield* Effect.try({
          try: () => resumedSessionIdOf(resumed, runtime.authority_epoch),
          catch: (cause) => protocolError("Invalid Hermes session.resume response", cause),
        });
        if (resumedId !== sessionId) {
          return yield* protocolError("Hermes session.resume returned a different session");
        }

        const pending = recordField(resumed, "pending");
        const verifyMatchingReceipt = (original: HermesTextTurnReceipt, raw: unknown) =>
          Effect.try({
            try: () => {
              const receipt = decodeTextTurnReceipt(raw);
              if (
                receipt.ref.session_id !== original.ref.session_id ||
                receipt.ref.profile_id !== original.ref.profile_id ||
                receipt.authority_epoch !== original.authority_epoch ||
                receipt.admission_id !== original.admission_id ||
                receipt.sequence !== original.sequence ||
                (original.execution_generation !== null &&
                  receipt.execution_generation !== original.execution_generation)
              ) {
                throw new Error("Hermes reconciliation receipt has the wrong wire identity");
              }
              return receipt;
            },
            catch: (cause) => protocolError("Invalid Hermes reconciliation receipt", cause),
          });

        const readVerifiedReceipt = Effect.fnUntraced(function* (original: HermesTextTurnReceipt) {
          const raw = yield* request("prompt.receipt", {
            session_id: sessionId,
            admission_id: original.admission_id,
            include_result: true,
          });
          return yield* verifyMatchingReceipt(original, raw);
        });

        const cleanupStaleReceipt = Effect.fnUntraced(function* (initial: HermesTextTurnReceipt) {
          let current = initial;
          for (let attempt = 0; attempt < 2 && current.status !== "terminal"; attempt += 1) {
            if (hasActiveTurn()) return null;
            if (
              current.execution_generation === null ||
              (current.status !== "unknown" &&
                !(
                  current.status === "started" &&
                  isNewerAuthority &&
                  runtime.authority_epoch > current.authority_epoch
                ))
            ) {
              break;
            }
            const method =
              current.status === "started" ? "session.interrupt" : "prompt.resolve_unknown";
            const params =
              current.status === "started"
                ? {
                    session_id: sessionId,
                    execution_generation: current.execution_generation,
                  }
                : {
                    session_id: sessionId,
                    admission_id: current.admission_id,
                    execution_generation: current.execution_generation,
                  };
            const cleaned = yield* Effect.result(request(method, params));
            if (hasActiveTurn()) return null;
            if (cleaned._tag === "Success") {
              if (method === "prompt.resolve_unknown") {
                yield* verifyMatchingReceipt(current, cleaned.success);
              } else {
                const handle = cleaned.success;
                const ref = recordField(handle, "ref");
                if (
                  stringField(ref, "session_id") !== sessionId ||
                  stringField(ref, "profile_id") !== current.ref.profile_id ||
                  stringField(handle, "instance_id") !== runtime.instance_id ||
                  integerField(handle, "authority_epoch") !== runtime.authority_epoch ||
                  integerField(handle, "execution_generation") !== current.execution_generation
                ) {
                  return yield* protocolError(
                    "Hermes replacement interrupted a different authority",
                  );
                }
              }
            }
            current = yield* readVerifiedReceipt(current);
            if (hasActiveTurn()) return null;
          }
          return current;
        });

        for (const turn of unresolved) {
          if (hasActiveTurn()) return;
          let candidateReceipt = turn.receipt;
          if (candidateReceipt === null) {
            if (!Array.isArray(pending)) {
              return yield* protocolError("Hermes resume has no canonical pending admission state");
            }
            const decodedPending = yield* Effect.try({
              try: () =>
                pending.map((entry) => {
                  const inputId = stringField(entry, "input_id");
                  if (inputId === undefined || inputId.length === 0) {
                    throw new Error("Hermes pending admission is missing input_id");
                  }
                  const receipt = decodeTextTurnReceipt(entry);
                  if (
                    receipt.ref.session_id !== sessionId ||
                    receipt.ref.profile_id !== existing.profileId
                  ) {
                    throw new Error("Hermes pending admission does not match resumed session");
                  }
                  return { inputId, receipt };
                }),
              catch: (cause) =>
                protocolError("Hermes resume has no canonical pending admission state", cause),
            });
            const matches = decodedPending.filter((entry) => entry.inputId === turn.inputId);
            if (matches.length > 1) {
              return yield* protocolError("Hermes resume admission is ambiguous");
            }
            if (matches.length === 0) {
              yield* Effect.try({
                try: () => {
                  store.discardUnsubmittedTextTurn(turn.inputId);
                  ordinaryLostTurns.delete(turn.inputId);
                },
                catch: (cause) => protocolError("Could not discard unsubmitted Hermes turn", cause),
              });
              continue;
            }
            const recovered = matches[0]!.receipt;
            if (
              recovered.ref.session_id !== sessionId ||
              recovered.ref.profile_id !== existing.profileId ||
              recovered.authority_epoch !== turn.authorityEpoch ||
              recovered.sequence < 0 ||
              (recovered.execution_generation === null
                ? recovered.status === "started" || recovered.status === "unknown"
                : recovered.execution_generation < 1)
            ) {
              return yield* protocolError("Hermes pending admission does not match journaled turn");
            }
            candidateReceipt = recovered;
          }

          let current = yield* readVerifiedReceipt(candidateReceipt);
          if (hasActiveTurn()) return;
          const cleaned = yield* cleanupStaleReceipt(current);
          if (cleaned === null || hasActiveTurn()) return;
          current = cleaned;
          if (current.status === "terminal" && current.outcome) {
            yield* Effect.try({
              try: () => {
                store.recordTextTurnReceipt(turn.inputId, current);
                store.clearPendingImage(turn.inputId);
                ordinaryLostTurns.delete(turn.inputId);
              },
              catch: (cause) => protocolError("Could not persist reconciled Hermes receipt", cause),
            });
          } else if (turn.receipt === null && current.status !== "terminal") {
            yield* Effect.try({
              try: () => store.recordTextTurnReceipt(turn.inputId, current),
              catch: (cause) =>
                protocolError("Could not persist recovered Hermes turn receipt", cause),
            });
          }
        }
      });
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: input.instanceId,
        driver: HERMES_PROVIDER,
        providerSessionId: openInput.providerSessionId,
        providerSession: {
          id: openInput.providerSessionId,
          driver: HERMES_PROVIDER,
          providerInstanceId: input.instanceId,
          status: "ready",
          // Local orchestration cwd; native Hermes sessions use the verified remote profile home.
          cwd,
          model: openInput.modelSelection.model,
          capabilities: HermesProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        canResumeAfterRestart: textTurnsEnabled,
        events: Stream.fromQueue(output),
        hermesPlugins,
        ensureThread: Effect.fn("HermesAdapterV2.ensureThread")(function* (
          ensureInput: ProviderAdapter.ProviderAdapterEnsureThreadInput,
        ) {
          const threadId = ensureInput.existingProviderThread?.appThreadId ?? ensureInput.threadId;
          const providerThreadId =
            ensureInput.existingProviderThread?.id ??
            ProviderThreadId.make(`provider-thread:${threadId}`);
          const request = yield* connectRequest;
          const runtime = yield* describe(request);
          if (runtime.profile_id !== profileId) {
            return yield* protocolError("Hermes profile does not match provider configuration");
          }
          const identity = {
            threadId,
            profileId: runtime.profile_id,
            instanceId: runtime.instance_id,
            principalId,
            authorityEpoch: runtime.authority_epoch,
          };
          if (ensureInput.forceNewNativeThread) {
            yield* reconcileUnresolvedTurnsBeforeReplace(request, runtime, identity);
          }
          const reservation = yield* Effect.try({
            try: () =>
              ensureInput.forceNewNativeThread
                ? store.reserveFresh(identity)
                : store.reserve(identity),
            catch: (cause) =>
              protocolError(
                ensureInput.forceNewNativeThread
                  ? "Could not reserve a replacement Hermes session"
                  : "Hermes session identity does not match durable state",
                cause,
              ),
          });
          const adoptedSessionId = ensureInput.forceNewNativeThread
            ? null
            : ensureInput.existingProviderThread?.nativeThreadRef?.nativeId;
          if (
            adoptedSessionId &&
            reservation.sessionId &&
            adoptedSessionId !== reservation.sessionId
          ) {
            return yield* protocolError(
              "Adopted Hermes native session does not match durable state",
            );
          }
          if (adoptedSessionId && !reservation.sessionId) {
            const resumed = yield* request("session.resume", { session_id: adoptedSessionId });
            const resumedId = yield* Effect.try({
              try: () => resumedSessionIdOf(resumed, runtime.authority_epoch),
              catch: (cause) =>
                protocolError("Invalid adopted Hermes session.resume response", cause),
            });
            if (resumedId !== adoptedSessionId) {
              return yield* protocolError("Hermes adopted a different native session");
            }
            yield* Effect.try({
              try: () => store.bind(threadId, reservation.requestId, adoptedSessionId),
              catch: (cause) => protocolError("Could not persist adopted Hermes session", cause),
            });
          }
          let sessionId = ensureInput.forceNewNativeThread
            ? null
            : (reservation.sessionId ?? adoptedSessionId);
          if (!sessionId) {
            const toolsets = sessionCreateToolsets(settings);
            const created = yield* request("session.create", {
              request_id: reservation.requestId,
              source: "cli",
              cwd: runtime.profile_id,
              ...(toolsets === undefined ? {} : { toolsets }),
            });
            const createdSessionId = yield* Effect.try({
              try: () => sessionIdOf(created),
              catch: (cause) => protocolError("Invalid Hermes session.create response", cause),
            });
            yield* Effect.try({
              try: () =>
                ensureInput.forceNewNativeThread
                  ? store.bindFresh(
                      threadId,
                      reservation.requestId,
                      reservation.sessionId,
                      createdSessionId,
                    )
                  : store.bind(threadId, reservation.requestId, createdSessionId),
              catch: (cause) => protocolError("Could not persist Hermes session mapping", cause),
            });
            sessionId = createdSessionId;
          }
          if (!sessionId) {
            return yield* protocolError("Hermes returned no durable session mapping");
          }
          const timestamp = yield* DateTime.now;
          const providerThread = {
            id: providerThreadId,
            driver: HERMES_PROVIDER,
            providerInstanceId: input.instanceId,
            providerSessionId: openInput.providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver: HERMES_PROVIDER, nativeId: sessionId, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          } satisfies OrchestrationV2ProviderThread;
          yield* activatePluginEvents(providerThread);
          return providerThread;
        }),
        resumeThread: Effect.fn("HermesAdapterV2.resumeThread")(function* (resumeInput: {
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly threadId?: Parameters<
            ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
          >[0]["threadId"];
        }) {
          const { providerThread, threadId } = resumeInput;
          const appThreadId = threadId ?? providerThread.appThreadId;
          if (!appThreadId || !providerThread.nativeThreadRef) {
            return yield* protocolError(
              "Hermes resume requires an app thread and exact native session ID",
            );
          }
          const stored = yield* Effect.try({
            try: () => store.get(appThreadId),
            catch: (cause) => protocolError("Could not read durable Hermes session mapping", cause),
          });
          if (!stored?.sessionId || stored.sessionId !== providerThread.nativeThreadRef.nativeId) {
            return yield* protocolError(
              "Hermes session mapping does not match the requested thread",
            );
          }
          const request = yield* connectRequest;
          const runtime = yield* describe(request);
          if (
            runtime.profile_id !== stored.profileId ||
            runtime.instance_id !== stored.instanceId ||
            runtime.authority_epoch !== stored.authorityEpoch ||
            principalId !== stored.principalId
          ) {
            return yield* protocolError(
              "Hermes runtime identity changed; recovery must fence this session",
            );
          }

          const resumed = yield* request("session.resume", { session_id: stored.sessionId });
          const resumedId = yield* Effect.try({
            try: () => resumedSessionIdOf(resumed, runtime.authority_epoch),
            catch: (cause) => protocolError("Invalid Hermes session.resume response", cause),
          });
          if (resumedId !== stored.sessionId) {
            return yield* protocolError("Hermes resumed a different session");
          }
          yield* activatePluginEvents(providerThread);
          return providerThread;
        }),
        filterCarriedAttachments: (carried) =>
          carried.filter((attachment) => isHermesSupportedAttachment(attachment)),
        startTurn: Effect.fn("HermesAdapterV2.startTurn")(function* (turnInput) {
          if (!textTurnsEnabled) {
            return yield* protocolError(
              "Hermes turns are unavailable until recovery and controls are ready",
            );
          }
          if (!turnInput?.providerThread || !turnInput.message || !turnInput.threadId) {
            return yield* protocolError("Hermes turn requires an exact thread and text input");
          }
          const recovering = turnInput.resume === true;
          if (!recovering && !isProfileSelection(turnInput.modelSelection)) {
            return yield* protocolError(customSelectionUnavailable);
          }
          const appThreadId = turnInput.providerThread.appThreadId ?? turnInput.threadId;
          const sessionId = turnInput.providerThread.nativeThreadRef?.nativeId;
          if (appThreadId !== turnInput.threadId || !sessionId) {
            return yield* protocolError("Hermes turn does not match the canonical native session");
          }
          if (
            turnInput.message.attachments.some(
              (attachment) => !isHermesSupportedAttachment(attachment),
            )
          ) {
            return yield* protocolError(
              HERMES_UNSUPPORTED_ATTACHMENT_DETAIL,
              undefined,
              "unsupported_attachment",
            );
          }
          if (turnInput.message.attachments.length > HERMES_MAX_IMAGE_ATTACHMENTS) {
            return yield* protocolError(
              `Hermes accepts up to ${HERMES_MAX_IMAGE_ATTACHMENTS} image or video attachments per turn`,
              undefined,
              "too_many_attachments",
            );
          }
          const totalImageBytes = turnInput.message.attachments.reduce(
            (total, attachment) =>
              total + (isProviderNativeImageAttachment(attachment) ? attachment.sizeBytes : 0),
            0,
          );
          if (totalImageBytes > PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES) {
            return yield* protocolError(
              "Hermes image attachments exceed the 80 MiB total T3 limit",
              undefined,
              "attachment_too_large",
            );
          }
          const totalMediaBytes = turnInput.message.attachments.reduce(
            (total, attachment) => total + attachment.sizeBytes,
            0,
          );
          if (totalMediaBytes > HERMES_MAX_TOTAL_MEDIA_BYTES) {
            return yield* protocolError(
              "Hermes attachments exceed the 128 MiB total per-turn limit",
              undefined,
              "attachment_too_large",
            );
          }
          const active = activeTurns.get(turnInput.threadId);
          if (active && !active.settled) {
            return yield* protocolError("Hermes thread already has an active turn");
          }
          const storedRecord = yield* Effect.try({
            try: () => store.get(appThreadId),
            catch: (cause) => protocolError("Could not read durable Hermes session mapping", cause),
          });
          if (
            !storedRecord?.sessionId ||
            storedRecord.sessionId !== sessionId ||
            storedRecord.principalId !== principalId ||
            storedRecord.profileId !== profileId
          ) {
            return yield* protocolError("Hermes turn does not match the durable pinned identity");
          }
          let stored = storedRecord;
          const original = recovering
            ? yield* Effect.try({
                try: () =>
                  store.getTextTurnSubmission({
                    threadId: appThreadId,
                    runId: turnInput.runId,
                    attemptId: turnInput.attemptId,
                    sessionId,
                    profileId: stored.profileId,
                    instanceId: stored.instanceId,
                    principalId: stored.principalId,
                    authorityEpoch: stored.authorityEpoch,
                  }),
                catch: (cause) => protocolError("Could not read the original Hermes turn", cause),
              })
            : null;
          const images = recovering ? [] : yield* readHermesImages(turnInput.message.attachments);
          if (recovering && !original) {
            return yield* protocolError("Hermes resume does not match the original run");
          }
          const reservation = Effect.try({
            try: () =>
              store.reserveTextTurn({
                threadId: appThreadId,
                profileId: stored.profileId,
                instanceId: stored.instanceId,
                principalId: stored.principalId,
                authorityEpoch: stored.authorityEpoch,
                sessionId,
                runId: turnInput.runId,
                attemptId: turnInput.attemptId,
                text: turnInput.message.text,
                ...(images.length > 0 ? { images } : {}),
              }),
            catch: (cause) => protocolError("Could not reserve exact Hermes turn input", cause),
          });
          const submission = recovering
            ? original!
            : yield* reservation.pipe(
                Effect.catch((cause) =>
                  reconcileDiscardedBeforeReservation(turnInput, stored, cause).pipe(
                    Effect.flatMap((migrated) => {
                      stored = migrated;
                      return reservation;
                    }),
                  ),
                ),
              );
          const journaled = yield* Effect.try({
            try: () => store.getTextTurnReceipt(submission.input_id),
            catch: (cause) => protocolError("Could not read journaled Hermes receipt", cause),
          });
          if (!recovering && journaled?.status === "terminal") return;
          if (
            recovering &&
            journaled !== null &&
            (journaled.status === "unknown" ||
              (journaled.status === "started" && journaled.execution_generation === null) ||
              journaled.authority_epoch !== stored.authorityEpoch ||
              journaled.ref.session_id !== sessionId ||
              journaled.ref.profile_id !== stored.profileId)
          ) {
            return yield* protocolError("Hermes resume requires the exact recoverable receipt");
          }
          if (journaled && !recovering) {
            return yield* protocolError(
              "Unfinished Hermes turn recovery requires the existing run",
            );
          }

          const startedAt = yield* DateTime.now;
          const nativeTurnId = submission.input_id;
          const providerTurn: OrchestrationV2ProviderTurn = {
            id: IdAllocator.derive.providerTurn({ driver: HERMES_PROVIDER, nativeTurnId }),
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: { driver: HERMES_PROVIDER, nativeId: nativeTurnId, strength: "weak" },
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
          };
          const turn: ActiveHermesTurn = {
            input: turnInput,
            sessionId,
            inputId: submission.input_id,
            submission,
            startedAt,
            providerTurn,
            receipt: journaled,
            observedAdmissionId: null,
            observedGeneration: null,
            cursor: null,
            text: "",
            finalText: null,
            completionStatus: null,
            admitted: false,
            settled: false,
            request: null,
            prompts: new Map(),
            resumedPrompts: null,
            replaying: false,
            authorityEpoch: stored.authorityEpoch,
            instanceId: stored.instanceId,
          };
          activeTurns.set(turnInput.threadId, turn);
          const admitted = yield* Deferred.make<void, ProviderAdapter.ProviderAdapterError>();
          const program = Effect.scoped(
            Effect.gen(function* () {
              const connection = yield* gateway.connection.pipe(
                Effect.mapError((cause) =>
                  protocolError("Could not acquire canonical Hermes connection", cause),
                ),
              );
              const runtime = yield* describe(requestOn(connection));
              if (
                runtime.profile_id !== stored.profileId ||
                runtime.instance_id !== stored.instanceId ||
                runtime.authority_epoch !== stored.authorityEpoch
              ) {
                return yield* protocolError(
                  recovering
                    ? "Hermes resume requires the same Gateway authority"
                    : "Hermes turn start requires the same Gateway authority",
                );
              }
              let attached = yield* attach(turn, connection, stored);
              const promptEvents: ProviderAdapter.ProviderAdapterEvent[] = [];
              const bufferPromptEvent: typeof emit = (event) =>
                Effect.sync(() => {
                  promptEvents.push(event);
                });
              if (recovering) {
                yield* recoverAbsentPendingReceipt(turn, attached.resumed, attached.request);
                if (journaled?.status === "queued") {
                  const raw = yield* attached.request("prompt.receipt", {
                    session_id: turn.sessionId,
                    admission_id: journaled.admission_id,
                    include_result: true,
                  });
                  const receipt = yield* recordReceipt(turn, raw);
                  if (receipt.status === "unknown") {
                    return yield* protocolError(
                      "Hermes queued admission no longer has a live execution",
                    );
                  }
                } else if (journaled?.status === "terminal" && journaled.result === undefined) {
                  const receipt = yield* readRecoveryTerminalReceipt(
                    turn,
                    attached.request,
                    journaled,
                  );
                  yield* recordReceipt(turn, receipt);
                }
                if (
                  journaled
                    ? turn.receipt?.status === "started"
                    : yield* recoverJournalOnlyTurn(
                        turn,
                        stored,
                        attached.resumed,
                        attached.request,
                      )
                ) {
                  yield* reconcileResumedPrompts(turn, attached.resumed, true, bufferPromptEvent);
                }
              } else {
                yield* attachImage(attached.request, turn.sessionId, turn.inputId);
                const submitted = yield* Effect.result(
                  attached.request("prompt.submit", yield* promptSubmission(turn)),
                );
                if (submitted._tag === "Failure") {
                  const cause = submitted.failure.cause;
                  if (
                    !isHermesGatewayError(cause) ||
                    !["socket", "decode", "prompt.submit"].includes(cause.operation)
                  ) {
                    return yield* submitted.failure;
                  }
                  attached = yield* recover(turn, stored);
                  yield* recordReceipt(
                    turn,
                    yield* attached.request("prompt.submit", yield* promptSubmission(turn)),
                  );
                } else {
                  yield* recordReceipt(turn, submitted.success);
                }
                if (turn.resumedPrompts) {
                  const resumed = yield* attached.request("session.resume", {
                    session_id: turn.sessionId,
                    omit_messages: true,
                  });
                  yield* reconcileResumedPrompts(turn, resumed);
                }
              }
              turn.request = attached.request;
              turn.admitted = true;
              yield* Deferred.succeed(admitted, void 0);
              yield* emitRunning(turn);
              // Publish only validated prompts, after run routing knows their owning turn.
              for (const event of promptEvents) yield* emit(event);
              if (turn.completionStatus === null && turn.text) {
                yield* emitAssistant(turn, turn.text, true);
              }
              yield* monitor(turn, stored, attached);
            }),
          );
          const releaseActiveTurn = Effect.sync(() => {
            if (activeTurns.get(turnInput.threadId) === turn) {
              activeTurns.delete(turnInput.threadId);
            }
          });
          yield* program.pipe(
            Effect.catch((cause) =>
              turn.admitted
                ? emitFailure(
                    turn,
                    cause,
                    "broken",
                    cause._tag === "ProviderAdapterProtocolError" &&
                      cause.detail.startsWith(`${restartRecoveryPending}:`)
                      ? cause.detail
                      : undefined,
                  )
                : releaseActiveTurn.pipe(
                    Effect.andThen(Deferred.fail(admitted, cause)),
                    Effect.asVoid,
                  ),
            ),
            Effect.ensuring(releaseActiveTurn),
            Effect.forkIn(scope),
          );
          yield* Deferred.await(admitted);
        }),
        ...(textTurnsEnabled
          ? {
              resumeTurn: (resumeInput: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                runtime.startTurn(ProviderAdapter.resumeTurnInput(resumeInput)),
            }
          : {}),
        steerTurn: () => Effect.fail(protocolError("Hermes does not support active turn steering")),
        interruptTurn: Effect.fn("HermesAdapterV2.interruptTurn")(function* ({
          providerThread,
          providerTurnId,
          requestRuntimeRestart,
        }) {
          if (!textTurnsEnabled || requestRuntimeRestart) {
            return yield* protocolError("Hermes interruption or runtime restart is unavailable");
          }
          const threadId = providerThread.appThreadId;
          const turn = threadId ? activeTurns.get(threadId) : undefined;
          if (
            !turn?.admitted ||
            turn.settled ||
            turn.completionStatus !== null ||
            turn.providerTurn.id !== providerTurnId ||
            turn.input.providerThread.id !== providerThread.id ||
            providerThread.nativeThreadRef?.nativeId !== turn.sessionId
          ) {
            return yield* protocolError("Hermes interrupt does not match an active turn");
          }
          const { request, receipt } = turn;
          if (!request || receipt?.status !== "started" || receipt.execution_generation === null) {
            return yield* protocolError("Hermes interrupt requires a verified started receipt");
          }
          // A racing completion is safe: Hermes rejects Stop against a later generation.
          const handle = yield* request("session.interrupt", {
            session_id: turn.sessionId,
            execution_generation: receipt.execution_generation,
          });
          const ref = recordField(handle, "ref");
          if (
            stringField(ref, "session_id") !== turn.sessionId ||
            stringField(ref, "profile_id") !== receipt.ref.profile_id ||
            stringField(handle, "instance_id") !== turn.instanceId ||
            integerField(handle, "authority_epoch") !== turn.authorityEpoch ||
            integerField(handle, "execution_generation") !== receipt.execution_generation
          ) {
            return yield* protocolError(
              "Hermes interrupt acknowledged a different runtime or session",
            );
          }
          // The handle acknowledges Stop. Only the monitor can project terminal settlement.
        }),
        respondToRuntimeRequest: Effect.fn("HermesAdapterV2.respondToRuntimeRequest")(function* (
          responseInput: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput,
        ) {
          let prompt: ActiveHermesPrompt | undefined;
          for (const turn of activeTurns.values()) {
            for (const candidate of turn.prompts.values()) {
              if (candidate.runtimeRequest.id === responseInput.requestId) prompt = candidate;
            }
          }
          prompt ??= settledPrompts.get(responseInput.requestId);
          if (!prompt) return yield* protocolError("Hermes runtime request is unknown");
          if (prompt.runtimeRequest.status === "resolved") return;
          if (
            prompt.runtimeRequest.status !== "pending" ||
            prompt.runtimeRequest.responseCapability.type !== "live" ||
            prompt.responding
          ) {
            return yield* protocolError("Hermes runtime request is no longer answerable");
          }
          const { turn } = prompt;
          const receipt = turn.receipt;
          if (
            turn.settled ||
            !turn.request ||
            !turn.admitted ||
            receipt?.status !== "started" ||
            receipt.execution_generation === null
          ) {
            return yield* protocolError("Hermes response requires a verified started turn");
          }
          let response: Record<string, unknown>;
          let decision: "accept" | "acceptForSession" | "acceptAlways" | "decline" | undefined;
          let answers: Record<string, unknown> | undefined;
          if (prompt.kind === "approval") {
            if (!("decision" in responseInput)) {
              return yield* protocolError("Hermes approval requires a security decision");
            }
            if (responseInput.decision === "cancel") {
              return yield* protocolError("Hermes cancellation requires turn interruption");
            }
            decision = responseInput.decision;
            const choice =
              decision === "accept"
                ? "once"
                : decision === "acceptForSession"
                  ? "session"
                  : decision === "acceptAlways"
                    ? "always"
                    : decision === "decline"
                      ? "deny"
                      : null;
            const offered =
              prompt.item.type === "approval_request" &&
              prompt.item.options?.some((option) => option.decision === decision);
            if (!choice || !offered) {
              return yield* protocolError("Hermes approval decision was not offered");
            }
            response = { choice };
          } else {
            if (!("answers" in responseInput)) {
              return yield* protocolError("Hermes clarification requires user input");
            }
            answers = responseInput.answers;
            const answer = answers[prompt.promptId];
            if (
              typeof answer !== "string" &&
              !(Array.isArray(answer) && answer.every((value) => typeof value === "string"))
            ) {
              return yield* protocolError("Hermes clarification requires an exact answer");
            }
            response = { answer: Array.isArray(answer) ? answer.join(", ") : answer };
          }
          prompt.responding = true;
          const raw = yield* turn
            .request(`${prompt.kind}.respond`, {
              session_id: turn.sessionId,
              execution_generation: receipt.execution_generation,
              prompt_id: prompt.promptId,
              ...response,
            })
            .pipe(Effect.catch((cause) => responseUncertain(prompt, cause)));
          const status = stringField(raw, "status");
          if (
            (status !== "resolved" && status !== "already_resolved") ||
            stringField(raw, "prompt_id") !== prompt.promptId
          ) {
            return yield* responseUncertain(
              prompt,
              new Error("Hermes response settled a different prompt"),
            );
          }
          // already_resolved confirms closure, not that Hermes applied this response.
          yield* updatePrompt(
            prompt,
            "resolved",
            status === "resolved" ? decision : undefined,
            status === "resolved" ? answers : undefined,
          ).pipe(Effect.catch((cause) => responseUncertain(prompt, cause)));
        }),
        readThreadSnapshot: ({ providerThread }) =>
          Effect.succeed({ providerThread, providerTurns: [], messages: [], runtimeRequests: [] }),
        rollbackThread: () => Effect.fail(protocolError("Hermes rollback is not supported")),
        forkThread: () => Effect.fail(protocolError("Hermes fork is not supported")),
      };
      return runtime;
    }),
  });
};
