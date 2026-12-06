import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("125_OpenItemSourceHealth", (it) => {
  it.effect("adds nullable check columns and empty health tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 125 });

      const columns = (table: string) =>
        sql<{
          name: string;
          notnull: number;
        }>`SELECT name, "notnull" FROM pragma_table_info(${table})`;
      const nullable = (rows: ReadonlyArray<{ name: string; notnull: number }>, name: string) =>
        rows.find((row) => row.name === name)?.notnull;

      assert.strictEqual(nullable(yield* columns("open_items"), "last_checked_at"), 0);
      const transitions = yield* columns("open_item_transitions");
      assert.strictEqual(nullable(transitions, "actor"), 0);
      assert.strictEqual(nullable(transitions, "evidence"), 0);
      assert.strictEqual(nullable(yield* columns("scheduled_tasks"), "open_items_sources_json"), 0);

      const health = yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM open_item_source_health`;
      assert.strictEqual(health[0]?.count, 0);

      const index = yield* sql<{
        sql: string;
      }>`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_open_item_transitions_reopened'`;
      assert.match(
        index[0]?.sql ?? "",
        /open_item_transitions \(item_id\) WHERE kind = 'reopened'/,
      );
    }),
  );
});
