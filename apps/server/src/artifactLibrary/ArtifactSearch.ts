import {
  ThreadId,
  MessageId,
  OrchestrationV2TurnItemJson,
  type ArtifactLibraryItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { searchableThreadCondition } from "../orchestration-v2/messageSearchIndex.ts";
import { commandEvidence, commandRequest } from "./CommandEvidence.ts";
import { sanitizeExecution, sanitizerVersion } from "./CommandSanitizer.ts";

export const words = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

const terms = (text: string | null) => words(text?.replaceAll("[redacted]", " ") ?? "").join(" ");
const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));

export interface SearchRow extends Omit<
  ArtifactLibraryItem,
  "agent" | "outcome" | "redacted" | "exitCode"
> {
  agent: string | null;
  outcome: ArtifactLibraryItem["outcome"] | null;
  exitCode: number | null;
  redacted: number | null;
  permanentlyKept: number | null;
  pendingKeep: number | null;
  pendingSave: number | null;
  independent: number | null;
  sourceItem: string | null;
  message: string | null;
  name: string | null;
  mime: string | null;
  bytes: number | null;
  state: ArtifactLibraryItem["saveState"] | null;
  accepted: number | null;
  manual: number | null;
  hits?: string | null;
}

export function libraryItem(row: SearchRow): ArtifactLibraryItem {
  return {
    id: row.id,
    projectId: row.projectId,
    threadId: row.independent ? ThreadId.make("retained") : row.threadId,
    turnItemId:
      row.sourceItem ??
      row.message ??
      (row.kind === "plan" || row.kind === "command" ? row.turnItemId : row.id),
    title: row.title,
    kind: row.kind,
    version: row.version,
    ...(row.accepted ? { approved: true } : {}),
    ...(row.indexStatus ? { indexStatus: row.indexStatus } : {}),
    ...(row.hits ? { matchedVersions: row.hits.split(",").map(Number) } : {}),
    updatedAt: row.updatedAt,
    ...(row.permanentlyKept ? { kept: true } : {}),
    ...(row.pendingSave ? { savePending: true } : {}),
    ...(row.pendingKeep ? { keepPending: true } : {}),
    ...(row.independent ? { detached: true } : {}),
    ...(row.independent ||
    (!row.sourceItem &&
      !row.message &&
      (row.kind !== "plan" || row.manual) &&
      row.kind !== "command")
      ? { sourceAvailable: false }
      : {}),
    ...(row.message ? { messageId: MessageId.make(row.message) } : {}),
    ...(row.name ? { fileName: row.name } : {}),
    ...(row.mime ? { mimeType: row.mime } : {}),
    ...(row.bytes != null ? { sizeBytes: row.bytes } : {}),
    ...(row.state ? { saveState: row.state } : {}),
    ...(row.agent ? { agent: row.agent } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(row.exitCode !== null ? { exitCode: row.exitCode } : {}),
    ...(row.redacted !== null ? { redacted: row.redacted === 1 } : {}),
  };
}

export function makeArtifactSearch(sql: SqlClient.SqlClient, fullText: boolean) {
  const joins = sql`LEFT JOIN orchestration_v2_projection_runs run ON run.run_id=v.run_id AND run.thread_id=v.thread_id`;
  const commandSource = sql`
    JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id=v.item_id
      AND item.thread_id=v.thread_id AND item.type IN ('command_execution','dynamic_tool')
    JOIN orchestration_v2_projection_threads threads ON threads.thread_id=v.thread_id AND threads.deleted_at IS NULL
    JOIN projection_projects projects ON projects.project_id=threads.project_id AND projects.deleted_at IS NULL
    ${joins}`;
  const planSource = sql`
    LEFT JOIN orchestration_v2_projection_turn_items item ON v.kind='plan'
      AND item.turn_item_id=v.item_id AND item.thread_id=v.thread_id AND item.type='proposed_plan'
    LEFT JOIN orchestration_v2_projection_threads threads ON threads.thread_id=v.thread_id
    JOIN projection_projects projects ON projects.project_id=coalesce(v.project_id,threads.project_id)
      AND projects.deleted_at IS NULL ${joins}`;
  const retained = sql`(v.run_id IS NULL OR run.status <> 'rolled_back')`;
  const planRetained = sql`((v.detached=1 AND v.kept=1) OR (
    threads.thread_id IS NOT NULL AND threads.deleted_at IS NULL AND threads.project_id=projects.project_id
    AND (v.kind<>'plan' OR v.operation_id IS NOT NULL OR item.turn_item_id IS NOT NULL) AND ${retained}))`;
  const planVisible = sql`${planRetained} AND projects.archived_at IS NULL AND (v.detached=1 OR ${searchableThreadCondition(sql)})`;
  const visible = sql`${retained} AND projects.archived_at IS NULL AND ${searchableThreadCondition(sql)}`;
  const fields = sql`
    projects.project_id AS "projectId", v.thread_id AS "threadId", v.item_id AS "turnItemId",
    v.updated_at AS "updatedAt", run.provider_instance_id AS agent
  `;
  const planFields = sql`${fields},v.artifact_id AS id, v.title,v.kind,v.version,v.approved AS accepted,v.operation_id IS NOT NULL AS manual,
    NULL AS outcome,NULL AS "exitCode",NULL AS redacted,v.kept AS "permanentlyKept",
    v.keep_pending AS "pendingKeep",v.workspace_path IS NOT NULL AS "pendingSave",v.detached AS independent,v.source_item AS "sourceItem",
    v.message_id AS message,v.file_name AS name,v.mime_type AS mime,v.size_bytes AS bytes,v.save_state AS state,
    ${fullText ? sql`v.index_status` : sql`'metadata'`} AS "indexStatus"`;
  const commandFields = sql`${fields},v.id,COALESCE(NULLIF(trim(substr(v.command,1,120)),''),'[redacted]') AS title,
    'command' AS kind,1 AS version,NULL AS accepted,NULL AS manual,v.outcome,v.exit_code AS "exitCode",v.redacted,
    NULL AS "permanentlyKept",NULL AS "pendingKeep",NULL AS "pendingSave",NULL AS independent,NULL AS "sourceItem",
    NULL AS message,NULL AS name,NULL AS mime,NULL AS bytes,NULL AS state,NULL AS "indexStatus"`;

  const enqueueCommand = (item: {
    readonly id: string;
    readonly threadId: string;
    readonly runId: string | null;
  }) => sql`
    INSERT INTO artifact_commands(item_id,thread_id,run_id) VALUES(${item.id},${item.threadId},${item.runId})
    ON CONFLICT(item_id) DO NOTHING
  `;
  const importCommands = (ids: readonly string[]) => sql`
    INSERT INTO artifact_commands(item_id,thread_id,run_id)
    SELECT turn_item_id,thread_id,run_id FROM orchestration_v2_projection_turn_items
    WHERE ${sql.in("turn_item_id", ids)} AND type IN ('command_execution','dynamic_tool')
      AND status IN ('completed','failed','cancelled','interrupted')
      AND (json_type(payload_json,'$.commandExecutionEvidence') = 'text'
        OR (type = 'command_execution' AND json_type(payload_json,'$.exitCode') = 'integer'))
      AND json_type(payload_json,'$.toolNonExecutionKind') IS NULL
    ON CONFLICT(item_id) DO NOTHING
  `;

  const pending = sql`sanitizer_version < ${sanitizerVersion} OR sanitizer_version > ${sanitizerVersion}`;
  const processCommand = Effect.fn("ArtifactSearch.processCommand")(function* (
    reserve: (bytes: number) => boolean,
  ) {
    const [next] = yield* sql<{ rowId: number }>`
      SELECT row_id AS "rowId" FROM artifact_commands WHERE ${pending} LIMIT 1
    `;
    if (!next) return false;
    const [job] = yield* sql<{ json: string; updated: string }>`
      SELECT json_set(json_remove(item.payload_json,'$.output','$.outputIndicatesFailure'),'$.ordinal',item.ordinal) AS json,
        item.updated_at AS updated FROM artifact_commands v ${commandSource}
      WHERE v.row_id=${next.rowId} AND ${retained} AND item.run_id IS v.run_id
    `;
    const item = job ? yield* Effect.orElseSucceed(decodeItem(job.json), () => null) : null;
    const evidence = item && commandEvidence(item);
    if (!job || !item || !evidence) {
      yield* sql`DELETE FROM artifact_commands WHERE row_id=${next.rowId}`;
      return true;
    }
    const request = yield* commandRequest(sql, item);
    const safe = sanitizeExecution(evidence.command, request?.text ?? null);
    const commandWords = terms(safe.command);
    const requestWords = terms(safe.request);
    // Allow for the data and WAL plus page overhead for the metadata and indexes.
    const chars =
      (safe.command?.length ?? 0) +
      (safe.request?.length ?? 0) +
      commandWords.length +
      requestWords.length;
    if (!reserve(chars * 6 + 32 * 1024)) return "paused" as const;
    yield* sql`
      UPDATE artifact_commands SET updated_at=${job.updated},request_id=${request?.messageId ?? null},
        command=${safe.command},request=${safe.request},redacted=${safe.redacted ? 1 : 0},
        command_words=${commandWords},request_words=${requestWords},
        sanitizer_version=${sanitizerVersion},outcome=${evidence.outcome},exit_code=${evidence.exitCode ?? null}
      WHERE row_id=${next.rowId}
    `;
    return true;
  }, sql.withTransaction);

  const readCommand = Effect.fn("ArtifactSearch.readCommand")(function* (id: string) {
    const [found] = yield* sql<SearchRow & { command: string | null; request: string | null }>`
      SELECT ${commandFields},v.command,v.request FROM artifact_commands v ${commandSource}
      WHERE v.id=${id} AND v.sanitizer_version=${sanitizerVersion} AND ${visible}
    `;
    return (
      found && {
        item: libraryItem(found),
        markdown: "",
        ...(found.command ? { command: found.command } : {}),
        ...(found.request ? { request: found.request } : {}),
      }
    );
  });

  return {
    fullText,
    planSource,
    planVisible,
    planRetained,
    commandSource,
    retained,
    visible,
    planFields,
    commandFields,
    enqueueCommand,
    importCommands,
    processCommand,
    readCommand,
    pending,
  };
}
