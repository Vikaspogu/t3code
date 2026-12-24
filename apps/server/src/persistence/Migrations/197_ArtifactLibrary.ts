import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE artifact_library_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      fence INTEGER NOT NULL DEFAULT 0,
      import_after TEXT,
      import_through TEXT,
      generation INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`INSERT INTO artifact_library_state (singleton) VALUES (1)`;

  // A pending row is both the immutable snapshot and its file claim. Publication
  // replaces the transient body with metadata, retaining the source receipt.
  yield* sql`
    CREATE TABLE artifact_plan_versions (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      run_id TEXT,
      source_sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      markdown TEXT,
      digest TEXT,
      artifact_id TEXT,
      version INTEGER,
      title TEXT,
      search_text TEXT,
      failed INTEGER NOT NULL DEFAULT 0,
      UNIQUE (item_id, source_sequence),
      UNIQUE (artifact_id, version)
    )
  `;
  yield* sql`CREATE INDEX artifact_plan_thread ON artifact_plan_versions(thread_id)`;
  yield* sql`CREATE INDEX artifact_plan_run ON artifact_plan_versions(run_id)`;
  yield* sql`CREATE INDEX artifact_plan_digest ON artifact_plan_versions(digest)`;
  yield* sql`CREATE INDEX artifact_plan_pending ON artifact_plan_versions(row_id) WHERE version IS NULL`;
  yield* sql`CREATE INDEX artifact_plan_newest ON artifact_plan_versions(updated_at DESC, row_id DESC) WHERE version IS NOT NULL`;
  yield* sql`CREATE TABLE artifact_library_cleanup (row_id INTEGER PRIMARY KEY, digest TEXT NOT NULL)`;
  yield* sql`
    CREATE TRIGGER artifact_plan_release AFTER DELETE ON artifact_plan_versions
    BEGIN
      INSERT INTO artifact_library_cleanup(row_id, digest)
        SELECT OLD.row_id, OLD.digest WHERE OLD.digest IS NOT NULL;
      UPDATE artifact_library_state SET generation = generation + 1 WHERE OLD.version IS NOT NULL;
    END
  `;
  // Projections can retain deleted history for a fork. Its source loses Library
  // access at the original deletion, even when collection is off.
  yield* sql`
    CREATE TRIGGER artifact_thread_visibility
    AFTER UPDATE OF archived_at, deleted_at, project_id, payload_json ON orchestration_v2_projection_threads
    WHEN NEW.archived_at IS NOT OLD.archived_at OR NEW.deleted_at IS NOT OLD.deleted_at
      OR NEW.project_id IS NOT OLD.project_id
      OR (NEW.payload_json IS NOT OLD.payload_json
        AND EXISTS (SELECT 1 FROM artifact_plan_versions WHERE thread_id = OLD.thread_id)
        AND (CASE WHEN json_valid(NEW.payload_json) THEN json_extract(NEW.payload_json, '$.handoff.state') END IS 'departed')
          <> (CASE WHEN json_valid(OLD.payload_json) THEN json_extract(OLD.payload_json, '$.handoff.state') END IS 'departed'))
    BEGIN
      DELETE FROM artifact_plan_versions WHERE thread_id = OLD.thread_id AND NEW.deleted_at IS NOT NULL;
      UPDATE artifact_library_state SET generation = generation + 1;
    END
  `;
  yield* sql`
    CREATE TRIGGER artifact_project_visibility
    AFTER UPDATE OF archived_at, deleted_at ON projection_projects
    WHEN NEW.archived_at IS NOT OLD.archived_at OR NEW.deleted_at IS NOT OLD.deleted_at
    BEGIN
      DELETE FROM artifact_plan_versions WHERE NEW.deleted_at IS NOT NULL AND thread_id IN
        (SELECT thread_id FROM orchestration_v2_projection_threads WHERE project_id = OLD.project_id);
      UPDATE artifact_library_state SET generation = generation + 1;
    END
  `;
  yield* sql`
    CREATE TRIGGER artifact_item_removed AFTER DELETE ON orchestration_v2_projection_turn_items
    WHEN OLD.type = 'proposed_plan'
    BEGIN
      DELETE FROM artifact_plan_versions WHERE item_id = OLD.turn_item_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER artifact_run_rolled_back AFTER UPDATE OF status ON orchestration_v2_projection_runs
    WHEN NEW.status = 'rolled_back' AND OLD.status <> 'rolled_back'
    BEGIN
      DELETE FROM artifact_plan_versions WHERE run_id = OLD.run_id;
    END
  `;
});
