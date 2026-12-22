import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  OpenItemError,
  OpenItemsSourceKind,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskError,
  ScheduledTaskId,
  scheduledTaskForClient,
  type ScheduledTaskUpsertInput,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import { makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Queue from "effect/Queue";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as OpenItems from "../openItems/OpenItemsService.ts";
import * as OpenItemsSlackSocket from "../openItems/OpenItemsSlackSocketService.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const threadShell = (
  projectId: ProjectId,
  state: { archivedAt?: string | null; deletedAt?: string | null } = {},
) => ({ projectId, archivedAt: null, deletedAt: null, ...state }) as never;

const awaitRunningTurn = (
  threadManagement: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) =>
  threadManagement
    .streamStoredEventsFrom({
      threadId,
      afterSequence: 0,
      eventType: "provider-turn.updated",
    })
    .pipe(
      Stream.filter(
        ({ event }) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.runHead,
      Effect.asVoid,
    );

const seedThread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: Parameters<typeof makeThread>[2] = {},
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`seed:thread:${threadId}:${DateTime.toEpochMillis(now)}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId, now, { projectId, ...overrides }),
        },
      ],
    });
  });

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

it.effect("loads only due tasks and skips corrupt due rows without decoding settled tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const secret = "PROMPT-SECRET-DO-NOT-LOG";
    const credential = "CREDENTIAL-SECRET-DO-NOT-LOG";
    for (const row of [
      { id: "due-now", next: now, enabled: 1, status: "never" },
      { id: "", next: now, enabled: 1, status: "never" },
      { id: "   ", next: now, enabled: 1, status: "never" },
      { id: null, next: now, enabled: 1, status: "never" },
      {
        id: "due-earlier",
        next: "2026-09-09T11:00:00.000Z",
        enabled: 1,
        status: "failed",
      },
      {
        id: "future-expanded-year",
        next: "+010000-01-01T00:00:00.000Z",
        enabled: 1,
        status: "never",
        scheduleJson: '{"type":"interval","everyMs":251613345600000}',
      },
      { id: "due-bad-date", next: "", enabled: 1, status: "never" },
      {
        id: "due-corrupt",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "due-cred",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"interval","everyMs":"${credential}"}`,
      },
      { id: "disabled", next: now, enabled: 0, status: "never", scheduleJson: "broken" },
      {
        id: "future",
        next: "2026-09-09T12:00:00.001Z",
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "unscheduled",
        next: null,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      { id: "running", next: now, enabled: 1, status: "running", scheduleJson: "broken" },
    ]) {
      yield* insertRow(sql, { ...row, prompt: secret }, now);
    }
    const warnings: unknown[] = [];
    const tasks = yield* ScheduledTaskService.listDueTasks(DateTime.makeUnsafe(now)).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(message);
          }),
        ]),
      ),
    );
    assert.deepEqual(
      tasks.map((task) => task.id),
      ["due-earlier", "due-now"],
    );
    assert.equal(warnings.length, 6);
    const annotations = warnings.map(
      (warning) => (warning as ReadonlyArray<unknown>)[1] as Record<string, unknown>,
    );
    assert.deepEqual(
      annotations.map((annotation) => annotation.taskId),
      ["due-bad-date", null, "", "   ", "due-corrupt", "due-cred"],
    );
    const causes = annotations.map((annotation) => annotation.cause);
    assert.deepEqual(
      causes.map((cause) => (isScheduledTaskError(cause) ? cause.taskId : undefined)),
      [undefined, undefined, undefined, undefined, "due-corrupt", "due-cred"],
    );
    for (const cause of causes) {
      if (cause !== undefined) assert.isTrue(isScheduledTaskError(cause));
    }
    const rendered = NodeUtil.inspect(annotations, { depth: null });
    assert.isFalse(rendered.includes(secret));
    assert.isFalse(rendered.includes(credential));
    const running = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'running'`;
    assert.equal(running[0]?.last_run_status, "running");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "releases interrupted runs on startup and still executes due tasks, skipping corrupt rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      const hugeInterval = '{"type":"interval","everyMs":9000000000000000}';
      for (const row of [
        { id: "stuck-valid", next: now, status: "running" },
        { id: "stuck-corrupt", next: now, status: "running", scheduleJson: "broken" },
        { id: "stuck-huge", next: now, status: "running", scheduleJson: hugeInterval },
        { id: null, next: now, status: "running" },
        { id: "due-bad-date", next: "", status: "never" },
        { id: "due-healthy", next: now, status: "never" },
        { id: "due-huge", next: now, status: "never", scheduleJson: hugeInterval },
        { id: "due-second", next: now, status: "never" },
        { id: "due-third", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }

      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            makeScheduledTaskServiceLayer({
              sql,
              decorateLaunch: (real) => ({
                ...real,
                launch: () =>
                  Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                    Effect.andThen((n) =>
                      n === 4
                        ? Deferred.succeed(lastDispatched, undefined).pipe(
                            Effect.andThen(Deferred.await(releaseLast)),
                          )
                        : Effect.void,
                    ),
                    Effect.andThen(Effect.die(new Error("test launch failure"))),
                  ),
              }),
            }),
          );
          // The poll delays before its first pass; advance the frozen clock once.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          const inflight = yield* sql<{
            last_run_status: string;
          }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'due-third'`;
          assert.equal(inflight[0]?.last_run_status, "running");
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );

      const rows = yield* sql<{
        task_id: string | null;
        last_run_status: string;
        last_run_error: string | null;
        next_run_at: string | null;
        run_count: number;
      }>`SELECT task_id, last_run_status, last_run_error, next_run_at, run_count
       FROM scheduled_tasks ORDER BY task_id`;
      const byId = new Map(rows.map((row) => [row.task_id, row]));
      assert.equal(rows.length, 9);
      assert.equal(byId.get("stuck-valid")?.last_run_status, "failed");
      assert.isNotNull(byId.get("stuck-valid")?.next_run_at);
      assert.equal(byId.get("stuck-corrupt")?.last_run_status, "failed");
      assert.equal(byId.get(null)?.last_run_status, "failed");
      const stuckHuge = byId.get("stuck-huge");
      assert.equal(stuckHuge?.last_run_status, "failed");
      assert.isNull(stuckHuge?.next_run_at);
      for (const id of ["stuck-valid", "stuck-corrupt", "stuck-huge", null]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_error, "Run was interrupted by a server restart.");
        assert.equal(row?.run_count, 1);
      }
      for (const id of ["due-healthy", "due-huge", "due-second"]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_status, "failed");
        assert.isTrue(row?.last_run_error?.includes("test launch failure") === true);
        assert.equal(row?.run_count, 1);
      }
      assert.isNull(byId.get("due-huge")?.next_run_at);
      assert.equal(byId.get("due-bad-date")?.last_run_status, "never");
      assert.equal(byId.get("due-bad-date")?.run_count, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const restartAfterInterruptedRun = (
  accepted: boolean,
  schedule: "once" | "interval" = "once",
  savedNext?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAt = "2026-09-09T12:00:00.000Z";
    const startedAt = "2026-09-09T12:00:01.000Z";
    yield* insertRow(
      sql,
      {
        id: "once-interrupted",
        next: savedNext ?? runAt,
        enabled: 1,
        status: "running",
        scheduleJson:
          schedule === "once"
            ? `{"type":"once","runAt":"${runAt}"}`
            : '{"type":"interval","everyMs":3600000}',
      },
      runAt,
    );
    yield* sql`UPDATE scheduled_tasks SET last_run_at = ${startedAt} WHERE task_id = 'once-interrupted'`;
    if (accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:once-interrupted:${Date.parse(startedAt)}:scheduled`}, 'thread',
          'thread:once', 'thread.launch', ${startedAt}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(Date.parse(startedAt) + 60_000);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: (input) =>
                Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread:once"), input)),
                ),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
    }>`SELECT last_run_status, next_run_at FROM scheduled_tasks WHERE task_id = 'once-interrupted'`;
    return { launches: yield* Ref.get(launches), row };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("a one-time run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false);
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a one-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true);
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, null);
  }),
);

it.effect("an interval run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false, "interval");
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a restart does not resend an interval run with an accepted receipt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true, "interval");
    assert.deepEqual(launches, []);
    // The next run stays on the hourly cadence of the slot that was due.
    assert.equal(row?.next_run_at, "2026-09-09T13:00:00.000Z");

    // Editing the interval while dispatch is in flight saves a new, future slot.
    const saved = "2026-09-09T13:00:30.000Z";
    const edited = yield* restartAfterInterruptedRun(true, "interval", saved);
    assert.deepEqual(edited.launches, []);
    assert.equal(edited.row?.next_run_at, saved);
  }),
);

it.effect("a server stop before a one-time run is dispatched still sends it after restart", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAt = "2026-09-09T12:00:00.000Z";
    yield* insertRow(
      sql,
      {
        id: "once-stopped",
        next: runAt,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"once","runAt":"${runAt}"}`,
      },
      runAt,
    );
    yield* TestClock.setTime(Date.parse(runAt));
    const dispatching = yield* Deferred.make<void>();
    // Closing the layer is what SIGTERM does to the server.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: () =>
                Deferred.succeed(dispatching, undefined).pipe(Effect.andThen(Effect.never)),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
        yield* Deferred.await(dispatching);
      }),
    );

    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: (input) =>
                Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread:once-stopped"), input)),
                ),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );
    assert.deepEqual(yield* Ref.get(launches), ["Run task"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a server stop after a continue task's first launch was accepted keeps its thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAt = "2026-09-09T12:00:00.000Z";
    yield* insertRow(
      sql,
      { id: "continue-stopped", next: runAt, enabled: 1, status: "never" },
      runAt,
    );
    yield* sql`UPDATE scheduled_tasks SET thread_mode = 'continue' WHERE task_id = 'continue-stopped'`;
    yield* TestClock.setTime(Date.parse(runAt));
    const first = ThreadId.make("thread:continue-first");
    const second = ThreadId.make("thread:continue-second");
    const accepted = yield* Deferred.make<void>();
    const launches = yield* Ref.make(0);
    const sends = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateLaunch: (real) => ({
        ...real,
        // The stop lands after thread.create committed and before the launch returned.
        launch: (input) =>
          Ref.updateAndGet(launches, (n) => n + 1).pipe(
            Effect.andThen((n) =>
              n > 1
                ? Effect.succeed(makeStubLaunchResult(second, input))
                : sql`
                    INSERT INTO orchestration_command_receipts
                      (command_id, aggregate_kind, aggregate_id, command_type, accepted_at,
                        result_sequence, status, error)
                    VALUES (${input.commandId}, 'thread', ${first}, 'thread.create', ${runAt},
                      1, 'accepted', NULL)
                  `.pipe(
                    Effect.orDie,
                    Effect.andThen(Deferred.succeed(accepted, undefined)),
                    Effect.andThen(Effect.never),
                  ),
            ),
          ),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.update(sends, (all) => [...all, input.threadId]).pipe(
            Effect.andThen(real.sendToThread(input)),
          ),
      }),
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(layer);
        for (const threadId of [first, second]) {
          yield* seedThread(threadId, ProjectId.make("project:test")).pipe(Effect.provide(context));
        }
        yield* TestClock.adjust("6 seconds");
        yield* Deferred.await(accepted);
      }),
    );

    // After the restart, the next slot continues in the accepted thread.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(layer);
        yield* TestClock.adjust("1 minute");
      }),
    );
    const [row] = yield* sql<{
      thread_id: string | null;
    }>`SELECT thread_id FROM scheduled_tasks WHERE task_id = 'continue-stopped'`;
    assert.equal(row?.thread_id, first);
    assert.equal(yield* Ref.get(launches), 1);
    assert.deepEqual(yield* Ref.get(sends), [first]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const restartAfterInterruptedFixedTimeRun = (options: {
  readonly accepted: boolean;
  readonly slotAlreadyCompleted?: boolean;
  readonly rescheduledForTomorrow?: boolean;
  readonly storedNextAfterSlot?: boolean;
  readonly restartBeforeSlot?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (hour: number, minute: number, day: number, second = 0) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 9, day, hour, minute, second, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    const slot = at(9, 0, 9);
    const nextSlot = at(9, 0, 10);
    const startedAt =
      options.rescheduledForTomorrow || options.storedNextAfterSlot
        ? at(8, 59, 9, 59)
        : options.slotAlreadyCompleted
          ? at(9, 2, 9)
          : at(9, 0, 9, 1);
    const slotIso = DateTime.formatIso(DateTime.toUtc(slot));
    const nextSlotIso = DateTime.formatIso(DateTime.toUtc(nextSlot));
    const startedAtIso = DateTime.formatIso(DateTime.toUtc(startedAt));
    const initialRunCount = options.slotAlreadyCompleted ? 1 : 0;
    yield* insertRow(
      sql,
      {
        id: "fixed-interrupted",
        next: options.storedNextAfterSlot
          ? DateTime.formatIso(DateTime.toUtc(at(10, 0, 9)))
          : options.slotAlreadyCompleted || options.rescheduledForTomorrow
            ? nextSlotIso
            : slotIso,
        enabled: 1,
        status: "running",
        scheduleJson: '{"type":"fixed_time","timeOfDay":"09:00"}',
      },
      options.rescheduledForTomorrow
        ? DateTime.formatIso(DateTime.toUtc(at(9, 0, 9, 30)))
        : slotIso,
    );
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAtIso}, run_count = ${initialRunCount}
      WHERE task_id = 'fixed-interrupted'
    `;
    if (options.accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:fixed-interrupted:${DateTime.toEpochMillis(startedAt)}:scheduled`}, 'thread',
          'thread:fixed', 'thread.launch', ${startedAtIso}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(
      options.restartBeforeSlot
        ? DateTime.toEpochMillis(slot) - 2_000
        : DateTime.toEpochMillis(startedAt) + 60_000,
    );
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: (input) =>
                Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread:fixed"), input)),
                ),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
      run_count: number;
    }>`SELECT last_run_status, next_run_at, run_count FROM scheduled_tasks WHERE task_id = 'fixed-interrupted'`;
    return { launches: yield* Ref.get(launches), row, nextSlotIso };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect(
  "a fixed-time run a restart interrupted before dispatch still sends its prompt within the grace period",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
      });
      assert.deepEqual(launches, ["Run task"]);
      assert.equal(row?.last_run_status, "succeeded");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 1);
    }),
);

