import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE artifact_library_state ADD COLUMN delivery_after TEXT`;
  yield* sql`ALTER TABLE artifact_library_state ADD COLUMN delivery_through TEXT`;
  // A NULL cutoff means never enabled. A NULL cursor with a cutoff means finished.
  const start = sql`UPDATE artifact_library_state SET delivery_after='',
    delivery_through=coalesce((SELECT max(run_id) FROM orchestration_v2_projection_runs),'')
    WHERE enabled=1 AND delivery_through IS NULL`;
  yield* start;
  yield* sql`CREATE TABLE artifact_delivery_gaps (
    after_sequence INTEGER PRIMARY KEY,
    through_sequence INTEGER
  )`;
  yield* sql`CREATE TRIGGER artifact_delivery_pause AFTER UPDATE OF enabled ON artifact_library_state
    WHEN OLD.enabled=1 AND NEW.enabled=0 BEGIN
      INSERT OR IGNORE INTO artifact_delivery_gaps(after_sequence)
        SELECT coalesce(max(sequence),0) FROM orchestration_events;
    END`;
  yield* sql`CREATE TRIGGER artifact_delivery_resume AFTER UPDATE OF enabled ON artifact_library_state
    WHEN OLD.enabled=0 AND NEW.enabled=1 BEGIN
      ${start};
      UPDATE artifact_delivery_gaps SET through_sequence=NEW.fence WHERE through_sequence IS NULL;
      DELETE FROM artifact_delivery_gaps WHERE through_sequence<=after_sequence;
    END`;
  yield* sql`CREATE TABLE artifact_pending_deliveries (
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    provider_instance_id TEXT NOT NULL,
    source_sequence INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (thread_id, run_id)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX artifact_delivery_ready ON artifact_pending_deliveries(retry_at,source_sequence DESC)`;
  yield* sql`CREATE TRIGGER artifact_delivery_rollback AFTER UPDATE OF status ON orchestration_v2_projection_runs
    WHEN NEW.status<>'completed' AND OLD.status IS NOT NEW.status BEGIN
      DELETE FROM artifact_pending_deliveries WHERE thread_id=OLD.thread_id AND run_id=OLD.run_id;
    END`;
  yield* sql`CREATE TRIGGER artifact_delivery_thread_removed AFTER UPDATE OF deleted_at ON orchestration_v2_projection_threads
    WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL BEGIN
      DELETE FROM artifact_pending_deliveries WHERE thread_id=OLD.thread_id;
    END`;
});
