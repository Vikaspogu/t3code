import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE open_item_work (
      item_id TEXT NOT NULL,
      command_id TEXT PRIMARY KEY,
      launch_json TEXT NOT NULL,
      revoked_at TEXT
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX open_item_work_current ON open_item_work (item_id) WHERE revoked_at IS NULL
  `;
});
