import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Additive only, so the previous release still reads this database.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE open_item_slack_events (
      event_id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      channel_type TEXT NOT NULL,
      channel_name TEXT,
      user_id TEXT NOT NULL,
      user_name TEXT,
      is_self INTEGER NOT NULL DEFAULT 0,
      text TEXT NOT NULL,
      ts TEXT NOT NULL,
      thread_ts TEXT,
      permalink TEXT NOT NULL,
      received_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX idx_open_item_slack_events_owner_received
    ON open_item_slack_events (team_id, owner_user_id, received_at)
  `;
  yield* sql`
    CREATE TABLE open_item_slack_event_consumptions (
      task_id TEXT NOT NULL,
      task_created_at TEXT NOT NULL,
      event_id TEXT NOT NULL,
      processed_at TEXT NOT NULL,
      PRIMARY KEY (task_id, task_created_at, event_id),
      FOREIGN KEY (event_id) REFERENCES open_item_slack_events(event_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    ALTER TABLE scheduled_tasks ADD COLUMN open_items_slack_socket_enabled INTEGER NOT NULL DEFAULT 1
  `;
  yield* sql`
    ALTER TABLE open_item_source_health ADD COLUMN claimed_slack_mode TEXT
  `;
  yield* sql`
    ALTER TABLE open_item_source_health ADD COLUMN claimed_slack_events_json TEXT
  `;
  yield* sql`
    ALTER TABLE scheduled_tasks ADD COLUMN last_run_preserve_next_run_at INTEGER NOT NULL DEFAULT 0
  `;
});
