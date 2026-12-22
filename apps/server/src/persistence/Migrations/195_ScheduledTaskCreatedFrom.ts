import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The thread whose agent scheduled a task. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Upstream/main ships this column as migration 178; guard against re-adding on renumbered orbit.
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(scheduled_tasks)
  `;
  if (columns.some((column) => column.name === "created_from_json")) return;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN created_from_json TEXT`;
});
