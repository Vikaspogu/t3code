import {
  type ProjectId,
  type OrchestrationV2TurnItem,
  type OrchestrationV2DomainEvent,
  type ArtifactLibraryItem,
  type ArtifactLibraryManageInput,
  type ArtifactLibrarySaveInput,
  type ArtifactLibraryRemovalInput,
  type ArtifactLibraryRemovalResult,
  type ArtifactLibraryListInput,
  type ArtifactLibraryListResult,
  type ArtifactLibraryReadInput,
  type ArtifactLibraryReadResult,
  type OrchestrationV2StoredEvent,
  ArtifactLibraryError,
} from "@t3tools/contracts";
import { proposedPlanTitle } from "@t3tools/shared/proposedPlanText";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { makeArtifactDeliveries } from "./ArtifactDeliveries.ts";
import {
  hasAssistantAttachments,
  makeAttachmentRecords,
  publishedHtml,
  type Publication,
} from "./ArtifactAttachments.ts";
import {
  makeArtifactStorage,
  nextArtifactVersion,
  type ArtifactData,
  type DirectSave,
} from "./ArtifactStorage.ts";
import { makeArtifactFiles } from "./ArtifactFiles.ts";
import { makeArtifactSearch, words } from "./ArtifactSearch.ts";
import { openArtifactSearch } from "./ArtifactIndexSchema.ts";
import { makeArtifactIndex } from "./ArtifactIndex.ts";
import { makeArtifactSearchPage, type LibraryReader } from "./ArtifactSearchPage.ts";
import { commandEvidence } from "./CommandEvidence.ts";
import { safeLabel, safeRequest, sanitizerVersion } from "./CommandSanitizer.ts";

const disabled = new ArtifactLibraryError({
  code: "library_disabled",
  message: "Artifact Library is disabled.",
});
const missing = new ArtifactLibraryError({
  code: "not_found",
  message: "This Library item is unavailable.",
});
const unavailable = new ArtifactLibraryError({
  code: "unavailable",
  message: "Artifact Library is unavailable.",
});
const isLibraryError = Schema.is(ArtifactLibraryError);
const libraryError = (error: unknown) => (isLibraryError(error) ? error : unavailable);

export class ArtifactLibrary extends Context.Service<
  ArtifactLibrary,
  {
    readonly save: (
      input: ArtifactLibrarySaveInput | DirectSave,
    ) => Effect.Effect<ArtifactLibraryItem, ArtifactLibraryError>;
    readonly manage: (
      input: ArtifactLibraryManageInput,
    ) => Effect.Effect<void, ArtifactLibraryError>;
    readonly removal: (
      input: ArtifactLibraryRemovalInput,
    ) => Effect.Effect<ArtifactLibraryRemovalResult, ArtifactLibraryError>;
    readonly retry: Effect.Effect<void, ArtifactLibraryError>;
    readonly setDeliveryProviders: ReturnType<typeof makeArtifactDeliveries>["setProviders"];
    readonly captureFiles: (events: readonly OrchestrationV2StoredEvent[]) => Effect.Effect<void>;
    readonly capturesFile: (event: OrchestrationV2DomainEvent) => boolean;
    readonly publishHtml: (input: Publication) => Effect.Effect<void, ArtifactLibraryError>;
    readonly abortHtml: (id: string) => Effect.Effect<void>;
    readonly protectedAttachments: (
      ids: readonly string[],
    ) => Effect.Effect<readonly string[], ArtifactLibraryError>;
    readonly assetMetadata: (
      input: ArtifactLibraryReadInput,
    ) => Effect.Effect<Omit<ArtifactData, "bytes">, ArtifactLibraryError>;
    readonly assetGeneration: Effect.Effect<string, ArtifactLibraryError>;
    readonly isCurrentGeneration: (generation: string) => boolean;
    readonly asset: (
      input: ArtifactLibraryReadInput,
      generation: string,
    ) => Effect.Effect<ArtifactData, ArtifactLibraryError>;
    readonly capturesCommand: (item: OrchestrationV2TurnItem) => boolean;
    readonly capture: (events: readonly OrchestrationV2StoredEvent[]) => Effect.Effect<void>;
    readonly notify: Effect.Effect<void>;
    readonly drain: Effect.Effect<void, ArtifactLibraryError>;
    readonly list: (
      input: ArtifactLibraryListInput,
      reader?: LibraryReader,
    ) => Effect.Effect<ArtifactLibraryListResult, ArtifactLibraryError>;
    readonly read: (
      input: ArtifactLibraryReadInput,
      projectId?: ProjectId,
      extractText?: boolean,
    ) => Effect.Effect<ArtifactLibraryReadResult, ArtifactLibraryError>;
  }
