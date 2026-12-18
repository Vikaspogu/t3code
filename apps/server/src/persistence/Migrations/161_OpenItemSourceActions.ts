import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN open_items_source_actions_json TEXT`;
  yield* sql`ALTER TABLE open_items ADD COLUMN due_at_overridden INTEGER NOT NULL DEFAULT 0`;
  // Before source deadlines, all stored dates were user-entered.
  yield* sql`UPDATE open_items SET due_at_overridden = 1
    WHERE source_json IS NOT NULL AND due_at IS NOT NULL`;
});
