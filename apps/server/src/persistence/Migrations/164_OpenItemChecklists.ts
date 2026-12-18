import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE open_items ADD COLUMN checklist_json TEXT`;
  yield* sql`CREATE INDEX open_items_checklist_templates ON open_items(title COLLATE NOCASE, id)
    WHERE json_extract(checklist_json, '$.reusable') = 1`;
});
