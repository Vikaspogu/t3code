import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  OpenItemError,
  OpenItemsSourceKind,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskError,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  MessageId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import * as Deferred from "effect/Deferred";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as OpenItems from "../openItems/OpenItemsService.ts";
import * as OpenItemsSlackSocket from "../openItems/OpenItemsSlackSocketService.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const threadShell = (
  projectId: ProjectId,
  state: { archivedAt?: string | null; deletedAt?: string | null } = {},
) => ({ projectId, archivedAt: null, deletedAt: null, ...state }) as never;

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
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                ManagedPolicy.layerTest(),
                OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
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
                Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                  namedProjectsRoot: "/projects",
                  isScratchProject: () => Effect.succeed(false),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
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

const restartAfterInterruptedOnceRun = (accepted: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAt = "2026-09-09T12:00:00.000Z";
    const startedAt = "2026-09-09T12:00:01.000Z";
    yield* insertRow(
      sql,
      {
        id: "once-interrupted",
        next: runAt,
        enabled: 1,
        status: "running",
        scheduleJson: `{"type":"once","runAt":"${runAt}"}`,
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
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                    Effect.as({
                      threadId: ThreadId.make("thread:once"),
                      resumed: false,
                    } as never),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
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
    const { launches, row } = yield* restartAfterInterruptedOnceRun(false);
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a one-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedOnceRun(true);
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, null);
  }),
);

