import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE open_items ADD COLUMN counterparty TEXT`;
  yield* sql`ALTER TABLE open_items ADD COLUMN repeat_json TEXT`;
  yield* sql`ALTER TABLE open_items ADD COLUMN repeat_anchor_at TEXT`;
  yield* sql`ALTER TABLE open_items ADD COLUMN repeat_previous_id TEXT REFERENCES open_items(id) ON DELETE SET NULL`;
  yield* sql`CREATE UNIQUE INDEX open_items_next_occurrence ON open_items(repeat_previous_id)
    WHERE repeat_previous_id IS NOT NULL`;
  yield* sql`CREATE INDEX open_items_history ON open_items(updated_at DESC, id DESC)`;
  yield* sql`
    CREATE TABLE open_item_links (
      item_id TEXT NOT NULL REFERENCES open_items(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES open_items(id) ON DELETE CASCADE,
      related INTEGER NOT NULL,
      PRIMARY KEY (item_id, target_id)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX open_item_links_target ON open_item_links(target_id)`;
});
