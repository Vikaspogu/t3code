import {
  artifactContentType,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import { searchableThreadCondition } from "../orchestration-v2/messageSearchIndex.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type { makeArtifactFiles } from "./ArtifactFiles.ts";
import { words } from "./ArtifactSearch.ts";
import { safeLabel } from "./CommandSanitizer.ts";

interface PendingRun {
  threadId: string;
  runId: string;
  sequence: number;
}

interface Reply extends PendingRun {
  projectId: string;
  instanceId: ProviderInstanceId;
  driver: string;
  attemptId: string;
  messageId: string;
  updatedAt: string;
  text: string;
}

const encode = new TextEncoder();
const pageSize = 64;
const maxHistoryAttempts = 3;

function deliveryRunId(event: OrchestrationV2DomainEvent) {
  if (
    event.type === "message.updated" &&
    event.payload.role === "assistant" &&
    event.payload.creationSource === "provider" &&
    !event.payload.streaming
  ) {
    return event.payload.runId;
  }
  if (event.type === "run.updated" && event.payload.status === "completed") {
    return event.payload.id;
  }
  return null;
}

export function makeArtifactDeliveries(options: {
  sql: SqlClient.SqlClient;
  files: Effect.Success<ReturnType<typeof makeArtifactFiles>>;
  settings: ServerSettings.ServerSettingsService["Service"];
  worker: Semaphore.Semaphore;
  current: () => number | undefined;
  notifyIndex: Effect.Effect<void>;
  reserve: (bytes: number) => boolean;
  reservePending: () => Effect.Effect<boolean, Error>;
}) {
  const { sql, files, settings, worker, current } = options;
  const providers = new Map<ProviderInstanceId, ProviderInstance>();
  const setProviders = (instances: readonly ProviderInstance[]) =>
    Effect.sync(() => {
      providers.clear();
      for (const instance of instances) {
        if (instance.enabled && instance.remoteMedia?.resolveDeliveries) {
          providers.set(instance.instanceId, instance);
        }
      }
    });

  const accepts = (event: OrchestrationV2DomainEvent) =>
    event.providerInstanceId !== undefined &&
    providers.has(event.providerInstanceId) &&
    deliveryRunId(event) !== null;

  const eligibleReply = sql`
    JOIN orchestration_v2_projection_provider_threads p ON p.provider_thread_id=r.provider_thread_id
      AND p.thread_id=r.thread_id AND p.provider_instance_id=r.provider_instance_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id AND t.deleted_at IS NULL
    JOIN projection_projects project ON project.project_id=t.project_id AND project.deleted_at IS NULL
    JOIN orchestration_v2_projection_messages m ON m.run_id=r.run_id AND m.thread_id=r.thread_id
    WHERE r.status='completed' AND m.streaming=0 AND m.role='assistant'
      AND json_extract(m.payload_json,'$.creationSource')='provider'`;

  // The reply and successful run can commit in either order. Only store the key here.
  const enqueue = Effect.fn("ArtifactDeliveries.enqueue")(function* (
    events: readonly OrchestrationV2StoredEvent[],
  ) {
    if (!providers.size) return;
    for (const { event, sequence } of events) {
      if (!event.providerInstanceId) continue;
      const driver = providers.get(event.providerInstanceId)?.driverKind;
      if (!driver) continue;
      const runId = deliveryRunId(event);
      if (!runId) continue;
      yield* sql`
        INSERT INTO artifact_pending_deliveries(thread_id, run_id, provider_instance_id, source_sequence)
        SELECT r.thread_id, r.run_id, r.provider_instance_id, ${sequence}
        FROM orchestration_v2_projection_runs r ${eligibleReply}
          AND r.run_id=${runId} AND r.thread_id=${event.threadId}
          AND r.provider_instance_id=${event.providerInstanceId} AND p.driver=${driver}
        ON CONFLICT(thread_id,run_id) DO UPDATE SET source_sequence=excluded.source_sequence,
          provider_instance_id=excluded.provider_instance_id,attempts=0,retry_at=0
        WHERE excluded.source_sequence>artifact_pending_deliveries.source_sequence`;
    }
  });

  const importPage = Effect.fn("ArtifactDeliveries.importPage")(function* (
    drivers: readonly string[],
  ) {
    const [state] = yield* sql<{ after: string | null; through: string }>`
      SELECT delivery_after AS "after", delivery_through AS "through" FROM artifact_library_state WHERE enabled=1`;
    if (!state) return false;
    const queue = (ids: readonly string[]) => sql`
      INSERT OR IGNORE INTO artifact_pending_deliveries(thread_id,run_id,provider_instance_id,source_sequence)
      SELECT r.thread_id,r.run_id,r.provider_instance_id,0
      FROM orchestration_v2_projection_runs r ${eligibleReply}
        AND ${sql.in("r.run_id", ids)} AND ${sql.in("p.driver", drivers)}`;
    if (state.after !== null) {
      const rows = yield* sql<{ id: string }>`
        SELECT run_id AS id FROM orchestration_v2_projection_runs
        WHERE run_id>${state.after} AND run_id<=${state.through}
        ORDER BY run_id LIMIT ${pageSize + 1}`;
      const page = rows.slice(0, pageSize);
      if (page.length) yield* queue(page.map((row) => row.id));
      const next = rows.length > pageSize ? page.at(-1)!.id : null;
      yield* sql`UPDATE artifact_library_state SET delivery_after=${next}`;
      return true;
    }

    // A run may have started before collection paused, or its final reply may have arrived late.
    const [gap] = yield* sql<{ after: number; through: number }>`
      SELECT after_sequence AS "after",through_sequence AS "through" FROM artifact_delivery_gaps
      WHERE through_sequence IS NOT NULL ORDER BY after_sequence LIMIT 1`;
    if (!gap) return false;
    const events = yield* sql<{ sequence: number; id: string | null }>`
      SELECT sequence, CASE WHEN application_event_version=2 AND aggregate_kind='thread'
        AND event_type IN ('message.updated','run.updated','run.created')
        THEN coalesce(json_extract(metadata_json,'$.runId'),
          json_extract(payload_json,CASE WHEN event_type='message.updated' THEN '$.runId' ELSE '$.id' END))
        END AS id
      FROM orchestration_events WHERE sequence>${gap.after} AND sequence<=${gap.through}
      ORDER BY sequence LIMIT ${pageSize}`;
    const ids = events.flatMap((event) => (event.id ? [event.id] : []));
    if (ids.length) yield* queue(ids);
    const last = events.at(-1)?.sequence;
    if (last === undefined || last === gap.through)
      yield* sql`DELETE FROM artifact_delivery_gaps WHERE after_sequence=${gap.after}`;
    else
      yield* sql`UPDATE artifact_delivery_gaps SET after_sequence=${last} WHERE after_sequence=${gap.after}`;
    return true;
  }, sql.withTransaction);

  const source = (run: PendingRun) => sql`
    FROM artifact_pending_deliveries q
    JOIN orchestration_v2_projection_runs r ON r.thread_id=q.thread_id AND r.run_id=q.run_id
      AND r.provider_instance_id=q.provider_instance_id
    ${eligibleReply}
      AND q.thread_id=${run.threadId} AND q.run_id=${run.runId} AND q.source_sequence=${run.sequence}
      AND json_type(r.payload_json,'$.activeAttemptId')='text'
      AND project.archived_at IS NULL AND ${searchableThreadCondition(sql, "t")}
      AND NOT EXISTS (SELECT 1 FROM artifact_project_removal WHERE project_id=t.project_id)`;

  const publish = Effect.fn("ArtifactDeliveries.publish")(function* (
    reply: Reply,
    key: string,
    name: string,
    mime: string,
    bytes: Uint8Array,
    active: () => boolean,
  ) {
    if (!active()) return false;
    const digest = yield* files.hash(bytes);
    const title = name.slice(0, 120).trim();
    const search = words(name).join(" ");
    // Slot zero belongs to the serialized installer until the source is rechecked.
    const release = Effect.gen(function* () {
      const [owner] =
        yield* sql`SELECT 1 FROM artifact_plan_versions WHERE digest=${digest} LIMIT 1`;
      if (!owner) yield* files.release(0, digest, true);
      yield* options.reservePending();
    });
    yield* options.reservePending();
    if (!options.reserve(bytes.length)) return false;
    return yield* Effect.gen(function* () {
      yield* files.install(0, digest, bytes);
      return yield* settings.withSettingsSnapshot((snapshot) =>
        sql.withTransaction(
          Effect.gen(function* () {
            if (!snapshot.enableArtifactLibrary || !active()) return false;
            const inserted = yield* sql`INSERT INTO artifact_plan_versions(
            project_id,thread_id,item_id,run_id,source_sequence,updated_at,size_bytes,digest,artifact_id,
            version,title,kind,file_name,mime_type,message_id,search_text,title_words)
            SELECT t.project_id,t.thread_id,${key},r.run_id,0,m.updated_at,${bytes.length},${digest},
              lower(hex(randomblob(16))),1,${title},${mime === "text/html" ? "html" : "file"},
              ${name},${mime},m.message_id,${search},${search}
            ${source(reply)}
              AND t.project_id=${reply.projectId} AND r.provider_instance_id=${reply.instanceId}
              AND p.driver=${reply.driver} AND json_extract(r.payload_json,'$.activeAttemptId')=${reply.attemptId}
              AND m.message_id=${reply.messageId} AND m.updated_at=${reply.updatedAt}
              AND json_extract(m.payload_json,'$.text')=${reply.text}
            ON CONFLICT DO NOTHING RETURNING row_id`;
            if (inserted.length) {
              yield* sql`UPDATE artifact_library_state SET generation=generation+1`;
              yield* options.notifyIndex;
            }
            return true;
          }),
        ),
      );
    }).pipe(Effect.ensuring(release.pipe(Effect.ignore)));
  }, worker.withPermits(1));

  const capture = Effect.fn("ArtifactDeliveries.capture")(function* (reply: Reply, before: number) {
    const provider = providers.get(reply.instanceId);
    const reader = provider?.remoteMedia;
    if (!reader?.resolveDeliveries || !reader.targetKey || provider?.driverKind !== reply.driver)
      return false;
    const active = () => current() === before && providers.get(reply.instanceId) === provider;
    const deliveries = yield* reader.resolveDeliveries(reply);
    let complete = true;
    for (const delivery of deliveries) {
      if (!active()) return false;
      const name = safeLabel(delivery.path.split("/").at(-1) ?? "")
        .slice(0, 255)
        .trim();
      const mime = artifactContentType(name);
      if (!mime || mime !== artifactContentType(delivery.path) || /[/\\]/.test(name)) continue;
      const key =
        "delivery:" +
        (yield* files.hash(
          encode.encode([reply.threadId, reply.messageId, delivery.path].join("\0")),
        ));
      const [known] = yield* sql`SELECT 1 FROM artifact_plan_versions WHERE item_id=${key}
        UNION ALL SELECT 1 FROM artifact_dismissed WHERE item_id=${key} LIMIT 1`;
      if (known) continue;
      if (!active()) return false;
      const result = yield* Effect.result(delivery.read);
      if (result._tag === "Failure") {
        complete = false;
        continue;
      }
      const bytes = result.success;
      if (!bytes || bytes.length > PROVIDER_SEND_TURN_MAX_FILE_BYTES) continue;
      if (!(yield* publish(reply, key, name, mime, bytes, active))) return false;
    }
    return complete && active();
  });

  const drain = Effect.gen(function* () {
    const before = current();
    if (before === undefined || !providers.size) return false;
    const ready = Array.from(providers.values())
      .filter((p) => p.remoteMedia?.targetKey)
      .map((p) => p.instanceId);
    if (!ready.length) return false;
    const drivers = Array.from(
      new Set(Array.from(providers.values(), (provider) => provider.driverKind)),
    );
    while (current() === before && (yield* importPage(drivers))) yield* Effect.yieldNow;
    const startedAt = yield* Clock.currentTimeMillis;
    while (current() === before) {
      const [run] = yield* sql<
        PendingRun & { attempts: number; retryAt: number }
      >`SELECT thread_id AS "threadId", run_id AS "runId",
        source_sequence AS sequence, attempts, retry_at AS "retryAt" FROM artifact_pending_deliveries
        WHERE ${sql.in("provider_instance_id", ready)}
        ORDER BY retry_at,source_sequence DESC LIMIT 1`;
      if (!run) return false;
      if (run.retryAt > startedAt) return true;
      const replies =
        yield* sql<Reply>`SELECT q.thread_id AS "threadId",q.run_id AS "runId",q.source_sequence AS sequence,
        t.project_id AS "projectId",r.provider_instance_id AS "instanceId",p.driver,
        json_extract(r.payload_json,'$.activeAttemptId') AS "attemptId",m.message_id AS "messageId",
        m.updated_at AS "updatedAt",json_extract(m.payload_json,'$.text') AS text ${source(run)}`;
      let complete = true;
      for (const reply of replies) {
        if (current() !== before) return false;
        if (!(yield* capture(reply, before).pipe(Effect.orElseSucceed(() => false))))
          complete = false;
      }
      if (current() !== before) return false;
      const sameRun = sql`WHERE thread_id=${run.threadId} AND run_id=${run.runId} AND source_sequence=${run.sequence}`;
      // Historical runs have no live event sequence. A fresh delivery can outlast a gateway outage.
      if (complete || (run.sequence === 0 && run.attempts + 1 >= maxHistoryAttempts)) {
        yield* sql`DELETE FROM artifact_pending_deliveries ${sameRun}`;
      } else {
        const nextAttempt = (yield* Clock.currentTimeMillis) + 60_000;
        yield* sql`UPDATE artifact_pending_deliveries SET attempts=attempts+1,retry_at=${nextAttempt} ${sameRun}`;
      }
    }
    return false;
  });
  return { setProviders, accepts, enqueue, drain };
}
