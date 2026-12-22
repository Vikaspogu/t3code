import {
  CommandId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProjectId,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  OrchestrationV2ThreadReference,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  managedPolicyDeniedMessage,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
  scheduledTaskPrompt,
  scheduledTaskOpenItemsSources,
  scheduledTaskUsesSlackSocket,
  OpenItemsSourceKind,
  type OpenItemsCustomSource,
  customOpenItemKey,
  OpenItemsCustomDrafts,
  OpenItemsSourceActions,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { ScheduledTaskModel } from "./ScheduledTaskModel.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as OpenItems from "../openItems/OpenItemsService.ts";
import * as OpenItemsSlackSocket from "../openItems/OpenItemsSlackSocketService.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadMovedError,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
  scheduledTaskQuietUntil,
} from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  acceptImmediateWebhookDedupe,
  releaseWebhookReplay,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  dedupeError,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import { routineSpan } from "@t3tools/shared/observability";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const directRunFireKey = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime, trigger: string) =>
  `${taskId}:${DateTime.toEpochMillis(startedAt)}:${trigger}`;
const directRunCommandIds = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime) =>
  ["scheduled", "manual"].map(
    (trigger) => `scheduled-task:${directRunFireKey(taskId, startedAt, trigger)}`,
  );
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const isRunReadBackError = Schema.is(
  ThreadManagementService.ThreadManagementDurableRunProjectionError,
);
const isThreadLoadError = Schema.is(ThreadManagementService.ThreadManagementProjectionLoadError);
const isThreadNotFoundError = Schema.is(
  ThreadManagementService.ThreadManagementThreadNotFoundError,
);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const isOrchestratorThreadMovedError = Schema.is(OrchestratorThreadMovedError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const taskEquivalence = Schema.toEquivalence(ScheduledTask);
// The webhook URL comes from relay settings, not the task row, so it is not a task edit.
const sameTask = (a: ScheduledTask, b: ScheduledTask) =>
  taskEquivalence({ ...a, webhook: undefined }, { ...b, webhook: undefined });
const GATE_TIMEOUT = "60 seconds";
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  prompt.slice(
    0,
    splitsSurrogatePair(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT)
      ? WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT - 1
      : WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
  );
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class WebhookDeliverySkipped extends Schema.TaggedError<WebhookDeliverySkipped>()(
  "WebhookDeliverySkipped",
  { reason: Schema.String },
) {}

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeCreatedFromJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ThreadReference),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const decodeOpenItemsSourcesJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(OpenItemsSourceKind)),
);
const decodeCustomDrafts = Schema.decodeUnknownEffect(OpenItemsCustomDrafts);
const decodeActionDrafts = Schema.decodeUnknownEffect(OpenItemsSourceActions);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly open_items_enabled: number;
  readonly open_items_sources_json: string | null;
  readonly open_items_custom_sources_json: string | null;
  readonly open_items_source_actions_json: string | null;
  readonly open_items_custom_revision: number;
  readonly open_items_slack_socket_enabled: number;
  readonly send_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_from_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly last_run_preserve_next_run_at: number;
  readonly last_run_queued: number;
  readonly pending_outcome_message_id: MessageId | null;
  readonly run_count: number;
  readonly gate_script: string | null;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
}

interface WebhookDeliverySummaryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly headers_json: string;
  readonly body_bytes: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly pending_window: number;
  readonly error: string | null;
}

