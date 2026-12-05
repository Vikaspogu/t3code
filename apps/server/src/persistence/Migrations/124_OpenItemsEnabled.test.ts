import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("124_OpenItemsEnabled", (it) => {
  it.effect("enables legacy source tasks as unbound fresh sessions and leaves others alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 123 });

      const sources = { slack: "slack", jira: "jira", outlook: "outlook", plain: null };
      for (const [id, source] of Object.entries(sources)) {
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, last_run_status, run_count,
            thread_mode, open_items_source, open_items_source_host
          ) VALUES (
            ${id}, 'Task', 'Prompt', 1, '{}', 'project:a', 'thread:a', '{}', '{}',
            'approval-required', 'default', 'user', 'settings',
            '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 'never', 0,
            'continue', ${source}, ${source === "jira" ? "https://jira.example.com" : null}
          )
        `;
      }

      yield* runMigrations({ toMigrationInclusive: 124 });

      const rows = yield* sql<{
        task_id: string;
        open_items_enabled: number;
        thread_mode: string;
        thread_id: string | null;
        prompt: string;
      }>`
        SELECT task_id, open_items_enabled, thread_mode, thread_id, prompt FROM scheduled_tasks ORDER BY task_id
      `;
      assert.deepStrictEqual(
        Object.fromEntries(
          rows.map((row) => [
            row.task_id,
            [row.open_items_enabled, row.thread_mode, row.thread_id, row.prompt],
          ]),
        ),
        {
          jira: [1, "fresh_session", null, "Prompt\n\nJira site: https://jira.example.com"],
          outlook: [1, "fresh_session", null, "Prompt"],
          plain: [0, "continue", "thread:a", "Prompt"],
          slack: [1, "fresh_session", null, "Prompt"],
        },
      );
    }),
  );
});
