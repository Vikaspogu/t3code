import {
  ProjectId,
  ThreadId,
  UsageAttributionInput,
  UsageAttributionProjectRow,
  UsageAttributionSummary,
  UsageAttributionThreadRow,
  UsageAttributionTotals,
  UsageReadError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { usageTimestampFilter } from "./usageAggregation.ts";

const DEFAULT_THREAD_LIMIT = 50;
const MAX_PROJECT_ROWS = 200;
const DAY_WINDOW_SQL_MARGIN_MS = 16 * 60 * 60 * 1000;
const COST_QUERY_CHUNK_SIZE = 500;
const MIN_ISO_MS = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_ISO_MS = Date.parse("9999-12-31T23:59:59.999Z");

function formatClampedIso(epochMs: number): string {
  const clamped = Math.min(MAX_ISO_MS, Math.max(MIN_ISO_MS, epochMs));
  return DateTime.formatIso(DateTime.makeUnsafe(clamped));
}

interface TurnSqlRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly thread_title: string;
  readonly project_title: string;
  readonly provider: string | null;
  readonly thread_created_at: string;
  readonly turn_timestamp: string | null;
  readonly usage_status: string | null;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly cached_input_tokens: number | null;
  readonly cache_creation_tokens: number | null;
  readonly reasoning_tokens: number | null;
  readonly other_input_tokens: number | null;
  readonly other_output_tokens: number | null;
}

interface ThreadCostSqlRow {
  readonly thread_id: string;
  readonly updated_at: string;
  readonly reported_cost_usd: number | null;
}

interface MutableTotals {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  otherInputTokens: number;
  otherOutputTokens: number;
  totalTokens: number;
  measuredTurns: number;
  partialTurns: number;
  unmeasuredTurns: number;
  reportedCostUsd: number | null;
}

interface MutableThreadEntry {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly threadTitle: string;
  readonly projectTitle: string;
  readonly provider: string | null;
  readonly threadCreatedAtMs: number;
  lastActivityAt: string | null;
  lastActivityMs: number;
  readonly totals: MutableTotals;
}

interface MutableProjectEntry {
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  threadCount: number;
  lastActivityAt: string | null;
  lastActivityMs: number;
  readonly totals: MutableTotals;
}

function emptyTotals(): MutableTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    otherInputTokens: 0,
    otherOutputTokens: 0,
    totalTokens: 0,
    measuredTurns: 0,
    partialTurns: 0,
    unmeasuredTurns: 0,
    reportedCostUsd: null,
  };
}

