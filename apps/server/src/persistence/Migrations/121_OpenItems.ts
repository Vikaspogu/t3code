import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS open_items (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      direction TEXT NOT NULL,
      status TEXT NOT NULL,
      due_at TEXT,
      snoozed_until TEXT,
      thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_open_items_status_closed_at
    ON open_items (status, closed_at)
  `;
});
