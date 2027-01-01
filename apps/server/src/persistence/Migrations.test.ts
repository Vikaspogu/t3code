import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("starts delivery history on upgrade without resetting existing Library imports", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 204 });
      yield* sql`UPDATE artifact_library_state SET enabled=1, import_after='plan', message_after='upload'`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('last-run','thread',1,'hermes','completed','2026-01-01T00:00:00.000Z','{}')`;
      yield* runMigrations({ toMigrationInclusive: 205 });
      const cursors = sql`SELECT delivery_after,delivery_through FROM artifact_library_state`;
      assert.deepEqual(yield* cursors, [{ delivery_after: "", delivery_through: "last-run" }]);
      yield* sql`UPDATE artifact_library_state SET delivery_after=NULL`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('new-run','thread',2,'hermes','completed','2026-01-02T00:00:00.000Z','{}')`;
      yield* runMigrations();
      assert.deepEqual(
        yield* sql`SELECT import_after,message_after,delivery_after,delivery_through FROM artifact_library_state`,
        [
          {
            import_after: "plan",
            message_after: "upload",
            delivery_after: "",
            delivery_through: "new-run",
          },
        ],
      );
      yield* sql`UPDATE artifact_library_state SET delivery_after=NULL`;
      yield* runMigrations();
      assert.deepEqual(yield* cursors, [{ delivery_after: null, delivery_through: "new-run" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("protects existing deadlines without treating a snooze as a date edit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 160 });
      yield* sql`
        INSERT INTO open_items
          (id, title, direction, status, source_json, due_at, snoozed_until, created_at, updated_at)
        VALUES
          ('dated', 'Dated', 'needs_me', 'open', '{}', '2026-02-01', NULL, '2026-01-01', '2026-01-01'),
          ('later', 'Later', 'needs_me', 'open', '{}', NULL, '2026-02-01', '2026-01-01', '2026-01-02')
      `;
      yield* runMigrations({ toMigrationInclusive: 161 });
      const rows = yield* sql`SELECT id, due_at_overridden FROM open_items ORDER BY id`;
      assert.deepStrictEqual(rows, [
        { id: "dated", due_at_overridden: 1 },
        { id: "later", due_at_overridden: 0 },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 136 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("repairs extension-only artifact names in migration 207", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 206 });

      const restoredDelivery = "openai_codex_gpt-image-2-medium_20270101_074825_fa7da44f.png";
      const deliveryPath = `/workspace/out/${restoredDelivery}`;
      const deliveryDigest = yield* Effect.promise(async () => {
        const bytes = new TextEncoder().encode(`thread-1\0msg-1\0${deliveryPath}`);
        const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
        return Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
      });
      const restoredAttachment = "morning-brief-2026-12-30-preview-Cb9JZPUI.png";

      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        VALUES (
          'msg-1', 'thread-1', 'assistant', 0, '2027-01-01T07:48:25.000Z', '2027-01-01T07:48:25.000Z',
          ${JSON.stringify({
            id: "msg-1",
            role: "assistant",
            text: `Saved render to \`${deliveryPath}\``,
            attachments: [{ id: "att-1", name: restoredAttachment }],
          })}
        )
      `;
      yield* sql`
        INSERT INTO artifact_plan_versions (
          project_id, thread_id, item_id, source_sequence, updated_at, size_bytes,
          artifact_id, version, title, kind, file_name, mime_type, message_id,
          workspace_path, search_text, title_words
        )
        VALUES
          (
            'project-1', 'thread-1', ${`delivery:${deliveryDigest}`}, 0,
            '2027-01-01T07:48:25.000Z', 1024, 'art-delivery', 1, '.png', 'file',
            '.png', 'image/png', 'msg-1', NULL, 'png', 'png'
          ),
          (
            'project-1', 'thread-1', 'attachment:att-1', 0,
            '2027-01-01T07:48:26.000Z', 2048, 'art-attachment', 1, '.png', 'file',
            '.png', 'image/png', 'msg-1', NULL, 'png', 'png'
          ),
          (
            'project-1', 'thread-1', 'workspace:ws-1', 0,
            '2027-01-01T07:48:27.000Z', 512, 'art-workspace', 1, '.png', 'file',
            '.png', 'image/png', NULL, '/workspace/charts/latency-chart.png', 'png', 'png'
          ),
          (
            'project-1', 'thread-1', 'workspace:ws-mismatch', 0,
            '2027-01-01T07:48:28.000Z', 512, 'art-mismatch', 1, '.png', 'file',
            '.png', 'image/png', NULL, '/workspace/notes/readme.txt', 'png', 'png'
          ),
          (
            'project-1', 'thread-1', 'custom:dot-title', 0,
            '2027-01-01T07:48:29.000Z', 512, 'art-custom', 1, '.Quarterly report', 'file',
            'quarterly-report.png', 'image/png', NULL, '/workspace/other.png', 'quarterly report', 'quarterly report'
          ),
          (
            'project-1', 'thread-1', 'custom:short-dot-title', 0,
            '2027-01-01T07:48:30.000Z', 512, 'art-dot-short', 1, '.draft', 'file',
            'draft-spec.png', 'image/png', NULL, '/workspace/other.png', 'draft', 'draft'
          )
      `;
      yield* sql`
        UPDATE artifact_plan_versions SET attachment_id = 'att-1' WHERE artifact_id = 'art-attachment'
      `;

      yield* runMigrations();

      const rows = yield* sql<{
        readonly artifactId: string;
        readonly title: string;
        readonly fileName: string;
        readonly searchText: string;
      }>`
        SELECT artifact_id AS artifactId, title, file_name AS fileName, search_text AS searchText
        FROM artifact_plan_versions
        WHERE artifact_id IN (
          'art-delivery',
          'art-attachment',
          'art-workspace',
          'art-mismatch',
          'art-custom',
          'art-dot-short'
        )
        ORDER BY artifact_id
      `;
      assert.deepStrictEqual(rows, [
        {
          artifactId: "art-attachment",
          title: restoredAttachment,
          fileName: restoredAttachment,
          searchText:
            "morning brief 2026 12 30 preview cb9jzpui png morning brief 2026 12 30 preview cb9jzpui png",
        },
        {
          artifactId: "art-custom",
          title: ".Quarterly report",
          fileName: "quarterly-report.png",
          searchText: "quarterly report",
        },
        {
          artifactId: "art-delivery",
          title: restoredDelivery,
          fileName: restoredDelivery,
          searchText:
            "openai codex gpt image 2 medium 20270101 074825 fa7da44f png openai codex gpt image 2 medium 20270101 074825 fa7da44f png",
        },
        {
          artifactId: "art-dot-short",
          title: ".draft",
          fileName: "draft-spec.png",
          searchText: "draft",
        },
        {
          artifactId: "art-mismatch",
          title: ".png",
          fileName: ".png",
          searchText: "png",
        },
        {
          artifactId: "art-workspace",
          title: "latency-chart.png",
          fileName: "latency-chart.png",
          searchText: "latency chart png latency chart png",
        },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
