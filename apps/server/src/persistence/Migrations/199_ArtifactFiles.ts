import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Extend the existing revision and object claims so a plan and a saved file
  // with the same bytes share one lifetime and one cleanup queue.
  for (const column of [
    "project_id TEXT",
    "kind TEXT NOT NULL DEFAULT 'plan'",
    "file_name TEXT",
    "mime_type TEXT",
    "attachment_id TEXT",
    "message_id TEXT",
    "source_item TEXT",
    "title_words TEXT",
    "kept INTEGER NOT NULL DEFAULT 0",
    "keep_pending INTEGER NOT NULL DEFAULT 0",
    "detached INTEGER NOT NULL DEFAULT 0",
    "save_state TEXT NOT NULL DEFAULT 'saved'",
    "workspace_path TEXT",
    "operation_id TEXT",
    "sidecar_bytes INTEGER NOT NULL DEFAULT 0",
  ])
    yield* sql.unsafe(`ALTER TABLE artifact_plan_versions ADD COLUMN ${column}`);
  yield* sql`UPDATE artifact_plan_versions SET project_id = (SELECT project_id FROM orchestration_v2_projection_threads t WHERE t.thread_id=artifact_plan_versions.thread_id)`;
  yield* sql`CREATE UNIQUE INDEX artifact_attachment ON artifact_plan_versions(attachment_id) WHERE attachment_id IS NOT NULL`;
  yield* sql`CREATE INDEX artifact_by_project ON artifact_plan_versions(project_id,kept,keep_pending)`;
  yield* sql`CREATE INDEX artifact_by_message ON artifact_plan_versions(message_id) WHERE message_id IS NOT NULL`;
  yield* sql`CREATE INDEX artifact_by_source_item ON artifact_plan_versions(source_item) WHERE source_item IS NOT NULL`;
  yield* sql`CREATE TABLE artifact_project_removal(project_id TEXT PRIMARY KEY,owner_pid INTEGER NOT NULL DEFAULT 0,owner_started_at INTEGER NOT NULL DEFAULT 0)`;
  yield* sql`CREATE TRIGGER artifact_protect_transfer BEFORE UPDATE OF project_id ON orchestration_v2_projection_threads
    WHEN OLD.project_id IS NOT NEW.project_id AND EXISTS (
      SELECT 1 FROM artifact_project_removal WHERE project_id IN (OLD.project_id,NEW.project_id))
    BEGIN SELECT RAISE(ABORT,'Project removal in progress'); END`;
  yield* sql`CREATE TABLE artifact_save_receipts(operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, artifact_id TEXT NOT NULL, version INTEGER NOT NULL)`;
  yield* sql`CREATE INDEX artifact_receipt_id ON artifact_save_receipts(artifact_id,version)`;
  yield* sql`CREATE TABLE artifact_dismissed(item_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL)`;
  yield* sql`CREATE INDEX artifact_dismissed_thread ON artifact_dismissed(thread_id)`;
  yield* sql`CREATE TABLE artifact_attachment_cleanup(attachment_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL)`;
  yield* sql`ALTER TABLE artifact_library_state ADD COLUMN message_after TEXT`;
  yield* sql`ALTER TABLE artifact_library_state ADD COLUMN message_through TEXT`;
  yield* sql`UPDATE artifact_library_state SET enabled = 0`;
  yield* sql`CREATE TRIGGER artifact_owner AFTER INSERT ON artifact_plan_versions WHEN NEW.project_id IS NULL
    BEGIN
      UPDATE artifact_plan_versions SET project_id=(SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id=NEW.thread_id)
      WHERE row_id=NEW.row_id;
    END`;
  yield* sql`CREATE TRIGGER artifact_ignore_dismissed BEFORE INSERT ON artifact_plan_versions
    WHEN EXISTS (SELECT 1 FROM artifact_dismissed WHERE item_id=NEW.item_id)
    BEGIN SELECT RAISE(IGNORE); END`;
  yield* sql`DROP TRIGGER artifact_plan_release`;
  yield* sql`CREATE TRIGGER artifact_copy_release AFTER UPDATE OF digest ON artifact_plan_versions
    WHEN OLD.digest IS NOT NULL AND NEW.digest IS NULL
    BEGIN
      INSERT OR IGNORE INTO artifact_library_cleanup(row_id,digest) VALUES(OLD.row_id,OLD.digest);
    END`;
  yield* sql`CREATE TRIGGER artifact_file_release AFTER DELETE ON artifact_plan_versions
    BEGIN
      INSERT OR IGNORE INTO artifact_library_cleanup(row_id,digest)
        SELECT OLD.row_id,OLD.digest WHERE OLD.digest IS NOT NULL;
      UPDATE artifact_library_state SET generation=generation+1 WHERE OLD.version IS NOT NULL;
      DELETE FROM artifact_save_receipts WHERE artifact_id=OLD.artifact_id AND version=OLD.version;
      INSERT OR IGNORE INTO artifact_attachment_cleanup(attachment_id,thread_id)
        SELECT OLD.attachment_id,OLD.thread_id WHERE OLD.attachment_id IS NOT NULL;
    END`;
  // The first transaction to claim or delete wins. This applies to normal
  // deletion, a cascade and cleanup jobs even if collection is disabled.
  yield* sql`CREATE TRIGGER artifact_pending_guard BEFORE UPDATE OF deleted_at ON orchestration_v2_projection_threads
    WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND EXISTS (
      SELECT 1 FROM artifact_plan_versions WHERE thread_id=OLD.thread_id AND
        (keep_pending=1 OR (workspace_path IS NOT NULL AND save_state<>'saved')))
    BEGIN SELECT RAISE(ABORT,'Resolve pending Library saves before removing this thread'); END`;
  yield* sql`DROP TRIGGER artifact_thread_visibility`;
  yield* sql`DROP TRIGGER artifact_project_visibility`;
  yield* sql`DROP TRIGGER artifact_item_removed`;
  yield* sql`DROP TRIGGER artifact_run_rolled_back`;
  // Retained versions cease to have a chat origin. Never leave prompt-derived
  // terms, thread or message IDs on the detached copy.
  // Thread deletion is guarded above. A rollback or withdrawn source revokes
  // an unfinished keep too, otherwise its invisible claim blocks deletion forever.
  const detach = (where: string) =>
    sql.literal(`
      INSERT OR IGNORE INTO artifact_attachment_cleanup(attachment_id,thread_id)
        SELECT attachment_id,thread_id FROM artifact_plan_versions WHERE (${where}) AND kept=1 AND attachment_id IS NOT NULL;
      UPDATE artifact_plan_versions SET detached=1, thread_id='',item_id='retained:'||row_id,
        run_id=NULL, message_id=NULL, source_item=NULL, attachment_id=NULL, sidecar_bytes=0,
        search_text=coalesce(title_words,lower(title)),workspace_path=NULL
        WHERE (${where}) AND kept=1 AND digest IS NOT NULL;
      DELETE FROM artifact_plan_versions WHERE (${where}) AND kept=0;
  `);
  yield* sql`CREATE TRIGGER artifact_thread_visibility
    AFTER UPDATE OF archived_at,deleted_at,project_id,payload_json ON orchestration_v2_projection_threads
    WHEN NEW.archived_at IS NOT OLD.archived_at OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.project_id IS NOT OLD.project_id
      OR (NEW.payload_json IS NOT OLD.payload_json
        AND EXISTS (SELECT 1 FROM artifact_plan_versions WHERE thread_id = OLD.thread_id)
        AND (CASE WHEN json_valid(NEW.payload_json) THEN json_extract(NEW.payload_json, '$.handoff.state') END IS 'departed')
          <> (CASE WHEN json_valid(OLD.payload_json) THEN json_extract(OLD.payload_json, '$.handoff.state') END IS 'departed'))
    BEGIN
      ${detach("thread_id=OLD.thread_id AND NEW.deleted_at IS NOT NULL")}
      DELETE FROM artifact_dismissed WHERE thread_id=OLD.thread_id AND NEW.deleted_at IS NOT NULL;
      UPDATE artifact_plan_versions SET project_id=NEW.project_id WHERE thread_id=OLD.thread_id AND NEW.project_id IS NOT OLD.project_id;
      UPDATE artifact_library_state SET generation=generation+1;
    END`;
  yield* sql`CREATE TRIGGER artifact_project_visibility
    AFTER UPDATE OF archived_at,deleted_at ON projection_projects
    WHEN NEW.archived_at IS NOT OLD.archived_at OR NEW.deleted_at IS NOT OLD.deleted_at
    BEGIN
      DELETE FROM artifact_plan_versions WHERE NEW.deleted_at IS NOT NULL AND project_id=OLD.project_id;
      UPDATE artifact_library_state SET generation=generation+1;
    END`;
  yield* sql`CREATE TRIGGER artifact_item_removed AFTER DELETE ON orchestration_v2_projection_turn_items
    BEGIN ${detach("item_id=OLD.turn_item_id OR source_item=OLD.turn_item_id")}
      UPDATE artifact_library_state SET generation=generation+1 WHERE changes()>0;
    END`;
  yield* sql`CREATE TRIGGER artifact_message_removed AFTER DELETE ON orchestration_v2_projection_messages
    BEGIN ${detach("message_id=OLD.message_id")}
      UPDATE artifact_library_state SET generation=generation+1 WHERE changes()>0;
    END`;
  yield* sql`CREATE TRIGGER artifact_run_rolled_back AFTER UPDATE OF status ON orchestration_v2_projection_runs
    WHEN NEW.status='rolled_back' AND OLD.status<>'rolled_back'
    BEGIN ${detach("run_id=OLD.run_id")}
      UPDATE artifact_library_state SET generation=generation+1;
    END`;
});
