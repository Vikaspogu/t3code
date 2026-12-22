import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE open_items ADD COLUMN issue_url TEXT`;
  yield* sql`CREATE UNIQUE INDEX open_items_issue_url ON open_items(issue_url) WHERE issue_url IS NOT NULL`;
  yield* sql`CREATE INDEX open_item_reports_issue ON open_item_reports(conversation_key, item_id) WHERE message_id = 'issue'`;
});
