import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE open_item_source_health ADD COLUMN scan_started_at TEXT`;
  yield* sql`ALTER TABLE open_item_source_health ADD COLUMN scan_json TEXT`;
  // A schedule can name the account in the prompt. Invalidate the pending scan too so
  // a late report from the old configuration cannot repopulate the review list.
  yield* sql`
    CREATE TRIGGER open_item_scan_binding AFTER UPDATE ON scheduled_tasks
    WHEN old.prompt IS NOT new.prompt OR old.enabled IS NOT new.enabled
      OR old.open_items_enabled IS NOT new.open_items_enabled
      OR old.open_items_sources_json IS NOT new.open_items_sources_json
      OR old.open_items_custom_sources_json IS NOT new.open_items_custom_sources_json
      OR old.open_items_slack_socket_enabled IS NOT new.open_items_slack_socket_enabled
      OR old.model_selection_json IS NOT new.model_selection_json
      OR old.project_id IS NOT new.project_id
    BEGIN
      UPDATE open_item_source_health SET scan_started_at = NULL, scan_json = NULL
      WHERE task_id = new.task_id;
    END
  `;
});