function nonNegativeInt(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function addReportedCost(target: MutableTotals, amount: number | null): void {
  if (amount === null || !Number.isFinite(amount) || amount < 0) return;
  target.reportedCostUsd = (target.reportedCostUsd ?? 0) + amount;
}

function mergeTotals(target: MutableTotals, source: MutableTotals): void {
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.cacheCreationTokens += source.cacheCreationTokens;
  target.reasoningTokens += source.reasoningTokens;
  target.otherInputTokens += source.otherInputTokens;
  target.otherOutputTokens += source.otherOutputTokens;
  target.totalTokens += source.totalTokens;
  target.measuredTurns += source.measuredTurns;
  target.partialTurns += source.partialTurns;
  target.unmeasuredTurns += source.unmeasuredTurns;
  addReportedCost(target, source.reportedCostUsd);
}

function freezeTotals(totals: MutableTotals): UsageAttributionTotals {
  return {
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cachedInputTokens: totals.cachedInputTokens,
    cacheCreationTokens: totals.cacheCreationTokens,
    reasoningTokens: totals.reasoningTokens,
    otherInputTokens: totals.otherInputTokens,
    otherOutputTokens: totals.otherOutputTokens,
    totalTokens: totals.totalTokens,
    measuredTurns: totals.measuredTurns,
    partialTurns: totals.partialTurns,
    unmeasuredTurns: totals.unmeasuredTurns,
    reportedCostUsd: totals.reportedCostUsd,
  };
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(value);
}

const resolveWindow = Effect.fn("UsageAttributionService.resolveWindow")(function* (
  input: UsageAttributionInput,
) {
  const zone = DateTime.zoneFromString(input.timeZone);
  if (Option.isNone(zone)) {
    return yield* new UsageReadError({
      reason: "invalidWindow",
      detail: `Invalid timeZone '${input.timeZone}'`,
    });
  }
  if (input.sinceDay > input.untilDay) {
    return yield* new UsageReadError({
      reason: "invalidWindow",
      detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
    });
  }

  const hasSince = input.sinceTime !== undefined;
  const hasUntil = input.untilTime !== undefined;
  if (hasSince !== hasUntil) {
    return yield* new UsageReadError({
      reason: "invalidWindow",
      detail: "sinceTime and untilTime must both be provided together",
    });
  }

  if (input.sinceTime !== undefined && input.untilTime !== undefined) {
    const since = DateTime.make(input.sinceTime);
    const until = DateTime.make(input.untilTime);
    if (Option.isNone(since) || Option.isNone(until)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: "sinceTime and untilTime must be valid ISO-8601 instants",
      });
    }
    const sinceTimeMs = DateTime.toEpochMillis(since.value);
    const untilTimeMs = DateTime.toEpochMillis(until.value);
    if (untilTimeMs <= sinceTimeMs) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: "untilTime must be after sinceTime",
      });
    }
    return {
      sqlMinIso: formatClampedIso(sinceTimeMs - DAY_WINDOW_SQL_MARGIN_MS),
      sqlMaxIso: formatClampedIso(untilTimeMs + DAY_WINDOW_SQL_MARGIN_MS),
      inWindow: usageTimestampFilter({
        timeZone: input.timeZone,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        sinceTimeMs,
        untilTimeMs,
      }),
    };
  }

  const sinceDayMs = Date.parse(`${input.sinceDay}T00:00:00.000Z`);
  const untilDayEndMs = Date.parse(`${input.untilDay}T23:59:59.999Z`);
  if (!Number.isFinite(sinceDayMs) || !Number.isFinite(untilDayEndMs)) {
    return yield* new UsageReadError({
      reason: "invalidWindow",
      detail: `Invalid day bounds '${input.sinceDay}'..'${input.untilDay}'`,
    });
  }

  return {
    sqlMinIso: formatClampedIso(sinceDayMs - DAY_WINDOW_SQL_MARGIN_MS),
    sqlMaxIso: formatClampedIso(untilDayEndMs + DAY_WINDOW_SQL_MARGIN_MS),
    inWindow: usageTimestampFilter({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
    }),
  };
});

export class UsageAttributionService extends Context.Service<
  UsageAttributionService,
  {
    readonly readAttribution: (
      input: UsageAttributionInput,
    ) => Effect.Effect<UsageAttributionSummary, UsageReadError>;
  }