>()("t3/artifactLibrary/ArtifactLibrary") {}

const encode = new TextEncoder();
const batchSize = 128;
const maxImportBytes = 4 * 1024 * 1024;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const files = yield* makeArtifactFiles();
  const fullText = yield* openArtifactSearch(sql);
  const search = makeArtifactSearch(sql, fullText);
  const { planSource: source, planRetained: retained } = search;
  const attachments = makeAttachmentRecords(sql, files);
  const signal = yield* Queue.dropping<void>(1);
  const deliverySignal = yield* Queue.dropping<void>(1);
  const deliveryWorker = yield* Semaphore.make(1);
  const retry = yield* Queue.dropping<void>(1);
  const worker = yield* Semaphore.make(1);
  const switchLock = yield* Semaphore.make(1);
  const notify = Queue.offer(signal, undefined).pipe(Effect.asVoid);
  const changes = yield* settings.subscribeChanges;
  let enabled: boolean | undefined;
  let epoch = 0;
  let importing = false;
  let allowance = yield* files.free;
  let workerFailed = false;
  let commandsPaused = false;
  const reserve = (bytes: number) => {
    if (bytes > allowance) return false;
    allowance -= bytes;
    return true;
  };
  const random = yield* SecureRandom.SecureRandom;
  const salt = yield* random.uuidV4();
  const instance = yield* random.uuidV4();

  const startImport = (throughSequence?: number) => sql`
    UPDATE artifact_library_state SET enabled = 1, generation = generation + 1,
      fence = COALESCE(${throughSequence ?? null}, (SELECT MAX(sequence) FROM orchestration_events), 0),
      message_after='', message_through=(SELECT MAX(message_id) FROM orchestration_v2_projection_messages),
      import_after = '', import_through = (SELECT MAX(turn_item_id) FROM orchestration_v2_projection_turn_items)
    WHERE enabled = 0
  `;

  const reservePending = Effect.fn("ArtifactLibrary.reservePending")(function* () {
    const free = yield* files.free;
    const [row] = yield* sql<{ reserved: number }>`
      SELECT coalesce(sum(CASE WHEN version IS NULL THEN octet_length(markdown)
         ELSE size_bytes END),0) AS reserved
      FROM artifact_plan_versions WHERE version IS NULL OR (save_state='saving' AND operation_id IS NOT NULL)
        OR (keep_pending=1 AND attachment_id IS NOT NULL)
    `;
    const remaining = free - (row?.reserved ?? 0);
    allowance = Math.max(0, remaining);
    return remaining >= 0;
  });

  const setEnabled = Effect.fn("ArtifactLibrary.setEnabled")(function* (value: boolean) {
    if (enabled === value) return;
    epoch++;
    enabled = undefined;
    if (value) yield* reservePending();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (value) {
          yield* startImport();
          yield* sql`UPDATE artifact_plan_versions SET failed = 0 WHERE version IS NULL AND failed = 1`;
        } else {
          yield* sql`UPDATE artifact_library_state SET enabled = 0, generation = generation + 1 WHERE enabled = 1`;
        }
      }),
    );
    enabled = value;
    importing = value;
    if (value) workerFailed = false;
    commandsPaused = false;
    yield* notify;
  }, switchLock.withPermits(1));

  const refresh = settings.getSettings.pipe(
    Effect.flatMap((value) => setEnabled(value.enableArtifactLibrary)),
  );
  const guard = Effect.fn("ArtifactLibrary.guard")(function* (before?: number) {
    yield* refresh;
    if (!enabled || (before !== undefined && before !== epoch)) return yield* disabled;
    return epoch;
  });

  const generationFor = (value: number) => `${instance}.${value}`;
  const isCurrentGeneration = (generation: string) =>
    enabled === true &&
    settings.artifactLibraryEnabled !== false &&
    generation === generationFor(epoch);
  const storage = makeArtifactStorage({
    sql,
    files,
    search,
    guard: (before) => guard(before).pipe(Effect.mapError(libraryError)),
    settings,
    current: () => epoch,
    isCurrentGeneration,
    worker,
    notify,
    reserve,
    reservePending: () => reservePending().pipe(Effect.mapError(libraryError)),
  });
  const current = () => (enabled && settings.artifactLibraryEnabled !== false ? epoch : undefined);
  const indexSignal = yield* Queue.dropping<void>(1);
  const deliveries = makeArtifactDeliveries({
    sql,
    files,
    settings,
    worker,
    current,
    notifyIndex: Queue.offer(indexSignal, undefined).pipe(Effect.asVoid),
    reserve,
    reservePending,
  });
  const index = yield* makeArtifactIndex({
    sql,
    files,
    settings,
    fullText,
    worker,
    reserve,
    reservePending,
    current,
  });
  const drainDeliveries = deliveries.drain.pipe(
    deliveryWorker.withPermits(1),
    Effect.flatMap((pending) => (pending ? Queue.offer(retry, undefined) : Effect.void)),
    Effect.mapError(libraryError),
  );
  const updateIndex = index.fill.pipe(
    Effect.tap(() => (index.paused() ? Queue.offer(retry, undefined) : Effect.void)),
    Effect.mapError(libraryError),
  );
  const assetGeneration = guard().pipe(Effect.map(generationFor), Effect.mapError(libraryError));
  const asset = Effect.fn("ArtifactLibrary.asset")(function* (
    input: ArtifactLibraryReadInput,
    generation: string,
  ) {
    if ((yield* assetGeneration) !== generation) return yield* missing;
    const result = yield* storage.resource(input);
    if ((yield* assetGeneration) !== generation) return yield* missing;
    return result;
  });
  const recoverFailure = Effect.fn("ArtifactLibrary.recoverFailure")(function* () {
    workerFailed = true;
    yield* Queue.offer(retry, undefined);
    yield* Effect.logWarning("Artifact Library background work is unavailable");
  });

  // The savepoint and the importer share a byte budget. The staged row
  // and its WAL entry may coexist with the eventual managed object.
  const enqueue = Effect.fn("ArtifactLibrary.enqueue")(function* (
    item: {
      readonly threadId: string;
      readonly id: string;
      readonly runId: string | null;
      readonly sequence: number;
      readonly updatedAt: string;
      readonly markdown: string;
    },
    metadataOnly = false,
  ) {
    const bytes = encode.encode(item.markdown);
    const low = metadataOnly || !reserve(bytes.length * 3);
    yield* sql`
      INSERT INTO artifact_plan_versions(thread_id,item_id,run_id,source_sequence,updated_at,size_bytes,markdown,digest,failed)
      VALUES(${item.threadId},${item.id},${item.runId},${item.sequence},${item.updatedAt},${bytes.length},
        ${low ? null : item.markdown},${low ? yield* files.hash(bytes) : null},${low ? 1 : 0})
      ON CONFLICT(item_id,source_sequence) DO NOTHING
    `;
  });

  // Snapshot an unvisited item before it can be overwritten. The later import
  // must not turn the new projection into a second, earlier revision.
  const enqueueHistory = Effect.fn("ArtifactLibrary.enqueueHistory")(function* (
    ids: readonly string[],
    metadataOnly = false,
  ) {
    const items = yield* sql<Parameters<typeof enqueue>[0]>`
      SELECT item.thread_id AS "threadId", item.turn_item_id AS id, item.run_id AS "runId",
        state.fence AS sequence, item.updated_at AS "updatedAt", json_extract(item.payload_json, '$.markdown') AS markdown
      FROM orchestration_v2_projection_turn_items item
      JOIN artifact_library_state state ON state.singleton = 1
      JOIN orchestration_v2_projection_threads threads ON threads.thread_id = item.thread_id AND threads.deleted_at IS NULL
      JOIN projection_projects projects ON projects.project_id = threads.project_id AND projects.deleted_at IS NULL
      LEFT JOIN orchestration_v2_projection_runs run ON run.run_id = item.run_id AND run.thread_id = item.thread_id
      WHERE ${sql.in("item.turn_item_id", ids)}
        AND (item.run_id IS NULL OR run.status <> 'rolled_back')
        AND item.turn_item_id > state.import_after AND item.turn_item_id <= state.import_through
        AND item.type = 'proposed_plan' AND item.status = 'completed'
        AND json_type(item.payload_json,'$.streaming') = 'false'
        AND json_type(item.payload_json,'$.markdown') = 'text'
        AND NOT EXISTS (SELECT 1 FROM artifact_plan_versions v
          WHERE v.item_id = item.turn_item_id AND v.source_sequence >= state.fence)
    `;
    for (const item of items) yield* enqueue(item, metadataOnly);
  });

  const capturesCommand = (item: OrchestrationV2TurnItem) =>
    Boolean(settings.artifactLibraryEnabled ?? enabled) && commandEvidence(item) !== null;

  const capturesFile = (event: OrchestrationV2DomainEvent) =>
    Boolean(settings.artifactLibraryEnabled ?? enabled) &&
    ((event.type === "message.updated" && hasAssistantAttachments(event.payload)) ||
      (event.type === "turn-item.updated" && !!publishedHtml(event.payload)) ||
      deliveries.accepts(event));
  const captureFiles = (events: readonly OrchestrationV2StoredEvent[]) =>
    attachments
      .capture(events)
      .pipe(Effect.andThen(deliveries.enqueue(events)), Effect.catch(recoverFailure));
  const publishHtml = Effect.fn("ArtifactLibrary.publishHtml")(function* (input: Publication) {
    yield* refresh;
    if (!enabled) return;
    const before = epoch;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* settings.withSettingsSnapshot((snapshot) =>
      snapshot.enableArtifactLibrary && before === epoch
        ? sql.withTransaction(attachments.html({ ...input, updatedAt }))
        : Effect.void,
    );
    yield* notify;
  }, Effect.mapError(libraryError));
  const abortHtml = (id: string) =>
    sql`DELETE FROM artifact_plan_versions WHERE attachment_id=${id}
    AND source_item IS NULL AND message_id IS NULL AND kept=0`.pipe(Effect.ignore);
  const protectedAttachments = (ids: readonly string[]) =>
    attachments.protectedIds(ids).pipe(Effect.mapError(libraryError));

  const capture = Effect.fn("ArtifactLibrary.capture")(function* (
    events: readonly OrchestrationV2StoredEvent[],
  ) {
    if (!(settings.artifactLibraryEnabled ?? enabled)) return;
    const checkHistory = importing || !enabled;
    if (
      !checkHistory &&
      !events.some(
        ({ event }) =>
          event.type === "turn-item.updated" &&
          ((event.payload.type === "proposed_plan" &&
            event.payload.status === "completed" &&
            !event.payload.streaming) ||
            capturesCommand(event.payload)),
      )
    )
      return;
    const stage = (metadataOnly: boolean) =>
      sql.withTransaction(
        Effect.gen(function* () {
          // A settings change can be visible to the writer before its subscriber
          // acquired the database. Fence immediately before this source batch.
          if (checkHistory) yield* startImport((events[0]?.sequence ?? 1) - 1);
          for (const { sequence, event } of events) {
            if (event.type !== "turn-item.updated") continue;
            const item = event.payload;
            if (item.type !== "proposed_plan") {
              if (capturesCommand(item)) yield* search.enqueueCommand(item);
              continue;
            }
            if (checkHistory) yield* enqueueHistory([item.id], metadataOnly);
            if (item.status !== "completed" || item.streaming) continue;
            yield* enqueue(
              { ...item, sequence, updatedAt: DateTime.formatIso(item.updatedAt) },
              metadataOnly,
            );
          }
        }),
      );
    // Retry a smaller receipt after rolling back only the Library savepoint.
    // Repeating the provider batch would replay mutations to run-local state.
    yield* stage(false).pipe(
      Effect.catch(() => stage(true)),
      Effect.catch(recoverFailure),
    );
  });

  const importPage = Effect.fn("ArtifactLibrary.importPage")(function* () {
    const [state] = yield* sql<{ after: string | null; through: string | null }>`
      SELECT import_after AS "after", import_through AS "through" FROM artifact_library_state
    `;
    if (state?.after == null) return yield* attachments.importMessages();
    const keys = yield* sql<{ id: string; size: number | null }>`
      SELECT turn_item_id AS id, CASE WHEN type IN ('proposed_plan','command_execution','dynamic_tool')
        AND status IN ('completed','failed','cancelled','interrupted') THEN octet_length(payload_json) END AS size FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id > ${state.after} AND turn_item_id <= ${state.through}
      ORDER BY turn_item_id LIMIT ${batchSize}
    `;
    let bytes = 0;
    const ids: string[] = [];
    let next: string | null = null;
    for (const key of keys) {
      if (key.size !== null) {
        if (ids.length > 0 && bytes + key.size > maxImportBytes) break;
        ids.push(key.id);
        bytes += key.size;
      }
      next = key.id;
    }
    if (ids.length > 0) {
      yield* enqueueHistory(ids);
      yield* search.importCommands(ids);
      yield* attachments.importHtml(ids);
    }
    if (keys.length < batchSize && next === keys.at(-1)?.id) next = null;
    yield* sql`UPDATE artifact_library_state SET import_after = ${next}`;
    return next !== null || ids.length > 0 || (yield* attachments.importMessages());
  }, sql.withTransaction);

  const collect = Effect.fn("ArtifactLibrary.collect")(function* () {
    const rows = yield* sql<{ rowId: number; digest: string; last: number }>`
      SELECT row_id AS "rowId",digest,NOT EXISTS(
        SELECT 1 FROM artifact_plan_versions v WHERE v.digest = c.digest
      ) AS last FROM artifact_library_cleanup c LIMIT 32
    `;
    for (const row of rows) {
      yield* files.release(row.rowId, row.digest, row.last === 1);
      yield* sql`DELETE FROM artifact_library_cleanup WHERE row_id = ${row.rowId}`;
    }
    return rows.length === 32 || (yield* attachments.collect());
  });

  const publish = Effect.fn("ArtifactLibrary.publish")(function* (
    rowId: number,
    before: number,
    digest: string,
    title: string,
    searchText: string,
  ) {
    yield* settings.withSettingsSnapshot((snapshot) =>
      sql.withTransaction(
        Effect.gen(function* () {
          if (!snapshot.enableArtifactLibrary || before !== epoch) return;
          const [current] = yield* sql<{ id: string; digest: string }>`
        SELECT old.artifact_id AS id, old.digest FROM artifact_plan_versions old
        JOIN artifact_plan_versions v ON v.item_id = old.item_id
        WHERE v.row_id = ${rowId} AND old.version IS NOT NULL ORDER BY old.source_sequence DESC LIMIT 1
      `;
          const [reserved] =
            yield* sql`SELECT 1 FROM artifact_plan_versions v JOIN artifact_project_removal r
            ON v.project_id=r.project_id WHERE v.row_id=${rowId}`;
          if (reserved) return;
          if (current?.digest !== digest) {
            const version = current ? yield* nextArtifactVersion(sql, current.id) : 1;
            const committed = yield* sql`
          UPDATE artifact_plan_versions SET markdown = NULL,
            artifact_id = COALESCE(${current?.id ?? null},lower(hex(randomblob(16)))),
            project_id=(SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id=artifact_plan_versions.thread_id),
            version = ${version}, title = ${title}, title_words=${words(title).join(" ")}, search_text = ${searchText}
          WHERE row_id IN (SELECT v.row_id FROM artifact_plan_versions v ${source}
            WHERE v.row_id = ${rowId} AND v.version IS NULL AND ${retained}) RETURNING row_id
        `;
            if (committed.length > 0) {
              yield* sql`UPDATE artifact_library_state SET generation = generation + 1`;
              return;
            }
          }
          yield* sql`DELETE FROM artifact_plan_versions WHERE row_id = ${rowId}`;
        }),
      ),
    );
  });

  const processNext = Effect.fn("ArtifactLibrary.processNext")(function* (before: number) {
    const [pending] = yield* sql<{ rowId: number }>`
      SELECT row_id AS "rowId" FROM artifact_plan_versions v
      WHERE v.version IS NULL AND v.failed = 0
        AND NOT EXISTS(SELECT 1 FROM artifact_project_removal r WHERE r.project_id=v.project_id)
        AND NOT EXISTS (
        SELECT 1 FROM artifact_plan_versions older WHERE older.item_id = v.item_id
          AND older.source_sequence < v.source_sequence AND older.version IS NULL AND older.failed <> 2
      )
      ORDER BY v.row_id LIMIT 1
    `;
    if (!pending) return false;
    const { rowId } = pending;
    yield* Effect.gen(function* () {
      const [job] = yield* sql<{
        markdown: string | null;
        digest: string | null;
        request: string | null;
      }>`
        SELECT COALESCE(v.markdown,CASE WHEN item.updated_at = v.updated_at AND item.status = 'completed'
          AND json_type(item.payload_json,'$.streaming') = 'false' THEN json_extract(item.payload_json, '$.markdown') END) AS markdown,
          v.digest, json_extract(message.payload_json,'$.text') AS request
        FROM artifact_plan_versions v ${source}
        LEFT JOIN orchestration_v2_projection_messages message
          ON message.message_id = json_extract(run.payload_json,'$.userMessageId')
          AND message.thread_id = v.thread_id AND message.run_id = v.run_id AND message.role = 'user'
          AND message.streaming = 0 AND json_extract(message.payload_json,'$.createdBy') = 'user'
        WHERE v.row_id = ${rowId} AND ${retained}
      `;
      if (!job) {
        yield* sql`DELETE FROM artifact_plan_versions WHERE row_id = ${rowId}`;
        return;
      }
      // A metadata-only receipt can recover only its exact retained source.
      // Mark a replaced source as a gap, allowing newer publications through.
      const bytes = encode.encode(job.markdown ?? "");
      const digest = yield* files.hash(bytes);
      if (job.markdown === null || (job.digest !== null && digest !== job.digest)) {
        yield* sql`UPDATE artifact_plan_versions SET failed = 2 WHERE row_id = ${rowId}`;
        return;
      }
      const claimed =
        yield* sql`UPDATE artifact_plan_versions SET digest = ${digest} WHERE row_id = ${rowId} RETURNING row_id`;
      if (claimed.length === 0 || epoch !== before) return;
      yield* files.install(rowId, digest, bytes);
      const heading =
        proposedPlanTitle(job.markdown) ?? job.markdown.trimStart().split(/\r?\n/, 1)[0];
      const title =
        safeLabel(heading ?? null)
          .slice(0, 120)
          .trimEnd() || "Plan";
      const searchText = words(
        [title, safeRequest(job.request)?.replaceAll("[redacted]", " ")].join(" "),
      ).join(" ");
      yield* publish(rowId, before, digest, title, searchText);
    }).pipe(
      Effect.catch(() => sql`UPDATE artifact_plan_versions SET failed = 1 WHERE row_id = ${rowId}`),
    );
    yield* reservePending();
    return true;
  });

  let reconciled = false;
  // Reconcile only T3's private object directory against committed claims.
  // Never discover uploads or recover a document from its filename.
  const reconcile = Effect.fn("ArtifactLibrary.reconcile")(function* (before: number) {
    const inventory = yield* files.inventory;
    let after = "";
    while (enabled && before === epoch) {
      const claims = yield* sql<{ digest: string }>`
        SELECT DISTINCT digest FROM artifact_plan_versions WHERE digest>${after} ORDER BY digest LIMIT 512`;
      if (!claims.length) break;
      const missing = claims.map((row) => row.digest).filter((digest) => !inventory.delete(digest));
      if (missing.length)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const affected = yield* sql`UPDATE artifact_plan_versions SET save_state='missing'
              WHERE ${sql.in("digest", missing)} AND version IS NOT NULL AND keep_pending=0
                AND save_state IN ('saved','linked') RETURNING row_id`;
            if (affected.length)
              yield* sql`UPDATE artifact_library_state SET generation=generation+1`;
          }),
        );
      after = claims.at(-1)!.digest;
    }
    for (const digest of inventory) {
      if (!enabled || before !== epoch) return;
      const [owner] =
        yield* sql`SELECT 1 FROM artifact_plan_versions WHERE digest=${digest} LIMIT 1`;
      if (!owner) yield* files.release(0, digest, true);
    }
    reconciled = enabled === true && before === epoch;
  });
  const work = Effect.gen(function* () {
    yield* refresh;
    const before = epoch;
    let processed = 0;
    if (enabled) yield* reservePending();
    if (enabled && !reconciled) yield* reconcile(before);
    while (true) {
      if (yield* collect()) continue;
      if (!enabled || before !== epoch || settings.artifactLibraryEnabled === false) break;
      if (yield* processNext(before)) continue;
      if (yield* attachments.inspect()) continue;
      if (yield* storage.recoverNext(before)) continue;
      const command = yield* settings.withSettingsSnapshot((snapshot) =>
        snapshot.enableArtifactLibrary && before === epoch
          ? search.processCommand(reserve)
          : Effect.succeed(false),
      );
      commandsPaused = command === "paused";
      if (commandsPaused) break;
      if (command) {
        if (++processed % batchSize === 0) yield* reservePending();
        continue;
      }
      if (!importing || !(yield* importPage())) {
        if (before === epoch) importing = false;
        break;
      }
    }
    const [failed] =
      yield* sql`SELECT 1 FROM artifact_plan_versions WHERE version IS NULL AND failed = 1 LIMIT 1`;
    if (enabled && (failed || commandsPaused)) yield* Queue.offer(retry, undefined);
  }).pipe(worker.withPermits(1), Effect.mapError(libraryError));

  yield* sql`UPDATE artifact_commands SET sanitizer_version=0,command=NULL,request=NULL,
    command_words=NULL,request_words=NULL WHERE sanitizer_version<>0 AND sanitizer_version<>${sanitizerVersion}`;
  yield* refresh.pipe(Effect.catch(recoverFailure));
  yield* changes.pipe(
    Stream.runForEach((value) =>
      setEnabled(value.enableArtifactLibrary).pipe(Effect.catch(recoverFailure)),
    ),
    Effect.forkScoped,
  );
  // Failures alone arm this timer. Retry just the pending receipts, without
  // walking the source history or delaying a new publication.
  yield* Queue.take(retry).pipe(
    Effect.andThen(Effect.sleep("1 minute")),
    Effect.andThen(
      Effect.gen(function* () {
        if (workerFailed) {
          // Even the compact receipt failed. Reconcile retained history after
          // storage recovers, preserving any earlier, still-pending receipts.
          yield* sql`UPDATE artifact_library_state SET enabled = 0`;
          enabled = undefined;
          yield* refresh;
          workerFailed = false;
        }
        if (!enabled || settings.artifactLibraryEnabled === false) return;
        yield* reservePending();
        yield* sql`UPDATE artifact_plan_versions SET failed = 0 WHERE version IS NULL AND failed = 1`;
        commandsPaused = false;
        yield* notify;
      }),
    ),
    Effect.catch(recoverFailure),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Queue.take(signal).pipe(
    Effect.andThen(work),
    Effect.andThen(Queue.offer(deliverySignal, undefined)),
    Effect.andThen(Queue.offer(indexSignal, undefined)),
    Effect.catch(recoverFailure),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* Queue.take(deliverySignal).pipe(
    Effect.andThen(drainDeliveries),
    Effect.catch(() => Queue.offer(retry, undefined)),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* Queue.take(indexSignal).pipe(
    Effect.andThen(updateIndex),
    Effect.catch(() =>
      Queue.offer(retry, undefined).pipe(
        Effect.andThen(Effect.logWarning("Artifact Library search indexing failed")),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const retryCapture = Effect.gen(function* () {
    yield* guard();
    yield* reservePending();
    yield* sql`UPDATE artifact_plan_versions SET failed=0 WHERE version IS NULL AND failed=1`;
    if (fullText)
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM artifact_search WHERE rowid IN (
        SELECT row_id FROM artifact_plan_versions WHERE index_status='unavailable')`;
          yield* sql`UPDATE artifact_plan_versions SET index_status='indexing' WHERE index_status='unavailable'`;
        }),
      );
    commandsPaused = false;
    yield* notify;
  }).pipe(Effect.mapError(libraryError));

  const page = makeArtifactSearchPage(sql, search, salt, files.hash);

  const list = Effect.fn("ArtifactLibrary.list")(function* (
    input: ArtifactLibraryListInput,
    reader?: LibraryReader,
  ) {
    const before = yield* guard();
    if (workerFailed) return yield* unavailable;
    const result = yield* page(input, before, commandsPaused, index.paused(), reader);
    const usage =
      input.limit !== undefined || input.cursor || input.query ? undefined : yield* storage.usage();
    yield* guard(before);
    return { ...result, ...(usage ? { usage } : {}) };
  }, Effect.mapError(libraryError));

  const read = Effect.fn("ArtifactLibrary.read")(function* (
    input: ArtifactLibraryReadInput,
    projectId?: ProjectId,
    extractText = false,
  ) {
    const before = yield* guard();
    if (input.id.startsWith("cmd:")) {
      if (input.version !== undefined && input.version !== 1) return yield* missing;
      const result = yield* search.readCommand(input.id);
      yield* guard(before);
      if (!result || (projectId && result.item.projectId !== projectId)) return yield* missing;
      return result;
    }
    return yield* storage.read(input, before, projectId, extractText);
  }, Effect.mapError(libraryError));

  return ArtifactLibrary.of({
    capturesCommand,
    capture,
    notify,
    drain: work.pipe(Effect.andThen(drainDeliveries), Effect.andThen(updateIndex)),
    list,
    read,
    save: storage.save,
    manage: storage.manage,
    removal: storage.removal,
    retry: retryCapture,
    asset,
    assetMetadata: storage.assetMetadata,
    assetGeneration,
    isCurrentGeneration,
    setDeliveryProviders: Effect.fn("ArtifactLibrary.setDeliveryProviders")((instances) =>
      deliveries
        .setProviders(instances)
        .pipe(Effect.andThen(Queue.offer(deliverySignal, undefined)), Effect.asVoid),
    ),
    captureFiles,
    capturesFile,
    publishHtml,
    abortHtml,
    protectedAttachments,
  });
});

export const layer = Layer.effect(ArtifactLibrary, make);