it.effect("a restart after the clock stepped back before the slot still sends an unsent run", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      restartBeforeSlot: true,
    });
    assert.deepEqual(launches, ["Run task"]);
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect("a fixed-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: true,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.last_run_status, "failed");
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect(
  "a fixed-time manual run interrupted before dispatch does not re-fire an already-completed slot",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
        slotAlreadyCompleted: true,
      });
      assert.deepEqual(launches, []);
      assert.equal(row?.last_run_status, "failed");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 2);
    }),
);

it.effect("a restart keeps tomorrow's slot when a task was rescheduled during a run", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      rescheduledForTomorrow: true,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect("a restart still sends today's slot when the stored time is from another zone", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      storedNextAfterSlot: true,
    });
    assert.deepEqual(launches, ["Run task"]);
    assert.equal(row?.next_run_at, nextSlotIso);
  }),
);

it.effect("thread cleanup notifies subscribers and a finishing run cannot recreate the task", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:deleted-during-run");
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const subscribed = yield* Deferred.make<void>();
    const running = yield* Deferred.make<void>();
    const removed = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.die("test dispatch failure")),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:deleted-during-run"),
        title: "Check orchestration",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.subscribeList().pipe(
        Stream.runForEach(({ tasks }) => {
          const current = tasks.find((candidate) => candidate.id === task.id);
          if (current === undefined) return Deferred.succeed(removed, undefined);
          return current.lastRunStatus === "running"
            ? Deferred.succeed(running, undefined)
            : Deferred.succeed(subscribed, undefined);
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Deferred.await(running);
      const refused = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(refused.message, "Schedule task is already running.");
      yield* service.deleteForThread(threadId);
      yield* Deferred.await(removed);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(run);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { status: "failed", error: "Weekly usage limit reached", mode: "queue", heldWarning: false },
  { status: "failed", error: "Weekly usage limit reached", mode: "auto", heldWarning: false },
  // A declined steer: the active run completes without it and the message moves on to run:3.
  {
    status: "completed",
    error: "The run was stopped.",
    mode: "auto",
    heldWarning: false,
    movedTo: { runId: "run:3", status: "interrupted" },
  },
  // The turn completes before the steer lands; its fallback moves the message to run:3 only
  // once the steer settles.
  {
    status: "completed",
    error: "The run was stopped.",
    mode: "auto",
    heldWarning: false,
    movedTo: { runId: "run:3", status: "interrupted" },
    lateFallback: true,
  },
  { status: "interrupted", error: "The run was stopped.", mode: "queue", heldWarning: false },
  { status: "completed", error: null, mode: "queue", heldWarning: false },
  { status: "completed", error: null, mode: "queue", heldWarning: true },
  // Promoted to steer the active run: its own run is cancelled, its message joins run:1.
  {
    status: "cancelled",
    error: null,
    mode: "queue",
    heldWarning: true,
    movedTo: { runId: "run:1", status: "completed" },
  },
] as const)("a $mode run that ends $status (held: $heldWarning) records it", (outcome) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:quota");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const lateFallbackAction = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const watchingRun = yield* Deferred.make<void>();

    const layer = makeScheduledTaskServiceLayer({
      sql,
      adapters: [
        makeCapturingCodexAdapter(capturedTurns, {
          response: "ok",
          modelSelection,
          holdTurn: Effect.never,
        }),
      ],
      decorateThreadManagement: (real) => ({
        ...real,
        waitForThread: (input) =>
          Deferred.succeed(watchingRun, undefined).pipe(Effect.andThen(real.waitForThread(input))),
        awaitActiveSteerDelivery: (id, delivery) =>
          real
            .awaitActiveSteerDelivery(id, delivery)
            .pipe(Effect.andThen(Effect.flatten(Ref.get(lateFallbackAction)))),
      }),
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const startAt = yield* DateTime.now;
      const earlierRunId = RunId.make("run:1");

      yield* seedThread(threadId, projectId);
      if (outcome.mode === "auto") {
        yield* threadManagement.sendToThread({
          commandId: CommandId.make("command:quota:active-turn"),
          projectId,
          threadId,
          messageId: MessageId.make("message:active"),
          text: "Active turn",
          attachments: [],
          modelSelection,
          createdBy: "user",
          creationSource: "web",
          mode: "auto",
        });
        yield* effectWorker.drain();
        yield* awaitRunningTurn(threadManagement, threadId);
      } else {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:run-1"),
              type: "run.created",
              threadId,
              occurredAt: startAt,
              payload: makeRun(threadId, earlierRunId, startAt, {
                ordinal: 1,
                status: "completed",
                userMessageId: MessageId.make("message:earlier"),
              }),
            },
          ],
        });
      }

      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:quota"),
        title: "Quota bookkeeping",
        sendMode: outcome.mode,
        prompt: "Update the notes",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      if (outcome.mode === "auto") {
        yield* effectWorker.drain();
      }
      yield* Deferred.await(watchingRun);

      const records = yield* threadManagement.getThreadRecords(threadId, ["runs", "messages"]);
      const taskMessage = records.messages.find((message) => message.scheduledTaskId === task.id)!;
      const trackedRun = records.runs.find((run) => run.id === taskMessage.runId)!;

      assert.isTrue((yield* service.list()).tasks[0]?.lastRunInProgress);

      if (outcome.heldWarning) {
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
          last_run_error = 'A previous occurrence is held in the thread queue. Resume or remove it to run this task again.'
          WHERE task_id = ${task.id}`;
      }

      const finishAt = yield* DateTime.now;
      const moveToRun3 = Effect.gen(function* () {
        const movedRunId = RunId.make("run:3");
        const movedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:moved-run"),
              type: "run.created",
              threadId,
              occurredAt: movedAt,
              payload: makeRun(threadId, movedRunId, movedAt, {
                ordinal: trackedRun.ordinal + 1,
                status: "interrupted",
                userMessageId: taskMessage.id,
              }),
            },
            {
              id: EventId.make("seed:quota:moved-message"),
              type: "message.updated",
              threadId,
              occurredAt: movedAt,
              payload: { ...taskMessage, runId: movedRunId, updatedAt: movedAt },
            },
          ],
        });
      }).pipe(Effect.orDie);

      if ("lateFallback" in outcome) {
        yield* Ref.set(lateFallbackAction, moveToRun3);
      }

      if (outcome.status === "failed") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:error-item"),
              type: "turn-item.updated",
              threadId,
              occurredAt: finishAt,
              payload: {
                id: TurnItemId.make("turn-item:quota:error"),
                threadId,
                runId: trackedRun.id,
                nodeId: trackedRun.rootNodeId!,
                providerThreadId: trackedRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 99,
                status: "failed",
                title: null,
                startedAt: finishAt,
                completedAt: finishAt,
                updatedAt: finishAt,
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "Weekly usage limit reached",
                  code: null,
                  retryable: true,
                },
              },
            },
            {
              id: EventId.make("seed:quota:failed-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "failed", completedAt: finishAt },
            },
          ],
        });
      } else if ("movedTo" in outcome && outcome.movedTo.runId === "run:3") {
        if (!("lateFallback" in outcome)) {
          yield* moveToRun3;
        }
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:completed-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "completed", completedAt: finishAt },
            },
          ],
        });
      } else if ("movedTo" in outcome && outcome.movedTo.runId === "run:1") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:promoted-message"),
              type: "message.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...taskMessage, runId: earlierRunId, updatedAt: finishAt },
            },
            {
              id: EventId.make("seed:quota:cancelled-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "cancelled", completedAt: finishAt },
            },
          ],
        });
      } else {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:terminal-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: outcome.status, completedAt: finishAt },
            },
          ],
        });
      }

      const finalTask = Option.getOrUndefined(
        yield* service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter(
            (current) =>
              current?.lastRunError === outcome.error && current.lastRunInProgress !== true,
          ),
          Stream.runHead,
        ),
      );
      assert.equal(finalTask?.lastRunError, outcome.error);
      assert.equal(finalTask?.runCount, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a one-time task is removed once its turn completes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:once");
    const layer = makeScheduledTaskServiceLayer({ sql });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* seedThread(threadId, projectId);
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const dispatched = service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.lastRunStatus === "succeeded"),
        Stream.runHead,
      );
      const removed = service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks.every((candidate) => candidate.id !== task.id)),
        Stream.runHead,
      );
      const recorded = yield* Effect.forkChild(dispatched);
      const gone = yield* Effect.forkChild(removed);
      yield* TestClock.adjust("2 minutes");
      // The dispatch alone keeps it: the turn can still fail.
      assert.isNull(Option.getOrThrow(yield* Fiber.join(recorded))?.nextRunAt);
      const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const run = runs[0]!;
      const completedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:once:completed"),
            type: "run.updated",
            threadId,
            occurredAt: completedAt,
            payload: { ...run, status: "completed", completedAt },
          },
        ],
      });
      yield* Fiber.join(gone);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a declined steer reads as queued until its own run starts, however long it waits", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:coordinator");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const queuedWaits = yield* Ref.make(0);
    const watchingActiveRun = yield* Deferred.make<void>();
    const waitingAgain = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      sql,
      adapters: [
        makeCapturingCodexAdapter(capturedTurns, {
          response: "ok",
          modelSelection,
          holdTurn: Effect.never,
        }),
      ],
      decorateThreadManagement: (real) => ({
        ...real,
        waitForThread: (input) =>
          input.untilStarted === true
            ? Ref.getAndUpdate(queuedWaits, (count) => count + 1).pipe(
                Effect.flatMap((count) => {
                  if (count === 0) {
                    // The first queued wait times out after a day; the watch waits again.
                    return real
                      .getProjectThreadRecords(
                        { projectId: input.projectId, threadId: input.threadId },
                        ["runs"],
                        { runIds: input.runId === undefined ? [] : [input.runId] },
                      )
                      .pipe(
                        Effect.map(({ runs }) => ({
                          threadId: input.threadId,
                          run: runs[0] ?? null,
                          timedOut: true,
                        })),
                      );
                  }
                  return Deferred.succeed(waitingAgain, undefined).pipe(
                    Effect.andThen(real.waitForThread(input)),
                  );
                }),
              )
            : Deferred.succeed(watchingActiveRun, undefined).pipe(
                Effect.andThen(real.waitForThread(input)),
              ),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;

      yield* seedThread(threadId, projectId);
      yield* threadManagement.sendToThread({
        commandId: CommandId.make("command:watchdog:active-turn"),
        projectId,
        threadId,
        messageId: MessageId.make("message:active"),
        text: "Coordinating subagents",
        attachments: [],
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        mode: "auto",
      });
      yield* effectWorker.drain();
      yield* awaitRunningTurn(threadManagement, threadId);

      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:watchdog"),
        title: "Watchdog",
        sendMode: "auto",
        prompt: "Check on the subagents",
        enabled: true,
        schedule: { type: "interval", everyMs: 1_200_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const awaitQueued = (expected: boolean) =>
        service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter((current) => (current?.lastRunQueued === true) === expected),
          Stream.runHead,
        );
      yield* service.runNow({ id: task.id });
      assert.notEqual((yield* service.list()).tasks[0]?.lastRunQueued, true);
      yield* Deferred.await(watchingActiveRun);

      const records = yield* threadManagement.getThreadRecords(threadId, ["messages"]);
      const taskMessage = records.messages.find((message) => message.scheduledTaskId === task.id)!;
      const requeuedRunId = RunId.make("run:3");
      const declinedAt = yield* DateTime.now;
      const requeuedRun = makeRun(threadId, requeuedRunId, declinedAt, {
        ordinal: 3,
        status: "queued",
        queuePosition: 1,
        userMessageId: taskMessage.id,
      });

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:watchdog:declined-message"),
            type: "message.updated",
            threadId,
            occurredAt: declinedAt,
            payload: { ...taskMessage, runId: requeuedRunId, updatedAt: declinedAt },
          },
          {
            id: EventId.make("seed:watchdog:declined-run"),
            type: "run.created",
            threadId,
            occurredAt: declinedAt,
            payload: requeuedRun,
          },
        ],
      });
      yield* awaitQueued(true);

      yield* Deferred.await(waitingAgain);
      const startedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:watchdog:requeued-started"),
            type: "run.updated",
            threadId,
            occurredAt: startedAt,
            payload: { ...requeuedRun, status: "running", startedAt },
          },
        ],
      });
      yield* awaitQueued(false);
      assert.equal((yield* service.list()).tasks[0]?.lastRunStatus, "succeeded");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a bound run follows its thread when promotion moves it mid-send", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const scratch = ProjectId.make("project:scratch");
    const promoted = ProjectId.make("project:promoted");
    const threadId = ThreadId.make("thread:promoted-during-run");
    const saving = yield* Deferred.make<void>();
    const resumeSave = yield* Deferred.make<void>();
    const sends = yield* Ref.make<Array<{ projectId: ProjectId; commandId: string; mode: string }>>(
      [],
    );
    // The initial save validates the binding. Model selection then reads the current project,
    // and the two retries observe the thread move away and back.
    const shellProjects = yield* Ref.make([promoted, promoted, scratch, promoted]);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.updateAndGet(sends, (all) => [
            ...all,
            { projectId: input.projectId, commandId: input.commandId, mode: input.mode },
          ]).pipe(
            Effect.flatMap((all) =>
              all.length < 3
                ? Effect.fail(
                    new ThreadManagementService.ThreadManagementThreadNotFoundError({
                      projectId: input.projectId,
                      threadId: input.threadId,
                    }),
                  )
                : real.sendToThread(input),
            ),
          ),
        getThreadShell: (id) =>
          real
            .getThreadShell(id)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null
                  ? Effect.succeed(null)
                  : Ref.modify(shellProjects, ([next, ...rest]) => [
                      { ...shell, projectId: next ?? promoted },
                      rest,
                    ]),
              ),
            ),
      }),
      decorateManagedFolders: (real) => ({
        ...real,
        isScratchProject: () =>
          Deferred.succeed(saving, undefined).pipe(
            Effect.andThen(Deferred.await(resumeSave)),
            Effect.as(true),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, promoted);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input: ScheduledTaskUpsertInput = {
        id: ScheduledTaskId.make("task:promoted-during-run"),
        title: "Check in",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: promoted,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      };
      yield* service.upsert({ ...input, sendMode: "auto" });
      // A save from a client or tool that predates the mode keeps it.
      const { task } = yield* service.upsert(input);

      const result = yield* service.runNow({ id: task.id });

      assert.equal(result.threadId, threadId);
      const attempts = yield* Ref.get(sends);
      assert.deepEqual(
        attempts.map((attempt) => attempt.projectId),
        [promoted, scratch, promoted],
      );
      assert.equal(new Set(attempts.map((attempt) => attempt.commandId)).size, 1);
      assert.deepEqual(new Set(attempts.map((attempt) => attempt.mode)), new Set(["auto"]));
      const staleSave = yield* service
        .upsert({
          ...input,
          workspaceStrategy: { type: "worktree", branch: "task", baseRef: "main" },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(saving);
      yield* service.upsert({ ...input, sendMode: "queue" });
      yield* Deferred.succeed(resumeSave, undefined);
      assert.equal((yield* Fiber.join(staleSave)).task.sendMode, "queue");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a fresh-session task launches one thread, then starts each later run fresh in it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const launches = yield* Ref.make(0);
    const sends = yield* Ref.make<Array<{ threadId: ThreadId; freshContext?: boolean }>>([]);
    const launched = ThreadId.make("thread:fresh-session-task");
    const seedLaunched = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Ref.update(launches, (n) => n + 1).pipe(
            Effect.andThen(Effect.flatten(Ref.get(seedLaunched))),
            Effect.as(makeStubLaunchResult(launched, input)),
          ),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.update(sends, (all) => [
            ...all,
            {
              threadId: input.threadId,
              ...(input.freshContext === undefined ? {} : { freshContext: input.freshContext }),
            },
          ]).pipe(Effect.andThen(real.sendToThread(input))),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      yield* Ref.set(
        seedLaunched,
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("seed:fresh-session:launched"),
                type: "thread.created",
                threadId: launched,
                occurredAt: now,
                payload: makeThread(launched, now, { projectId }),
              },
            ],
          });
        }).pipe(Effect.orDie),
      );
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = {
        id: ScheduledTaskId.make("task:fresh-session"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...input, threadMode: "fresh_session" });

      assert.equal((yield* service.runNow({ id: input.id })).threadId, launched);
      // A form opened before the first run saves no thread; the binding stays.
      const { task } = yield* service.upsert({
        ...input,
        threadId: null,
        threadMode: "fresh_session",
      });
      assert.equal(task.threadId, launched);
      assert.equal(task.threadMode, "fresh_session");
      // A client that predates thread modes sends neither; both stay.
      const legacy = yield* service.upsert({ ...input, threadId: null });
      assert.equal(legacy.task.threadId, launched);
      assert.equal(legacy.task.threadMode, "fresh_session");
      yield* service.runNow({ id: input.id });

      assert.equal(yield* Ref.get(launches), 1);
      assert.deepEqual(yield* Ref.get(sends), [{ threadId: launched, freshContext: true }]);
      // Its thread stays in the old project, so moving the task leaves it for a new one.
      const moved = yield* service.upsert({
        ...input,
        projectId: ProjectId.make("project:moved"),
        threadId: launched,
      });
      assert.equal(moved.task.threadId, null);
      assert.equal(moved.task.threadMode, "fresh_session");
      const unbound = yield* service.upsert({ ...input, threadMode: "new_thread" });
      assert.equal(unbound.task.threadId, null);
      // Clearing the thread keeps the mode, so the next run starts a thread for later runs.
      yield* service.upsert({ ...input, threadId: launched, threadMode: "continue" });
      const cleared = yield* service.upsert({
        ...input,
        threadId: null,
        unbindThread: true,
        threadMode: "continue",
      });
      assert.equal(cleared.task.threadId, null);
      assert.equal(cleared.task.threadMode, "continue");
      const sourced = yield* service.upsert({
        ...input,
        threadMode: "new_thread",
        openItemsEnabled: true,
        openItemsSources: ["slack", "slack"],
        threadId: ThreadId.make("thread:caller-in-project"),
      });
      assert.equal(sourced.task.openItemsEnabled, true);
      assert.deepEqual(sourced.task.openItemsSources, ["slack"]);
      assert.equal(sourced.task.threadMode, "fresh_session");
      assert.equal(sourced.task.runtimeMode, input.runtimeMode);
      assert.notEqual(sourced.task.projectId, input.projectId);
      assert.equal(sourced.task.threadId, null);
      const keptSource = yield* service.upsert({ ...input, threadMode: "continue" });
      assert.equal(keptSource.task.openItemsEnabled, true);
      assert.equal(keptSource.task.threadMode, "fresh_session");
      assert.deepEqual(keptSource.task.openItemsSources, ["slack"]);
      const ordinary = yield* service.upsert({
        ...input,
        threadMode: "continue",
        openItemsEnabled: false,
      });
      assert.equal(ordinary.task.openItemsEnabled, undefined);
      assert.deepEqual(ordinary.task.openItemsSources, ["slack"]);
      const once = yield* service
        .upsert({
          ...input,
          openItemsEnabled: true,
          schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        })
        .pipe(Effect.flip);
      assert.equal(once.message, "An Open items task requires an interval or fixed-time schedule.");
      const webhook = yield* service
        .upsert({
          ...input,
          openItemsEnabled: true,
          schedule: { type: "webhook" },
        })
        .pipe(Effect.flip);
      assert.equal(webhook.message, once.message);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a launch that fails because the project is gone records that reason", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:orphaned");
      yield* service.upsert({
        id,
        title: "Nightly triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:removed"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
      } as const);
      const { task } = yield* service.runNow({ id });

      assert.equal(task.lastRunStatus, "failed");
      assert.equal(task.lastRunError, "Project not found.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { state: "departed", retarget: false, enabled: false },
  { state: "departing", retarget: false, enabled: true },
  { state: "departed", retarget: true, enabled: true },
] as const)(
  "a run refused because its thread is $state (retargeted mid-run: $retarget) leaves the task enabled: $enabled",
  (move) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:test");
      const movedThreadId = ThreadId.make("thread:moved");
      const hereThreadId = ThreadId.make("thread:here");
      const sending = yield* Deferred.make<void>();
      const retargeted = yield* Deferred.make<void>();
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: { register: () => Effect.void },
        decorateThreadManagement: (real) => ({
          ...real,
          sendToThread: (input) =>
            (move.retarget
              ? Deferred.succeed(sending, undefined).pipe(
                  Effect.andThen(Deferred.await(retargeted)),
                )
              : Effect.void
            ).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorThreadMovedError({
                    commandId: input.commandId,
                    threadId: input.threadId,
                    label: "Work laptop",
                    state: move.state,
                  }),
                ),
              ),
            ),
        }),
      });
      yield* Effect.gen(function* () {
        yield* seedThread(movedThreadId, projectId);
        yield* seedThread(hereThreadId, projectId);
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:moved"),
          title: "Claim credits",
          prompt: "Claim the emailed credits",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: movedThreadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        const { task } = yield* service.upsert(input);
        const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
        if (move.retarget) {
          yield* Deferred.await(sending);
          yield* service.upsert({ ...input, threadId: hereThreadId });
          yield* Deferred.succeed(retargeted, undefined);
        }
        yield* Fiber.join(run);

        const [stored] = (yield* service.list()).tasks;
        assert.equal(stored?.lastRunStatus, "failed");
        assert.match(stored?.lastRunError ?? "", /Work laptop/);
        assert.equal(stored?.threadId, move.retarget ? "thread:here" : "thread:moved");
        assert.equal(stored?.enabled, move.enabled);
        assert.equal(stored?.nextRunAt === null, !move.enabled);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses saving an enabled task above the policy ceiling", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const boundThreadId = ThreadId.make("thread:bound");
    const layer = makeScheduledTaskServiceLayer({
      sql,
      policy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    });
    yield* Effect.gen(function* () {
      yield* seedThread(boundThreadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (enabled: boolean) =>
        service.upsert({
          id: ScheduledTaskId.make("task:above-ceiling"),
          title: "Nightly",
          prompt: "Check progress",
          enabled,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
      const refused = yield* save(true).pipe(Effect.flip);
      assert.equal(refused.message, "Example Corp limits threads to Auto-accept edits.");
      assert.lengthOf((yield* service.list()).tasks, 0);
      // A disabled task does not run, so it can still be saved.
      yield* save(false);
      assert.lengthOf((yield* service.list()).tasks, 1);
      // Nor can it be switched back on while its mode is above the ceiling.
      const reenabled = yield* service
        .setEnabled({ id: ScheduledTaskId.make("task:above-ceiling"), enabled: true })
        .pipe(Effect.flip);
      assert.equal(reenabled.message, "Example Corp limits threads to Auto-accept edits.");
      // A task bound to a thread runs in that thread's mode, so its own is not checked.
      const bound = {
        id: ScheduledTaskId.make("task:bound"),
        title: "Follow up",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...bound, threadId: boundThreadId });
      // Nor when an edit omits the thread it stays bound to.
      yield* service.upsert(bound);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks a task's destination thread only when the destination changes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = ProjectId.make("project:test");
    const otherProject = ProjectId.make("project:other");
    const destination = ThreadId.make("thread:destination");
    const archivedAt = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
    const consumed = yield* Ref.make(0);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateSecretRequests: (real) => ({
        ...real,
        consume: (ref) =>
          Ref.update(consumed, (count) => count + 1).pipe(Effect.andThen(real.consume(ref))),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      yield* seedThread(destination, project);
      yield* seedThread(ThreadId.make("thread:archived"), project, { archivedAt });
      yield* seedThread(ThreadId.make("thread:deleted"), project, { deletedAt: archivedAt });
      yield* seedThread(ThreadId.make("thread:other-project"), otherProject);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:destination");
      const save = (
        threadId: ThreadId,
        schedule: ScheduledTaskUpsertInput["schedule"] = { type: "interval", everyMs: 60_000 },
      ) =>
        service.upsert({
          id,
          title: "Follow up",
          prompt: "Check progress",
          enabled: true,
          schedule,
          projectId: project,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });

      for (const [threadId, message] of [
        ["thread:missing", "That thread no longer exists."],
        ["thread:deleted", "That thread no longer exists."],
        ["thread:archived", "That thread is archived. Unarchive it or pick another destination."],
        ["thread:other-project", "That thread belongs to a different project."],
      ] as const) {
        const refused = yield* save(ThreadId.make(threadId)).pipe(Effect.flip);
        assert.equal(refused.message, message);
      }
      assert.lengthOf((yield* service.list()).tasks, 0);

      // A rejected save must not burn a one-shot secret.
      yield* save(ThreadId.make("thread:missing"), {
        type: "webhook",
        signature: {
          header: "x-signature",
          encoding: "hex",
          prefix: "",
          secretRef: SecretRef.make("secret-ref:00000000000000000000000000000001"),
        },
      }).pipe(Effect.flip);
      assert.equal(yield* Ref.get(consumed), 0);

      yield* save(destination);
      // A task whose thread was archived later stays editable.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:destination:archived"),
            type: "thread.archived",
            threadId: destination,
            occurredAt: archivedAt,
            payload: makeThread(destination, archivedAt, { projectId: project, archivedAt }),
          },
        ],
      });
      assert.equal((yield* save(destination)).task.threadId, destination);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a task paused while the scheduler checks for a queued run does not start", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const dueWork = yield* Ref.make<Effect.Effect<void> | null>(null);
    const lookupStarted = yield* Deferred.make<void>();
    const releaseLookup = yield* Deferred.make<void>();
    const runTaskFinished = yield* Deferred.make<void>();
    const sends = yield* Ref.make(0);
    const threadId = ThreadId.make("thread:paused-during-lookup");
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "ScheduledTaskService.runTask") {
            Deferred.doneUnsafe(runTaskFinished, Effect.void);
          }
        };
        return span;
      },
    });
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: {
        register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
          name === "scheduled-tasks"
            ? Effect.context<R>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(dueWork, work.pipe(Effect.orDie, Effect.provideContext(context))),
                ),
              )
            : Effect.void,
      },
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadRecords: (id, fields, filter) =>
          Deferred.succeed(lookupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLookup)),
            Effect.andThen(real.getThreadRecords(id, fields, filter)),
          ),
        sendToThread: (input) =>
          Ref.update(sends, (n) => n + 1).pipe(Effect.andThen(real.sendToThread(input))),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:paused-during-lookup"),
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* TestClock.adjust("61 seconds");
      const work = yield* Ref.get(dueWork);
      assert.isNotNull(work);
      yield* work!;
      yield* Deferred.await(lookupStarted);

      const paused = yield* service.setEnabled({ id: task.id, enabled: false });
      assert.isFalse(paused.task.enabled);
      assert.equal(paused.task.lastRunStatus, "never");

      yield* Deferred.succeed(releaseLookup, undefined);
      yield* Deferred.await(runTaskFinished);
      assert.equal(yield* Ref.get(sends), 0);
      const after = (yield* service.list()).tasks.find((candidate) => candidate.id === task.id);
      assert.isFalse(after?.enabled);
      assert.equal(after?.lastRunStatus, "never");
    }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a worktree task in a plain folder that holds tracked repositories keeps its worktree",
  () =>
    Effect.gen(function* () {
      const launched = yield* Ref.make<Array<{ readonly type: string }>>([]);
      const sql = yield* SqlClient.SqlClient;
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: { register: () => Effect.void },
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(true),
          resolveClientWorkspaceStrategy: (input) =>
            Effect.succeed(
              input.workspaceStrategy.type === "worktree"
                ? {
                    ...input.workspaceStrategy,
                    baseRef: input.workspaceStrategy.baseRef ?? "HEAD",
                  }
                : input.workspaceStrategy,
            ),
          launch: (input) =>
            Ref.update(launched, (all) => [...all, input.workspaceStrategy]).pipe(
              Effect.as(makeStubLaunchResult(ThreadId.make("thread:plain-folder"), input)),
            ),
        }),
        decorateManagedFolders: (real) => ({
          ...real,
          isScratchProject: () => Effect.succeed(false),
        }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert({
          id: ScheduledTaskId.make("task:plain-folder"),
          title: "Nightly check",
          prompt: "Check the repositories.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:plain-folder"),
          workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.equal(task.workspaceStrategy.type, "worktree");
        yield* service.runNow({ id: task.id });
        assert.deepEqual(
          (yield* Ref.get(launched)).map((strategy) => strategy.type),
          ["worktree"],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "allows a due mixed-source tick behind a queued Slack-only run and skips live Slack dispatch while a run is active",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T06:59:30.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const taskId = ScheduledTaskId.make("task:mixed-slack-jira");
      const projectId = ProjectId.make("project:scratch");
      const threadId = ThreadId.make("thread:mixed-slack-jira");
      const triageQueue = yield* Queue.unbounded<void>();
      const preparedSources = yield* Ref.make<Array<ReadonlyArray<string>>>([]);
      const threadRuns = yield* Ref.make<
        ReadonlyArray<{
          readonly id: string;
          readonly status: string;
          readonly userMessageId: MessageId;
        }>
      >([]);
      const scheduledSent = yield* Deferred.make<void>();
      const pauseSave = yield* Ref.make(false);
      const saveRead = yield* Deferred.make<void>();
      const resumeSave = yield* Deferred.make<void>();
      const readsBeforePause = yield* Ref.make(0);
      const wakeRead = yield* Deferred.make<void>();
      const resumeWake = yield* Deferred.make<void>();

      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            NodeCrypto.layer,
            Scheduler.layer,
            Layer.mock(OpenItems.OpenItemsService)({
              notifyChanged: Effect.void,
              prepareRun: (input) =>
                Ref.update(preparedSources, (all) => [
                  ...all,
                  [...input.sources, ...(input.customSources ?? []).map((source) => source.label)],
                ]).pipe(Effect.as({ contextBlock: "[open-items context]" })),
              releaseRun: () => Effect.void,
            }),
            Layer.mock(OpenItemsSlackSocket.OpenItemsSlackSocketService)({
              triageRequests: Stream.fromQueue(triageQueue),
              getStatus: () =>
                Effect.succeed({
                  configured: true,
                  state: "connected",
                  workspaceUrl: "https://acme.slack.com/",
                  selfUserId: "U_SELF",
                  selfUserName: "vikas",
                  lastConnectedAt: "2026-11-01T07:00:00.000Z",
                  lastEventAt: null,
                  lastError: null,
                  pendingEventsCount: 1,
                }),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  projectId,
                  archivedAt: null,
                  deletedAt: null,
                  runtimeMode: "approval-required",
                } as never),
              getThreadRecords: (_threadId, _fields, filter) =>
                Ref.get(threadRuns).pipe(
                  Effect.map((runs) => {
                    const wanted = filter?.runStatuses;
                    const matchingRuns =
                      wanted === undefined
                        ? runs
                        : runs.filter((run) => wanted.includes(run.status as never));
                    return {
                      runs: matchingRuns,
                      messages: runs.map((run) => ({
                        id: run.userMessageId,
                        scheduledTaskId: taskId,
                        text: "Scheduled prompt",
                      })),
                      providerThreads: [],
                    } as never;
                  }),
                ),
              sendToThread: () =>
                Deferred.succeed(scheduledSent, undefined).pipe(Effect.as({} as never)),
              getProjectThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
              waitForThread: () => Effect.never,
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              ensureScratchProject: Ref.getAndSet(pauseSave, false).pipe(
                Effect.flatMap((pause) =>
                  pause
                    ? Deferred.succeed(saveRead, undefined).pipe(
                        Effect.andThen(Deferred.await(resumeSave)),
                      )
                    : Effect.void,
                ),
                Effect.as({ projectId }),
              ),
              isScratchProject: () => Effect.succeed(true),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.succeed(
              ScheduledTaskService.ScheduledTaskWebhookOrigin,
              Ref.getAndUpdate(readsBeforePause, (reads) => Math.max(0, reads - 1)).pipe(
                Effect.flatMap((reads) =>
                  reads === 1
                    ? Deferred.succeed(wakeRead, undefined).pipe(
                        Effect.andThen(Deferred.await(resumeWake)),
                      )
                    : Effect.void,
                ),
                Effect.as({ relayHookBaseUrl: null }),
              ),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: taskId,
          title: "Mixed Open items",
          prompt: "Check Slack and Jira",
          enabled: true,
          schedule: {
            type: "interval",
            everyMs: 60_000,
            quietHours: { start: "20:00", end: "02:01", timeZone: "America/New_York" },
          },
          projectId,
          threadId: null,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          openItemsEnabled: true,
          openItemsSources: ["slack", "jira"],
          openItemsSlackSocketEnabled: true,
        } as const;
        yield* service.upsert(input);
        const plain = { type: "interval", everyMs: 60_000 } as const;
        const { task: preserved } = yield* service.upsert({
          ...input,
          title: "Renamed",
          schedule: plain,
        });
        assert.deepEqual(preserved.schedule, input.schedule);
        yield* Ref.set(pauseSave, true);
        const oldClientSave = yield* service
          .upsert({ ...input, title: "Old client", schedule: plain })
          .pipe(Effect.forkChild);
        yield* Deferred.await(saveRead);
        const { task: cleared } = yield* service.upsert({
          ...input,
          schedule: { ...plain, quietHours: null },
        });
        yield* Deferred.succeed(resumeSave, undefined);
        const { task: saved } = yield* Fiber.join(oldClientSave);
        assert.deepEqual(cleared.schedule, plain);
        assert.deepEqual(saved.schedule, plain);
        assert.strictEqual(saved.nextRunAt, cleared.nextRunAt);
        assert.strictEqual(saved.title, "Old client");
        const { task } = yield* service.upsert(input);

        assert.strictEqual(task.nextRunAt, "2026-11-01T07:01:00.000Z");
        yield* sql`UPDATE scheduled_tasks
          SET thread_id = ${threadId}, next_run_at = '2026-11-01T07:30:00.000Z'
          WHERE task_id = ${task.id}`;
        // Pause the Slack wake after it reads the task, then save a title without moving its timer.
        yield* Ref.set(readsBeforePause, 2);
        yield* Queue.offer(triageQueue, undefined);
        yield* Deferred.await(wakeRead);
        yield* TestClock.adjust(1);
        const { task: renamed } = yield* service.upsert({
          ...input,
          title: "Edited during Slack wake",
        });
        assert.strictEqual(renamed.nextRunAt, "2026-11-01T07:30:00.000Z");
        const deferredToMorning = yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) =>
            tasks.some((row) => row.id === task.id && row.nextRunAt === task.nextRunAt),
          ),
          Stream.runHead,
          Effect.timeoutOption("1 second"),
          Effect.forkChild,
        );
        yield* Deferred.succeed(resumeWake, undefined);
        yield* TestClock.adjust("1 second");
        assert.isTrue(Option.isSome(yield* Fiber.join(deferredToMorning)));
        assert.deepEqual(yield* Ref.get(preparedSources), []);

        // Simulate a queued Slack-only live run when the quiet window ends.
        const queuedMessageId = MessageId.make("msg:slack-live-1");
        yield* sql`
          UPDATE scheduled_tasks SET last_run_preserve_next_run_at = 1 WHERE task_id = ${task.id}
        `;
        yield* sql`
          INSERT INTO open_item_source_health (
            task_id, source, dispatch_run_id, finalized_run_id, dispatch_started_at, updated_at
          ) VALUES
            (${task.id}, 'slack', 'run:slack-live-1', NULL, '2026-11-01T07:00:30.000Z', '2026-11-01T07:00:30.000Z'),
            (${task.id}, 'jira', 'run:jira-prev', 'run:jira-prev', '2026-11-01T06:55:00.000Z', '2026-11-01T06:55:00.000Z')
        `;
        yield* Ref.set(threadRuns, [
          { id: "run:slack-live-1", status: "queued", userMessageId: queuedMessageId },
        ]);

        // Case A: Due scheduled tick queues behind the Slack-only live run instead of rescheduling.
        yield* TestClock.adjust("90 seconds");
        yield* Deferred.await(scheduledSent);
        const sourcesAfterTick = yield* Ref.get(preparedSources);
        assert.deepEqual(sourcesAfterTick, [["slack", "jira"]]);

        // Case B: An active ("running") Jira run blocks Slack-only live dispatch and preserves
        // last_run_preserve_next_run_at = 0; a subsequent queued Jira run triggers the overlap guard.
        yield* sql`
          INSERT INTO open_item_source_health (
            task_id, source, dispatch_run_id, finalized_run_id, dispatch_started_at, updated_at
          ) VALUES (
            ${task.id}, 'jira', 'run:jira-live-1', NULL, '2026-11-01T07:01:00.000Z', '2026-11-01T07:01:00.000Z'
          )
          ON CONFLICT(task_id, source) DO UPDATE SET
            dispatch_run_id = excluded.dispatch_run_id,
            finalized_run_id = NULL,
            dispatch_started_at = excluded.dispatch_started_at,
            updated_at = excluded.updated_at
        `;
        yield* Ref.set(threadRuns, [
          {
            id: "run:jira-live-1",
            status: "running",
            userMessageId: MessageId.make("msg:jira-live-1"),
          },
        ]);
        yield* Queue.offer(triageQueue, undefined);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(yield* Ref.get(preparedSources), [["slack", "jira"]]);

        const [preserveRow] = yield* sql<{ readonly last_run_preserve_next_run_at: number }>`
          SELECT last_run_preserve_next_run_at FROM scheduled_tasks WHERE task_id = ${task.id}
        `;
        assert.strictEqual(preserveRow?.last_run_preserve_next_run_at, 0);

        // Even if last_run_preserve_next_run_at is 1, an unfinalized non-Slack claim still
        // triggers the overlap guard so due runs do not stack behind a non-Slack occurrence.
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_preserve_next_run_at = 1
          WHERE task_id = ${task.id}
        `;
        yield* Ref.set(threadRuns, [
          {
            id: "run:jira-queued-2",
            status: "queued",
            userMessageId: MessageId.make("msg:jira-queued-2"),
          },
        ]);
        const beforeOverlap = (yield* service.list()).tasks.find((c) => c.id === task.id);
        const beforeNextRunMs = Date.parse(beforeOverlap?.nextRunAt ?? "");
        const missed = yield* service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter((current) => Date.parse(current?.nextRunAt ?? "") > beforeNextRunMs),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("90 seconds");
        const missedTask = yield* Fiber.join(missed);
        assert.strictEqual(missedTask._tag, "Some");
        assert.deepEqual(yield* Ref.get(preparedSources), [["slack", "jira"]]);

        // A Slack wake must not poll custom tools, or block their scheduled tick.
        yield* service.upsert({
          ...input,
          openItemsSources: ["slack"],
          openItemsCustomSources: [customSource],
          openItemsCustomRevision: 0,
        });
        yield* Ref.set(threadRuns, []);
        yield* Queue.offer(triageQueue, undefined);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(yield* Ref.get(preparedSources), [["slack", "jira"], ["slack"]]);
        yield* Ref.set(threadRuns, [
          { id: "run:slack-live-2", status: "queued", userMessageId: queuedMessageId },
        ]);
        yield* TestClock.adjust("90 seconds");
        assert.deepEqual(yield* Ref.get(preparedSources), [
          ["slack", "jira"],
          ["slack"],
          ["slack", customSource.label],
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["full-access", "approval-required"] as const)(
  "a bound source run succeeds on a %s thread and re-saving with a new runtime mode unbinds it",
  (threadRuntimeMode) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:source");
      const sends = yield* Ref.make(0);
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              sendToThread: () =>
                Ref.update(sends, (count) => count + 1).pipe(Effect.as({} as never)),
              getThreadShell: () =>
                Effect.succeed({
                  projectId,
                  archivedAt: null,
                  deletedAt: null,
                  runtimeMode: threadRuntimeMode,
                } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              ensureScratchProject: Effect.succeed({ projectId }),
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Scheduler.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const bound = {
          id: ScheduledTaskId.make("task:bound-source"),
          title: "Slack follow-ups",
          prompt: "Check my Slack follow-ups.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: ThreadId.make("thread:writes-freely"),
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: threadRuntimeMode,
          interactionMode: "default",
          openItemsEnabled: true,
        } as const;
        const plain = yield* service.upsert({ ...bound, openItemsEnabled: false });
        assert.equal(plain.task.threadId, bound.threadId);
        // Enabling Open items in the same project still drops the pre-toggle thread.
        const { task } = yield* service.upsert(bound);
        assert.equal(task.threadId, null);
        assert.equal(task.runtimeMode, threadRuntimeMode);
        // Saves drop a caller's thread, so bind the one an earlier run would have created.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE scheduled_tasks SET thread_id = ${bound.threadId} WHERE task_id = ${task.id}`;

        const result = yield* service.runNow({ id: task.id });

        assert.equal(result.task.lastRunStatus, "succeeded");
        assert.equal(yield* Ref.get(sends), 1);

        const nextMode = threadRuntimeMode === "full-access" ? "approval-required" : "full-access";
        const updated = yield* service.upsert({ ...bound, runtimeMode: nextMode });
        assert.equal(updated.task.runtimeMode, nextMode);
        assert.equal(updated.task.threadId, null);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an unbound source run launches without a message, binds, then sends the prompt", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:source");
    const launched = ThreadId.make("thread:source-launched");
    const launches = yield* Ref.make<Array<{ hasInitialMessage: boolean; commandId: string }>>([]);
    const sends = yield* Ref.make<Array<{ threadId: ThreadId; commandId: string }>>([]);
    const sentMessages = yield* Ref.make<Array<string>>([]);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Ref.update(launches, (all) => [
                ...all,
                {
                  hasInitialMessage: input.initialMessage !== undefined,
                  commandId: input.commandId,
                },
              ]).pipe(Effect.as({ threadId: launched, resumed: false } as never)),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) =>
              Ref.update(sends, (all) => [
                ...all,
                { threadId: input.threadId, commandId: input.commandId },
              ]).pipe(
                Effect.andThen(Ref.update(sentMessages, (all) => [...all, input.messageId])),
                Effect.as({} as never),
              ),
            getThreadShell: () =>
              Effect.succeed({
                projectId,
                archivedAt: null,
                deletedAt: null,
                runtimeMode: "approval-required",
              } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("project:scratch") }),
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:unbound-source"),
        title: "Slack follow-ups",
        prompt: "Check my Slack follow-ups.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: null,
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        openItemsEnabled: true,
      });

      const result = yield* service.runNow({ id: task.id });

      const recordedLaunches = yield* Ref.get(launches);
      const recordedSends = yield* Ref.get(sends);
      assert.deepStrictEqual(
        recordedLaunches.map(({ hasInitialMessage }) => ({ hasInitialMessage })),
        [{ hasInitialMessage: false }],
      );
      assert.equal(result.task.threadId, launched);
      assert.deepStrictEqual(
        recordedSends.map(({ threadId }) => threadId),
        [launched],
      );
      assert.notEqual(recordedSends[0]?.commandId, recordedLaunches[0]?.commandId);

      // A row from before migration 124 still points at its old project and checkout.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE scheduled_tasks
        SET project_id = ${projectId},
          workspace_strategy_json = '{"type":"worktree","baseRef":"main","startFromOrigin":true}'
        WHERE task_id = ${task.id}
      `;
      // The agent reports under the message id the run sent; that must finalize the dispatch.
      const [sentMessageId] = yield* Ref.get(sentMessages);
      const openItems = yield* OpenItems.OpenItemsService;
      yield* openItems.report(
        {
          scheduledTaskId: task.id,
          proposals: [],
          sources: OpenItemsSourceKind.literals.map((source) => ({
            source,
            status: "ok" as const,
          })),
        },
        () => Effect.succeed(sentMessageId ?? "missing"),
      );
      // A later run gets its own message id; a replay of the reported one would send nothing.
      yield* TestClock.adjust("1 second");
      const legacy = yield* service.runNow({ id: task.id });
      assert.equal(legacy.task.projectId, ProjectId.make("project:scratch"));
      assert.deepStrictEqual(legacy.task.workspaceStrategy, { type: "root" });
      assert.equal((yield* Ref.get(launches)).length, 2);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const threadLoadError = (input: { threadId: ThreadId }) =>
  new ThreadManagementService.ThreadManagementProjectionLoadError({
    projectId: ProjectId.make("project:source"),
    threadId: input.threadId,
    cause: "load failed",
  });
const threadNotFoundError = (input: { threadId: ThreadId }) =>
  new ThreadManagementService.ThreadManagementThreadNotFoundError({
    projectId: ProjectId.make("project:source"),
    threadId: input.threadId,
  });
it.effect.each([
  [
    "its run is missing",
    (input: { threadId: ThreadId; messageId: string }) =>
      new ThreadManagementService.ThreadManagementDurableRunProjectionError(input as never),
    false,
    true,
  ],
  ["the thread fails to load after queueing", threadLoadError, true, true],
  ["the thread fails to load before queueing", threadLoadError, false, false],
  ["the thread moves after queueing", threadNotFoundError, true, true],
  ["the thread is missing before queueing", threadNotFoundError, false, false],
  ["send is interrupted after queueing", "interrupt", true, true],
  ["send is interrupted before queueing", "interrupt", false, false],
] as const)(
  "a source run whose %s keeps its sources only if the message landed",
  ([, readBackError, messageLanded, keepsSources]) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:source");
      const threadId = ThreadId.make("thread:source-bound");
      const sentMessages = yield* Ref.make<Array<string>>([]);
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () => Effect.succeed({ threadId, resumed: false } as never),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              sendToThread: (input) =>
                Ref.update(sentMessages, (all) => [...all, input.messageId]).pipe(
                  Effect.andThen(
                    readBackError === "interrupt"
                      ? Effect.interrupt
                      : Effect.fail(
                          readBackError({ threadId: input.threadId, messageId: input.messageId }),
                        ),
                  ),
                ),
              // The thread may have moved projects, so only a lookup by thread ID answers.
              getProjectThreadRecords: (input) => Effect.fail(threadNotFoundError(input)),
              getThreadRecords: (_threadId, _fields, filter) =>
                Effect.succeed({
                  messages: messageLanded ? (filter?.messageIds ?? []).map((id) => ({ id })) : [],
                } as never),
              getThreadShell: () =>
                Effect.succeed({
                  projectId,
                  archivedAt: null,
                  deletedAt: null,
                  runtimeMode: "approval-required",
                } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              ensureScratchProject: Effect.succeed({ projectId }),
              isScratchProject: () => Effect.succeed(true),
            }),
            NodeCrypto.layer,
            Scheduler.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert({
          id: ScheduledTaskId.make("task:queued-source"),
          title: "Slack follow-ups",
          prompt: "Check my Slack follow-ups.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId,
          threadMode: "continue",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          openItemsEnabled: true,
        });

        yield* Effect.exit(service.runNow({ id: task.id }));

        const [sentMessageId] = yield* Ref.get(sentMessages);
        const openItems = yield* OpenItems.OpenItemsService;
        const reported = yield* openItems.report(
          {
            scheduledTaskId: task.id,
            proposals: [],
            sources: OpenItemsSourceKind.literals.map((source) => ({
              source,
              status: "ok" as const,
            })),
          },
          () => Effect.succeed(sentMessageId ?? "missing"),
        );
        // A released source is ignored quietly, so only held sources come back.
        assert.equal(reported.sources.length > 0, keepsSources);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("deleting a source task drops its source health and re-sends Open items", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:source");
    const threadId = ThreadId.make("thread:source-deleted");
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () => Effect.succeed({ threadId, resumed: false } as never),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: () => Effect.succeed({} as never),
            getThreadShell: () =>
              Effect.succeed({
                projectId,
                archivedAt: null,
                deletedAt: null,
                runtimeMode: "approval-required",
              } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            ensureScratchProject: Effect.succeed({ projectId }),
            isScratchProject: () => Effect.succeed(true),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const openItems = yield* OpenItems.OpenItemsService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:deleted-source"),
        title: "Slack follow-ups",
        prompt: "Check my Slack follow-ups.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        openItemsEnabled: true,
      });
      yield* service.runNow({ id: task.id });

      const subscribed = yield* Deferred.make<void>();
      const snapshots = yield* openItems.subscribe().pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      yield* service.delete({ id: task.id });

      const [before, after] = yield* Fiber.join(snapshots);
      assert.isAbove(before?.sourceHealth?.length ?? 0, 0);
      assert.deepStrictEqual(after?.sourceHealth ?? [], []);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  "paused",
  "saved paused",
  "saved without Open items",
  "unbound",
  "stopped",
  "failed",
  "saved without two of its sources",
  "saved with a renamed Jira action",
  "moved into a project",
  "stopped after its send failed to read back",
  "stopped after its send was interrupted",
  "stopped after its bookkeeping was interrupted",
  "stopped after a server restart",
  "cancelled in its restart continuation",
  "lost to a restart before its send",
  "promoted to a steer",
] as const)("an Open items run that is %s frees its source claims", (ending) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:source");
    const threadId = ThreadId.make("thread:source-ended");
    const ended = yield* Deferred.make<void>();
    const waits = yield* Ref.make(0);
    const sent = yield* Ref.make("");
    const shellProjectId = yield* Ref.make(projectId);
    const released = yield* Deferred.make<void>();
    const sending = yield* Deferred.make<void>();
    const runStatus =
      ending === "failed"
        ? "failed"
        : ending === "cancelled in its restart continuation" || ending === "promoted to a steer"
          ? "cancelled"
          : "interrupted";
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.effect(
            OpenItems.OpenItemsService,
            Effect.gen(function* () {
              const openItems = yield* OpenItems.OpenItemsService;
              return OpenItems.OpenItemsService.of({
                ...openItems,
                releaseRun: (input) =>
                  openItems
                    .releaseRun(input)
                    .pipe(Effect.tap(() => Deferred.succeed(released, undefined))),
              });
            }),
          ).pipe(Layer.provide(OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)))),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () => Effect.succeed({ threadId, resumed: false } as never),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) =>
              ending === "lost to a restart before its send"
                ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
                : Ref.set(sent, input.messageId).pipe(
                    Effect.andThen(
                      ending === "stopped after its send failed to read back"
                        ? Effect.fail(
                            new ThreadManagementService.ThreadManagementDurableRunProjectionError({
                              threadId: input.threadId,
                              messageId: input.messageId,
                            } as never),
                          )
                        : ending === "stopped after its send was interrupted"
                          ? Effect.interrupt
                          : Effect.succeed({} as never),
                    ),
                  ),
            getThreadShell: () =>
              Effect.map(
                Ref.get(shellProjectId),
                (current) =>
                  ({
                    projectId: current,
                    archivedAt: null,
                    deletedAt: null,
                    runtimeMode: "approval-required",
                  }) as never,
              ),
            getThreadRecords: () =>
              Effect.map(Ref.get(sent), (id) => ({ messages: [{ id }] }) as never),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) =>
                  ({
                    runs: [{ id: "run:1", status: runStatus, userMessageId }],
                    // A steered message moves onto the active run.
                    messages: [
                      {
                        id: userMessageId,
                        runId: ending === "promoted to a steer" ? "run:active" : "run:1",
                      },
                    ],
                    turnItems: [],
                  }) as never,
              ),
            waitForThread: (input) =>
              Ref.getAndUpdate(waits, (n) => n + 1).pipe(
                // The first server's watcher never returns, as if the server stopped.
                Effect.andThen((n) =>
                  ending === "stopped after a server restart" && n === 0
                    ? Effect.never
                    : Deferred.await(ended),
                ),
                Effect.as({
                  threadId: input.threadId,
                  run: {
                    // A restart continuation is a new run; the message stays on the first.
                    id: ending === "cancelled in its restart continuation" ? "run:2" : input.runId,
                    status: runStatus,
                    userMessageId: "",
                  },
                  timedOut: false,
                } as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            ensureScratchProject: Effect.succeed({ projectId }),
            isScratchProject: () => Effect.succeed(true),
          }),
          // Completion bookkeeping reads the webhook origin first, so this interrupts it.
          Layer.succeed(
            ScheduledTaskService.ScheduledTaskWebhookOrigin,
            Effect.flatMap(Ref.get(sent), (messageId) =>
              ending === "stopped after its bookkeeping was interrupted" && messageId !== ""
                ? Effect.interrupt
                : Effect.succeed({ relayHookBaseUrl: null }),
            ),
          ),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const sourceActions = (jiraLabel: string) =>
        [
          { source: "jira", actions: [{ kind: "link", id: "open", label: jiraLabel }] },
          { source: "slack", actions: [{ kind: "link", id: "open", label: "Open thread" }] },
        ] as const;
      const input = {
        id: ScheduledTaskId.make("task:ended-source"),
        title: "Slack follow-ups",
        prompt: "Check my Slack follow-ups.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        openItemsEnabled: true,
      } as const;
      const { task } = yield* service.upsert(
        ending === "saved with a renamed Jira action"
          ? {
              ...input,
              openItemsCustomSources: [],
              openItemsCustomRevision: 0,
              openItemsSourceActions: sourceActions("Open ticket"),
            }
          : input,
      );
      if (
        ending === "stopped after its send was interrupted" ||
        ending === "stopped after its bookkeeping was interrupted"
      ) {
        yield* Effect.exit(service.runNow({ id: task.id }));
      } else if (ending === "lost to a restart before its send") {
        yield* Effect.forkChild(service.runNow({ id: task.id }));
        yield* Deferred.await(sending);
      } else {
        yield* service.runNow({ id: task.id });
      }
      const [first] = yield* sql<{ runId: string }>`
        SELECT dispatch_run_id AS "runId" FROM open_item_source_health
        WHERE task_id = ${task.id} AND dispatch_run_id IS NOT NULL
      `;
      const held = sql<{ held: number }>`
          SELECT COUNT(*) AS held FROM open_item_source_health
          WHERE task_id = ${task.id} AND dispatch_run_id = ${first?.runId ?? ""}
            AND finalized_run_id IS NOT dispatch_run_id
        `.pipe(Effect.map((rows) => rows[0]?.held ?? 0));
      assert.isAbove(yield* held, 0);

      if (ending === "saved with a renamed Jira action") {
        yield* sql`
          UPDATE open_item_source_health
          SET last_success_at = since_cursor, consecutive_failures = 2,
              next_allowed_at = dispatch_started_at, last_error = 'rate limited'
          WHERE task_id = ${task.id}
        `;
        const health = sql<{ source: string; dispatch_run_id: string }>`
          SELECT * FROM open_item_source_health WHERE task_id = ${task.id} ORDER BY source
        `;
        const before = yield* health;
        assert.deepEqual(
          before.map((row) => row.source),
          ["jira", "outlook", "slack"],
        );
        yield* service.upsert({
          ...input,
          openItemsCustomSources: [],
          openItemsCustomRevision: task.openItemsCustomRevision!,
          openItemsSourceActions: sourceActions("View ticket"),
        });
        assert.deepEqual(
          yield* health,
          before.map((row) =>
            row.source === "jira" ? { ...row, finalized_run_id: row.dispatch_run_id } : row,
          ),
        );
        return;
      }
      if (ending === "paused") {
        yield* service.setEnabled({ id: task.id, enabled: false });
      } else if (ending === "saved paused") {
        yield* service.upsert({ ...input, enabled: false });
      } else if (ending === "saved without Open items") {
        yield* service.upsert({ ...input, openItemsEnabled: false });
      } else if (ending === "saved without two of its sources") {
        yield* service.upsert({ ...input, openItemsSources: ["jira"] });
      } else if (ending === "unbound") {
        yield* service.upsert({ ...input, threadId: undefined, unbindThread: true });
      } else if (ending === "moved into a project") {
        yield* Ref.set(shellProjectId, ProjectId.make("project:promoted"));
        // A later message ID keeps the next run's fresh claims apart from the released ones.
        yield* TestClock.adjust("1 second");
        yield* service.runNow({ id: task.id });
      } else if (
        ending === "stopped after a server restart" ||
        ending === "lost to a restart before its send"
      ) {
        yield* Deferred.succeed(ended, undefined).pipe(
          Effect.andThen(Deferred.await(released)),
          Effect.provide(Layer.fresh(layer)),
        );
      } else {
        yield* Deferred.succeed(ended, undefined);
        yield* Deferred.await(released);
      }
      // A removed source stops accepting reports, but a kept one stays with its run.
      assert.strictEqual(yield* held, ending === "saved without two of its sources" ? 1 : 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a scheduled Open items run with every source backed off reschedules without counting a run",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      const projectId = ProjectId.make("project:scratch");
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(OpenItems.OpenItemsService)({
              notifyChanged: Effect.void,
              prepareRun: () => Effect.succeed(null),
            }),
            // Empty mocks die if the skipped fire reaches a launch or send.
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(true),
              ensureScratchProject: Effect.succeed({ projectId }),
            }),
            NodeCrypto.layer,
            Scheduler.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert({
          id: ScheduledTaskId.make("task:open-items-backed-off"),
          title: "Open items",
          prompt: "Check my follow-ups.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: null,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          openItemsEnabled: true,
        });
        const skipped = yield* service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter(
            (current) =>
              current?.lastRunStatus === task.lastRunStatus &&
              Date.parse(current.nextRunAt ?? "") > Date.parse(task.nextRunAt ?? ""),
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("90 seconds");
        const recorded = Option.getOrThrow(yield* Fiber.join(skipped));
        // The skipped fire is not a run, so the task keeps its previous run record.
        assert.isNull(recorded?.threadId);
        assert.strictEqual(recorded?.runCount, task.runCount);
        assert.strictEqual(recorded?.lastRunAt, task.lastRunAt);

        // Run now has no later fire, so the skip is a visible failure.
        const manual = yield* service.runNow({ id: task.id });
        assert.strictEqual(manual.task.lastRunStatus, "failed");
        assert.include(manual.task.lastRunError ?? "", "busy or backing off");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an Open items run whose sources cannot be prepared fails without sending", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(OpenItems.OpenItemsService)({
            notifyChanged: Effect.void,
            prepareRun: () => Effect.fail(new OpenItemError({ message: "health store down" })),
            releaseRun: () => Effect.void,
          }),
          // Empty mocks die if the run reaches a launch or send.
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(true),
            ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("project:scratch") }),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:open-items-unprepared"),
        title: "Open items",
        prompt: "Check my follow-ups.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:scratch"),
        threadId: null,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        openItemsEnabled: true,
      });
      const error = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.include(error.message, "Could not prepare the Open items run.");
      const { tasks } = yield* service.list();
      const recorded = tasks.find((candidate) => candidate.id === task.id);
      assert.strictEqual(recorded?.lastRunStatus, "failed");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const customSource = {
  label: "Personal tasks",
  tool: "task-cli",
  account: "personal",
  origin: "https://tasks.example.org",
  instructions: "List pending tasks.",
};

it.effect("guards custom-only and mixed Open items saves under the task write lock", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:scratch");
    const saving = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const pause = yield* Ref.make(false);
    const launching = yield* Deferred.make<void>();
    const finishLaunch = yield* Deferred.make<void>();
    const sending = yield* Deferred.make<void>();
    const queued = yield* Deferred.make<void>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Deferred.succeed(launching, undefined).pipe(
                Effect.andThen(Deferred.await(finishLaunch)),
                Effect.as({ threadId: ThreadId.make("thread:custom"), resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: () =>
              Deferred.succeed(sending, undefined).pipe(
                Effect.andThen(Deferred.await(queued)),
                Effect.as({} as never),
              ),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            ensureScratchProject: Ref.getAndSet(pause, false).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                  : Effect.void,
              ),
              Effect.as({ projectId }),
            ),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = {
        id: ScheduledTaskId.make("task:custom"),
        title: "Open items",
        prompt: "Check my follow-ups.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000, quietHours: null },
        projectId,
        threadId: null,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        openItemsEnabled: true,
        openItemsSources: ["jira"],
      } as const;
      yield* service.upsert(input);
      yield* Ref.set(pause, true);
      const legacySave = yield* service
        .upsert({ ...input, title: "Old client" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(saving);
      const { task } = yield* service.upsert({
        ...input,
        openItemsSources: [],
        openItemsCustomSources: [customSource],
        openItemsCustomRevision: 0,
      });
      yield* Deferred.succeed(resume, undefined);
      assert.include((yield* Fiber.join(legacySave)).message, "custom sources");
      assert.deepEqual((yield* service.list()).tasks, [task]);
      assert.deepEqual(task.openItemsSources, []);
      assert.strictEqual(task.openItemsCustomRevision, 1);
      assert.strictEqual(scheduledTaskForClient(task, {}), task);
      const saved = task.openItemsCustomSources?.[0];
      assert.isDefined(saved);
      assert.deepEqual(saved, { ...customSource, id: saved.id });

      const edit = { ...input, openItemsCustomRevision: 1, openItemsCustomSources: [saved] };
      for (const invalid of [
        { ...input, openItemsCustomRevision: 1 },
        { ...input, openItemsCustomSources: [saved] },
        { ...edit, openItemsSources: [], openItemsCustomSources: [] },
        { ...edit, openItemsCustomSources: [saved, saved] },
        { ...edit, openItemsCustomSources: [{ ...saved, account: "work" }] },
        { ...edit, openItemsCustomSources: [{ ...saved, origin: "https://other.example.org" }] },
        { ...edit, openItemsCustomSources: [{ ...saved, tool: "different" }] },
        { ...edit, openItemsCustomSources: [{ ...customSource, tool: "task-cli; echo" }] },
      ] as const) {
        yield* service.upsert(invalid).pipe(Effect.flip);
      }
      assert.deepEqual((yield* service.list()).tasks, [task]);

      const running = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(launching);
      const claims = sql`
        SELECT source FROM open_item_source_health
        WHERE task_id = ${task.id} AND finalized_run_id IS NOT dispatch_run_id
      `;
      assert.deepEqual(yield* claims, [{ source: `custom:${saved.id}` }]);
      const renamed = { ...saved, label: "Renamed" };
      const actions = [
        { kind: "work", id: "draft", label: "Draft reply", instruction: "Prepare a reply." },
        { kind: "checklist", id: "verify", label: "Verify", steps: ["Check the date"] },
      ] as const;
      const builtins = [{ source: "jira", actions }] as const;
      const { task: mixed } = yield* service.upsert({
        ...edit,
        openItemsCustomSources: [{ ...renamed, actions }],
        openItemsSourceActions: builtins,
      });
      assert.deepEqual(mixed.openItemsSourceActions, builtins);
      assert.deepEqual((yield* service.list()).tasks, [mixed]);
      assert.deepEqual(mixed.openItemsSources, ["jira"]);
      assert.strictEqual(mixed.openItemsCustomRevision, 2);
      assert.strictEqual(scheduledTaskForClient(mixed, { acceptChecklistActions: true }), mixed);
      const legacy = scheduledTaskForClient(mixed, {});
      assert.strictEqual(legacy.openItemsCustomRevision, 0);
      const { openItemsCustomSources: custom, ...builtInOnly } = mixed;
      assert.strictEqual(
        scheduledTaskForClient({ ...builtInOnly, openItemsCustomRevision: 0 }, {})
          .openItemsCustomRevision,
        Number.MAX_SAFE_INTEGER,
      );
      assert.deepEqual(scheduledTaskForClient(builtInOnly, {}).openItemsSourceActions, [
        { ...builtins[0], actions: [actions[0]] },
      ]);
      assert.deepEqual(
        scheduledTaskForClient({ ...mixed, openItemsCustomSources: [saved] }, {})
          .openItemsCustomSources,
        [saved],
      );
      assert.deepEqual(custom, [{ ...renamed, actions }]);
      assert.deepEqual(legacy.openItemsCustomSources?.[0]?.actions, [actions[0]]);
      assert.deepEqual(legacy.openItemsSourceActions?.[0]?.actions, [actions[0]]);
      yield* service
        .upsert({
          ...input,
          openItemsCustomSources: legacy.openItemsCustomSources,
          openItemsSourceActions: legacy.openItemsSourceActions,
          openItemsCustomRevision: legacy.openItemsCustomRevision,
        })
        .pipe(Effect.flip);
      assert.deepEqual((yield* service.list()).tasks, [mixed]);
      assert.deepEqual(yield* claims, []);
      yield* Deferred.succeed(finishLaunch, undefined);
      yield* TestClock.adjust(0);
      assert.isFalse(yield* Deferred.isDone(sending));
      yield* Fiber.join(running);
      yield* service.upsert(edit).pipe(Effect.flip);

      // An extra scan between scheduled runs must leave the next automatic scan in place.
      yield* TestClock.adjust("10 seconds");
      // Once the verified send has begun, an edit must not commit until it is queued.
      const run = yield* service.runNow({ id: mixed.id }).pipe(Effect.forkChild);
      yield* Deferred.await(sending);
      const clear = yield* service
        .upsert({ ...input, openItemsCustomSources: [], openItemsCustomRevision: 2 })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust(0);
      assert.isUndefined(clear.pollUnsafe());
      yield* Deferred.succeed(queued, undefined);
      assert.strictEqual((yield* Fiber.join(run)).task.nextRunAt, mixed.nextRunAt);
      yield* Fiber.join(clear);
      const [cleared] = (yield* service.list()).tasks;
      assert.isDefined(cleared);
      assert.deepEqual(cleared.openItemsCustomSources, []);
      assert.strictEqual(cleared.openItemsCustomRevision, 3);
      assert.deepEqual(cleared.openItemsSourceActions, builtins);
      yield* service.upsert(input).pipe(Effect.flip);
      yield* service.upsert({ ...edit, openItemsCustomRevision: 3 }).pipe(Effect.flip);
      assert.deepEqual((yield* service.list()).tasks, [cleared]);
      const { task: removed } = yield* service.upsert({
        ...input,
        openItemsCustomSources: [],
        openItemsSourceActions: [],
        openItemsCustomRevision: 3,
      });
      assert.isUndefined(removed.openItemsSourceActions);
      assert.deepEqual((yield* service.list()).tasks, [removed]);

      const builtin = { ...input, id: ScheduledTaskId.make("task:builtin") };
      yield* service.upsert({
        ...builtin,
        openItemsCustomRevision: 0,
        openItemsCustomSources: [],
        openItemsSourceActions: builtins,
      });
      const { task: retitled } = yield* service.upsert({ ...builtin, title: "New title" });
      assert.deepEqual(retitled.openItemsSourceActions, builtins);
      const { task: changed } = yield* service.upsert({ ...builtin, openItemsSources: ["slack"] });
      assert.isUndefined(changed.openItemsSourceActions);
      assert.isAbove(changed.openItemsCustomRevision!, retitled.openItemsCustomRevision!);
      assert.isUndefined((yield* service.upsert(builtin)).task.openItemsSourceActions);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["edited", "edited in the same millisecond"] as const)(
  "an Open items run %s while it prepares rolls back and does not send",
  (change) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const prepared = yield* Ref.make(0);
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(OpenItems.OpenItemsService)({
              notifyChanged: Effect.void,
              // The edit lands inside the start transaction; no releaseRun mock proves nothing is released.
              prepareRun: () =>
                Ref.update(prepared, (count) => count + 1).pipe(
                  Effect.andThen(
                    change === "edited"
                      ? sql`UPDATE scheduled_tasks SET prompt = 'Edited', updated_at = '2026-11-01T07:00:00.500Z' WHERE task_id = 'task:open-items-edited'`
                      : sql`UPDATE scheduled_tasks SET prompt = 'Edited' WHERE task_id = 'task:open-items-edited'`,
                  ),
                  Effect.orDie,
                  Effect.as({ contextBlock: "Open items context" }),
                ),
            }),
            // Empty mocks die if the run reaches a launch or send.
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              ensureScratchProject: Effect.succeed({
                projectId: ProjectId.make("project:scratch"),
              }),
            }),
            NodeCrypto.layer,
            Scheduler.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert({
          id: ScheduledTaskId.make("task:open-items-edited"),
          title: "Open items",
          prompt: "Check my follow-ups.",
          enabled: false,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:scratch"),
          threadId: null,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          openItemsEnabled: true,
        });
        const paused = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
        assert.include(paused.message, "Resume this Open items task");
        assert.strictEqual(yield* Ref.get(prepared), 0);
        yield* service.setEnabled({ id: task.id, enabled: true });
        const error = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
        assert.include(error.message, "changed before it could start");
        assert.strictEqual(yield* Ref.get(prepared), 1);
        const { tasks } = yield* service.list();
        assert.strictEqual(
          tasks.find((candidate) => candidate.id === task.id)?.prompt,
          "Check my follow-ups.",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a source run whose thread binding loses a race fails without sending", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:source");
    const sends = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            // Another writer binds the task while this run launches its thread.
            launch: () =>
              sql`UPDATE scheduled_tasks SET thread_id = 'thread:other' WHERE thread_id IS NULL`.pipe(
                Effect.orDie,
                Effect.as({ threadId: ThreadId.make("thread:launched"), resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: () =>
              Ref.update(sends, (count) => count + 1).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("project:scratch") }),
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:unbound-race"),
        title: "Slack follow-ups",
        prompt: "Check my Slack follow-ups.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: null,
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        openItemsEnabled: true,
      });
      yield* service.runNow({ id: task.id }).pipe(Effect.ignore);
      assert.strictEqual(yield* Ref.get(sends), 0);
      const [row] = yield* sql<{ readonly last_run_error: string | null }>`
        SELECT last_run_error FROM scheduled_tasks WHERE task_id = ${task.id}
      `;
      assert.include(row?.last_run_error ?? "", "Could not bind");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a scheduled Open items run that cannot reach No project fails and waits", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:scratch");
    const scratchCalls = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(true),
            // The save reaches No project; every run after it does not.
            ensureScratchProject: Ref.getAndUpdate(scratchCalls, (calls) => calls + 1).pipe(
              Effect.flatMap((calls) =>
                calls === 0
                  ? Effect.succeed({ projectId })
                  : Effect.fail(
                      new ManagedProjectFolders.ScratchUnavailableError({ baseDir: "/scratch" }),
                    ),
              ),
            ),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:open-items-offline"),
        title: "Open items",
        prompt: "Check my follow-ups.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: null,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        openItemsEnabled: true,
      });
      const failed = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.lastRunStatus === "failed"),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* TestClock.adjust("90 seconds");
      const recorded = Option.getOrThrow(yield* Fiber.join(failed));
      assert.include(recorded?.lastRunError, "No project");
      assert.isAbove(Date.parse(recorded?.nextRunAt ?? ""), Date.parse(task.nextRunAt ?? ""));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a paused one-time task run by hand before its time is kept", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:test");
    const ended = yield* Deferred.make<void>();
    const outcomeRead = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const run = { id: "run:1", status: "completed", rootNodeId: "node:root" };
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) =>
                  ({
                    runs: [{ ...run, userMessageId }],
                    messages: [{ id: userMessageId, runId: run.id }],
                    turnItems: [],
                  }) as never,
              ),
            waitForThread: (input) =>
              Deferred.await(ended).pipe(
                Effect.tap(() => Deferred.succeed(outcomeRead, undefined)),
                Effect.as({ threadId: input.threadId, run, timedOut: false } as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:paused-once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
        projectId,
        threadId: ThreadId.make("thread:once"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.setEnabled({ id: task.id, enabled: false });
      yield* service.runNow({ id: task.id });
      yield* Deferred.succeed(ended, undefined);
      yield* Deferred.await(outcomeRead);
      yield* TestClock.adjust("1 second");
      const [kept] = (yield* service.list()).tasks;
      assert.equal(kept?.id, task.id);
      assert.equal(kept?.runCount, 1);
      const resumed = yield* service.setEnabled({ id: task.id, enabled: true });
      assert.equal(resumed.task.nextRunAt, "2026-11-01T08:00:00.000Z");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