>()("t3/usage/UsageAttributionService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const readAttribution: UsageAttributionService["Service"]["readAttribution"] = Effect.fn(
    "UsageAttributionService.readAttribution",
  )(function* (input: UsageAttributionInput) {
    const window = yield* resolveWindow(input);
    const limit = input.limit ?? DEFAULT_THREAD_LIMIT;

    const turnRows = yield* sql<TurnSqlRow>`
      WITH window_turns AS (
        SELECT thread_id, started_at, completed_at, payload_json
        FROM orchestration_v2_projection_provider_turns
        WHERE completed_at IS NOT NULL
          AND completed_at >= ${window.sqlMinIso}
          AND completed_at <= ${window.sqlMaxIso}
          AND status IN ('completed', 'interrupted', 'failed', 'cancelled')
        UNION ALL
        SELECT thread_id, started_at, completed_at, payload_json
        FROM orchestration_v2_projection_provider_turns
        WHERE completed_at IS NULL
          AND started_at >= ${window.sqlMinIso}
          AND started_at <= ${window.sqlMaxIso}
          AND status IN ('completed', 'interrupted', 'failed', 'cancelled')
      )
      SELECT
        t.thread_id AS thread_id,
        t.project_id AS project_id,
        t.title AS thread_title,
        COALESCE(p.title, t.project_id) AS project_title,
        COALESCE(
          NULLIF(json_extract(t.payload_json, '$.providerInstanceId'), ''),
          NULLIF(t.default_provider, '')
        ) AS provider,
        t.created_at AS thread_created_at,
        COALESCE(pt.completed_at, pt.started_at) AS turn_timestamp,
        json_extract(pt.payload_json, '$.turnTokenUsage.usageStatus') AS usage_status,
        CAST(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens') AS INTEGER) AS input_tokens,
        CAST(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens') AS INTEGER) AS output_tokens,
        CAST(json_extract(pt.payload_json, '$.turnTokenUsage.cachedInputTokens') AS INTEGER) AS cached_input_tokens,
        CAST(json_extract(pt.payload_json, '$.turnTokenUsage.cacheCreationTokens') AS INTEGER) AS cache_creation_tokens,
        CAST(json_extract(pt.payload_json, '$.turnTokenUsage.reasoningTokens') AS INTEGER) AS reasoning_tokens,
        CAST(json_extract(pt.payload_json, '$.turnTokenUsage.otherUsage.inputTokens') AS INTEGER) AS other_input_tokens,
        CAST(json_extract(pt.payload_json, '$.turnTokenUsage.otherUsage.outputTokens') AS INTEGER) AS other_output_tokens
      FROM window_turns AS pt
      INNER JOIN orchestration_v2_projection_threads AS t
        ON t.thread_id = pt.thread_id
      LEFT JOIN projection_projects AS p
        ON p.project_id = t.project_id
      WHERE t.deleted_at IS NULL
        AND COALESCE(json_extract(pt.payload_json, '$.promptDropped'), 0) != 1
        AND COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.localCommand'), 0) != 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Failed to query thread usage attribution",
            cause,
          }),
      ),
    );

    const threadsById = new Map<string, MutableThreadEntry>();

    for (const row of turnRows) {
      const turnMs = parseTimestampMs(row.turn_timestamp);
      if (!Number.isFinite(turnMs) || !window.inWindow(turnMs)) continue;

      let entry = threadsById.get(row.thread_id);
      if (entry === undefined) {
        entry = {
          threadId: ThreadId.make(row.thread_id),
          projectId: ProjectId.make(row.project_id),
          threadTitle: row.thread_title,
          projectTitle: row.project_title,
          provider: row.provider,
          threadCreatedAtMs: parseTimestampMs(row.thread_created_at),
          lastActivityAt: row.turn_timestamp,
          lastActivityMs: turnMs,
          totals: emptyTotals(),
        };
        threadsById.set(row.thread_id, entry);
      } else if (turnMs > entry.lastActivityMs) {
        entry.lastActivityMs = turnMs;
        entry.lastActivityAt = row.turn_timestamp;
      }

      const measured = row.usage_status === "complete" || row.usage_status === "partial";
      if (!measured) {
        entry.totals.unmeasuredTurns += 1;
        continue;
      }

      const inputTokens = nonNegativeInt(row.input_tokens);
      const outputTokens = nonNegativeInt(row.output_tokens);
      const cachedInputTokens = nonNegativeInt(row.cached_input_tokens);
      const cacheCreationTokens = nonNegativeInt(row.cache_creation_tokens);
      const reasoningTokens = nonNegativeInt(row.reasoning_tokens);
      const otherInputTokens = nonNegativeInt(row.other_input_tokens);
      const otherOutputTokens = nonNegativeInt(row.other_output_tokens);

      entry.totals.inputTokens += inputTokens;
      entry.totals.outputTokens += outputTokens;
      entry.totals.cachedInputTokens += cachedInputTokens;
      entry.totals.cacheCreationTokens += cacheCreationTokens;
      entry.totals.reasoningTokens += reasoningTokens;
      entry.totals.otherInputTokens += otherInputTokens;
      entry.totals.otherOutputTokens += otherOutputTokens;
      entry.totals.totalTokens += inputTokens + outputTokens + otherInputTokens + otherOutputTokens;
      entry.totals.measuredTurns += 1;
      if (row.usage_status === "partial") {
        entry.totals.partialTurns += 1;
      }
    }

    const eligibleCostThreadIds: string[] = [];
    for (const entry of threadsById.values()) {
      if (Number.isFinite(entry.threadCreatedAtMs) && window.inWindow(entry.threadCreatedAtMs)) {
        eligibleCostThreadIds.push(entry.threadId);
      }
    }

    if (eligibleCostThreadIds.length > 0) {
      // Provider-reported session cost on provider_threads is cumulative for the session, so
      // attribute cost only for threads created and last updated within this window.
      for (let offset = 0; offset < eligibleCostThreadIds.length; offset += COST_QUERY_CHUNK_SIZE) {
        const chunk = eligibleCostThreadIds.slice(offset, offset + COST_QUERY_CHUNK_SIZE);
        const costRows = yield* sql<ThreadCostSqlRow>`
          SELECT
            thread_id AS thread_id,
            updated_at AS updated_at,
            CASE
              WHEN upper(COALESCE(json_extract(payload_json, '$.contextUsage.cost.currency'), '')) = 'USD'
                AND typeof(json_extract(payload_json, '$.contextUsage.cost.amount')) IN ('integer', 'real')
                AND CAST(json_extract(payload_json, '$.contextUsage.cost.amount') AS REAL) >= 0
              THEN CAST(json_extract(payload_json, '$.contextUsage.cost.amount') AS REAL)
              ELSE NULL
            END AS reported_cost_usd
          FROM orchestration_v2_projection_provider_threads
          WHERE ${sql.in("thread_id", chunk)}
        `.pipe(
          Effect.mapError(
            (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "Failed to query provider-reported thread costs",
                cause,
              }),
          ),
        );

        const costByThread = new Map<string, { valid: boolean; totalUsd: number | null }>();
        for (const row of costRows) {
          if (row.reported_cost_usd === null || !Number.isFinite(row.reported_cost_usd)) {
            continue;
          }
          let state = costByThread.get(row.thread_id);
          if (state === undefined) {
            state = { valid: true, totalUsd: null };
            costByThread.set(row.thread_id, state);
          }
          const updatedAtMs = Date.parse(row.updated_at);
          if (!Number.isFinite(updatedAtMs) || !window.inWindow(updatedAtMs)) {
            state.valid = false;
            continue;
          }
          state.totalUsd = (state.totalUsd ?? 0) + row.reported_cost_usd;
        }

        for (const [threadId, state] of costByThread) {
          if (!state.valid || state.totalUsd === null) continue;
          const entry = threadsById.get(threadId);
          if (entry === undefined) continue;
          addReportedCost(entry.totals, state.totalUsd);
        }
      }
    }

    const totals = emptyTotals();
    const projectsById = new Map<string, MutableProjectEntry>();

    for (const thread of threadsById.values()) {
      mergeTotals(totals, thread.totals);

      let project = projectsById.get(thread.projectId);
      if (project === undefined) {
        project = {
          projectId: thread.projectId,
          projectTitle: thread.projectTitle,
          threadCount: 0,
          lastActivityAt: thread.lastActivityAt,
          lastActivityMs: thread.lastActivityMs,
          totals: emptyTotals(),
        };
        projectsById.set(thread.projectId, project);
      } else if (thread.lastActivityMs > project.lastActivityMs) {
        project.lastActivityMs = thread.lastActivityMs;
        project.lastActivityAt = thread.lastActivityAt;
      }

      project.threadCount += 1;
      mergeTotals(project.totals, thread.totals);
    }

    const sortedProjects: UsageAttributionProjectRow[] = [...projectsById.values()]
      .toSorted((left, right) => {
        if (right.totals.totalTokens !== left.totals.totalTokens) {
          return right.totals.totalTokens - left.totals.totalTokens;
        }
        if (right.lastActivityMs !== left.lastActivityMs) {
          return right.lastActivityMs - left.lastActivityMs;
        }
        return left.projectId.localeCompare(right.projectId);
      })
      .slice(0, MAX_PROJECT_ROWS)
      .map((project) => ({
        projectId: project.projectId,
        projectTitle: project.projectTitle,
        threadCount: project.threadCount,
        lastActivityAt: project.lastActivityAt,
        totals: freezeTotals(project.totals),
      }));

    const sortedThreads: UsageAttributionThreadRow[] = [...threadsById.values()]
      .toSorted((left, right) => {
        if (right.totals.totalTokens !== left.totals.totalTokens) {
          return right.totals.totalTokens - left.totals.totalTokens;
        }
        if (right.lastActivityMs !== left.lastActivityMs) {
          return right.lastActivityMs - left.lastActivityMs;
        }
        return left.threadId.localeCompare(right.threadId);
      })
      .slice(0, limit)
      .map((thread) => ({
        threadId: thread.threadId,
        projectId: thread.projectId,
        threadTitle: thread.threadTitle,
        projectTitle: thread.projectTitle,
        provider: thread.provider,
        lastActivityAt: thread.lastActivityAt,
        totals: freezeTotals(thread.totals),
      }));

    return {
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      timeZone: input.timeZone,
      totalThreads: threadsById.size,
      totalProjects: projectsById.size,
      totals: freezeTotals(totals),
      projects: sortedProjects,
      threads: sortedThreads,
    };
  });

  return UsageAttributionService.of({ readAttribution });
});

export const layer = Layer.effect(UsageAttributionService, make);
