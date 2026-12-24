import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE artifact_turn_selections (
    run_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT NOT NULL, session_id TEXT NOT NULL,
    project_id TEXT NOT NULL, artifact_id TEXT NOT NULL, version INTEGER NOT NULL,
    create_separately INTEGER NOT NULL,
    PRIMARY KEY (run_id,artifact_id,version,message_id)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX artifact_selections_message ON artifact_turn_selections(message_id)`;
  yield* sql`CREATE TRIGGER artifact_selection_removed AFTER DELETE ON orchestration_v2_projection_messages
    WHEN OLD.role='user' BEGIN DELETE FROM artifact_turn_selections WHERE message_id=OLD.message_id; END`;
  yield* sql`CREATE TRIGGER artifact_selection_edited AFTER UPDATE OF payload_json ON orchestration_v2_projection_messages
    WHEN OLD.role='user' AND EXISTS(SELECT 1 FROM artifact_turn_selections WHERE message_id=OLD.message_id)
      AND (NEW.run_id IS NOT OLD.run_id OR NEW.thread_id IS NOT OLD.thread_id
        OR json_extract(NEW.payload_json,'$.text') IS NOT json_extract(OLD.payload_json,'$.text')
        OR json_extract(NEW.payload_json,'$.context') IS NOT json_extract(OLD.payload_json,'$.context'))
    BEGIN DELETE FROM artifact_turn_selections WHERE message_id=OLD.message_id; END`;
  yield* sql`CREATE TRIGGER artifact_selection_ended AFTER UPDATE OF status ON orchestration_v2_projection_runs
    WHEN NEW.status IN ('completed','interrupted','failed','cancelled','rolled_back') AND NEW.status IS NOT OLD.status BEGIN
      DELETE FROM artifact_turn_selections WHERE run_id=OLD.run_id;
    END`;
  yield* sql`CREATE TRIGGER artifact_selection_revoked AFTER UPDATE OF enabled ON artifact_library_state
    WHEN NEW.enabled=0 BEGIN DELETE FROM artifact_turn_selections; END`;
});
