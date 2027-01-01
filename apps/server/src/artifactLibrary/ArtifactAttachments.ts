import {
  ChatAttachment,
  artifactContentType,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ThreadId,
} from "@t3tools/contracts";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import type { makeArtifactFiles } from "./ArtifactFiles.ts";
import { words } from "./ArtifactSearch.ts";
import { safeLabel, safeFileName } from "./CommandSanitizer.ts";

type Files = Effect.Success<ReturnType<typeof makeArtifactFiles>>;
const decodeAttachment = Schema.decodeUnknownOption(Schema.fromJsonString(ChatAttachment));
const decodeTool = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      toolName: Schema.NullOr(Schema.String),
      output: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);

export interface Publication {
  readonly threadId: ThreadId;
  readonly attachmentId: string;
  readonly title: string;
  readonly sizeBytes: number;
}

export const publishedHtml = (item: OrchestrationV2TurnItem) =>
  item.type === "dynamic_tool" &&
  item.status === "completed" &&
  item.toolNonExecutionKind === undefined
    ? htmlRenderFromToolItem(item)
    : undefined;

export const hasAssistantAttachments = (message: OrchestrationV2ConversationMessage) =>
  message.role === "assistant" && !message.streaming && message.attachments.length > 0;

export function makeAttachmentRecords(sql: SqlClient.SqlClient, files: Files) {
  const changed = sql`UPDATE artifact_library_state SET generation=generation+1`;
  const record = Effect.fn("ArtifactAttachments.record")(function* (
    input: Publication & {
      readonly messageId?: string;
      readonly itemId?: string;
      readonly runId?: string | null;
      readonly updatedAt: string;
      readonly mimeType: string;
      readonly name: string;
    },
  ) {
    const segment = toSafeThreadAttachmentSegment(input.threadId);
    if (
      !segment ||
      parseThreadSegmentFromAttachmentId(input.attachmentId) !== segment ||
      /[/\\]/.test(input.attachmentId) ||
      input.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES
    )
      return;
    const title =
      (input.title === input.name ? input.name : safeLabel(input.title)).slice(0, 120).trim() ||
      "Document";
    const search = words(title + " " + input.name).join(" ");
    const key = "attachment:" + input.attachmentId;
    const inserted = yield* sql`INSERT INTO artifact_plan_versions(
      project_id,thread_id,item_id,run_id,source_sequence,updated_at,size_bytes,artifact_id,version,title,
      kind,file_name,mime_type,attachment_id,message_id,source_item,search_text,title_words,save_state)
      SELECT t.project_id,t.thread_id,${key},${input.runId ?? null},0,${input.updatedAt},${input.sizeBytes},
      lower(hex(randomblob(16))),1,${title},${input.mimeType === "text/html" ? "html" : "file"},${input.name},
      ${input.mimeType},${input.attachmentId},${input.messageId ?? null},${input.itemId ?? null},${search},${search},'saving'
      FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id=t.project_id
      WHERE t.thread_id=${input.threadId} AND t.deleted_at IS NULL AND p.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM artifact_project_removal WHERE project_id=t.project_id)
      AND (${input.runId ?? null} IS NULL OR EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r
       WHERE r.run_id=${input.runId ?? null} AND r.thread_id=t.thread_id AND r.status<>'rolled_back'))
      ON CONFLICT DO NOTHING RETURNING row_id`;
    if (inserted.length) yield* changed;
    else if (input.itemId || input.messageId) {
      // A successful publish can arrive before either kind of provider echo.
      yield* sql`UPDATE artifact_plan_versions SET
        source_item=coalesce(source_item,${input.itemId ?? null}),
        message_id=coalesce(message_id,${input.messageId ?? null}),run_id=coalesce(run_id,${input.runId ?? null})
        WHERE attachment_id=${input.attachmentId} AND thread_id=${input.threadId}
        AND NOT EXISTS (SELECT 1 FROM artifact_project_removal r WHERE r.project_id=artifact_plan_versions.project_id)`;
    }
  });
  const html = (
    input: Publication & { updatedAt: string; itemId?: string; runId?: string | null },
  ) =>
    record({
      ...input,
      mimeType: "text/html",
      name:
        (safeLabel(input.title).replace(/[/\\]/g, "-").slice(0, 220).trim() || "Mockup").replace(
          /\.html?$/i,
          "",
        ) + ".html",
    });
  const message = Effect.fn("ArtifactAttachments.message")(function* (
    input: { threadId: ThreadId; messageId: string; runId: string | null; updatedAt: string },
    attachment: ChatAttachment,
  ) {
    if (attachment.type !== "image" && attachment.type !== "file") return;
    if (
      attachment.type === "file" &&
      "source" in attachment &&
      attachment.source &&
      "_tag" in attachment.source &&
      attachment.source._tag === "pasted-text"
    )
      return;
    const mimeType = artifactContentType(attachment.name);
    if (!mimeType) return;
    const name = safeFileName(attachment.name);
    if (!name || artifactContentType(name) !== mimeType) return;
    yield* record({
      ...input,
      attachmentId: attachment.id,
      title: name,
      name,
      mimeType,
      sizeBytes: attachment.sizeBytes,
    });
  });

  const capture = Effect.fn("ArtifactAttachments.capture")(function* (
    events: readonly OrchestrationV2StoredEvent[],
  ) {
    for (const { event } of events) {
      if (event.type === "message.updated" && hasAssistantAttachments(event.payload)) {
        const payload = event.payload;
        for (const file of payload.attachments)
          yield* message(
            {
              threadId: payload.threadId,
              messageId: payload.id,
              runId: payload.runId,
              updatedAt: DateTime.formatIso(payload.updatedAt),
            },
            file,
          );
      } else if (event.type === "turn-item.updated") {
        const reference = publishedHtml(event.payload);
        if (reference)
          yield* html({
            ...reference,
            threadId: event.threadId,
            runId: event.payload.runId,
            itemId: event.payload.id,
            updatedAt: DateTime.formatIso(event.payload.updatedAt),
            sizeBytes: 0,
          });
      }
    }
  }, sql.withTransaction);

  const importHtml = Effect.fn("ArtifactAttachments.importHtml")(function* (
    ids: readonly string[],
  ) {
    const rows = yield* sql<{
      threadId: ThreadId;
      itemId: string;
      runId: string | null;
      updatedAt: string;
      json: string;
    }>`
      SELECT thread_id AS "threadId",turn_item_id AS "itemId", run_id AS "runId",updated_at AS "updatedAt",
        json_object('toolName',json_extract(payload_json,'$.toolName'),'output',json_extract(payload_json,'$.output')) AS json
      FROM orchestration_v2_projection_turn_items WHERE ${sql.in("turn_item_id", ids)} AND type='dynamic_tool'
        AND inline_work_output=1 AND status='completed' AND json_type(payload_json,'$.toolNonExecutionKind') IS NULL
        AND payload_json LIKE '%htmlRender%'`;
    for (const row of rows) {
      const tool = decodeTool(row.json);
      if (tool._tag === "None") continue;
      const reference = htmlRenderFromToolItem(tool.value);
      if (reference) yield* html({ ...row, ...reference, sizeBytes: 0 });
    }
  });
  const importMessages = Effect.fn("ArtifactAttachments.importMessages")(function* () {
    const [state] = yield* sql<{ after: string | null; through: string | null }>`
       SELECT message_after AS "after",message_through AS "through" FROM artifact_library_state`;
    if (state?.after == null) return false;
    const keys = yield* sql<{
      id: string;
    }>`SELECT message_id AS id FROM orchestration_v2_projection_messages
      WHERE message_id>${state.after} AND message_id<=${state.through} ORDER BY message_id LIMIT 64`;
    if (keys.length) {
      const rows = yield* sql<{
        threadId: ThreadId;
        messageId: string;
        runId: string | null;
        updatedAt: string;
        json: string;
      }>`
        SELECT m.thread_id AS "threadId",m.message_id AS "messageId",m.run_id AS "runId",m.updated_at AS "updatedAt",
          a.value AS json FROM orchestration_v2_projection_messages m, json_each(m.payload_json,'$.attachments') a
        WHERE ${sql.in(
          "m.message_id",
          keys.map((key) => key.id),
        )} AND m.role='assistant' AND m.streaming=0 AND a.type='object'`;
      for (const row of rows) {
        const file = decodeAttachment(row.json);
        if (file._tag === "Some") yield* message(row, file.value);
      }
    }
    yield* sql`UPDATE artifact_library_state SET message_after=${keys.length === 64 ? keys.at(-1)!.id : null}`;
    return keys.length > 0;
  }, sql.withTransaction);

  const inspect = Effect.fn("ArtifactAttachments.inspect")(function* () {
    const [row] = yield* sql<{ id: string; rowId: number; size: number }>`
      SELECT row_id AS "rowId",attachment_id AS id,size_bytes AS size FROM artifact_plan_versions
      WHERE save_state='saving' AND attachment_id IS NOT NULL AND digest IS NULL
      AND NOT EXISTS (SELECT 1 FROM artifact_project_removal r WHERE r.project_id=artifact_plan_versions.project_id) LIMIT 1`;
    if (!row) return false;
    const info = yield* Effect.gen(function* () {
      const size = yield* files.attachmentSize(row.id);
      return { size, sidecars: yield* files.sidecars(row.id) };
    }).pipe(Effect.orElseSucceed(() => null));
    const state = !info ? "missing" : row.size !== 0 && row.size !== info.size ? "failed" : "saved";
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE artifact_plan_versions SET save_state=${state},size_bytes=${info?.size ?? row.size},
        sidecar_bytes=${info?.sidecars ?? 0} WHERE row_id=${row.rowId} AND save_state='saving'`;
        yield* changed;
      }),
    );
    return true;
  });

  const protectedIds = Effect.fn("ArtifactAttachments.protectedIds")(function* (
    ids: readonly string[],
  ) {
    if (!ids.length) return [];
    return (yield* sql<{
      id: string;
    }>`SELECT attachment_id AS id FROM artifact_plan_versions WHERE ${sql.in("attachment_id", ids)}`).map(
      (row) => row.id,
    );
  });
  const collect = Effect.fn("ArtifactAttachments.collect")(function* () {
    const rows = yield* sql<{
      id: string;
      threadId: string;
    }>`SELECT attachment_id AS id,thread_id AS "threadId" FROM artifact_attachment_cleanup LIMIT 32`;
    for (const row of rows) {
      // Message and tool attachment cleanup belongs to chat, which also
      // tracks live forks. Only a no-echo receipt can be the last owner here.
      const [other] = yield* sql`SELECT 1 FROM artifact_plan_versions WHERE attachment_id=${row.id}
        UNION ALL SELECT 1 FROM orchestration_v2_projection_messages m
          WHERE m.thread_id=${row.threadId} AND instr(m.payload_json,${row.id})>0
        UNION ALL SELECT 1 FROM orchestration_v2_projection_turn_items i WHERE i.thread_id=${row.threadId}
          AND i.type IN ('dynamic_tool','user_input_request') AND instr(i.payload_json,${row.id})>0 LIMIT 1`;
      if (!other) yield* files.releaseAttachment(row.id);
      yield* sql`DELETE FROM artifact_attachment_cleanup WHERE attachment_id=${row.id}`;
    }
    return rows.length === 32;
  });
  return { capture, html, importHtml, importMessages, inspect, protectedIds, collect };
}
