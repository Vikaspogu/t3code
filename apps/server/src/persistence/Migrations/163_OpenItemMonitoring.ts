import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE open_items ADD COLUMN check_back_at TEXT`;
  yield* sql`ALTER TABLE open_items ADD COLUMN watch_json TEXT`;
  yield* sql`ALTER TABLE open_items ADD COLUMN watch_task_created_at TEXT`;
  yield* sql`ALTER TABLE open_items ADD COLUMN archived_at TEXT`;
  yield* sql`ALTER TABLE open_items ADD COLUMN attention_at TEXT`;
  yield* sql`ALTER TABLE open_items ADD COLUMN attention_evidence TEXT`;
  yield* sql`CREATE INDEX open_items_check_back ON open_items(check_back_at)
    WHERE check_back_at IS NOT NULL`;
});
