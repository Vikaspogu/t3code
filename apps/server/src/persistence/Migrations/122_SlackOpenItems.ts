import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE scheduled_tasks
    ADD COLUMN open_items_source TEXT
  `;

  yield* sql`
    ALTER TABLE open_items
    ADD COLUMN source_json TEXT
  `;
  yield* sql`
    CREATE TABLE open_item_reports (
      scheduled_task_id TEXT NOT NULL,
      conversation_key TEXT NOT NULL,
      message_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (scheduled_task_id, conversation_key, message_id)
    )
  `;
});