const restartAfterInterruptedFixedTimeRun = (options: {
  readonly accepted: boolean;
  readonly slotAlreadyCompleted?: boolean;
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
    const startedAt = options.slotAlreadyCompleted ? at(9, 2, 9) : at(9, 0, 9, 1);
    const slotIso = DateTime.formatIso(DateTime.toUtc(slot));
    const nextSlotIso = DateTime.formatIso(DateTime.toUtc(nextSlot));
    const startedAtIso = DateTime.formatIso(DateTime.toUtc(startedAt));
    const initialRunCount = options.slotAlreadyCompleted ? 1 : 0;
    yield* insertRow(
      sql,
      {
        id: "fixed-interrupted",
        next: options.slotAlreadyCompleted ? nextSlotIso : slotIso,
        enabled: 1,
        status: "running",
        scheduleJson: '{"type":"fixed_time","timeOfDay":"09:00"}',
      },
      slotIso,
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

    yield* TestClock.setTime(DateTime.toEpochMillis(startedAt) + 60_000);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                    Effect.as({
                      threadId: ThreadId.make("thread:fixed"),
                      resumed: false,
                    } as never),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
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

it.effect("thread cleanup notifies subscribers and a finishing run cannot recreate the task", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const subscribed = yield* Deferred.make<void>();
    const running = yield* Deferred.make<void>();
    const removed = yield* Deferred.make<void>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.die("test dispatch failure")),
              ),
            getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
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
      const threadId = ThreadId.make("thread:deleted-during-run");
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:deleted-during-run"),
        title: "Check orchestration",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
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
  { status: "failed", error: "Weekly usage limit reached", heldWarning: false },
  { status: "interrupted", error: "The run was stopped.", heldWarning: false },
  { status: "completed", error: null, heldWarning: true },
] as const)("an accepted run that ends $status (held: $heldWarning) records it", (outcome) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:test");
    const ended = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const run = { id: "run:2", status: outcome.status, rootNodeId: "node:root" };
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) =>
                  ({
                    runs: [{ ...run, userMessageId }],
                    messages: [
                      {
                        id: userMessageId,
                        runId: "messageRunId" in outcome ? outcome.messageRunId : "run:2",
                      },
                    ],
                    turnItems: [
                      {
                        type: "error",
                        status: "failed",
                        runId: "run:2",
                        nodeId: "node:root",
                        failure: { message: "Weekly usage limit reached" },
                      },
                    ],
                  }) as never,
              ),
            waitForThread: (input) =>
              Deferred.await(ended).pipe(
                Effect.as({
                  threadId: input.threadId,
                  run: { ...run, id: input.runId, userMessageId: "" },
                  timedOut: false,
                } as never),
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
        id: ScheduledTaskId.make("task:quota"),
        title: "Quota bookkeeping",
        prompt: "Update the notes",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: ThreadId.make("thread:quota"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      if (outcome.heldWarning) {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
          last_run_error = 'A previous occurrence is held in the thread queue. Resume or remove it to run this task again.'
          WHERE task_id = ${task.id}`;
      }
      const failed = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.lastRunError === outcome.error),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.succeed(ended, undefined);
      const recorded = Option.getOrUndefined(yield* Fiber.join(failed));
      assert.equal(recorded?.lastRunError, outcome.error);
      assert.equal(recorded?.runCount, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a one-time task is removed once its turn completes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:test");
    const ended = yield* Deferred.make<void>();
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
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) => ({ runs: [{ ...run, userMessageId }] }) as never,
              ),
            waitForThread: (input) =>
              Deferred.await(ended).pipe(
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
        id: ScheduledTaskId.make("task:once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId: ThreadId.make("thread:once"),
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
      yield* Deferred.succeed(ended, undefined);
      yield* Fiber.join(gone);
      assert.lengthOf((yield* service.list()).tasks, 0);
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
      const { task: mixed } = yield* service.upsert({ ...edit, openItemsCustomSources: [renamed] });
      assert.deepEqual(mixed.openItemsCustomSources, [renamed]);
      assert.deepEqual(mixed.openItemsSources, ["jira"]);
      assert.strictEqual(mixed.openItemsCustomRevision, 2);
      assert.deepEqual(yield* claims, []);
      yield* Deferred.succeed(finishLaunch, undefined);
      yield* TestClock.adjust(0);
      assert.isFalse(yield* Deferred.isDone(sending));
      yield* Fiber.join(running);
      yield* service.upsert(edit).pipe(Effect.flip);

      // Once the verified send has begun, an edit must not commit until it is queued.
      const run = yield* service.runNow({ id: mixed.id }).pipe(Effect.forkChild);
      yield* Deferred.await(sending);
      const clear = yield* service
        .upsert({ ...input, openItemsCustomSources: [], openItemsCustomRevision: 2 })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust(0);
      assert.isUndefined(clear.pollUnsafe());
      yield* Deferred.succeed(queued, undefined);
      yield* Fiber.join(run);
      yield* Fiber.join(clear);
      const [cleared] = (yield* service.list()).tasks;
      assert.isDefined(cleared);
      assert.deepEqual(cleared.openItemsCustomSources, []);
      assert.strictEqual(cleared.openItemsCustomRevision, 3);
      yield* service.upsert(input).pipe(Effect.flip);
      yield* service.upsert({ ...edit, openItemsCustomRevision: 3 }).pipe(Effect.flip);
      assert.deepEqual((yield* service.list()).tasks, [cleared]);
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
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) => ({ runs: [{ ...run, userMessageId }] }) as never,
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

it.effect("a bound run follows its thread when promotion moves it mid-send", () =>
  Effect.gen(function* () {
    const scratch = ProjectId.make("project:scratch");
    const promoted = ProjectId.make("project:promoted");
    const sends = yield* Ref.make<Array<{ projectId: ProjectId; commandId: string }>>([]);
    // Saving reads it first. Then the rebind lands, and the promotion commits between the shell
    // read and the retry.
    const shellProjects = yield* Ref.make([promoted, scratch, promoted]);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) =>
              Ref.updateAndGet(sends, (all) => [
                ...all,
                { projectId: input.projectId, commandId: input.commandId },
              ]).pipe(
                Effect.flatMap((all) =>
                  all.length < 3
                    ? Effect.fail(
                        new ThreadManagementService.ThreadManagementThreadNotFoundError({
                          projectId: input.projectId,
                          threadId: input.threadId,
                        }),
                      )
                    : Effect.succeed({} as never),
                ),
              ),
            getThreadShell: () =>
              Ref.modify(shellProjects, ([next, ...rest]) => [threadShell(next ?? promoted), rest]),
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
      const threadId = ThreadId.make("thread:promoted-during-run");
      const { task } = yield* service.upsert({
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
      });

      const result = yield* service.runNow({ id: task.id });

      assert.equal(result.threadId, threadId);
      const attempts = yield* Ref.get(sends);
      assert.deepEqual(
        attempts.map((attempt) => attempt.projectId),
        [promoted, scratch, promoted],
      );
      assert.equal(new Set(attempts.map((attempt) => attempt.commandId)).size, 1);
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
      const { task } = yield* service.upsert(input);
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

it.effect("a fresh-session task launches one thread, then starts each later run fresh in it", () =>
  Effect.gen(function* () {
    const launches = yield* Ref.make(0);
    const sends = yield* Ref.make<Array<{ threadId: ThreadId; freshContext?: boolean }>>([]);
    const launched = ThreadId.make("thread:fresh-session-task");
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.update(launches, (n) => n + 1).pipe(
                Effect.as({ threadId: launched, resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                deletedAt: null,
                archivedAt: null,
                projectId: ProjectId.make("project:test"),
              } as never),
            sendToThread: (input) =>
              Ref.update(sends, (all) => [
                ...all,
                {
                  threadId: input.threadId,
                  ...(input.freshContext === undefined ? {} : { freshContext: input.freshContext }),
                },
              ]).pipe(Effect.as({} as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("project:scratch") }),
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = {
        id: ScheduledTaskId.make("task:fresh-session"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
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
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.fail(
                new ThreadLaunchService.ThreadLaunchError({
                  operation: "resolve-project",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  cause: "Project no longer exists.",
                }),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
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
      assert.equal(task.lastRunError, "Project no longer exists.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses saving an enabled task above the policy ceiling", () =>
  Effect.gen(function* () {
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { maxRuntimeMode: "auto-accept-edits" },
          }),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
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
      const save = (enabled: boolean) =>
        service.upsert({
          id: ScheduledTaskId.make("task:above-ceiling"),
          title: "Nightly",
          prompt: "Check progress",
          enabled,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:test"),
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
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...bound, threadId: ThreadId.make("thread:bound") });
      // Nor when an edit omits the thread it stays bound to.
      yield* service.upsert(bound);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks a task's destination thread only when the destination changes", () =>
  Effect.gen(function* () {
    const project = ProjectId.make("project:test");
    const otherProject = ProjectId.make("project:other");
    const destination = ThreadId.make("thread:destination");
    const archivedAt = "2026-11-05T00:00:00.000Z";
    const shells = yield* Ref.make<ReadonlyMap<ThreadId, never>>(
      new Map([
        [destination, threadShell(project)],
        [ThreadId.make("thread:archived"), threadShell(project, { archivedAt })],
        [ThreadId.make("thread:deleted"), threadShell(project, { deletedAt: archivedAt })],
        [ThreadId.make("thread:other-project"), threadShell(otherProject)],
      ]),
    );
    const consumed = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          OpenItems.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Ref.get(shells).pipe(Effect.map((all) => all.get(threadId) ?? null)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({
            consume: () => Ref.update(consumed, (count) => count + 1).pipe(Effect.as("secret")),
          }),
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
      yield* Ref.update(shells, (all) =>
        new Map(all).set(destination, threadShell(project, { archivedAt })),
      );
      assert.equal((yield* save(destination)).task.threadId, destination);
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
