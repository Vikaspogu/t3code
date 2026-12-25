import type {
  ArtifactCommandOutcome,
  MessageId,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  reportedCommandExitCode,
  reportedMonitorCommand,
} from "../orchestration-v2/Adapters/commandExecution.ts";
import { infrastructureCommand } from "./CommandSanitizer.ts";

export function commandEvidence(item: OrchestrationV2TurnItem): {
  readonly command: string;
  readonly outcome: ArtifactCommandOutcome;
  readonly exitCode?: number;
} | null {
  if (
    (item.type !== "command_execution" && item.type !== "dynamic_tool") ||
    // T3 also renders its own workspace preparation and provider sign-out as commands.
    item.nativeItemRef?.nativeId == null ||
    item.toolNonExecutionKind !== undefined ||
    (item.status !== "completed" &&
      item.status !== "failed" &&
      item.status !== "cancelled" &&
      item.status !== "interrupted")
  )
    return null;

  const evidence = item.commandExecutionEvidence;
  const exitCode = item.type === "command_execution" ? reportedCommandExitCode(item) : undefined;
  if (evidence === undefined && exitCode === undefined) return null;
  const command = item.type === "command_execution" ? item.input : reportedMonitorCommand(item);
  if (typeof command !== "string" || !infrastructureCommand(command)) return null;
  const outcome =
    item.status === "failed" || evidence === "failed" || (exitCode !== undefined && exitCode !== 0)
      ? "failed"
      : item.status === "interrupted" || item.status === "cancelled" || evidence === "interrupted"
        ? "interrupted"
        : exitCode === 0 || evidence === "succeeded"
          ? "succeeded"
          : "unknown";
  return { command, outcome, ...(exitCode === undefined ? {} : { exitCode }) };
}

// The projection keeps the command's original position through completion. A steer may
// appear before that position but receive its delivery receipt after the command started.
export const commandRequest = Effect.fn("CommandEvidence.commandRequest")(function* (
  sql: SqlClient.SqlClient,
  item: Pick<
    OrchestrationV2TurnItem,
    "threadId" | "runId" | "providerThreadId" | "providerTurnId" | "ordinal" | "startedAt"
  >,
) {
  if (item.runId === null || item.startedAt === null) return null;
  const startedAt = DateTime.formatIso(item.startedAt);
  const [request] = yield* sql<{ messageId: MessageId; text: string }>`
    WITH delivered AS (
      SELECT ordinal, json_extract(payload_json, '$.messageId') AS message_id,
        provider_turn_id, provider_thread_id, json_extract(payload_json, '$.completedAt') AS delivered_at
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${item.threadId} AND run_id = ${item.runId}
        AND type = 'user_message' AND status = 'completed' AND ordinal < ${item.ordinal}
        AND inline_work_output >= 0
        AND (provider_turn_id IS NULL OR provider_turn_id = ${item.providerTurnId} OR ${item.providerTurnId} IS NULL)
        AND json_extract(payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
        AND (delivered_at IS NULL OR delivered_at <= ${startedAt})
      ORDER BY ordinal DESC LIMIT 2
    )
    SELECT message.message_id AS messageId, json_extract(message.payload_json, '$.text') AS text
    FROM orchestration_v2_projection_runs AS run
    LEFT JOIN delivered AS steer ON steer.ordinal = (SELECT MAX(ordinal) FROM delivered)
    JOIN orchestration_v2_projection_messages AS message
      ON message.message_id = CASE WHEN steer.ordinal IS NULL
        THEN json_extract(run.payload_json, '$.userMessageId') ELSE steer.message_id END
      AND message.thread_id = run.thread_id AND message.run_id = run.run_id
    WHERE run.thread_id = ${item.threadId} AND run.run_id = ${item.runId}
      AND run.status NOT IN ('rolled_back', 'queued')
      AND (steer.ordinal IS NULL OR (
        steer.provider_turn_id = ${item.providerTurnId} AND steer.provider_thread_id = ${item.providerThreadId}
        AND steer.delivered_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM delivered WHERE delivered_at > steer.delivered_at)
        AND (SELECT COUNT(*) FROM delivered WHERE ordinal = steer.ordinal) = 1
      ))
      AND message.role = 'user' AND message.streaming = 0 AND message.created_at <= ${startedAt}
      AND json_extract(message.payload_json, '$.createdBy') = 'user'
      AND json_type(message.payload_json, '$.text') = 'text'
  `;
  return request ?? null;
});
