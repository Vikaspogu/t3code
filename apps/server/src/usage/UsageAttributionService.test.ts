import { expect, it } from "@effect/vitest";
import { UsageDay } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as UsageAttributionService from "./UsageAttributionService.ts";

const makeTestLayer = () =>
  UsageAttributionService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

it.layer(makeTestLayer())("UsageAttributionService", (it) => {
  it.effect(
    "aggregates per-thread and per-project turn token usage while filtering deleted/dropped/local turns",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* UsageAttributionService.UsageAttributionService;

        yield* sql`DELETE FROM orchestration_v2_projection_provider_turns`;
        yield* sql`DELETE FROM orchestration_v2_projection_provider_threads`;
        yield* sql`DELETE FROM orchestration_v2_projection_threads`;
        yield* sql`DELETE FROM projection_projects`;

        yield* sql`
          INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES
            ('proj-alpha', 'Alpha Repo', '/tmp/alpha', '[]', '2026-04-01T00:00:00.000Z', '2026-04-15T00:00:00.000Z'),
            ('proj-beta', 'Beta Repo', '/tmp/beta', '[]', '2026-04-01T00:00:00.000Z', '2026-04-15T00:00:00.000Z')
        `;

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          )
          VALUES
            ('thread-a1', 'proj-alpha', 'Refactor auth', 'claude', 'full-access', 'default', '2026-04-14T10:00:00.000Z', '2026-04-14T12:00:00.000Z', NULL, '{"providerInstanceId":"claude-work"}'),
            ('thread-a2', 'proj-alpha', 'Fix tests', 'codex', 'full-access', 'default', '2026-04-01T10:00:00.000Z', '2026-04-14T13:00:00.000Z', NULL, '{}'),
            ('thread-b1', 'proj-beta', 'Add charts', 'pi', 'full-access', 'default', '2026-04-15T08:00:00.000Z', '2026-04-15T09:00:00.000Z', NULL, '{}'),
            ('thread-del', 'proj-beta', 'Deleted thread', 'pi', 'full-access', 'default', '2026-04-15T08:00:00.000Z', '2026-04-15T09:00:00.000Z', '2026-04-15T09:30:00.000Z', '{}')
        `;

        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads (
            provider_thread_id, thread_id, provider, status, updated_at, payload_json
          )
          VALUES
            ('pt-a1', 'thread-a1', 'claude', 'ready', '2026-04-14T12:00:00.000Z', '{"contextUsage":{"cost":{"amount":1.25,"currency":"USD"}}}'),
            ('pt-a2', 'thread-a2', 'codex', 'ready', '2026-04-14T13:00:00.000Z', '{"contextUsage":{"cost":{"amount":9.99,"currency":"USD"}}}')
        `;

        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status,
            started_at, completed_at, payload_json
          )
          VALUES
            ('turn-1', 'thread-a1', 'pt-a1', 'n1', 1, 'completed', '2026-04-14T10:05:00.000Z', '2026-04-14T10:06:00.000Z',
              '{"turnTokenUsage":{"inputTokens":1000,"outputTokens":400,"cachedInputTokens":300,"cacheCreationTokens":100,"reasoningTokens":50,"otherUsage":{"inputTokens":200,"outputTokens":50},"usageStatus":"complete"}}'),
            ('turn-2', 'thread-a1', 'pt-a1', 'n2', 2, 'completed', '2026-04-14T11:00:00.000Z', '2026-04-14T11:05:00.000Z',
              '{"turnTokenUsage":{"inputTokens":500,"outputTokens":100,"usageStatus":"partial"}}'),
            ('turn-dropped', 'thread-a1', 'pt-a1', 'n3', 3, 'cancelled', '2026-04-14T11:10:00.000Z', '2026-04-14T11:11:00.000Z',
              '{"promptDropped":true,"turnTokenUsage":{"inputTokens":9999,"outputTokens":9999,"usageStatus":"complete"}}'),
            ('turn-local', 'thread-a1', 'pt-a1', 'n4', 4, 'completed', '2026-04-14T11:15:00.000Z', '2026-04-14T11:16:00.000Z',
              '{"turnTokenUsage":{"inputTokens":9999,"outputTokens":9999,"localCommand":true,"usageStatus":"complete"}}'),
            ('turn-running', 'thread-a1', 'pt-a1', 'n5', 5, 'running', '2026-04-14T11:20:00.000Z', NULL,
              '{"turnTokenUsage":{"inputTokens":9999,"outputTokens":9999,"usageStatus":"complete"}}'),
            ('turn-a2-in', 'thread-a2', 'pt-a2', 'n6', 1, 'completed', '2026-04-14T12:30:00.000Z', '2026-04-14T12:35:00.000Z',
              '{"turnTokenUsage":{"inputTokens":300,"outputTokens":200,"usageStatus":"complete"}}'),
            ('turn-a2-old', 'thread-a2', 'pt-a2', 'n7', 0, 'completed', '2026-04-02T10:00:00.000Z', '2026-04-02T10:05:00.000Z',
              '{"turnTokenUsage":{"inputTokens":50000,"outputTokens":5000,"usageStatus":"complete"}}'),
            ('turn-b1-unmeasured', 'thread-b1', 'pt-b1', 'n8', 1, 'completed', '2026-04-15T08:10:00.000Z', '2026-04-15T08:12:00.000Z',
              '{}'),
            ('turn-deleted', 'thread-del', 'pt-del', 'n9', 1, 'completed', '2026-04-15T08:15:00.000Z', '2026-04-15T08:16:00.000Z',
              '{"turnTokenUsage":{"inputTokens":8000,"outputTokens":2000,"usageStatus":"complete"}}')
        `;

        const summary = yield* service.readAttribution({
          sinceDay: UsageDay.make("2026-04-14"),
          untilDay: UsageDay.make("2026-04-15"),
          timeZone: "UTC",
        });

        expect(summary.totalProjects).toBe(2);
        expect(summary.totalThreads).toBe(3);
        expect(summary.totals.totalTokens).toBe(2750);
        expect(summary.totals.inputTokens).toBe(1800);
        expect(summary.totals.outputTokens).toBe(700);
        expect(summary.totals.cachedInputTokens).toBe(300);
        expect(summary.totals.cacheCreationTokens).toBe(100);
        expect(summary.totals.reasoningTokens).toBe(50);
        expect(summary.totals.otherInputTokens).toBe(200);
        expect(summary.totals.otherOutputTokens).toBe(50);
        expect(summary.totals.measuredTurns).toBe(3);
        expect(summary.totals.partialTurns).toBe(1);
        expect(summary.totals.unmeasuredTurns).toBe(1);
        // Only thread-a1 was created inside the window; thread-a2's cumulative cost is excluded.
        expect(summary.totals.reportedCostUsd).toBe(1.25);

        expect(summary.projects[0]?.projectId).toBe("proj-alpha");
        expect(summary.projects[0]?.threadCount).toBe(2);
        expect(summary.projects[0]?.totals.totalTokens).toBe(2750);
        expect(summary.projects[0]?.totals.reportedCostUsd).toBe(1.25);

        expect(summary.projects[1]?.projectId).toBe("proj-beta");
        expect(summary.projects[1]?.totals.unmeasuredTurns).toBe(1);
        expect(summary.projects[1]?.totals.reportedCostUsd).toBeNull();

        expect(summary.threads[0]?.threadId).toBe("thread-a1");
        expect(summary.threads[0]?.provider).toBe("claude-work");
        expect(summary.threads[0]?.totals.totalTokens).toBe(2250);
        expect(summary.threads[0]?.totals.reportedCostUsd).toBe(1.25);

        expect(summary.threads[1]?.threadId).toBe("thread-a2");
        expect(summary.threads[1]?.totals.totalTokens).toBe(500);
        expect(summary.threads[1]?.totals.reportedCostUsd).toBeNull();

        // Exact sinceTime/untilTime narrows strictly to turns in [sinceTime, untilTime).
        const narrow = yield* service.readAttribution({
          sinceDay: UsageDay.make("2026-04-14"),
          untilDay: UsageDay.make("2026-04-15"),
          timeZone: "UTC",
          sinceTime: "2026-04-14T11:00:00.000Z",
          untilTime: "2026-04-14T12:00:00.000Z",
        });
        expect(narrow.totalThreads).toBe(1);
        expect(narrow.totals.totalTokens).toBe(600);
        expect(narrow.totals.reportedCostUsd).toBeNull();

        // Custom limit caps returned threads without truncating aggregate totals or counts.
        const limited = yield* service.readAttribution({
          sinceDay: UsageDay.make("2026-04-14"),
          untilDay: UsageDay.make("2026-04-15"),
          timeZone: "UTC",
          limit: 1,
        });
        expect(limited.totalThreads).toBe(3);
        expect(limited.threads).toHaveLength(1);
        expect(limited.threads[0]?.threadId).toBe("thread-a1");
        expect(limited.totals.totalTokens).toBe(2750);
      }),
  );

  it.effect("rejects invalid window bounds", () =>
    Effect.gen(function* () {
      const service = yield* UsageAttributionService.UsageAttributionService;

      const invalidDay = yield* Effect.flip(
        service.readAttribution({
          sinceDay: UsageDay.make("2026-04-16"),
          untilDay: UsageDay.make("2026-04-15"),
          timeZone: "UTC",
        }),
      );
      expect(invalidDay.reason).toBe("invalidWindow");

      const invalidTz = yield* Effect.flip(
        service.readAttribution({
          sinceDay: UsageDay.make("2026-04-14"),
          untilDay: UsageDay.make("2026-04-15"),
          timeZone: "Not/A_Zone",
        }),
      );
      expect(invalidTz.reason).toBe("invalidWindow");

      const invalidRange = yield* Effect.flip(
        service.readAttribution({
          sinceDay: UsageDay.make("2026-04-14"),
          untilDay: UsageDay.make("2026-04-15"),
          timeZone: "UTC",
          sinceTime: "2026-04-15T00:00:00.000Z",
          untilTime: "2026-04-14T00:00:00.000Z",
        }),
      );
      expect(invalidRange.reason).toBe("invalidWindow");
    }),
  );

  it.effect("uses partial timestamp indexes for turn attribution queries", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT thread_id
        FROM orchestration_v2_projection_provider_turns
        WHERE completed_at IS NOT NULL
          AND completed_at >= '2026-04-13T00:00:00.000Z'
          AND completed_at <= '2026-04-16T00:00:00.000Z'
        UNION ALL
        SELECT thread_id
        FROM orchestration_v2_projection_provider_turns
        WHERE completed_at IS NULL
          AND started_at >= '2026-04-13T00:00:00.000Z'
          AND started_at <= '2026-04-16T00:00:00.000Z'
      `;
      const details = plan.map((row) => row.detail).join("\n");
      expect(details).toContain("orchestration_v2_projection_provider_turns_completed_at_idx");
      expect(details).toContain(
        "orchestration_v2_projection_provider_turns_started_uncompleted_idx",
      );
    }),
  );

  it.effect("omits cumulative session cost when provider thread was updated after window", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* UsageAttributionService.UsageAttributionService;

      yield* sql`DELETE FROM orchestration_v2_projection_provider_turns`;
      yield* sql`DELETE FROM orchestration_v2_projection_provider_threads`;
      yield* sql`DELETE FROM orchestration_v2_projection_threads`;
      yield* sql`DELETE FROM projection_projects`;

      yield* sql`
        INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES ('proj-hist', 'Hist', '/tmp/hist', '[]', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        )
        VALUES (
          'thread-hist', 'proj-hist', 'Long-lived thread', 'claude', 'full-access', 'default',
          '2026-04-14T10:00:00.000Z', '2026-04-18T10:00:00.000Z', NULL, '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        )
        VALUES (
          'pt-hist', 'thread-hist', 'claude', 'ready', '2026-04-18T10:00:00.000Z',
          '{"contextUsage":{"cost":{"amount":12.5,"currency":"USD"}}}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status,
          started_at, completed_at, payload_json
        )
        VALUES (
          'turn-hist-1', 'thread-hist', 'pt-hist', 'node-1', 1, 'completed',
          '2026-04-14T10:05:00.000Z', '2026-04-14T10:06:00.000Z',
          '{"turnTokenUsage":{"usageStatus":"complete","inputTokens":500,"outputTokens":200}}'
        )
      `;

      const summary = yield* service.readAttribution({
        sinceDay: UsageDay.make("2026-04-14"),
        untilDay: UsageDay.make("2026-04-15"),
        timeZone: "UTC",
      });
      const histThread = summary.threads.find((thread) => thread.threadId === "thread-hist");
      const histProject = summary.projects.find((project) => project.projectId === "proj-hist");
      expect(histThread?.totals.totalTokens).toBe(700);
      expect(histThread?.totals.reportedCostUsd).toBeNull();
      expect(histProject?.totals.reportedCostUsd).toBeNull();
    }),
  );
});
