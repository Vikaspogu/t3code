import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Additive only, so the previous release still reads this database.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE open_item_source_health (
      task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      since_cursor TEXT,
      last_success_at TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      next_allowed_at TEXT,
      last_error TEXT,
      dispatch_run_id TEXT,
      dispatch_started_at TEXT,
      dispatch_item_ids TEXT,
      dispatch_held INTEGER NOT NULL DEFAULT 0,
      finalized_run_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, source)
    )
  `;
  yield* sql`ALTER TABLE open_items ADD COLUMN last_checked_at TEXT`;
  yield* sql`ALTER TABLE open_item_transitions ADD COLUMN actor TEXT`;
  yield* sql`ALTER TABLE open_item_transitions ADD COLUMN evidence TEXT`;
  // Each source run excludes reopened items; keep that lookup off a full transitions scan.
  yield* sql`
    CREATE INDEX idx_open_item_transitions_reopened
    ON open_item_transitions (item_id) WHERE kind = 'reopened'
  `;
  // NULL means all sources; otherwise a JSON array of source kinds.
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN open_items_sources_json TEXT`;
});
