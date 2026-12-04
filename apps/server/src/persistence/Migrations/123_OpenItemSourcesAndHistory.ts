import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE scheduled_tasks
    ADD COLUMN open_items_source_host TEXT
  `;

  yield* sql`
    CREATE TABLE open_item_transitions (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX idx_open_item_transitions_created_at
    ON open_item_transitions (created_at)
  `;
});
