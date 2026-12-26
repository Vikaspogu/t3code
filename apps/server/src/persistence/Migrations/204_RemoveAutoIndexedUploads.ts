import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A user message can also be the origin of an explicit save or a tool publication.
  yield* sql`
    DELETE FROM artifact_plan_versions AS v
    WHERE v.attachment_id IS NOT NULL AND v.message_id IS NOT NULL
      AND v.operation_id IS NULL AND v.source_item IS NULL AND v.kept=0 AND v.keep_pending=0
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages m
        WHERE m.message_id=v.message_id AND m.thread_id=v.thread_id AND m.role<>'assistant'
      )
  `;
});