interface WebhookDeliveryRow extends WebhookDeliverySummaryRow {
  readonly query: string;
  readonly body: string;
  readonly body_truncated: number;
  readonly rendered_prompt: string | null;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly find: (id: ScheduledTaskId) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    /** Like `find`, but waits out a run in progress so `nextRunAt` reflects its completion. */
    readonly findSettled: (
      id: ScheduledTaskId,
    ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /** Deletes only tasks that still target this thread, including their webhook deliveries. */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** The dispatched thread, or null if dispatch failed; leaves the task's binding unchanged. */
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & { readonly threadId: ThreadId | null },
      ScheduledTaskError
    >;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /** Verifies, logs and dispatches; returns after logging while the run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("t3/scheduledTasks/ScheduledTaskService") {}

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

const resolveCustomSources = Effect.fnUntraced(function* (
  taskId: ScheduledTaskId,
  input: ScheduledTaskUpsertInput,
  current: ScheduledTask | null,
  random: SecureRandom.SecureRandom["Service"],
): Effect.fn.Return<
  Pick<
    ScheduledTask,
    "openItemsCustomSources" | "openItemsCustomRevision" | "openItemsSourceActions"
  >,
  ScheduledTaskError
> {
  const revision = current?.openItemsCustomRevision ?? 0;
  const draftsInput = input.openItemsCustomSources;
  const retained = (current?.openItemsSourceActions ?? []).filter(
    ({ source }) => !input.openItemsSources || input.openItemsSources.includes(source),
  );
  if (
    draftsInput === undefined &&
    input.openItemsSourceActions === undefined &&
    current?.openItemsCustomSources === undefined &&
    (input.openItemsCustomRevision === undefined || input.openItemsCustomRevision === revision)
  ) {
    if (!revision) return {};
    const removed = retained.length !== (current?.openItemsSourceActions?.length ?? 0);
    return {
      openItemsCustomRevision: removed ? revision + 1 : revision,
      ...(retained.length ? { openItemsSourceActions: retained } : {}),
    };
  }
  if (draftsInput === undefined || input.openItemsCustomRevision !== revision) {
    return yield* taskError("Reload the task and save all its custom sources.", { taskId });
  }
  const drafts = yield* decodeCustomDrafts(draftsInput).pipe(
    Effect.mapError(() => taskError("Invalid Open items custom sources.", { taskId })),
  );
  const actions = yield* decodeActionDrafts(input.openItemsSourceActions ?? retained).pipe(
    Effect.mapError(() => taskError("Invalid Open items actions.", { taskId })),
  );
  if (revision === 0 && drafts.length === 0 && actions.length === 0) return {};

  const existing = new Map(current?.openItemsCustomSources?.map((source) => [source.id, source]));
  const sources: Array<OpenItemsCustomSource> = [];
  for (const draft of drafts) {
    if (draft.id === undefined) {
      sources.push({ ...draft, id: yield* random.uuidV4() });
      continue;
    }
    const saved = existing.get(draft.id);
    if (
      !saved ||
      draft.tool !== saved.tool ||
      draft.account !== saved.account ||
      draft.origin !== saved.origin
    ) {
      return yield* taskError("Unknown, repeated or changed custom source ID.", { taskId });
    }
    existing.delete(draft.id);
    // Older clients omit actions. Only an explicit empty list clears them.
    sources.push({
      ...draft,
      id: draft.id,
      ...(draft.actions === undefined && saved.actions ? { actions: saved.actions } : {}),
    });
  }
  return {
    // An empty array also records that a client deliberately cleared earlier custom readers.
    ...(sources.length || current?.openItemsCustomSources !== undefined
      ? { openItemsCustomSources: sources }
      : {}),
    openItemsCustomRevision: revision + 1,
    ...(actions.length > 0 ? { openItemsSourceActions: actions } : {}),
  };
});

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
  intervalDueAt?: string | null,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    // An interval keeps the cadence of the slot that was due.
    const dueAt =
      task.schedule.type === "interval" && intervalDueAt != null
        ? Option.getOrUndefined(DateTime.make(intervalDueAt))
        : undefined;
    const next = nextScheduledRunAt(task.schedule, from, dueAt);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Next run after a run that started at `lastRunAt`. A one-time task counts from that
 * start, so a manual run that began before its time does not use it up. The others
 * never count from before it: a wall clock that steps back mid-run (WSL2 does) would
 * otherwise hand out the slot that just fired again.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.Zoned,
  intervalDueAt?: string | null,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt)) return nextRunAt(task, now, intervalDueAt);
  return nextRunAt(
    task,
    task.schedule.type === "once"
      ? startedAt.value
      : DateTime.max(DateTime.setZone(startedAt.value, now.zone), now),
    intervalDueAt,
  );
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  if (isOrchestratorDispatchError(failure) && typeof failure.cause === "string") {
    return userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure);
  }
  // A launch's string causes are its own short reasons, such as "Project no longer exists.";
  // its message only names the command id and step.
  if (isThreadLaunchError(failure) && typeof failure.cause === "string") {
    return failure.cause;
  }
  return errorMessage(failure);
}

function webhookFireKey(taskId: string, deliveryId: string): string {
  return `${taskId}:webhook:${deliveryId}`;
}

function runMessageId(fireKey: string): MessageId {
  return MessageId.make(`scheduled-task-message:${fireKey}`);
}

/** A thread that moved to another environment refuses every later run here too. */
function threadMovedAway(cause: Cause.Cause<unknown>): boolean {
  const failure = Cause.squash(cause);
  return isOrchestratorThreadMovedError(failure) && failure.state === "departed";
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      ...(row.open_items_enabled === 1 ? { openItemsEnabled: true } : {}),
      ...(row.open_items_sources_json === null
        ? {}
        : { openItemsSources: yield* decodeOpenItemsSourcesJson(row.open_items_sources_json) }),
      ...(row.open_items_custom_sources_json === null
        ? {}
        : {
            openItemsCustomSources: yield* OpenItems.decodeCustomSources(
              row.open_items_custom_sources_json,
            ),
          }),
      ...(row.open_items_source_actions_json === null
        ? {}
        : {
            openItemsSourceActions: yield* OpenItems.decodeSourceActions(
              row.open_items_source_actions_json,
            ),
          }),
      ...(row.open_items_custom_revision === 0
        ? {}
        : { openItemsCustomRevision: row.open_items_custom_revision }),
      ...(row.open_items_slack_socket_enabled === 0 ? { openItemsSlackSocketEnabled: false } : {}),
      sendMode: row.send_mode,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      ...(row.created_from_json === null
        ? {}
        : { createdFrom: yield* decodeCreatedFromJson(row.created_from_json) }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      ...(row.last_run_queued === 1 ? { lastRunQueued: true } : {}),
      ...(row.pending_outcome_message_id === null ? {} : { lastRunInProgress: true }),
      runCount: row.run_count,
      ...(row.gate_script === null ? {} : { gateScript: row.gate_script }),
      ...(webhook === undefined ? {} : { webhook }),
    });
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      if (task.nextRunAt === null) continue;
      const dueAt = DateTime.make(task.nextRunAt);
      if (Option.isNone(dueAt)) {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      } else if (DateTime.isLessThanOrEqualTo(dueAt.value, now)) {
        // Expanded years such as +010000 sort before ordinary ISO dates in SQLite.
        tasks.push(task);
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Serialize custom sends with edits without holding SQLite's writer lock across orchestration.
    const dispatchLock = yield* KeyedLock.make<ScheduledTaskId>();
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const selectModel = yield* ScheduledTaskModel;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    // Every outcome write names its own run, so a newer run's watch replaces the task's last one.
    // A steering task would otherwise leave one watch per occurrence on a turn that never ends.
    const outcomeWatches = yield* FiberMap.make<ScheduledTaskId>();
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const openItems = yield* OpenItems.OpenItemsService;
    const slackSocket = yield* Effect.serviceOption(
      OpenItemsSlackSocket.OpenItemsSlackSocketService,
    );
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const processRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
    // Scratch, and a plain folder holding no repository, cannot hold a worktree; a plain
    // folder that holds repositories gets a task folder, as a hand-started thread does.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since changed, still carry a worktree strategy.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        if (strategy.type !== "worktree") return strategy;
        if (yield* managedFolders.isScratchProject(projectId)) return { type: "root" } as const;
        if ((strategy.repositories ?? []).length > 0) return strategy;
        if (!(yield* threadLaunch.isNonGitProject(projectId))) return strategy;
        const resolved = yield* threadLaunch
          .resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: strategy })
          .pipe(Effect.orElseSucceed(() => strategy));
        return resolved.type === "root" ? resolved : strategy;
      },
    );
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTask): ScheduledTask =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    // Include creation time so late deliveries cannot decrement a recreated task's count.
    const webhookQueued = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingWebhooks = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );
    // A delete that cascades to source health must publish even when an interrupt lands after its commit.
    const publishUnlessFailed =
      <A>(changed: (value: A) => boolean) =>
      <E, R>(self: Effect.Effect<A, E, R>) =>
        self.pipe(
          Effect.onExit((exit) =>
            (Exit.isSuccess(exit) && !changed(exit.value)) ||
            (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
              ? Effect.void
              : Effect.andThen(notifyChanged, openItems.notifyChanged),
          ),
        );

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        open_items_enabled,
        open_items_sources_json,
        open_items_custom_sources_json,
        open_items_source_actions_json,
        open_items_custom_revision,
        open_items_slack_socket_enabled,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        last_run_preserve_next_run_at,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        open_items_enabled,
        open_items_sources_json,
        open_items_custom_sources_json,
        open_items_source_actions_json,
        open_items_custom_revision,
        open_items_slack_socket_enabled,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        last_run_preserve_next_run_at,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTaskWithOutcome = Effect.fn("ScheduledTaskService.findTask")(function* (
      id: ScheduledTaskId,
      origin?: WebhookOrigin | null,
    ) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        task: withPolicy(
          yield* decodeRow(row, origin === undefined ? yield* readWebhookOrigin : origin),
        ),
        pendingMessageId: row.pending_outcome_message_id,
      };
    });

    const findTask = (id: ScheduledTaskId, origin?: WebhookOrigin | null) =>
      findTaskWithOutcome(id, origin).pipe(Effect.map((found) => found?.task ?? null));

    // A run's turn can finish before runTask records it, so wait for the completion write.
    const findSettled = Effect.fn("ScheduledTaskService.findSettled")(function* (
      id: ScheduledTaskId,
    ) {
      // Subscribe before reading so a write between the read and the wait still wakes it.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      while (true) {
        const task = yield* findTask(id);
        if (task?.lastRunStatus !== "running") return task;
        yield* PubSub.take(subscription);
      }
    }, Effect.scoped);

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    // Rows from before migration 124, or whose thread was moved into a project, are moved
    // back to No project before a run so Open items never runs in a project checkout.
    const alignOpenItemsTask = Effect.fn("ScheduledTaskService.alignOpenItemsTask")(function* (
      task: ScheduledTask | null,
    ) {
      if (task === null || task.openItemsEnabled !== true) return task;
      const { projectId } = yield* managedFolders.ensureScratchProject.pipe(
        Effect.mapError((cause) =>
          taskError("Could not prepare No project for Open items.", { taskId: task.id, cause }),
        ),
      );
      const shell =
        task.threadId === null || task.projectId !== projectId
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(task.threadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (
        task.projectId === projectId &&
        task.workspaceStrategy.type === "root" &&
        (shell === null || shell.projectId === projectId)
      ) {
        // Reread so a pause or postpone during the lookups above still stops this run.
        return yield* findTask(task.id);
      }
      yield* sql`
        UPDATE scheduled_tasks
        SET project_id = ${projectId},
          workspace_strategy_json = '{"type":"root"}',
          thread_id = NULL
        WHERE task_id = ${task.id} AND created_at = ${task.createdAt} AND open_items_enabled = 1
        RETURNING task_id
      `.pipe(
        // Reports from the unbound thread are rejected, so free its runs' source claims too.
        Effect.tap((rows) =>
          rows.length === 0
            ? Effect.void
            : sql`
                UPDATE open_item_source_health SET finalized_run_id = dispatch_run_id
                WHERE task_id = ${task.id} AND dispatch_run_id IS NOT NULL
              `.pipe(Effect.asVoid),
        ),
        sql.withTransaction,
        Effect.mapError((cause) =>
          taskError("Could not move Open items to No project.", { taskId: task.id, cause }),
        ),
      );
      // Reread so a concurrent edit (for example turning Open items off) wins over this snapshot.
      return yield* findTask(task.id);
    });

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion.
    const saveTask = (
      task: ScheduledTask,
      current: ScheduledTask | null,
      requireExisting: boolean,
      sendMode: ScheduledTaskUpsertInput["sendMode"],
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
    ) => {
      const custom = task.openItemsCustomSources ?? [];
      const actionsFor = (value: ScheduledTask | null, source: OpenItemsSourceKind) =>
        value?.openItemsSourceActions?.filter(
          (group) => group.source === source && group.actions.length > 0,
        ) ?? [];
      const retainedSources = [
        ...scheduledTaskOpenItemsSources(task).filter((source) =>
          OpenItems.sameSourceActions(actionsFor(current, source), actionsFor(task, source)),
        ),
        ...(OpenItems.sameCustomSources(current?.openItemsCustomSources ?? [], custom)
          ? custom.map((source) => customOpenItemKey(source.id))
          : []),
      ];
      return sql<{ task_id: string; thread_id: string | null }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          open_items_enabled,
          open_items_sources_json,
          open_items_custom_sources_json,
          open_items_source_actions_json,
          open_items_custom_revision,
          open_items_slack_socket_enabled,
          send_mode,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_from_json,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          gate_script,
          webhook_token,
          webhook_secret
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${task.openItemsEnabled === true ? 1 : 0},
          ${task.openItemsSources === undefined ? null : JSON.stringify(task.openItemsSources)},
          ${task.openItemsCustomSources === undefined ? null : JSON.stringify(task.openItemsCustomSources)},
          ${task.openItemsSourceActions === undefined ? null : JSON.stringify(task.openItemsSourceActions)},
          ${task.openItemsCustomRevision ?? 0},
          ${task.openItemsSlackSocketEnabled === false ? 0 : 1},
          ${task.sendMode},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdFrom === undefined ? null : JSON.stringify(task.createdFrom)},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${task.gateScript ?? null},
          ${webhook.token},
          ${webhook.secret}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = excluded.schedule_json,
          project_id = excluded.project_id,
          -- A first run may bind the thread while this save is in flight, so a save
          -- without a thread keeps any thread but the one it unbinds.
          thread_id = CASE
            WHEN excluded.thread_mode = 'new_thread' THEN NULL
            -- Turning Open items on drops even a thread bound during this save.
            WHEN excluded.open_items_enabled = 1 AND scheduled_tasks.open_items_enabled = 0 THEN NULL
            WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
            ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
          END,
          thread_mode = excluded.thread_mode,
          open_items_enabled = excluded.open_items_enabled,
          open_items_sources_json = excluded.open_items_sources_json,
          open_items_custom_sources_json = excluded.open_items_custom_sources_json,
          open_items_source_actions_json = excluded.open_items_source_actions_json,
          open_items_custom_revision = excluded.open_items_custom_revision,
          open_items_slack_socket_enabled = excluded.open_items_slack_socket_enabled,
          send_mode = COALESCE(${sendMode ?? null}, scheduled_tasks.send_mode),
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          gate_script = excluded.gate_script,
          updated_at = excluded.updated_at,
          -- Keep a next_run_at that a finishing run moved during this save, unless
          -- another edit changed the schedule or enabled state meanwhile.
          next_run_at = CASE
            WHEN ${keptSchedule === null ? 0 : 1} = 1
              AND scheduled_tasks.schedule_json IN (
                excluded.schedule_json,
                ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
              )
              AND scheduled_tasks.enabled = excluded.enabled
            THEN scheduled_tasks.next_run_at
            ELSE excluded.next_run_at
          END,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END
        RETURNING task_id, thread_id
      `.pipe(
        // A changed custom configuration invalidates its run snapshot, even for a retained ID.
        Effect.tap((rows) =>
          rows.length === 0
            ? Effect.void
            : sql`
                UPDATE open_item_source_health SET finalized_run_id = dispatch_run_id
                WHERE task_id = ${task.id} AND dispatch_run_id IS NOT NULL
                  AND (${
                    task.enabled &&
                    task.openItemsEnabled === true &&
                    current?.threadId === rows[0]?.thread_id
                      ? 0
                      : 1
                  } = 1
                    OR source NOT IN (SELECT value FROM json_each(${JSON.stringify(retainedSources)})))
              `.pipe(Effect.asVoid),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );
    };

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM open_item_reports WHERE scheduled_task_id = ${id}`),
            Effect.andThen(sql`DELETE FROM open_item_source_health WHERE task_id = ${id}`),
            Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    // Matches the row read before preparing, so a pause, edit or replacement since then stops the run.
    // ponytail: updated_at has millisecond precision; enabled and next_run_at catch same-millisecond pauses.
    const markRunning = (
      current: Pick<ScheduledTask, "id" | "createdAt" | "updatedAt" | "enabled" | "nextRunAt">,
      startedAtIso: string,
      webhookDeliveryId?: string,
      preserveNextRunAt?: boolean,
    ) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
            last_run_preserve_next_run_at = ${preserveNextRunAt === true ? 1 : 0},
            last_run_status = 'running',
            last_run_error = NULL,
            last_run_queued = 0,
            pending_outcome_thread_id = NULL,
            pending_outcome_message_id = NULL
        WHERE task_id = ${current.id} AND created_at = ${current.createdAt}
          AND updated_at = ${current.updatedAt} AND enabled = ${current.enabled ? 1 : 0}
          AND next_run_at IS ${current.nextRunAt}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: current.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task changed before it could start. Try again.", {
                taskId: current.id,
              }),
        ),
      );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      /** The thread accepted the message but its turn has not taken it yet. */
      readonly queued: boolean;
      readonly startedAtIso: string;
      readonly disable: boolean;
      readonly pendingOutcome: {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
      } | null;
      readonly preserveNextRunAt?: boolean;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            ${input.disable ? sql`enabled = 0,` : sql``}
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            last_run_preserve_next_run_at = ${input.preserveNextRunAt === true ? 1 : 0},
            last_run_queued = ${input.queued ? 1 : 0},
            pending_outcome_thread_id = ${input.pendingOutcome?.threadId ?? null},
            pending_outcome_message_id = ${input.pendingOutcome?.messageId ?? null},
            run_count = run_count + 1
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING task_id
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    // Recover a first binding before releasing an unedited launch. The queued snapshot
    // predates the mode chosen at dispatch, and a later edit may have unbound the thread.
    // A timed run or Run now keys its launch by its start instead of a delivery.
    const recoveredThread = (directRunIds: ReadonlyArray<string>) => sql`
      CASE WHEN last_run_status = 'running' AND thread_id IS NULL AND thread_mode != 'new_thread'
        AND enabled = 1 AND updated_at = last_run_at
      THEN (
        SELECT t.thread_id FROM orchestration_command_receipts r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.aggregate_id
        WHERE (r.command_id = 'scheduled-task:' || scheduled_tasks.task_id
            || ':webhook:' || scheduled_tasks.last_run_webhook_delivery_id
          OR (scheduled_tasks.last_run_webhook_delivery_id IS NULL
            AND r.command_id IN ${sql.in(directRunIds)}))
          AND r.status = 'accepted' AND r.command_type = 'thread.create'
          AND t.project_id = scheduled_tasks.project_id AND t.deleted_at IS NULL
      ) ELSE thread_id END
    `;
    const recoveredWebhookThread = recoveredThread([]);

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever, and the dispatch may already have gone out,
    // so next_run_at must advance. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        message: string,
        keepCadence: boolean,
        pendingDeliveryId?: string,
        preserveNextRunAt?: boolean,
      ) {
        const now = yield* localNow;
        const reread = yield* Effect.result(findTask(task.id));
        if (Result.isSuccess(reread) && reread.success === null) return;
        const source = Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
        const runCommandIds = directRunCommandIds(task.id, DateTime.makeUnsafe(startedAtIso));
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed',
              last_run_error = ${message},
              last_run_preserve_next_run_at = 0,
              thread_id = ${recoveredThread(runCommandIds)},
              next_run_at = ${preserveNextRunAt === true ? source.nextRunAt : nextRunAfterRun({ ...source, lastRunAt: startedAtIso }, now, keepCadence ? source.nextRunAt : null)},
              updated_at = ${iso(now)},
              run_count = run_count + CASE WHEN EXISTS (
                SELECT 1 FROM scheduled_task_webhook_pending
                WHERE delivery_id = ${pendingDeliveryId ?? null} AND state = 'running'
              ) THEN 0 ELSE 1 END
          WHERE task_id = ${task.id} AND last_run_status = 'running'
        `;
        yield* notifyChanged;
      },
      (
        effect,
        task,
        _startedAtIso,
        _message,
        _keepCadence,
        _pendingDeliveryId,
        _preserveNextRunAt,
      ) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            }),
          ),
        ),
    );

    // Reads only queued runs (and, for fresh-session tasks, any runs awaiting background work)
    // plus their messages, so the cost per due interval stays bounded regardless of run history.
    const unfinishedOccurrence = Effect.fn("ScheduledTaskService.unfinishedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      freshSession: boolean,
    ) {
      const { runs: queuedRuns, providerThreads } = freshSession
        ? yield* threadManagement.getThreadRecords(threadId, ["runs", "providerThreads"], {
            runStatuses: ["queued"],
            providerThreadsWithPendingBackgroundTasksOnly: true,
          })
        : {
            ...(yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued"],
            })),
            providerThreads: [],
          };
      const queued = queuedRuns.filter((run) => run.status === "queued");
      // A fresh session leaves the previous one alive, so an occurrence still waiting on its
      // background work would resume beside the next one.
      const awaitingRunIds = new Set(
        freshSession
          ? providerThreads.flatMap((providerThread) =>
              (providerThread.pendingBackgroundTasks ?? []).flatMap((task) =>
                task.runId !== undefined && backgroundWorkHoldsCompletion([task])
                  ? [task.runId]
                  : [],
              ),
            )
          : [],
      );
      const awaiting =
        awaitingRunIds.size === 0
          ? []
          : (yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runIds: [...awaitingRunIds],
            })).runs.filter((run) => awaitingRunIds.has(run.id));
      if (queued.length === 0 && awaiting.length === 0) return null;
      const candidateMessageIds = new Set([...queued, ...awaiting].map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...candidateMessageIds],
      });
      const taskMessages = new Map(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => [message.id, message] as const),
      );
      const occurrences = queued
        .filter((run) => taskMessages.has(run.userMessageId))
        .toSorted((left, right) => left.ordinal - right.ordinal);
      const [firstQueued] = occurrences;
      const message = firstQueued && taskMessages.get(firstQueued.userMessageId);
      return occurrences.some((run) => run.queueHeld === true)
        ? { state: "held" as const }
        : firstQueued !== undefined && message !== undefined
          ? { state: "queued" as const, runId: firstQueued.id, message }
          : awaiting.some((run) => taskMessages.has(run.userMessageId))
            ? { state: "awaiting" as const }
            : null;
    });

    // The run already started the thread, so a failed write only costs the binding.
    // A thread deleted before the binding landed already ran its task cleanup, so apply that
    // cleanup here; a later deletion finds the binding. An unconfirmed lookup keeps the binding.
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (task: ScheduledTask, threadId: ThreadId) {
        const rows = yield* sql`
          UPDATE scheduled_tasks SET thread_id = ${threadId}
          WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
            AND project_id = ${task.projectId}
            AND open_items_enabled = ${task.openItemsEnabled === true ? 1 : 0}
            AND open_items_custom_revision = ${task.openItemsCustomRevision ?? 0}
            AND thread_id IS NULL AND thread_mode != 'new_thread'
          RETURNING task_id
        `;
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
        return rows.length > 0;
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause).pipe(
          Effect.as(false),
        ),
      ),
    );

    // A dispatch is recorded once accepted; the turn can still fail, so follow it (from the
    // pending_outcome columns again after a restart). A one-time task whose turn completed at
    // or after its runAt is spent, so it is removed; its thread stays. A paused task always
    // has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) {
      const finished = sql`
        UPDATE scheduled_tasks
        SET pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
        WHERE task_id = ${taskId} AND pending_outcome_message_id = ${messageId}
        RETURNING task_id
      `.pipe(Effect.flatMap((rows) => (rows.length > 0 ? notifyChanged : Effect.void)));
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null) return yield* finished;
      const thread = { projectId: shell.projectId, threadId };
      const readMessageRunId = threadManagement
        .getProjectThreadRecords(thread, ["messages"], { messageIds: [messageId] })
        .pipe(
          Effect.map(({ messages }) => messages.find((message) => message.id === messageId)?.runId),
        );
      const clearHeldWarning = Effect.gen(function* () {
        const cleared = yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'succeeded', last_run_error = NULL
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}
          RETURNING task_id
        `;
        return cleared.length > 0;
      });
      // The task reads as queued while its message waits in a queued run, whichever run that is.
      const markQueued = (queued: boolean) =>
        sql`
          UPDATE scheduled_tasks SET last_run_queued = ${queued ? 1 : 0}
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_queued != ${queued ? 1 : 0}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      // Each wait is bounded, so a message can wait in the queue or a turn for any length of
      // time. A newer run of the task replaces this watch, and a deleted task ends it. Open
      // items claims a run still holds keep it watched even without a pending outcome (a failed
      // read-back, an interrupted send, or a restart), so a stopped turn frees them.
      while (true) {
        const [stillThisRun] = yield* sql`
          SELECT 1 AS present FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
          UNION ALL
          SELECT 1 AS present FROM open_item_source_health
          WHERE task_id = ${taskId} AND dispatch_run_id = ${messageId}
            AND finalized_run_id IS NOT dispatch_run_id
          LIMIT 1
        `;
        if (stillThisRun === undefined) return;
        const afterSequence = yield* threadManagement.getThreadEventSequence(threadId);
        const runId = yield* readMessageRunId;
        if (runId == null) {
          yield* openItems.releaseRun({ taskId, runId: messageId }).pipe(Effect.ignore);
          if (yield* markQueued(false)) yield* notifyChanged;
          return yield* finished;
        }
        const {
          runs: [current],
        } = yield* threadManagement.getProjectThreadRecords(thread, ["runs"], { runIds: [runId] });
        if (current === undefined) return yield* finished;
        // A declined steer, or one the turn ended without reading, requeues the message as its
        // own run; Send now moves it into the running turn.
        const movedToNewRun = Stream.merge(
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.created",
          }),
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.updated",
          }),
        ).pipe(
          Stream.filter(
            ({ event }) =>
              (event.type === "run.created" || event.type === "run.updated") &&
              event.payload.userMessageId === messageId &&
              event.payload.id !== runId,
          ),
          Stream.runHead,
          Effect.as(null),
        );
        const queued = current.status === "queued";
        // A run that already ended is recorded below in one write, so it never reads as
        // succeeded with Queued cleared in between.
        if (!ThreadManagementService.isTerminalRunStatus(current.status)) {
          const changed = yield* markQueued(queued);
          if ((!queued && (yield* clearHeldWarning)) || changed) yield* notifyChanged;
        }
        const run = yield* Effect.raceFirst(
          threadManagement
            .waitForThread({
              ...thread,
              runId,
              timeoutMs: RUN_OUTCOME_WAIT_MS,
              untilStarted: queued,
            })
            .pipe(Effect.map(({ run }) => run)),
          movedToNewRun,
        );
        if (run === null || queued || !ThreadManagementService.isTerminalRunStatus(run.status)) {
          continue;
        }
        if ((yield* readMessageRunId) !== runId) continue;
        // A message steered into another run's turn is settled only once its delivery is. A
        // late fallback moves it to its own run, which this watch then follows.
        let undelivered = false;
        if (current.userMessageId !== messageId) {
          yield* threadManagement.awaitActiveSteerDelivery(threadId, { messageId, runId });
          const beforeRead = yield* threadManagement.getThreadEventSequence(threadId);
          // The steer's item stays on the run it was sent to, even after a restart continues it.
          const { turnItems: unread } = yield* threadManagement.getProjectThreadRecords(
            thread,
            ["turnItems"],
            {
              turnItemRunIds: [...new Set([runId, run.id])],
              turnItemTypes: ["user_message"],
              turnItemStatuses: ["pending"],
            },
          );
          // Checked after the read: a requeue that lands during it has already moved the message.
          if ((yield* readMessageRunId) !== runId) continue;
          if (unread.some((item) => item.type === "user_message" && item.messageId === messageId)) {
            const unreadSettled = threadManagement
              .streamStoredEventsFrom({
                threadId,
                afterSequence: beforeRead,
                eventType: "turn-item.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "turn-item.updated" &&
                    event.payload.type === "user_message" &&
                    event.payload.messageId === messageId &&
                    event.payload.status !== "pending",
                ),
                Stream.runHead,
                Effect.as(null),
              );
            // The delivery and checkpoint have settled. Allow the terminal reaction to commit
            // a follow-up without watching an orphaned pending item forever.
            const settled = yield* Effect.raceFirst(movedToNewRun, unreadSettled).pipe(
              Effect.timeoutOption("30 seconds"),
            );
            if (Option.isSome(settled) || (yield* readMessageRunId) !== runId) continue;
            undelivered = true;
          }
        }
        if (run.status === "completed" && !undelivered) {
          const cleared = yield* clearHeldWarning;
          const unqueued = yield* markQueued(false);
          const removed = yield* sql`
            DELETE FROM scheduled_tasks
            WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
              AND pending_outcome_message_id = ${messageId}
              AND last_run_status = 'succeeded' AND next_run_at IS NULL
              AND json_extract(schedule_json, '$.type') = 'once'
              AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
            RETURNING task_id
          `;
          if (cleared || unqueued || removed.length > 0) yield* notifyChanged;
          return yield* finished;
        }
        // A cancelled queued run never delivered its message, so it fails like any other end.
        // Only the run's failed errors feed latestRootProviderFailure; a long-lived task
        // thread holds tens of thousands of items.
        const { turnItems } = yield* threadManagement.getProjectThreadRecords(
          thread,
          ["turnItems"],
          { turnItemRunId: run.id, turnItemTypes: ["error"], turnItemStatuses: ["failed"] },
        );
        yield* openItems.releaseRun({ taskId, runId: messageId }).pipe(Effect.ignore);
        const error =
          latestRootProviderFailure(run, turnItems)?.message ??
          (run.status === "completed"
            ? "The turn ended without reading this prompt."
            : UNSUCCESSFUL_RUN_ERRORS[run.status]);
        // Clears Queued in the same write, so no read sees the run as succeeded meanwhile.
        const updated = yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed', last_run_error = ${error}, last_run_queued = 0
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND (last_run_status = 'succeeded'
              OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}))
          RETURNING task_id
        `;
        if (updated.length > 0 || (yield* markQueued(false))) yield* notifyChanged;
        return yield* finished;
      }
    });

    const watchRunOutcome = (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) =>
      recordRunOutcome(taskId, startedAtIso, threadId, messageId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record scheduled run outcome", { taskId, cause }),
        ),
        FiberMap.run(outcomeWatches, taskId),
        Effect.asVoid,
      );

    const deferQuietRun = Effect.fn("ScheduledTaskService.deferQuietRun")(function* (
      task: ScheduledTask,
      startedAt: DateTime.DateTime,
      scheduled: boolean,
    ) {
      if (!task.enabled) return false;
      const quietUntil = scheduledTaskQuietUntil(task.schedule, startedAt);
      if (quietUntil === null) return false;
      if (scheduled) {
        yield* rescheduleMissedRun(task, startedAt, "quiet hours");
        return true;
      }
      // Advance the timer for buffered Slack events without invalidating an unrelated edit.
      const advanced = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const current = yield* findTask(task.id);
            if (
              current?.createdAt !== task.createdAt ||
              !current.enabled ||
              !scheduledTaskUsesSlackSocket(current) ||
              current.nextRunAt === null
            )
              return false;
            const until = scheduledTaskQuietUntil(current.schedule, startedAt);
            if (until === null || current.nextRunAt <= iso(until)) return false;
            yield* sql`UPDATE scheduled_tasks SET next_run_at = ${iso(until)} WHERE task_id = ${task.id}`;
            return true;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not defer Slack triage.", { taskId: task.id, cause }),
          ),
        );
      if (advanced) yield* notifyChanged;
      return true;
    });
    // Passed: exit 0. Skipped: any other exit. A string: the command could not finish.
    const checkGate = Effect.fn("ScheduledTaskService.checkGate")(function* (
      task: ScheduledTask,
      script: string,
    ) {
      if (Option.isNone(processRunner)) return "Gate scripts cannot run on this server.";
      // A bound run works in its thread's folder, whatever strategy the task saved.
      const thread =
        task.threadId === null
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(task.threadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (task.threadId !== null && thread === null) {
        return "Could not find the thread for the gate script.";
      }
      const [project] = yield* sql<{ readonly workspace_root: string }>`
        SELECT workspace_root FROM projection_projects
        WHERE project_id = ${thread?.projectId ?? task.projectId} AND deleted_at IS NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const root = project?.workspace_root;
      const worktreePath =
        thread !== null
          ? thread.worktreePath
          : task.workspaceStrategy.type === "existing_worktree"
            ? task.workspaceStrategy.worktreePath
            : null;
      const cwd = worktreePath ?? root;
      if (cwd === undefined) return "Could not find the project folder for the gate script.";
      const shell = (yield* HostProcess.isWindows) ? "cmd.exe" : "/bin/sh";
      const runIn = (folder: string) =>
        processRunner.value.run({
          command: shell,
          args: [script],
          shell: true,
          cwd: folder,
          timeout: GATE_TIMEOUT,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: 4096,
          outputMode: "truncate",
        });
      const result = yield* runIn(cwd).pipe(
        // Storage cleanup removes a thread's worktree but keeps its path; only the run recreates it.
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            thread !== null && root !== undefined && root !== cwd
              ? runIn(root)
              : Effect.fail(error),
        }),
        Effect.result,
      );
      if (Result.isFailure(result)) return `Gate script could not run: ${result.failure.message}`;
      if (result.success.timedOut) return `Gate script timed out after ${GATE_TIMEOUT}.`;
      return result.success.code === 0 ? "passed" : "skipped";
    });
    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly dispatched: Ref.Ref<boolean>;
      },
      slot?: DateTime.DateTime,
      openItemsSourcesOverride?: ReadonlyArray<OpenItemsSourceKind>,
    ) {
      // Read before reserving: nothing between the reservation and its release may fail.
      const startedAt = yield* localNow;
      const startedAtIso = iso(startedAt);
      // The nonce keeps a clock set back across a restart from reusing a finished run's id.
      const nonce = Buffer.from(yield* random.randomBytes(6)).toString("hex");
      const fireKey =
        webhook === undefined
          ? `${task.id}:${DateTime.toEpochMillis(startedAt)}:${nonce}:${trigger}`
          : webhookFireKey(task.id, webhook.deliveryId);
      const messageId = runMessageId(fireKey);
      // True from prepareRun until this run releases the sources or a sent turn takes them over.
      let holdsSources = false;
      let markedRunning = false;
      let persistedWebhook = false;
      let preserveNextRunAt = openItemsSourcesOverride !== undefined;
      // How a failure frees held sources; once a send may have landed, only if its turn did not.
      let releaseHeld: Effect.Effect<void> = openItems
        .releaseRun({ taskId: task.id, runId: messageId })
        .pipe(Effect.ignore);
      // Watches a queued turn that owns the sources; a failure still starts it so a stop frees them.
      let watchQueued: Effect.Effect<void> = Effect.void;
      const run = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const foundWithOutcome = yield* findTaskWithOutcome(task.id);
        const found = foundWithOutcome?.task ?? null;
        const notDue = (current: ScheduledTask) => {
          const nextRunAt =
            current.nextRunAt === null ? Option.none() : DateTime.make(current.nextRunAt);
          return (
            trigger === "scheduled" &&
            (!current.enabled ||
              Option.isNone(nextRunAt) ||
              DateTime.toEpochMillis(nextRunAt.value) > DateTime.toEpochMillis(startedAt) ||
              // The clock can step back after the poll picked a later slot for a missed one.
              (slot !== undefined &&
                DateTime.toEpochMillis(slot) > DateTime.toEpochMillis(startedAt)))
          );
        };
        // Checked before aligning so a paused or postponed task never records an alignment failure.
        if (found !== null && notDue(found)) {
          return { task: found, threadId: null, dispatchFailed: false };
        }
        const automatic = trigger === "scheduled" || openItemsSourcesOverride !== undefined;
        if (
          automatic &&
          found?.createdAt === task.createdAt &&
          (yield* deferQuietRun(found, startedAt, trigger === "scheduled"))
        ) {
          return { task: found, threadId: null, dispatchFailed: false };
        }
        // A scheduled run that cannot reach No project records the failure and waits for its next
        // occurrence instead of retrying on every poll.
        const aligned = yield* alignOpenItemsTask(found).pipe(
          Effect.catch((error) =>
            trigger === "scheduled" && found !== null
              ? rescheduleMissedRun(found, startedAt, "No project unavailable", error.message).pipe(
                  Effect.as("skipped" as const),
                )
              : Effect.fail(error),
          ),
        );
        if (aligned === "skipped") return { task, threadId: null, dispatchFailed: false };
        const active = aligned;
        const pendingMessageId = foundWithOutcome?.pendingMessageId ?? null;
        if (active === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false };
        }
        // A same-id replacement is a different task; its own poll fires it.
        if (webhook === undefined && active.createdAt !== task.createdAt) {
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task: active, threadId: null, dispatchFailed: false };
        }
        if (
          webhook !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
          };
        if (notDue(active)) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        if (automatic && (yield* deferQuietRun(active, startedAt, trigger === "scheduled"))) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // An extra inbox scan must not move a future slot, including one deferred by quiet hours.
        if (
          trigger === "manual" &&
          active.openItemsEnabled === true &&
          active.schedule.type !== "once" &&
          active.nextRunAt !== null &&
          Date.parse(active.nextRunAt) > DateTime.toEpochMillis(startedAt)
        ) {
          preserveNextRunAt = true;
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        if (openItemsSourcesOverride !== undefined && active.lastRunStatus === "running") {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        const checksQueuedRun =
          (trigger === "scheduled" || openItemsSourcesOverride !== undefined) &&
          active.schedule.type !== "once" &&
          active.threadId !== null;
        if (checksQueuedRun && active.threadId !== null) {
          const threadId = ThreadId.make(active.threadId);
          // A promoted message has left the queue. Check delivery first so a declined steer
          // that moves back to the queue is covered by the lookup below.
          if (
            trigger === "scheduled" &&
            active.openItemsEnabled !== true &&
            pendingMessageId !== null &&
            scheduledTaskEffectiveSendMode(active) === "auto" &&
            (yield* threadManagement.hasUnreadSteer(threadId, pendingMessageId).pipe(
              Effect.mapError((cause) =>
                taskError("Could not check scheduled steer delivery.", {
                  taskId: active.id,
                  cause,
                }),
              ),
            ))
          ) {
            yield* rescheduleMissedRun(active, startedAt, "previous steer still unread");
            return { task: active, threadId: null, dispatchFailed: false };
          }
          const occurrence = yield* unfinishedOccurrence(
            active.id,
            threadId,
            scheduledTaskThreadMode(active) === "fresh_session",
          ).pipe(Effect.orElseSucceed(() => null));
          if (openItemsSourcesOverride !== undefined) {
            if (occurrence !== null) {
              return { task: active, threadId: null, dispatchFailed: false };
            }
            const activeRuns = yield* threadManagement
              .getThreadRecords(threadId, ["runs"], {
                runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
              })
              .pipe(
                Effect.map((records) => records.runs.length > 0),
                Effect.orElseSucceed(() => false),
              );
            if (activeRuns) {
              return { task: active, threadId: null, dispatchFailed: false };
            }
          } else {
            const preserveRows =
              occurrence !== null &&
              occurrence.state !== "held" &&
              active.openItemsEnabled === true &&
              (scheduledTaskOpenItemsSources(active).some((source) => source !== "slack") ||
                (active.openItemsCustomSources?.length ?? 0) > 0)
                ? yield* sql<{
                    readonly preserve_next_run_at: number;
                    readonly has_other_source_in_flight: number;
                  }>`
                    SELECT
                      t.last_run_preserve_next_run_at AS preserve_next_run_at,
                      EXISTS (
                        SELECT 1 FROM open_item_source_health h
                        WHERE h.task_id = t.task_id
                          AND h.source != 'slack'
                          AND h.dispatch_run_id IS NOT NULL
                          AND (h.finalized_run_id IS NULL OR h.finalized_run_id != h.dispatch_run_id)
                      ) AS has_other_source_in_flight
                    FROM scheduled_tasks t
                    WHERE t.task_id = ${active.id}
                  `.pipe(
                    NodeSqliteClient.readOnly,
                    Effect.orElseSucceed(() => []),
                  )
                : [];
            const allowBehindLiveSlackRun =
              preserveRows[0]?.preserve_next_run_at === 1 &&
              preserveRows[0]?.has_other_source_in_flight === 0;
            if (occurrence !== null && !allowBehindLiveSlackRun) {
              const promotes =
                active.openItemsEnabled !== true &&
                occurrence.state === "queued" &&
                scheduledTaskThreadMode(active) === "continue" &&
                active.sendMode === "auto" &&
                !isSlashCommand(occurrence.message);
              // A pause or edit during the lookup wins over promoting the waiting copy.
              if (promotes && (yield* findTask(active.id))?.updatedAt !== active.updatedAt) {
                return { task: active, threadId: null, dispatchFailed: false };
              }
              // A steering task sends the waiting copy now instead of adding a second one.
              const steered =
                promotes &&
                (yield* threadManagement
                  .steerQueuedRun({
                    threadId,
                    commandId: CommandId.make(
                      `scheduled-task-steer-queued:${occurrence.runId}:${startedAtIso}`,
                    ),
                    queuedRunId: occurrence.runId,
                  })
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("Could not steer queued scheduled task", {
                        taskId: active.id,
                        queuedRunId: occurrence.runId,
                        reason: error._tag,
                      }).pipe(Effect.as(false)),
                    ),
                  ));
              yield* rescheduleMissedRun(
                active,
                startedAt,
                steered
                  ? "previous occurrence steered into the running turn"
                  : occurrence.state === "awaiting"
                    ? "previous occurrence still awaiting background work"
                    : "previous occurrence still queued",
                occurrence.state === "held" ? HELD_OCCURRENCE_ERROR : undefined,
              );
              return { task: active, threadId: null, dispatchFailed: false };
            }
          }
        }
        // Run now and webhook deliveries are explicit requests, so only timed runs check first.
        if (trigger === "scheduled" && active.gateScript !== undefined) {
          const gate = yield* checkGate(active, active.gateScript);
          if (gate !== "passed") {
            yield* rescheduleMissedRun(
              active,
              // A clock step back during the gate must not offer the skipped slot again.
              DateTime.max(startedAt, yield* localNow),
              "gate script did not pass",
              gate === "skipped" ? undefined : gate,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // A pause or edit while the checks above awaited wins; the next poll reads the saved task.
        if (
          (checksQueuedRun || (trigger === "scheduled" && active.gateScript !== undefined)) &&
          (yield* findTask(active.id))?.updatedAt !== active.updatedAt
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // Reject queued deliveries after pause, same-id recreation or trigger changes.
        if (webhook !== undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : webhookPolicyBlock !== undefined
                  ? webhookPolicyBlock
                  : !active.enabled
                    ? "The task was paused before this delivery ran."
                    : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        // The report tool rejects paused tasks, so a run now would hold its sources until timeout.
        if (active.openItemsEnabled === true && !active.enabled) {
          return yield* taskError("Resume this Open items task before running it.", {
            taskId: active.id,
          });
        }
        if (
          openItemsSourcesOverride !== undefined &&
          openItemsSourcesOverride.length === 1 &&
          openItemsSourcesOverride[0] === "slack" &&
          (active.openItemsEnabled !== true ||
            !scheduledTaskUsesSlackSocket(active) ||
            (active.schedule.type !== "interval" && active.schedule.type !== "fixed_time") ||
            !scheduledTaskOpenItemsSources(active).includes("slack"))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // One transaction from prepareRun to markRunning, so a pause, edit or same-id recreation
        // lands wholly before it (and stops the run with nothing prepared) or after the run started.
        const started = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              // Prepare before marking running so a skipped fire never touches the run record.
              const preparedResult =
                active.openItemsEnabled === true
                  ? yield* Effect.result(
                      openItems.prepareRun({
                        taskId: active.id,
                        createdAt: active.createdAt,
                        sources: [
                          ...(openItemsSourcesOverride ?? scheduledTaskOpenItemsSources(active)),
                        ],
                        ...(openItemsSourcesOverride === undefined &&
                        active.openItemsCustomSources !== undefined
                          ? { customSources: active.openItemsCustomSources }
                          : {}),
                        ...(active.openItemsSourceActions
                          ? { sourceActions: active.openItemsSourceActions }
                          : {}),
                        runId: messageId,
                        startedAt: startedAtIso,
                        useSlackSocket: scheduledTaskUsesSlackSocket(active),
                        requireLiveSlack:
                          openItemsSourcesOverride !== undefined &&
                          openItemsSourcesOverride.length === 1 &&
                          openItemsSourcesOverride[0] === "slack",
                      }),
                    )
                  : undefined;
              // Reread last so any edit, even one in the same millisecond, rolls back the preparation.
              const fresh = yield* findTask(active.id, null);
              if (fresh === null || !sameTask(fresh, active)) {
                return yield* taskError("Schedule task changed before it could start. Try again.", {
                  taskId: active.id,
                });
              }
              // Every source is held or backing off, so a recurring fire sends nothing and is not a run.
              const preparedSkippedSlackIdle =
                preparedResult !== undefined &&
                Result.isSuccess(preparedResult) &&
                preparedResult.success !== null &&
                "skipped" in preparedResult.success;
              if (
                preparedSkippedSlackIdle ||
                (preparedResult !== undefined &&
                  Result.isSuccess(preparedResult) &&
                  preparedResult.success === null &&
                  ((trigger === "scheduled" && active.schedule.type !== "once") ||
                    openItemsSourcesOverride !== undefined))
              ) {
                if (trigger === "scheduled" && active.schedule.type !== "once") {
                  yield* sql`
                    UPDATE scheduled_tasks SET next_run_at = ${nextRunAt(active, startedAt)}
                    WHERE task_id = ${active.id}
                  `;
                }
                return "skipped" as const;
              }
              yield* markRunning(active, startedAtIso, webhook?.deliveryId, preserveNextRunAt);
              markedRunning = true;
              // Recovery must distinguish this delivery from other windows waiting on the same task.
              if (webhook !== undefined) {
                const pending =
                  yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running'
                  WHERE delivery_id = ${webhook.deliveryId} RETURNING delivery_id`;
                persistedWebhook = pending.length > 0;
              }
              // Set before the commit: a release for a rolled-back run matches no rows.
              holdsSources = preparedResult !== undefined && Result.isSuccess(preparedResult);
              return { preparedResult };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError(
                    webhook === undefined
                      ? "Could not start the scheduled run."
                      : "Could not start webhook run.",
                    { taskId: active.id, cause },
                  ),
            ),
            // Publish after the transaction ends, even if an interrupt lands after its commit.
            Effect.ensuring(
              active.openItemsEnabled === true
                ? Effect.andThen(notifyChanged, openItems.notifyChanged)
                : notifyChanged,
            ),
          );
        if (started === "skipped") {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        const { preparedResult } = started;

        const commandFireKey =
          webhook === undefined
            ? directRunFireKey(active.id, startedAt, trigger)
            : webhookFireKey(active.id, webhook.deliveryId);
        const commandId = CommandId.make(`scheduled-task:${commandFireKey}`);
        const prepared =
          preparedResult === undefined
            ? undefined
            : Result.isSuccess(preparedResult)
              ? preparedResult.success
              : // Without a prepared run the agent gets no source list, so nothing is sent.
                yield* taskError("Could not prepare the Open items run.", {
                  taskId: active.id,
                  cause: preparedResult.failure,
                });
        // A webhook's rendered prompt replaces the task prompt but keeps the Open items rules.
        const basePrompt = scheduledTaskPrompt({
          ...active,
          prompt: webhook?.prompt ?? active.prompt,
        });
        const contextBlock =
          prepared !== undefined && prepared !== null && prepared.contextBlock !== undefined
            ? prepared.enrichContextBlock !== undefined
              ? yield* prepared.enrichContextBlock.pipe(
                  Effect.catchCause(() => Effect.succeed(prepared.contextBlock)),
                )
              : prepared.contextBlock
            : undefined;
        const prompt = contextBlock !== undefined ? `${basePrompt}\n${contextBlock}` : basePrompt;
        const threadMode = scheduledTaskThreadMode(active);

        // Open items reports authorize against the dispatched run’s own message.
        const boundMode =
          active.openItemsEnabled === true ? "queue" : scheduledTaskEffectiveSendMode(active);

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
          modelSelection: ScheduledTask["modelSelection"] | undefined,
        ): Effect.Effect<
          ThreadManagementService.ThreadManagementSendResult,
          Effect.Error<ReturnType<typeof threadManagement.sendToThread>> | ScheduledTaskError
        > =>
          threadManagement
            .sendToThread({
              projectId,
              commandId: CommandId.make(`${commandId}:send`),
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: boundMode,
              ...(modelSelection === undefined ? {} : { modelSelection }),
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: active.createdBy,
              creationSource: active.creationSource,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap((shell) =>
                          // Open items runs stay in the scratch project, never following a moved thread.
                          shell === null ||
                          shell.projectId === projectId ||
                          active.openItemsEnabled === true
                            ? Effect.fail(error)
                            : selectModel(shell.projectId, active.id).pipe(
                                Effect.flatMap((model) =>
                                  sendBound(threadId, shell.projectId, retries - 1, model),
                                ),
                              ),
                        ),
                      ),
              }),
            );

        // A moved thread may have usable models even when its old project has none.
        const targetProject =
          prepared !== null && active.threadId !== null && active.openItemsEnabled !== true
            ? yield* threadManagement.getThreadShell(ThreadId.make(active.threadId)).pipe(
                Effect.map((shell) => shell?.projectId ?? active.projectId),
                Effect.orElseSucceed(() => active.projectId),
              )
            : active.projectId;
        // Enrichment or a thread launch can outlive the source definitions used to build the prompt.
        const sendPrepared = (
          threadId: ThreadId,
          model: ScheduledTask["modelSelection"] | undefined,
        ) => {
          const send = sendBound(threadId, targetProject, 2, model);
          if (
            !active.openItemsEnabled ||
            openItemsSourcesOverride !== undefined ||
            !active.openItemsCustomSources?.length
          ) {
            return send;
          }
          const verifiedSend = Effect.gen(function* () {
            const rows = yield* sql`
              SELECT 1 FROM scheduled_tasks
              WHERE task_id = ${active.id} AND created_at = ${active.createdAt}
                AND thread_id = ${threadId} AND enabled = 1 AND open_items_enabled = 1
                AND open_items_custom_revision = ${active.openItemsCustomRevision ?? 0}
            `.pipe(
              Effect.mapError((cause) =>
                taskError("Could not verify Open items sources.", { taskId: active.id, cause }),
              ),
            );
            if (rows.length === 0) {
              return yield* taskError("Open items sources changed before dispatch. Try again.", {
                taskId: active.id,
              });
            }
            return yield* send;
          });
          return dispatchLock.withLock(active.id, verifiedSend);
        };

        // A cancelled launch or send frees its sources now instead of waiting out the dispatch timeout.
        const releasePrepared = prepared
          ? openItems.releaseRun({ taskId: active.id, runId: messageId }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not release Open items source run", {
                  taskId: active.id,
                  error: error.message,
                }),
              ),
            )
          : Effect.void;
        // The thread a source run sends to, once known, so an interrupt can tell whether the turn landed.
        let sendTarget: { readonly projectId: ProjectId; readonly threadId: ThreadId } | null =
          null;
        const setSendTarget =
          (target: { readonly projectId: ProjectId; readonly threadId: ThreadId }) => () => {
            sendTarget = target;
          };
        // If the read fails, assume the turn landed and let the dispatch timeout free the sources.
        // Look up by thread alone so a thread moved to another project still answers.
        const messageQueued = (target: { readonly threadId: ThreadId }) =>
          threadManagement
            .getThreadRecords(target.threadId, ["messages"], { messageIds: [messageId] })
            .pipe(
              Effect.map(({ messages }) => messages.some((message) => message.id === messageId)),
              Effect.orElseSucceed(() => true),
            );
        // A queued turn owns its sources, so watch it to free them if the user stops it.
        const watchOutcome = (threadId: ThreadId) =>
          recordRunOutcome(active.id, startedAtIso, threadId, messageId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record scheduled run outcome", {
                taskId: active.id,
                cause,
              }),
            ),
            Effect.forkIn(serviceScope),
          );
        // An interrupted send keeps the sources when its turn already landed and now owns them.
        const releaseUnlessQueued = Effect.suspend(() => {
          const target = sendTarget;
          holdsSources = false;
          if (!prepared) return Effect.void;
          return target === null
            ? releasePrepared
            : messageQueued(target).pipe(
                Effect.flatMap((queued) =>
                  queued ? Effect.asVoid(watchOutcome(target.threadId)) : releasePrepared,
                ),
              );
        });
        releaseHeld = releaseUnlessQueued;
        // Choose once before dispatch. A failed send may already have queued a turn.
        const choice =
          // Every source is held or backing off and this run has no later chance, so it fails visibly.
          prepared === null
            ? Exit.fail(
                taskError("Every Open items source is busy or backing off. Try again later.", {
                  taskId: active.id,
                }),
              )
            : yield* Effect.exit(selectModel(targetProject, active.id));
        const boundThreadId = active.threadId;
        const dispatch =
          // Capture defects and interrupts too so dispatch failures still reach markCompleted.
          Exit.isFailure(choice)
            ? choice
            : boundThreadId === null
              ? yield* Effect.exit(
                  resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
                    Effect.flatMap((workspaceStrategy) =>
                      threadLaunch.launch({
                        commandId,
                        projectId: active.projectId,
                        title: active.title,
                        titleRenamed: true,
                        modelSelection: choice.value ?? active.modelSelection,
                        runtimeMode: active.runtimeMode,
                        interactionMode: active.interactionMode,
                        workspaceStrategy,
                        ...(active.openItemsEnabled === true
                          ? {}
                          : {
                              initialMessage: {
                                messageId,
                                scheduledTaskId: active.id,
                                text: prompt,
                                attachments: [],
                              },
                            }),
                        createdBy: active.createdBy,
                        creationSource: active.creationSource,
                      }),
                    ),
                    Effect.map((launched) => launched.threadId),
                    Effect.flatMap((threadId) =>
                      active.openItemsEnabled === true
                        ? bindThread(active, threadId).pipe(
                            // Unbound, the run's report could not authorize, so do not send.
                            Effect.flatMap((bound) =>
                              bound
                                ? Effect.sync(() => {
                                    sendTarget = { projectId: active.projectId, threadId };
                                  })
                                : Effect.fail(
                                    taskError("Could not bind the Open items run to its thread.", {
                                      taskId: active.id,
                                    }),
                                  ),
                            ),
                            Effect.andThen(sendPrepared(threadId, choice.value)),
                            Effect.map((sent) => ({
                              threadId,
                              queued: sent.delivery === "queued",
                            })),
                          )
                        : threadMode === "new_thread"
                          ? Effect.succeed({ threadId, queued: false })
                          : bindThread(active, threadId).pipe(
                              Effect.as({ threadId, queued: false }),
                            ),
                    ),
                    Effect.onInterrupt(() => releaseUnlessQueued),
                  ),
                )
              : yield* Effect.exit(
                  Effect.sync(
                    setSendTarget({
                      projectId: targetProject,
                      threadId: ThreadId.make(boundThreadId),
                    }),
                  ).pipe(
                    Effect.andThen(sendPrepared(ThreadId.make(boundThreadId), choice.value)),
                    Effect.map((sent) => ({
                      threadId: ThreadId.make(boundThreadId),
                      queued: sent.delivery === "queued",
                    })),
                    Effect.onInterrupt(() => releaseUnlessQueued),
                  ),
                );

        // A lost reply can hide a committed command. Check on the writer so a reader
        // failure cannot strand an immediate delivery's replay key without a retry window.
        const [receipt] =
          webhook !== undefined && dispatch._tag === "Failure"
            ? yield* sql<{ aggregate_id: ThreadId }>`
                SELECT aggregate_id FROM orchestration_command_receipts
                WHERE command_id = ${commandId} AND status = 'accepted'
              `.pipe(Effect.onError(() => Ref.set(webhook.dispatched, true)))
            : [];
        const result =
          receipt === undefined
            ? dispatch
            : Exit.succeed({ threadId: receipt.aggregate_id, queued: false });
        const runSucceeded = result._tag === "Success";
        const failure = runSucceeded
          ? undefined
          : Cause.squash(result.cause as Cause.Cause<unknown>);
        // A send can fail reading back a turn it already queued. A load failure can also come
        // before dispatch, so look for the message; if that read fails too, hold the sources.
        // Uninterruptible so an interrupt mid-lookup cannot release sources a queued turn owns.
        const queuedThreadId = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const queuedThreadId =
              isRunReadBackError(failure) ||
              ((isThreadLoadError(failure) || isThreadNotFoundError(failure)) &&
                (yield* messageQueued(failure)))
                ? failure.threadId
                : null;
            // An interrupted send already decided in releaseUnlessQueued and cleared holdsSources.
            if (!runSucceeded && queuedThreadId === null && holdsSources) yield* releasePrepared;
            const outcomeThreadId = runSucceeded ? result.value.threadId : queuedThreadId;
            if (holdsSources && outcomeThreadId !== null)
              watchQueued = Effect.asVoid(watchOutcome(outcomeThreadId));
            holdsSources = false;
            return queuedThreadId;
          }),
        );
        if (webhook !== undefined && runSucceeded) yield* Ref.set(webhook.dispatched, true);
        const completedAt = yield* localNow;
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value.threadId : null;
        const lastRunQueued = runSucceeded && result.value.queued;
        const moved = result._tag === "Failure" && threadMovedAway(result.cause);
        // One transaction, so an edit cannot land between reading the schedule and
        // writing the next run computed from it. The origin is read first: it reads
        // files, and the transaction holds SQLite's writer lock.
        const origin = yield* readWebhookOrigin;
        const record = Effect.gen(function* () {
          // Completion replaces the running marker needed to recover a missing first binding.
          if (
            webhook !== undefined &&
            runSucceeded &&
            boundThreadId === null &&
            threadMode !== "new_thread"
          ) {
            yield* sql`UPDATE scheduled_tasks SET thread_id = ${recoveredWebhookThread}
              WHERE task_id = ${task.id} AND thread_id IS NULL
                AND last_run_webhook_delivery_id = ${webhook.deliveryId}`;
          }
          const [row] = yield* getRows(task.id);
          const current = row === undefined ? null : yield* decodeRow(row, origin);
          const scheduleSource = current ?? task;
          // An unscheduled run starts a fresh interval, unless an edit during dispatch saved a new slot.
          const keepIntervalSlot =
            trigger === "scheduled" || !isSameSchedule(active.schedule, scheduleSource.schedule);
          // A save that pointed the task at another thread mid-run is not refused by this move.
          const movedOff = moved && scheduleSource.threadId === active.threadId;
          const completed: ScheduledTask = {
            ...scheduleSource,
            enabled: scheduleSource.enabled && !movedOff,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            nextRunAt: movedOff
              ? null
              : preserveNextRunAt
                ? scheduleSource.nextRunAt
                : nextRunAfterRun(
                    { ...scheduleSource, lastRunAt: startedAtIso },
                    completedAt,
                    keepIntervalSlot ? scheduleSource.nextRunAt : null,
                  ),
            lastRunStatus,
            lastRunError,
            lastRunQueued,
            lastRunInProgress: threadId !== null,
            runCount: scheduleSource.runCount + 1,
          };
          if (current === null) return { recorded: completed, written: false };
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: lastRunStatus,
            error: lastRunError,
            queued: lastRunQueued,
            startedAtIso,
            disable: movedOff,
            pendingOutcome: threadId === null ? null : { threadId, messageId },
            preserveNextRunAt: openItemsSourcesOverride !== undefined,
          });
          let written = false;
          if (webhook === undefined) written = yield* completion;
          else {
            const pending =
              yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId}`;
            if (pending.length === 0) written = yield* completion;
            else {
              const counted =
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = ${runSucceeded ? "completed" : "failed"}
                WHERE delivery_id = ${webhook.deliveryId} AND state NOT IN ('completed', 'failed') RETURNING delivery_id`;
              if (counted.length > 0) written = yield* completion;
            }
          }
          // A row recreated mid-run is not this run's, so report what is stored.
          return { recorded: written ? completed : current, written };
        });
        const { recorded, written } = yield* sql
          .withTransaction(record)
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError(
                    webhook === undefined
                      ? "Could not record schedule task run."
                      : "Could not record webhook completion.",
                    { taskId: task.id, cause },
                  ),
            ),
          );
        if (written) yield* notifyChanged;
        const outcomeThreadId = threadId ?? queuedThreadId;
        // Swap the fallback for the watcher in one step so an interrupt cannot drop both.
        yield* Effect.uninterruptible(
          Effect.suspend(() => {
            watchQueued = Effect.void;
            return written && outcomeThreadId !== null
              ? watchRunOutcome(active.id, startedAtIso, outcomeThreadId, messageId)
              : Effect.void;
          }),
        );
        // The stored row can belong to a replacement, so report this dispatch separately.
        return { task: recorded, threadId, dispatchFailed: !runSucceeded };
      }).pipe(
        Effect.onError((cause) =>
          // Leave timed runs and persisted webhook windows running on shutdown so
          // startup can recover their receipts and any missing first thread binding.
          // A run interrupted before it started has no row to fail, so skip the writer-lock wait.
          ((trigger === "scheduled" || persistedWebhook) && Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : markedRunning
              ? releaseStuckRun(
                  task,
                  startedAtIso,
                  errorMessage(cause),
                  trigger === "scheduled",
                  webhook?.deliveryId,
                  preserveNextRunAt,
                )
              : Effect.void
          ).pipe(
            // An interrupt after prepareRun commits must not leave its sources held.
            Effect.ensuring(Effect.suspend(() => (holdsSources ? releaseHeld : watchQueued))),
          ),
        ),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        (reserved) =>
          reserved
            ? run
            : trigger !== "scheduled"
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed({ task, threadId: null, dispatchFailed: false }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
    ) {
      const next = nextRunAt(task, now, task.nextRunAt);
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        reason,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
            ${
              runError === undefined
                ? sql``
                : sql`, last_run_status = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN 'failed' ELSE last_run_status END,
                  last_run_error = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN ${runError} ELSE last_run_error END`
            }
        WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
          AND next_run_at IS ${task.nextRunAt}
          AND updated_at IS ${task.updatedAt}
          AND last_run_at IS ${task.lastRunAt}
          AND open_items_enabled = ${task.openItemsEnabled === true ? 1 : 0}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (updated.length > 0) yield* notifyChanged;
    });

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        if (yield* dueTasks.isIdle(nowMs)) return;
        const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
        const readVersion = yield* dueTasks.version;
        const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
        const nextRunAt = next?.next_run_at ?? null;
        if (nextRunAt === null || nextRunAt > iso(now)) {
          const nextDueAt =
            nextRunAt === null
              ? Option.some(Infinity)
              : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
          if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
            yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
          }
          return;
        }
        const tasks = yield* listDueTasks(now).pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const due = tasks.flatMap((task) =>
          task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
        );
        yield* Effect.forEach(
          due,
          ({ task, dueAt }) =>
            Effect.suspend(() => {
              // A missed slot does not skip a later one the server is back in time for.
              const slot = isMissedFixedTimeRun(task.schedule, dueAt, now)
                ? currentFixedTimeSlot(task.schedule, now)
                : dueAt;
              return slot === null
                ? rescheduleMissedRun(
                    task,
                    now,
                    "missed",
                    "Missed a scheduled run because the server was not running at that time.",
                  )
                : runTask(task, "scheduled", undefined, slot);
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
              // Not awaited: a dispatch that never returns would hold the scheduler's
              // permit and stop every other task. activeRuns keeps a task to one run.
              Effect.forkIn(serviceScope, { startImmediately: true }),
            ),
          { discard: true },
        );
      },
    );

    // Recover crash-left running rows that the due-task filter would otherwise skip forever.
    yield* Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const now = yield* localNow;
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              const task = decoded.success;
              const startedAt =
                task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
              // A clock step back across the interrupted slot must not hide it from the receipt check.
              const recoveryTime = Option.isSome(startedAt)
                ? DateTime.max(DateTime.setZone(startedAt.value, now.zone), now)
                : now;
              const slot = task.enabled ? currentFixedTimeSlot(task.schedule, recoveryTime) : null;
              const scheduledNext =
                task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
              // Keep a recurring slot intact when recovering an extra scan, even if it is now due.
              const preserveScheduledSlot =
                row.last_run_preserve_next_run_at === 1 &&
                task.enabled &&
                task.schedule.type !== "once" &&
                Option.isSome(scheduledNext);
              // A slot still on time that came after the interrupted run started was never sent,
              // unless an edit or re-enable during the run already saved a later occurrence. A
              // stored time between the two (another host zone's today) still means today's slot.
              const laterOccurrence =
                slot === null ? null : nextScheduledRunAt(task.schedule, slot);
              const next =
                slot !== null &&
                Option.isSome(startedAt) &&
                DateTime.toEpochMillis(startedAt.value) < DateTime.toEpochMillis(slot) &&
                !(
                  laterOccurrence !== null &&
                  Option.isSome(scheduledNext) &&
                  DateTime.toEpochMillis(scheduledNext.value) >=
                    DateTime.toEpochMillis(laterOccurrence)
                )
                  ? iso(slot)
                  : preserveScheduledSlot
                    ? iso(scheduledNext.value)
                    : nextRunAfterRun(task, now);
              const hasIntervalSlot =
                task.enabled && task.schedule.type === "interval" && Option.isSome(scheduledNext);
              // A one-time run, a still-due fixed-time slot inside its grace period, or an interval
              // run that was due when it started (not a Run now ahead of it) commits its dispatch
              // with an accepted receipt; without one, run it again.
              const retryAt =
                next === null && task.enabled && task.schedule.type === "once"
                  ? DateTime.make(task.schedule.runAt)
                  : slot !== null &&
                      Option.isSome(startedAt) &&
                      DateTime.toEpochMillis(startedAt.value) >= DateTime.toEpochMillis(slot) &&
                      Option.isSome(scheduledNext) &&
                      DateTime.toEpochMillis(scheduledNext.value) <= DateTime.toEpochMillis(slot)
                    ? Option.some(slot)
                    : hasIntervalSlot &&
                        Option.isSome(startedAt) &&
                        DateTime.toEpochMillis(scheduledNext.value) <=
                          DateTime.toEpochMillis(startedAt.value)
                      ? scheduledNext
                      : Option.none();
              const runCommandIds = Option.isSome(startedAt)
                ? directRunCommandIds(task.id, startedAt.value)
                : [];
              // An edit during dispatch can move the interval slot into the future. Its receipt
              // still determines cadence even though that slot cannot be retried.
              const accepted =
                (Option.isSome(retryAt) || hasIntervalSlot) &&
                Option.isSome(startedAt) &&
                (yield* sql<{ readonly command_id: string }>`
                  SELECT command_id FROM orchestration_command_receipts
                  WHERE status = 'accepted' AND command_id IN ${sql.in(runCommandIds)}
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map((rows) => rows.map((row) => row.command_id)),
                  Effect.orElseSucceed(() => false as const),
                ));
              const retry = Option.isSome(retryAt) && accepted !== false && accepted.length === 0;
              // A dispatched scheduled run keeps the cadence of its slot, as when it finishes.
              const keepCadence =
                accepted !== false && accepted.some((id) => id.endsWith(":scheduled"));
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = 'Run was interrupted by a server restart.',
                    last_run_preserve_next_run_at = 0,
                    thread_id = ${recoveredThread(runCommandIds)},
                    next_run_at = ${retry && Option.isSome(retryAt) ? iso(retryAt.value) : keepCadence && !preserveScheduledSlot ? nextRunAfterRun(task, now, task.nextRunAt) : next},
                    updated_at = ${iso(now)},
                    run_count = run_count + CASE WHEN ${retry ? 1 : 0} = 1 THEN 0 WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                    ) THEN 0 ELSE 1 END
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
              return;
            }
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  last_run_preserve_next_run_at = 0,
                  updated_at = ${iso(now)},
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                  ) THEN 0 ELSE 1 END
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    // Resume outcome watches for turns a restart left unfinished, including queued Open items claims.
    yield* Effect.gen(function* () {
      const pendingRows = yield* sql<{
        task_id: ScheduledTaskId;
        last_run_at: string;
        pending_outcome_thread_id: ThreadId;
        pending_outcome_message_id: MessageId;
      }>`
        SELECT task_id, last_run_at, pending_outcome_thread_id, pending_outcome_message_id
        FROM scheduled_tasks
        WHERE pending_outcome_message_id IS NOT NULL AND last_run_at IS NOT NULL
      `;
      const watched = new Set(
        pendingRows.map((row) => `${row.task_id}:${row.pending_outcome_message_id}`),
      );
      yield* Effect.forEach(
        pendingRows,
        (row) =>
          watchRunOutcome(
            row.task_id,
            row.last_run_at,
            row.pending_outcome_thread_id,
            row.pending_outcome_message_id,
          ),
        { discard: true },
      );
      const openItemRows = yield* sql<{
        task_id: ScheduledTaskId;
        run_id: MessageId;
        thread_id: ThreadId;
        started_at: string;
      }>`
        SELECT DISTINCT h.task_id, h.dispatch_run_id AS run_id, t.thread_id,
          h.dispatch_started_at AS started_at
        FROM open_item_source_health h JOIN scheduled_tasks t ON t.task_id = h.task_id
        WHERE h.dispatch_run_id IS NOT NULL AND h.finalized_run_id IS NOT h.dispatch_run_id
          AND t.thread_id IS NOT NULL AND h.dispatch_started_at IS NOT NULL
      `;
      const resent = yield* sql<{ task_id: ScheduledTaskId; delivery_id: string }>`
        SELECT task_id, delivery_id FROM scheduled_task_webhook_pending WHERE state = 'running'
      `;
      // Webhook recovery resends these runs; releasing first would strip their context.
      const resentRunIds = new Set(
        resent.map((row) => runMessageId(webhookFireKey(row.task_id, row.delivery_id))),
      );
      yield* Effect.forEach(
        openItemRows.filter(
          (row) => !resentRunIds.has(row.run_id) && !watched.has(`${row.task_id}:${row.run_id}`),
        ),
        (row) => watchRunOutcome(row.task_id, row.started_at, row.thread_id, row.run_id),
        { discard: true },
      );
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not resume scheduled run outcome watches", { cause }),
      ),
    );

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      listRows().pipe(
        Effect.map((tasks) => ({
          tasks,
          openItemActions: true as const,
          openItemChecklistActions: true as const,
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (requested) {
      // A webhook task the policy blocks can still be edited while it is off.
      if (
        requested.enabled &&
        requested.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(
          webhookPolicyBlock,
          requested.id === undefined ? {} : { taskId: requested.id },
        );
      }
      const uuid =
        requested.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        requested.id ??
        (requested.commandId
          ? scheduledTaskIdForCommand(requested.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));
      // Look up by the *resolved* id so idempotent creates (commandId replays)
      // keep their run history, and so real load failures propagate instead
      // of silently resetting an existing row.
      const initial = yield* findTask(id, null);
      const openItemsEnabled = requested.openItemsEnabled ?? initial?.openItemsEnabled === true;
      const openItemsSlackSocketEnabled =
        requested.openItemsSlackSocketEnabled ?? initial?.openItemsSlackSocketEnabled !== false;
      // Open items tasks always run in No project: one reused thread, fresh context each run.
      const input: ScheduledTaskUpsertInput = openItemsEnabled
        ? {
            ...requested,
            projectId: (yield* managedFolders.ensureScratchProject.pipe(
              Effect.mapError((cause) =>
                taskError("Could not prepare No project for Open items.", { taskId: id, cause }),
              ),
            )).projectId,
            threadMode: "fresh_session",
            workspaceStrategy: { type: "root" },
            // Keeps only the root-workspace thread an Open items run created, not a caller's or worktree thread.
            ...(requested.unbindThread === true ||
            initial?.openItemsEnabled !== true ||
            initial.workspaceStrategy.type !== "root" ||
            initial.runtimeMode !== requested.runtimeMode
              ? { threadId: null, unbindThread: true }
              : { threadId: initial.threadId }),
          }
        : requested;
      if (
        openItemsEnabled &&
        (input.schedule.type === "once" || input.schedule.type === "webhook")
      ) {
        return yield* taskError("An Open items task requires an interval or fixed-time schedule.", {
          taskId: id,
        });
      }
      // An unchanged destination is not validated (it may be archived). Inherit the
      // binding at commit time so a concurrent unbind cannot restore the old thread.
      const threadId = input.threadId === initial?.threadId ? null : (input.threadId ?? null);
      if (threadId !== null && input.threadMode !== "new_thread") {
        yield* requireDestinationThread(threadId, input.projectId, id);
      }
      const workspaceStrategy = yield* resolveWorkspaceStrategy(
        input.projectId,
        input.workspaceStrategy,
      );
      const origin = yield* readWebhookOrigin;
      // Resolve omissions and validate revisions against the same row under SQLite's writer lock.
      const saved = yield* dispatchLock
        .withLock(
          id,
          sql.withTransaction(
            saveTaskInTx(
              id,
              { ...input, threadId, workspaceStrategy },
              initial,
              origin,
              openItemsEnabled,
              openItemsSlackSocketEnabled,
            ),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not save schedule task.", { taskId: id, cause }),
          ),
        );
      yield* notifyChanged;
      if (saved.openItemsCustomRevision !== undefined) yield* openItems.notifyChanged;
      return { task: saved };
    });

    const saveTaskInTx = Effect.fnUntraced(function* (
      id: ScheduledTaskId,
      input: ScheduledTaskUpsertInput,
      initial: ScheduledTask | null,
      origin: WebhookOrigin,
      openItemsEnabled: boolean,
      openItemsSlackSocketEnabled: boolean,
    ) {
      const now = yield* localNow;
      const existingTask = yield* findTask(id, origin);
      if (input.requireExisting === true && existingTask === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      // Preserve a concurrent toggle or departure disable on an unrelated edit.
      const enabled =
        initial?.enabled === input.enabled && existingTask !== null
          ? existingTask.enabled
          : input.enabled;
      if (enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(webhookPolicyBlock, { taskId: id });
      }
      const threadMode = resolveThreadMode(input, existingTask ?? initial);
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project, so moving the task leaves it for a new one.
      const movedOffThread =
        existingTask !== null &&
        existingTask.projectId !== input.projectId &&
        keptThreadId === existingTask.threadId;
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      // Refused on save rather than at run time; a disabled task can still be saved, so one
      // stored above the ceiling can be turned off before its mode is lowered. A task bound to a
      // thread runs in that thread's mode, which the orchestrator checks instead. Checked before
      // the save consumes a webhook secret.
      const modeDenial =
        enabled && threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, input.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const requestedSchedule = input.schedule;
      const preserveQuietHours =
        requestedSchedule.type === "interval" && requestedSchedule.quietHours === undefined;
      const schedule: ScheduledTask["schedule"] =
        requestedSchedule.type === "webhook"
          ? {
              type: "webhook",
              signature:
                requestedSchedule.signature == null
                  ? null
                  : {
                      header: requestedSchedule.signature.header.toLowerCase(),
                      encoding: requestedSchedule.signature.encoding,
                      prefix: requestedSchedule.signature.prefix,
                    },
              maxDeliveryAgeMinutes: requestedSchedule.maxDeliveryAgeMinutes ?? null,
              ...(requestedSchedule.dedupe === undefined
                ? existingTask?.schedule.type === "webhook" &&
                  existingTask.schedule.dedupe !== undefined
                  ? { dedupe: existingTask.schedule.dedupe }
                  : {}
                : { dedupe: requestedSchedule.dedupe }),
              ...webhookFilters(
                // Omitted keeps the stored filters, so a client that predates
                // them can re-save a task without clearing them.
                requestedSchedule.filters ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.filters
                    : undefined),
              ),
            }
          : requestedSchedule.type === "once"
            ? { type: "once", runAt: iso(DateTime.makeUnsafe(requestedSchedule.runAt)) }
            : requestedSchedule.type === "interval"
              ? {
                  type: "interval",
                  everyMs: requestedSchedule.everyMs,
                  ...(requestedSchedule.quietHours
                    ? { quietHours: requestedSchedule.quietHours }
                    : {}),
                }
              : requestedSchedule;
      const quietHours =
        existingTask?.schedule.type === "interval" ? existingTask.schedule.quietHours : undefined;
      const effectiveSchedule =
        preserveQuietHours && schedule.type === "interval" && quietHours !== undefined
          ? { ...schedule, quietHours }
          : schedule;
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === enabled &&
        isSameSchedule(existingTask.schedule, effectiveSchedule);
      if (!scheduleUnchanged) {
        yield* requireFutureOnce({ enabled, schedule: effectiveSchedule }, now, id);
      }
      const custom = yield* resolveCustomSources(id, input, existingTask, random);
      const hasCustom = (custom.openItemsCustomSources?.length ?? 0) > 0;
      const sources =
        input.openItemsSources ??
        existingTask?.openItemsSources ??
        (hasCustom && existingTask?.openItemsEnabled !== true ? [] : undefined);
      if (openItemsEnabled && sources?.length === 0 && !hasCustom) {
        return yield* taskError("Pick at least one Open items source.", { taskId: id });
      }
      const activeSources = scheduledTaskOpenItemsSources(
        sources === undefined ? {} : { openItemsSources: sources },
      );
      if (
        custom.openItemsSourceActions?.some(
          ({ source, actions }) =>
            !activeSources.includes(source) ||
            actions.some((action) =>
              action.kind === "work"
                ? action.recordGuard !== undefined
                : action.kind === "link" && action.recordUrlPrefix !== undefined,
            ),
        )
      ) {
        return yield* taskError("Choose actions supported by an active Open items source.", {
          taskId: id,
        });
      }
      let webhook: { token: string | null; secret: string | null; secretChanged: boolean } = {
        token: null,
        secret: null,
        secretChanged: true,
      };
      if (input.schedule.type === "webhook") {
        const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
        const token = existing?.token ?? (yield* newWebhookToken);
        const signature = input.schedule.signature;
        // A secretRef is a value the user entered for an agent; this
        // save consumes it, so it cannot be used again. A replay of a
        // save that already used it keeps the secret that save stored.
        const replay = input.commandId !== undefined && existing?.secret != null;
        const fromRef =
          signature?.secretRef === undefined
            ? undefined
            : yield* secretRequests
                .consume({ ref: signature.secretRef, projectId: input.projectId })
                .pipe(
                  Effect.catch((error) =>
                    replay ? Effect.void : Effect.fail(taskError(error.message, { taskId: id })),
                  ),
                );
        // A ref, when given, is the only source: a plain secret sent
        // alongside it must not replace what a replayed save stored.
        const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
        const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
        const secretChanged = signature == null || provided !== undefined || existing === null;
        if (signature != null && secret === null) {
          return yield* taskError("A webhook signature check needs a signing secret.", {
            taskId: id,
          });
        }
        webhook = { token, secret, secretChanged };
      }
      const gateScript =
        input.gateScript === undefined ? existingTask?.gateScript : input.gateScript;
      const { createdFrom } = existingTask ?? initial ?? input;
      const task: ScheduledTask = {
        id,
        title: input.title,
        prompt: input.prompt,
        enabled,
        schedule: effectiveSchedule,
        projectId: input.projectId,
        threadId,
        threadMode,
        // Omitted keeps the stored mode, so clients and tools that predate it keep it on re-save.
        sendMode: input.sendMode ?? existingTask?.sendMode ?? "queue",
        ...(gateScript == null ? {} : { gateScript }),
        ...(openItemsEnabled ? { openItemsEnabled } : {}),
        ...(sources === undefined ? {} : { openItemsSources: [...new Set(sources)] }),
        ...custom,
        ...(!openItemsSlackSocketEnabled ? { openItemsSlackSocketEnabled: false } : {}),
        workspaceStrategy: input.workspaceStrategy,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? initial?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        ...(createdFrom === undefined ? {} : { createdFrom }),
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt({ enabled, schedule: effectiveSchedule }, now),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        ...(existingTask?.lastRunQueued === true ? { lastRunQueued: true } : {}),
        ...(existingTask?.lastRunInProgress === true ? { lastRunInProgress: true } : {}),
        runCount: existingTask?.runCount ?? 0,
      };
      yield* saveTask(
        task,
        existingTask,
        input.requireExisting === true,
        input.sendMode,
        scheduleUnchanged ? existingTask.schedule : null,
        threadId === null && input.unbindThread === true ? (existingTask?.threadId ?? null) : null,
        webhook,
      );
      return (yield* findTask(id, origin)) ?? task;
    });

    const setEnabledInTx = Effect.fnUntraced(function* (
      input: ScheduledTaskSetEnabledInput,
      origin: WebhookOrigin,
    ) {
      const existing = yield* findTask(input.id, origin);
      if (existing === null) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      if (existing.enabled === input.enabled) return { task: existing, changed: false };
      if (
        input.enabled &&
        existing.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(webhookPolicyBlock, { taskId: input.id });
      }
      const modeDenial =
        input.enabled && existing.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: input.id });
      }
      const now = yield* localNow;
      yield* requireFutureOnce(
        { enabled: input.enabled, schedule: existing.schedule },
        now,
        input.id,
      );
      const next = nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      // Pausing blocks the in-flight run's report, so free its source claims with the pause.
      const updated = yield* sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET enabled = ${input.enabled ? 1 : 0},
            next_run_at = ${next},
            updated_at = ${iso(now)}
        WHERE task_id = ${input.id}
        RETURNING task_id
      `.pipe(
        Effect.tap((rows) =>
          input.enabled || rows.length === 0
            ? Effect.void
            : sql`
                UPDATE open_item_source_health SET finalized_run_id = dispatch_run_id
                WHERE task_id = ${input.id} AND dispatch_run_id IS NOT NULL
              `.pipe(Effect.asVoid),
        ),
        Effect.mapError((cause) =>
          taskError("Could not update schedule task.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      return {
        task: { ...existing, enabled: input.enabled, nextRunAt: next, updatedAt: iso(now) },
        changed: true,
      };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input) {
      const origin = yield* readWebhookOrigin;
      const existing = yield* findTask(input.id, origin);
      if (existing !== null && existing.enabled === input.enabled) return { task: existing };
      const result = yield* dispatchLock
        .withLock(input.id, sql.withTransaction(setEnabledInTx(input, origin)))
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
      if (result.changed) yield* notifyChanged;
      return { task: result.task };
    });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(id);
            return next;
          }),
        ],
        { discard: true },
      );

    const deleteTask: ScheduledTaskService["Service"]["delete"] = (input) =>
      dispatchLock.withLock(input.id, deleteRow(input.id)).pipe(
        // An interrupt can land after the commit, so only a real failure skips publishing.
        Effect.onExit((exit) =>
          Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
            ? Effect.void
            : forgetWebhookTask(input.id).pipe(
                Effect.andThen(notifyChanged),
                Effect.andThen(openItems.notifyChanged),
              ),
        ),
        Effect.as({ id: input.id }),
      );

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const removed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            yield* sql`
              DELETE FROM open_item_reports
              WHERE scheduled_task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
            `;
            yield* sql`
              DELETE FROM open_item_source_health
              WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
            `;
            return yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
          publishUnlessFailed((removed) => removed.length > 0),
        );
      yield* Effect.forEach(removed, ({ task_id }) => forgetWebhookTask(task_id), {
        discard: true,
      });
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const moved = yield* sql<{ task_id: ScheduledTaskId }>`
        UPDATE scheduled_tasks SET project_id = ${input.projectId}
        WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not move the thread's schedule tasks.", { cause }),
        ),
      );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input: ScheduledTaskRunNowInput) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type === "webhook") {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      return yield* runTask(task, "manual").pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliverySummaryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliverySummaryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliverySummaryRow>`
        SELECT
          d.delivery_id, d.task_id, d.received_at, d.method, d.headers_json,
          d.body_bytes, d.outcome, d.signature_verified, d.missing_fields_json, d.error,
          EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.ignore);

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((entry) => nowMs - entry.at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const webhookPermit = Effect.fn("ScheduledTaskService.webhookPermit")(function* (
      id: ScheduledTaskId,
    ) {
      const existing = (yield* Ref.get(webhookPermits)).get(id);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(webhookPermits, (permits) => {
        const raced = permits.get(id);
        return raced === undefined
          ? [created, new Map(permits).set(id, created)]
          : [raced, permits];
      });
    });

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        yield* releaseReplay(deliveryId);
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
          SELECT substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
        )`.pipe(Effect.mapError(dedupeError));
        if (deliveryId.startsWith("delivery:relay:"))
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${deliveryId.slice("delivery:relay:".length)}`.pipe(
            Effect.mapError(dedupeError),
          );
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
    ) {
      const runOutcome = (outcome: "started" | "skipped" | "failed") =>
        Effect.all([
          Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
          Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
        ]);
      const dispatched = yield* Ref.make(false);
      return yield* runTask(task, "webhook", { deliveryId, prompt, dispatched }).pipe(
        Effect.flatMap(({ dispatchFailed }) =>
          dispatchFailed
            ? runOutcome("failed").pipe(
                Effect.andThen(markDeliveryFailed(deliveryId, "The run failed to start.")),
                Effect.andThen(releaseFailedDelivery(deliveryId)),
              )
            : runOutcome("started"),
        ),
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            runOutcome("skipped").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
            ),
        }),
        Effect.as(true),
        // Dispatch success owns the replay key even if later bookkeeping fails.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const started = yield* Ref.get(dispatched);
            yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
            yield* runOutcome(started ? "started" : "failed");
            yield* markDeliveryFailed(
              deliveryId,
              started
                ? "The run started, but completion could not be recorded."
                : "The run failed to start.",
            );
            if (!started) {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const counted =
                      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'failed'
                WHERE delivery_id = ${deliveryId} AND state = 'running' RETURNING delivery_id`;
                    if (counted.length > 0)
                      yield* sql`UPDATE scheduled_tasks SET run_count = run_count + 1
                WHERE task_id = ${task.id} AND created_at = ${task.createdAt}`;
                  }),
                )
                .pipe(Effect.mapError(dedupeError));
              yield* releaseFailedDelivery(deliveryId);
            }
            // Pending windows retry the same command id to finish bookkeeping.
            return !started;
          }),
        ),
      );
    });

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
      }
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request).pipe(
        // Accepted deliveries may have queued a coalescing window.
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (request: WebhookTriggerRequest) {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (schedule.type !== "webhook") return yield* notFound;

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        request.relayDeliveryId === undefined
          ? `delivery:${yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
              )}`
          : `delivery:relay:${request.relayDeliveryId}`,
      );
      // Claimed in its own table, kept longer than the relay holds a request,
      // because the delivery log is trimmed. A rate-limited delivery stays
      // held on the relay, so it must give up its claim or the next pass
      // would treat it as already delivered.
      let claimAcquired = false;
      const releaseClaim = <A>(result: A) =>
        !claimAcquired || request.relayDeliveryId === undefined
          ? Effect.succeed(result)
          : sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id = ${request.relayDeliveryId}
              `.pipe(Effect.ignore, Effect.as(result));
      // From the claim until the run is forked nothing may interrupt: a
      // request dropped in between (the relay hangs up after its timeout)
      // would leave a claimed delivery that never runs, or a queue slot that
      // is never released.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (request.relayDeliveryId !== undefined) {
            const claimed = yield* sql<{ relay_delivery_id: string }>`
                INSERT INTO scheduled_task_webhook_relay_deliveries
                  (relay_delivery_id, task_id, seen_at)
                VALUES (${request.relayDeliveryId}, ${task.id}, ${iso(now)})
                ON CONFLICT (relay_delivery_id) DO NOTHING
                RETURNING relay_delivery_id
              `.pipe(
              Effect.mapError((cause) =>
                taskError("Could not record webhook delivery.", { taskId: task.id, cause }),
              ),
            );
            if (claimed.length === 0) {
              yield* observe("duplicate");
              return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
            }
            claimAcquired = true;
            yield* sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE seen_at < ${iso(DateTime.subtract(now, { hours: 48 }))}
              `.pipe(Effect.ignore);
          }
          const log = (
            outcome: ScheduledTaskWebhookDeliveryOutcome,
            details: {
              readonly signatureVerified?: boolean;
              readonly missing?: ReadonlyArray<string>;
              readonly renderedPrompt?: string;
              readonly error?: string;
            } = {},
          ) =>
            recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome,
              signatureVerified: details.signatureVerified ?? false,
              missing: details.missing ?? [],
              renderedPrompt: details.renderedPrompt ?? null,
              ...(details.error === undefined ? {} : { error: details.error }),
            });

          // Reject floods before signature work or rejection-log writes; valid
          // deliveries give this reservation back once validation succeeds.
          const rejectionReservation = { at: DateTime.toEpochMillis(now) };
          const rejectionSlot = yield* takeRateSlot(
            task.id,
            DateTime.toEpochMillis(now),
            webhookRejectedRateWindows,
            rejectionReservation,
          );
          if (rejectionSlot !== "allowed") {
            if (rejectionSlot === "first_rejected") yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          if (!task.enabled) {
            yield* log("disabled");
            yield* observe("disabled");
            return { _tag: "disabled" as const };
          }
          const signature = schedule.signature;
          if (signature !== null) {
            const verified =
              row.webhook_secret !== null &&
              (yield* verifyWebhookSignature({
                signature,
                secret: row.webhook_secret,
                headers: request.headers,
                body: request.body,
              }).pipe(Effect.provideService(Mac.Mac, mac)));
            if (!verified) {
              yield* log("rejected_signature");
              yield* observe("rejected_signature");
              return { _tag: "rejected_signature" as const };
            }
          }
          const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
          if (
            maxAgeMinutes !== null &&
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
              maxAgeMinutes * 60_000
          ) {
            yield* log("expired", { signatureVerified: signature !== null });
            yield* observe("expired");
            return { _tag: "expired" as const };
          }

          const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
            const current = windows.get(task.id);
            if (current === undefined) return windows;
            return new Map(windows).set(task.id, {
              ...current,
              accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
            });
          });

          const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
          if (failedFilter !== null) {
            if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
              yield* log("filtered", {
                signatureVerified: signature !== null,
                error: describeFailedWebhookFilter(failedFilter),
              });
            }
            yield* refundRejectionSlot;
            yield* observe("filtered");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "filtered" as const,
            });
          }

          const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
          if (
            schedule.dedupe === undefined &&
            (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
              .length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
          ) {
            if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
              yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
            Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
          );
          const queueKey = `${task.id}\u0000${task.createdAt}`;
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
            if (
              (row?.count ?? 0) + ((yield* Ref.get(webhookQueued)).get(queueKey) ?? 0) >=
              WEBHOOK_MAX_QUEUED_PER_TASK
            )
              return yield* Effect.fail("queue_full" as const);
          }).pipe(
            Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))),
          );
          const admit = <A, E>(effect: Effect.Effect<A, E>) =>
            sql.withTransaction(effect).pipe(
              Effect.catch((cause) =>
                cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                  ? Effect.succeed({
                      outcome:
                        cause === "queue_full"
                          ? ("queue_full" as const)
                          : ("rate_limited" as const),
                      log: cause === "first_rejected",
                    })
                  : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
              ),
            );
          const deduped =
            schedule.dedupe === undefined
              ? "run"
              : yield* admit(
                  Effect.gen(function* () {
                    const outcome = yield* acceptWebhookDedupe(
                      task,
                      request,
                      deliveryId,
                      DateTime.toEpochMillis(now),
                      reserve,
                      takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                      checkCapacity,
                      (ownerId) => replaceDeliveryRequest(ownerId, request),
                    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                    if (
                      outcome === "pending" ||
                      outcome === "coalesced" ||
                      (outcome === "duplicate" &&
                        (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now))))
                    )
                      yield* log(outcome === "pending" ? "accepted" : outcome, {
                        signatureVerified: signature !== null,
                      });
                    return outcome;
                  }),
                );
          if (typeof deduped !== "string") {
            yield* refundRejectionSlot;
            if (deduped.log) yield* log("rate_limited");
            yield* observe(deduped.outcome);
            return yield* releaseClaim({ _tag: "rate_limited", outcome: deduped.outcome } as const);
          }
          if (deduped !== "run") {
            if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
              yield* refundRejectionSlot;
            const outcome =
              deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
            yield* observe(outcome);
            if (deduped === "duplicate")
              return yield* releaseClaim({ _tag: "accepted", deliveryId, outcome } as const);
            claimAcquired = false;
            return { _tag: "accepted", deliveryId, outcome } as const;
          }
          const frameId = yield* random.randomBytes(6).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
            Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
          );
          const rendered = renderWebhookPrompt(task.prompt, request, frameId);
          // Providers trim the prompt before checking, so whitespace around
          // it is free.
          if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            yield* log("dispatch_failed", {
              signatureVerified: signature !== null,
              missing: rendered.missing,
              renderedPrompt: rendered.prompt,
              error: PROMPT_TOO_LONG,
            });
            yield* releaseReplay(deliveryId);
            yield* observe("prompt_too_long");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "prompt_too_long" as const,
            });
          }
          // Bound the deliveries one task holds, so steady traffic to a stuck
          // task cannot pile up parked fibers.
          yield* refundRejectionSlot;
          let queueReserved = false;
          const release = Effect.suspend(() => {
            if (!queueReserved) return Effect.void;
            queueReserved = false;
            return Ref.update(webhookQueued, (counts) => {
              const next = new Map(counts);
              const count = (next.get(queueKey) ?? 1) - 1;
              if (count <= 0) next.delete(queueKey);
              else next.set(queueKey, count);
              return next;
            });
          });
          // Serialize immediate reservations with persisted window admission.
          const reserveImmediate = Effect.gen(function* () {
            yield* checkCapacity;
            yield* reserve;
            yield* Ref.update(webhookQueued, (counts) =>
              new Map(counts).set(queueKey, (counts.get(queueKey) ?? 0) + 1),
            );
            queueReserved = true;
          });
          const admitted = yield* admit(
            Effect.gen(function* () {
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                reserveImmediate,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                  yield* log("duplicate", { signatureVerified: signature !== null });
              } else
                yield* log("accepted", {
                  signatureVerified: signature !== null,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                });
              return outcome;
            }),
          ).pipe(Effect.onError(() => release));
          if (typeof admitted !== "string") {
            yield* release;
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return yield* releaseClaim({
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const);
          }
          if (admitted === "duplicate") {
            yield* release;
            yield* observe("duplicate");
            return yield* releaseClaim({
              _tag: "accepted",
              deliveryId,
              outcome: "duplicate",
            } as const);
          }
          yield* observe("accepted");
          const permit = yield* webhookPermit(task.id);
          yield* runWebhookDelivery(task, deliveryId, rendered.prompt).pipe(
            permit.withPermits(1),
            Effect.ensuring(release),
            // A relay-delivered webhook is traced to the relay; the run it starts is local work
            // whose spans carry workspace paths.
            withLocalTracing,
            Effect.forkIn(serviceScope),
          );
          // Dispatch owns the accepted delivery now; retries must keep its claim.
          claimAcquired = false;
          return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
        }).pipe(
          Effect.onError(() =>
            Effect.all([
              releaseClaim(undefined),
              (request.relayDeliveryId === undefined || claimAcquired
                ? releaseReplay(deliveryId)
                : Effect.void
              ).pipe(Effect.ignore),
            ]),
          ),
        ),
      );
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks", {
      attributes: routineSpan,
    })(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (yield* pendingWebhooks.isIdle(now)) return;
      const readVersion = yield* pendingWebhooks.version;
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'pending' AND due_at <= ${now}`;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
      `.pipe(NodeSqliteClient.readOnly);
      // Workers can leave rows behind to retry, so keep polling while any are claimed.
      if (tasks.length === 0) {
        const [next] = yield* sql<{ due_at: number | null }>`
          SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state = 'pending'
        `.pipe(NodeSqliteClient.readOnly);
        yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(
        tasks,
        ({ task_id: taskId }) => {
          // One worker per task waits on its permit, then drains persisted rows in order.
          // Other tasks remain independent and ticks never reload an active task's payloads.
          const dispatch = Effect.gen(function* () {
            while (true) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                state: string;
              }>`
              SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                }
                yield* remove;
                continue;
              }
              // An accepted command belongs to its original thread, even if the task was rebound.
              // Finish its bookkeeping before parsing or dispatching the pending request again.
              if (entry.state === "running") {
                const fireKey = `${taskId}:webhook:${entry.delivery_id}`;
                const [receipt] = yield* sql<{ aggregate_id: ThreadId }>`
                  SELECT aggregate_id FROM orchestration_command_receipts
                  WHERE command_id = ${`scheduled-task:${fireKey}`} AND status = 'accepted'
                `.pipe(NodeSqliteClient.readOnly);
                if (receipt !== undefined) {
                  const threadId = receipt.aggregate_id;
                  const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
                  const [recorded] = yield* sql.withTransaction(
                    Effect.gen(function* () {
                      // Count each running window once, even when a newer run owns the outcome.
                      const counted = yield* sql`
                        UPDATE scheduled_tasks SET run_count = run_count + 1
                        WHERE task_id = ${taskId} AND EXISTS (
                          SELECT 1 FROM scheduled_task_webhook_pending
                          WHERE delivery_id = ${entry.delivery_id} AND state = 'running'
                        ) RETURNING task_id
                      `;
                      if (counted.length === 0) return [];
                      yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL
                      WHERE delivery_id = ${entry.delivery_id}`;
                      const latest = yield* sql<{ last_run_at: string }>`
                        UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL,
                          thread_id = ${recoveredWebhookThread}, pending_outcome_thread_id = ${threadId},
                          pending_outcome_message_id = ${messageId}
                        WHERE task_id = ${taskId} AND last_run_webhook_delivery_id = ${entry.delivery_id}
                        RETURNING last_run_at
                      `;
                      yield* remove;
                      return latest;
                    }),
                  );
                  yield* notifyChanged;
                  if (recorded !== undefined) {
                    yield* watchRunOutcome(taskId, recorded.last_run_at, threadId, messageId);
                  }
                  continue;
                }
              }
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent, so recovery keeps the prompt it was sent with.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                return {
                  task,
                  taskJson: task === snapshot ? null : yield* encodePendingTask(task),
                  rendered: renderWebhookPrompt(task.prompt, request, frameId),
                };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                yield* remove;
                continue;
              }
              const { task, taskJson, rendered } = prepared.value;
              if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                if (taskJson !== null)
                  yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = ${taskJson} WHERE delivery_id = ${entry.delivery_id}`;
                yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                if (!(yield* runWebhookDelivery(task, entry.delivery_id, rendered.prompt))) return;
              }
              yield* remove;
            }
          });
          // The worker owns its reservation, so an interrupt anywhere still releases it.
          return Effect.acquireUseRelease(
            Ref.modify(pendingInFlight, (active) =>
              active.has(taskId)
                ? ([false, active] as const)
                : ([true, new Set(active).add(taskId)] as const),
            ),
            (reserved) =>
              reserved
                ? webhookPermit(taskId).pipe(
                    Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
                    Effect.catch((cause) =>
                      Effect.logWarning("Pending webhook dispatch failed", { cause }),
                    ),
                    Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                      root: true,
                    }),
                  )
                : Effect.void,
            (reserved) =>
              reserved
                ? Ref.update(pendingInFlight, (active) => {
                    const next = new Set(active);
                    next.delete(taskId);
                    return next;
                  })
                : Effect.void,
          ).pipe(Effect.forkIn(serviceScope));
        },
        { discard: true },
      );
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());
    if (Option.isSome(slackSocket)) {
      yield* slackSocket.value.triageRequests.pipe(
        Stream.runForEach(() =>
          listRows().pipe(
            Effect.flatMap((tasks) => {
              const targets = tasks.filter(
                (task) =>
                  task.enabled &&
                  (task.schedule.type === "interval" || task.schedule.type === "fixed_time") &&
                  task.lastRunStatus !== "running" &&
                  scheduledTaskUsesSlackSocket(task),
              );
              return Effect.forEach(
                targets,
                (task) =>
                  runTask(task, "manual", undefined, undefined, ["slack"]).pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("Could not start Slack Socket Mode triage run", {
                        taskId: task.id,
                        cause,
                      }),
                    ),
                  ),
                { discard: true },
              );
            }),
            Effect.catch((cause) =>
              Effect.logWarning("Could not list tasks for Slack Socket Mode triage", { cause }),
            ),
          ),
        ),
        Effect.forkIn(serviceScope),
      );
    }

    return ScheduledTaskService.of({
      list,
      find: findTask,
      findSettled,
      subscribeList,
      upsert,
      setEnabled,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
