import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { canonicalSlackTs, slackItemThreadTs } from "../../openItems/slackThread.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Keep the original receipts and user triage. Reserve the root even if the first report was a reply.
  const reports = yield* sql<{
    scheduled_task_id: string;
    conversation_key: string;
    message_id: string;
    item_id: string;
    created_at: string;
    conversationKey: string;
    url: string;
  }>`
    SELECT r.*, json_extract(i.source_json, '$.conversationKey') AS conversationKey,
      json_extract(i.source_json, '$.url') AS url
    FROM open_item_reports r JOIN open_items i ON i.id = r.item_id
    WHERE json_extract(i.source_json, '$.kind') = 'slack'
    ORDER BY r.created_at, r.item_id
  `;
  for (const report of reports) {
    const root = slackItemThreadTs(report);
    if (root === null || canonicalSlackTs(root) === report.message_id) continue;
    yield* sql`
      INSERT OR IGNORE INTO open_item_reports (scheduled_task_id, conversation_key, message_id, item_id, created_at)
      VALUES (${report.scheduled_task_id}, ${report.conversation_key}, ${canonicalSlackTs(root)}, ${report.item_id}, ${report.created_at})
    `;
  }
});
