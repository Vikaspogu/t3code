import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { searchableThreadCondition } from "../../orchestration-v2/messageSearchIndex.ts";
import { createArtifactSearch } from "../../artifactLibrary/ArtifactIndexSchema.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE artifact_plan_versions ADD COLUMN index_status TEXT NOT NULL DEFAULT 'indexing'`;
  yield* sql`ALTER TABLE artifact_commands ADD COLUMN indexed INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE INDEX artifact_waiting_text ON artifact_plan_versions(row_id) WHERE index_status='indexing' AND version IS NOT NULL`;
  yield* sql`CREATE INDEX artifact_missing_text ON artifact_plan_versions(row_id) WHERE index_status='unavailable'`;
  yield* sql`CREATE INDEX artifact_waiting_command ON artifact_commands(sanitizer_version,row_id) WHERE indexed=0`;
  yield* sql`CREATE INDEX artifact_saving ON artifact_plan_versions(row_id) WHERE save_state='saving'`;
  yield* sql`CREATE INDEX artifact_reservations ON artifact_plan_versions(row_id)
    WHERE version IS NULL OR (save_state='saving' AND operation_id IS NOT NULL)
      OR (keep_pending=1 AND attachment_id IS NOT NULL)`;
  yield* sql`CREATE TRIGGER artifact_agent_changed AFTER UPDATE OF provider_instance_id ON orchestration_v2_projection_runs
    WHEN NEW.provider_instance_id IS NOT OLD.provider_instance_id BEGIN
      UPDATE artifact_library_state SET generation=generation+1;
    END`;
  yield* sql`CREATE TRIGGER artifact_search_visibility AFTER UPDATE OF payload_json ON orchestration_v2_projection_threads
    WHEN NEW.payload_json IS NOT OLD.payload_json AND (
      EXISTS (SELECT 1 FROM artifact_plan_versions WHERE thread_id=OLD.thread_id)
      OR EXISTS (SELECT 1 FROM artifact_commands WHERE thread_id=OLD.thread_id))
      AND ${searchableThreadCondition(sql, "NEW")} IS NOT ${searchableThreadCondition(sql, "OLD")} BEGIN
      UPDATE artifact_library_state SET generation=generation+1;
    END`;
  yield* createArtifactSearch(sql);
});
