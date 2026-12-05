import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE scheduled_tasks
    ADD COLUMN open_items_enabled INTEGER NOT NULL DEFAULT 0
  `;
  // The Jira origin column is retired; keep the site in the prompt so the agent reads the same instance.
  yield* sql`
    UPDATE scheduled_tasks
    SET prompt = prompt || char(10) || char(10) || 'Jira site: ' || open_items_source_host
    WHERE open_items_source = 'jira' AND open_items_source_host IS NOT NULL
  `;
  yield* sql`
    UPDATE scheduled_tasks
    SET open_items_enabled = 1, thread_mode = 'fresh_session', thread_id = NULL
    WHERE open_items_source IS NOT NULL
  `;
});
