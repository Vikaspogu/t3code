import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A new receipt only names the source. The worker reads the committed projection
  // and fills in sanitized fields. A stale policy version is never readable.
  yield* sql`
    CREATE TABLE artifact_commands (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE DEFAULT ('cmd:' || lower(hex(randomblob(16)))),
      item_id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      updated_at TEXT,
      request_id TEXT,
      command TEXT,
      request TEXT,
      outcome TEXT,
      exit_code INTEGER,
      redacted INTEGER NOT NULL DEFAULT 0,
      sanitizer_version INTEGER NOT NULL DEFAULT 0,
      command_words TEXT,
      request_words TEXT
    )
  `;
  yield* sql`CREATE INDEX artifact_command_thread ON artifact_commands(thread_id)`;
  yield* sql`CREATE INDEX artifact_command_run ON artifact_commands(run_id)`;
  yield* sql`CREATE INDEX artifact_command_policy ON artifact_commands(sanitizer_version, row_id)`;
  yield* sql`CREATE INDEX artifact_command_newest ON artifact_commands(updated_at DESC, row_id DESC)`;
  yield* sql`
    CREATE TRIGGER artifact_command_delete AFTER DELETE ON artifact_commands
    WHEN OLD.sanitizer_version <> 0 BEGIN
      UPDATE artifact_library_state SET generation = generation + 1;
    END
  `;
  yield* sql`
    CREATE TRIGGER artifact_command_update AFTER UPDATE ON artifact_commands
    WHEN OLD.sanitizer_version <> 0 OR NEW.sanitizer_version <> 0 BEGIN
      UPDATE artifact_library_state SET generation = generation + 1;
    END
  `;
  yield* sql`
    CREATE TRIGGER artifact_command_thread_changed
    AFTER UPDATE OF deleted_at, payload_json ON orchestration_v2_projection_threads
    WHEN NEW.deleted_at IS NOT OLD.deleted_at OR
      (NEW.payload_json IS NOT OLD.payload_json
        AND EXISTS (SELECT 1 FROM artifact_commands WHERE thread_id = OLD.thread_id)
        AND (CASE WHEN json_valid(NEW.payload_json) THEN json_extract(NEW.payload_json, '$.handoff.state') END IS 'departed')
          <> (CASE WHEN json_valid(OLD.payload_json) THEN json_extract(OLD.payload_json, '$.handoff.state') END IS 'departed'))
    BEGIN
      DELETE FROM artifact_commands WHERE thread_id = OLD.thread_id AND NEW.deleted_at IS NOT NULL;
      UPDATE artifact_library_state SET generation = generation + 1;
    END
  `;
  yield* sql`
    CREATE TRIGGER artifact_command_project_removed AFTER UPDATE OF deleted_at ON projection_projects
    WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL BEGIN
      DELETE FROM artifact_commands WHERE thread_id IN
        (SELECT thread_id FROM orchestration_v2_projection_threads WHERE project_id = OLD.project_id);
    END
  `;
  yield* sql`
    CREATE TRIGGER artifact_command_item_removed AFTER DELETE ON orchestration_v2_projection_turn_items
    WHEN OLD.type IN ('command_execution','dynamic_tool') BEGIN
      DELETE FROM artifact_commands WHERE item_id = OLD.turn_item_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER artifact_command_invalidated AFTER UPDATE ON orchestration_v2_projection_turn_items
    WHEN OLD.type IN ('command_execution','dynamic_tool')
      AND EXISTS(SELECT 1 FROM artifact_commands WHERE item_id = OLD.turn_item_id)
    BEGIN
      DELETE FROM artifact_commands WHERE item_id = OLD.turn_item_id
        AND (NEW.type NOT IN ('command_execution','dynamic_tool')
          OR json_type(NEW.payload_json,'$.toolNonExecutionKind') IS NOT NULL);
      UPDATE artifact_commands SET sanitizer_version = 0, command = NULL, request = NULL,
        command_words = NULL, request_words = NULL WHERE item_id = OLD.turn_item_id AND sanitizer_version <> 0;
    END
  `;
  yield* sql`
    CREATE TRIGGER artifact_command_rollback AFTER UPDATE OF status ON orchestration_v2_projection_runs
    WHEN NEW.status = 'rolled_back' AND OLD.status <> 'rolled_back' BEGIN
      DELETE FROM artifact_commands WHERE run_id = OLD.run_id;
    END
  `;
  yield* sql`UPDATE artifact_library_state SET enabled = 0`;
});
