import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ARTIFACT_LIBRARY_PAGE_SIZE,
  ArtifactLibraryError,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { HermesDriver } from "@t3tools/provider-hermes/server";
import type { ProviderRemoteMediaReader } from "@t3tools/provider-core/server/driver";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { MinimumFreeBytes } from "./ArtifactFiles.ts";
import * as ArtifactLibrary from "./ArtifactLibrary.ts";

const { layerStores } = makePersistenceLayers();
const layerBase = Layer.mergeAll(
  layerStores,
  ServerSettings.layerTest(),
  ServerConfig.layerTest("/work", { prefix: "t3-artifact-library-" }),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));
const layerWorker = Layer.mergeAll(EventSink.layer, ProjectStore.layer).pipe(
  Layer.provideMerge(ArtifactLibrary.layer),
);
const layerTest = layerWorker.pipe(Layer.provideMerge(layerBase));
const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const threadId = ThreadId.make("source");
const projectId = ProjectId.make("project");
const run = makeRun(threadId, RunId.make("run"), now, { status: "running" });

const prepare = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make("create-project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: DateTime.formatIso(now),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Project",
      workspaceRoot: "/work",
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
    },
  });
  yield* sink.write({
    events: [
      threadCreatedEvent("thread", makeThread(threadId, now, { projectId })),
      runEvent("start", "run.created", run),
      messageUpdatedEvent(
        "request",
        makeMessage(threadId, run.userMessageId, now, {
          role: "user",
          runId: run.id,
          text: "Increase cache capacity",
        }),
      ),
    ],
  });
  return {
    sink,
    library: yield* ArtifactLibrary.ArtifactLibrary,
    settings: yield* ServerSettings.ServerSettingsService,
    sql: yield* SqlClient.SqlClient,
  };
});

const prepareDeliveries = Effect.gen(function* () {
  const { sink, library, settings, sql } = yield* prepare;
  const providerInstanceId = ProviderInstanceId.make("reports");
  const providerThreadId = ProviderThreadId.make("reports-thread");
  const provider = yield* HermesDriver.create({
    instanceId: providerInstanceId,
    displayName: "Reports",
    enabled: true,
    config: { ...HermesDriver.defaultConfig(), profileId: "/profile" },
    environment: [],
  }).pipe(
    Effect.provide(TestProviderHost.layer({ runBackgroundWork: false })),
    Effect.provideService(HostProcess.HomeDirectory, "/home/test"),
  );
  const remote = makeRun(threadId, RunId.make("remote"), now, {
    ordinal: 2,
    activeAttemptId: RunAttemptId.make("attempt-remote"),
    providerInstanceId,
    providerThreadId,
    modelSelection: { instanceId: providerInstanceId, model: "default" },
    status: "running",
  });
  const reply = (id: string, runId: RunId, streaming = false) => ({
    ...messageUpdatedEvent(
      id,
      makeMessage(threadId, MessageId.make(`answer-${runId}`), now, {
        runId,
        text: "MEDIA:/profile/cache/generated/images/chart.png",
        streaming,
      }),
    ),
    providerInstanceId,
    driver: provider.driverKind,
  });
  const completed = { ...remote, status: "completed" as const, completedAt: now };
  const queued = sql<{
    id: string;
  }>`SELECT run_id AS id FROM artifact_pending_deliveries ORDER BY run_id`;
  yield* sink.write({
    events: [
      providerThreadUpdatedEvent(
        "provider",
        makeProviderThread(threadId, providerThreadId, now, {
          driver: provider.driverKind,
          providerInstanceId,
        }),
      ),
    ],
  });
  const online = (
    resolveDeliveries: NonNullable<ProviderRemoteMediaReader["resolveDeliveries"]>,
  ) => ({
    ...provider,
    remoteMedia: { ...provider.remoteMedia!, targetKey: "https://hermes.test", resolveDeliveries },
  });
  return { sink, library, settings, sql, provider, remote, reply, completed, queued, online };
});

it.effect(
  "queues remote deliveries once when the final reply and successful run arrive in either order",
  () =>
    Effect.gen(function* () {
      const { sink, library, settings, provider, remote, reply, completed, queued, online } =
        yield* prepareDeliveries;
      yield* library.setDeliveryProviders([provider]);
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      assert.isFalse(library.capturesFile(runEvent("running", "run.updated", remote)));
      assert.isFalse(
        library.capturesFile(runEvent("failed", "run.updated", { ...completed, status: "failed" })),
      );
      yield* sink.write({
        events: [
          runEvent("remote-start", "run.created", remote),
          reply("fragment", remote.id, true),
          runEvent("finish", "run.updated", completed),
        ],
      });
      assert.deepStrictEqual(yield* queued, []);
      yield* sink.write({ events: [reply("late-reply", remote.id)] });
      assert.deepStrictEqual(yield* queued, [{ id: remote.id }]);

      const next = { ...remote, id: RunId.make("second"), ordinal: 3 };
      yield* sink.write({
        events: [
          reply("replayed-reply", remote.id),
          runEvent("second-start", "run.created", next),
          reply("second-reply", next.id),
        ],
      });
      assert.deepStrictEqual(yield* queued, [{ id: remote.id }]);
      yield* sink.write({
        events: [
          runEvent("second-finish", "run.updated", {
            ...next,
            status: "completed",
            completedAt: now,
          }),
        ],
      });
      assert.deepStrictEqual(yield* queued, [{ id: remote.id }, { id: next.id }]);

      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const bytes = new TextEncoder().encode("report body");
      let reads = 0;
      yield* library.setDeliveryProviders([
        online((input) =>
          Effect.sync(() => {
            assert.equal(input.attemptId, remote.activeAttemptId);
            assert.equal(input.threadId, threadId);
            if (input.runId === next.id) return [];
            return [
              { path: "/profile/cache/generated/missing.pdf", read: Effect.succeed(null) },
              {
                path: "/profile/cache/generated/images/chart.png",
                read: Effect.gen(function* () {
                  reads++;
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(resume);
                  return bytes;
                }),
              },
            ];
          }),
        ),
      ]);
      yield* Deferred.await(started);
      const manual = yield* library.save({
        threadId,
        runId: run.id,
        operationId: "while-downloading",
        source: { kind: "content", name: "independent.md", text: "Independent" },
      });
      yield* Deferred.succeed(resume, undefined);
      yield* library.drain;
      assert.deepStrictEqual(yield* queued, []);
      const items = (yield* library.list({ threadId, kind: "artifact" })).items;
      assert.lengthOf(items, 2);
      const saved = items.find((item) => item.id !== manual.id)!;
      assert.equal(saved.fileName, "chart.png");
      assert.equal(saved.messageId, "answer-remote");
      assert.equal(saved.updatedAt, DateTime.formatIso(now));
      assert.deepEqual((yield* library.asset(saved, yield* library.assetGeneration)).bytes, bytes);
      yield* sink.write({ events: [reply("duplicate", remote.id)] });
      yield* library.drain;
      assert.equal(reads, 1);
      yield* library.manage({ action: "delete", id: saved.id, version: 1, versions: [1] });
      yield* sink.write({ events: [reply("after-delete", remote.id)] });
      yield* library.drain;
      assert.equal(reads, 1);
      assert.deepEqual(
        (yield* library.list({ threadId })).items.map((item) => item.id),
        [manual.id],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "discards a download across disable and re-enable, then removes the fresh copy on rollback",
  () =>
    Effect.gen(function* () {
      const { library, sink, settings, completed, reply, online } = yield* prepareDeliveries;
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let reads = 0;
      yield* library.setDeliveryProviders([
        online(() =>
          Effect.succeed([
            {
              path: "/profile/cache/generated/report.pdf",
              read: Effect.gen(function* () {
                if (++reads > 1) return new Uint8Array([2]);
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(resume);
                return new Uint8Array([1]);
              }),
            },
          ]),
        ),
      ]);
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      yield* sink.write({
        events: [runEvent("new", "run.created", completed), reply("answer", completed.id)],
      });
      yield* Deferred.await(started);
      yield* settings.updateSettings({ enableArtifactLibrary: false });
      assert.equal((yield* Effect.flip(library.list({ threadId }))).code, "library_disabled");
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      assert.isEmpty((yield* library.list({ threadId })).items);
      yield* Deferred.succeed(resume, undefined);
      yield* library.drain;
      const { items } = yield* library.list({ threadId });
      assert.lengthOf(items, 1);
      assert.deepEqual(
        (yield* library.asset(items[0]!, yield* library.assetGeneration)).bytes,
        new Uint8Array([2]),
      );
      yield* sink.write({
        events: [runEvent("rollback", "run.updated", { ...completed, status: "rolled_back" })],
      });
      yield* library.drain;
      assert.isEmpty((yield* library.list({ threadId })).items);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("prioritizes a live delivery over history and imports every page exactly once", () =>
  Effect.gen(function* () {
    const { sink, library, settings, provider, completed, reply, online, sql } =
      yield* prepareDeliveries;
    const history = Array.from({ length: 65 }, (_, i) =>
      RunId.make(`archive-${String(i + 1).padStart(3, "0")}`),
    );
    yield* sink.write({
      events: history.flatMap((id, index) => [
        runEvent(`start-${id}`, "run.created", { ...completed, id, ordinal: index + 2 }),
        reply(`message-${id}`, id),
      ]),
    });
    yield* library.setDeliveryProviders([provider]);
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    yield* sink.write({
      events: [
        runEvent("new-run", "run.created", { ...completed, ordinal: history.length + 2 }),
        reply("new-reply", completed.id),
      ],
    });
    const seen: string[] = [];
    yield* library.setDeliveryProviders([
      online((input) =>
        Effect.sync(() => {
          seen.push(input.runId);
          return [];
        }),
      ),
    ]);
    yield* library.drain;
    assert.equal(seen[0], completed.id);
    assert.sameMembers(seen.slice(1), history);
    assert.deepEqual(yield* sql`SELECT delivery_after FROM artifact_library_state`, [
      { delivery_after: null },
    ]);
    yield* library.drain;
    assert.lengthOf(seen, history.length + 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("resumes an interrupted history import and only catches up the disabled interval", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const bytes = new TextEncoder().encode("original bytes");
    const saved = yield* Effect.gen(function* () {
      const { library, sink, settings, sql, completed, reply, online, queued } =
        yield* prepareDeliveries;
      yield* sink.write({
        events: [runEvent("old-run", "run.created", completed), reply("old-reply", completed.id)],
      });
      const provider = online((input) =>
        Effect.sync(() => {
          seen.push(input.runId);
          const root = "/profile/cache/generated/";
          return ["chart.png", "expired.pdf", "report.pdf"].map((name) => ({
            path: root + name,
            read: Effect.succeed(name === "expired.pdf" ? null : bytes),
          }));
        }),
      );
      yield* library.setDeliveryProviders([provider]);
      yield* library.drain;
      assert.isEmpty(seen);
      yield* sql`CREATE TEMP TRIGGER stop_import BEFORE UPDATE OF delivery_after ON artifact_library_state
        WHEN OLD.delivery_after IS NOT NULL BEGIN SELECT RAISE(ABORT, 'interrupted'); END`;
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* Effect.flip(library.drain);
      assert.isEmpty(yield* queued);
      assert.deepEqual(yield* sql`SELECT delivery_after FROM artifact_library_state`, [
        { delivery_after: "" },
      ]);
      assert.isEmpty(seen);
      yield* sql`DROP TRIGGER stop_import`;
      yield* library.drain;
      assert.deepEqual(seen, [completed.id]);
      const items = (yield* library.list({ threadId, kind: "artifact" })).items;
      assert.sameMembers(
        items.map((item) => item.fileName),
        ["chart.png", "report.pdf"],
      );
      assert.equal(items[0]?.updatedAt, DateTime.formatIso(now));
      yield* settings.updateSettings({ enableArtifactLibrary: false });
      const next = { ...completed, id: RunId.make("another"), ordinal: 3 };
      yield* sink.write({
        events: [runEvent("during-off", "run.created", next), reply("during-off-reply", next.id)],
      });
      assert.isEmpty(yield* queued);
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      assert.deepEqual(seen, [completed.id, next.id]);
      assert.isEmpty(yield* sql`SELECT * FROM artifact_delivery_gaps`);
      return { items, provider };
    }).pipe(Effect.provide(Layer.fresh(layerWorker)), Effect.scoped);
    yield* Effect.gen(function* () {
      const library = yield* ArtifactLibrary.ArtifactLibrary;
      yield* library.drain;
      assert.lengthOf((yield* library.list({ threadId })).items, 4);
      for (const item of saved.items) {
        assert.deepEqual((yield* library.asset(item, yield* library.assetGeneration)).bytes, bytes);
      }
      yield* library.setDeliveryProviders([saved.provider]);
      yield* library.drain;
      assert.lengthOf(seen, 2);
    }).pipe(Effect.provide(Layer.fresh(layerWorker)), Effect.scoped);
  }).pipe(Effect.provide(layerBase)),
);

it.effect("bounds historical retries while live deliveries can recover after a longer outage", () =>
  Effect.gen(function* () {
    const { sink, library, settings, online, completed, reply, queued } = yield* prepareDeliveries;
    yield* sink.write({
      events: [runEvent("older", "run.created", completed), reply("old", completed.id)],
    });
    let attempts = 0;
    let savedReads = 0;
    let available = false;
    yield* library.setDeliveryProviders([
      online(() =>
        Effect.succeed([
          {
            path: "/profile/cache/generated/offline.pdf",
            read: Effect.suspend(() => {
              attempts++;
              if (available) return Effect.succeed(new Uint8Array([4, 5, 6]));
              return Effect.fail(
                new ArtifactLibraryError({ code: "unavailable", message: "offline" }),
              );
            }),
          },
          {
            path: "/profile/cache/generated/chart.png",
            read: Effect.sync(() => {
              savedReads++;
              return new Uint8Array([1, 2, 3]);
            }),
          },
        ]),
      ),
    ]);
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    yield* library.drain;
    assert.equal(attempts, 1);
    assert.lengthOf(yield* queued, 1);
    for (let i = 0; i < 3; i++) {
      yield* TestClock.adjust("1 minute");
      yield* library.drain;
    }
    assert.equal(attempts, 3);
    assert.equal(savedReads, 1);
    assert.isEmpty(yield* queued);

    yield* sink.write({ events: [reply("live-reply", completed.id)] });
    yield* library.drain;
    for (let i = 0; i < 2; i++) {
      yield* TestClock.adjust("1 minute");
      yield* library.drain;
    }
    assert.equal(attempts, 6);
    assert.lengthOf(yield* queued, 1);
    available = true;
    yield* TestClock.adjust("1 minute");
    yield* library.drain;
    assert.isEmpty(yield* queued);
    assert.equal(savedReads, 1);
    assert.lengthOf((yield* library.list({ threadId })).items, 2);
  }).pipe(Effect.provide(layerTest)),
);

const plan = (id: string, markdown: string, streaming = false, item = "item") =>
  turnItemUpdatedEvent(
    id,
    makeTurnItem(threadId, TurnItemId.make(item), now, {
      type: "proposed_plan",
      planId: PlanId.make("plan"),
      runId: run.id,
      markdown,
      streaming,
    }),
  );

it.effect("rejects duplicate creates, untrusted copies and concurrent stale revisions", () =>
  Effect.gen(function* () {
    const { library, settings, sql, sink } = yield* prepare;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    const request = {
      threadId,
      runId: run.id,
      operationId: "new-document",
      source: { kind: "content" as const, name: "capacity-report.md", text: "# Initial report" },
    };
    const created = yield* library.save(request);
    const duplicate = yield* Effect.flip(
      library.save({
        ...request,
        operationId: "new-again",
        source: { ...request.source, name: "capacity_report.md", text: "Updated report" },
      }),
    );
    assert.equal(duplicate.code, "duplicate_candidates");
    assert.deepEqual(
      duplicate.candidates?.map((item) => item.id),
      [created.id],
    );
    const separate = yield* library.save({
      ...request,
      operationId: "new-again",
      createSeparately: true,
    });
    assert.notEqual(separate.id, created.id);
    assert.equal(
      (yield* Effect.flip(
        library.save({
          ...request,
          operationId: "copy",
          createSeparately: true,
          from: { id: created.id, version: 1, projectId: ProjectId.make("another") },
        }),
      )).code,
      "not_found",
    );
    assert.equal(
      (yield* Effect.flip(
        library.manage({
          id: created.id,
          version: 1,
          versions: [1],
          action: "approve",
        }),
      )).code,
      "invalid_source",
    );
    const update = { ...request, id: created.id, baseVersion: 1 };
    assert.equal(
      (yield* Effect.flip(
        library.save({ ...update, operationId: "old", expectedGeneration: "previous" }),
      )).code,
      "library_disabled",
    );
    assert.equal(
      (yield* Effect.flip(
        library.save({ ...update, operationId: "wrong-run", runId: RunId.make("other") }),
      )).code,
      "not_found",
    );
    assert.equal(
      (yield* Effect.flip(
        library.save({
          ...update,
          operationId: "project-changed",
          expectedProjectId: ProjectId.make("old-project"),
        }),
      )).code,
      "not_found",
    );
    yield* sql`CREATE TRIGGER reject_test_receipt BEFORE INSERT ON artifact_save_receipts
      WHEN NEW.operation_id='interrupt' BEGIN SELECT RAISE(ABORT,'interrupted'); END`;
    assert.equal(
      (yield* Effect.flip(
        library.save({
          ...update,
          operationId: "interrupt",
          source: { ...request.source, text: "This edit was never committed" },
        }),
      )).code,
      "unavailable",
    );
    yield* library.drain;
    assert.deepEqual((yield* library.read({ id: created.id })).versions, [1]);
    assert.isEmpty(yield* sql`SELECT row_id FROM artifact_library_cleanup`);
    const competitor = makeRun(ThreadId.make("competing"), RunId.make("other-agent"), now, {
      status: "running",
    });
    yield* sink.write({
      events: [
        threadCreatedEvent("competing-thread", makeThread(competitor.threadId, now, { projectId })),
        runEvent("competing-run", "run.created", competitor),
        messageUpdatedEvent(
          "competing-message",
          makeMessage(competitor.threadId, competitor.userMessageId, now, {
            role: "user",
            runId: competitor.id,
          }),
        ),
      ],
    });
    const attempts = yield* Effect.forEach(
      [run, competitor],
      (actor) =>
        library
          .save({
            ...update,
            operationId: actor.id,
            threadId: actor.threadId,
            runId: actor.id,
            source: { ...request.source, text: actor.id },
          })
          .pipe(
            Effect.match({ onFailure: (error) => error.code, onSuccess: (item) => item.version }),
          ),
      { concurrency: 2 },
    );
    assert.sameMembers(attempts, [2, "version_conflict"]);
    const read = yield* library.read({ id: created.id }, projectId, true);
    assert.deepEqual(read.versions, [1, 2]);
    const winner = attempts[0] === 2 ? run : competitor;
    assert.equal(read.markdown, winner.id);
    assert.equal(read.item.messageId, winner.userMessageId);
    assert.equal(read.item.threadId, winner.threadId);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id=${run.id}`;
    assert.equal((yield* Effect.flip(library.save(request))).code, "not_found");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the exact approved draft across agent updates, retries and a restore", () =>
  Effect.gen(function* () {
    const { library, settings, sink, sql } = yield* prepare;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    const other = ThreadId.make("second");
    const implement = makeRun(other, RunId.make("implement"), now, {
      status: "running",
      sourcePlanRef: { threadId, planId: PlanId.make("plan") },
    });
    yield* sink.write({
      events: [threadCreatedEvent("new-thread", makeThread(other, now, { projectId }))],
    });
    for (let version = 1; version <= 10; version++) {
      const markdown = "# Capacity plan " + version;
      yield* sink.write({ events: [plan("v" + version, markdown)] });
      if (version === 8) {
        yield* sink.write({
          events: [
            runEvent("implement-start", "run.created", implement),
            {
              id: EventId.make("plan-complete"),
              type: "plan.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: PlanId.make("plan"),
                threadId,
                runId: run.id,
                nodeId: NodeId.make("plan-node"),
                kind: "proposed_plan",
                status: "completed",
                markdown,
              },
            },
            messageUpdatedEvent(
              "explicit",
              makeMessage(other, implement.userMessageId, now, {
                role: "user",
                runId: implement.id,
                text: "Implement it.",
              }),
            ),
          ],
        });
      }
    }
    yield* library.drain;
    const [head] = (yield* library.list({ projectId })).items;
    const id = head!.id;
    const drafts = yield* library.read({ id });
    assert.deepEqual(drafts.approvedVersions, []);
    const approval = { id, version: 8, versions: drafts.versions!, action: "approve" as const };
    yield* library.manage(approval);
    assert.deepEqual((yield* library.read({ id })).approvedVersions, [8]);
    yield* library.manage({ ...approval, action: "unapprove" });
    assert.deepEqual((yield* library.read({ id })).approvedVersions, []);
    yield* library.manage(approval);
    const next = {
      id,
      baseVersion: 10,
      threadId: other,
      runId: implement.id,
      operationId: "save-11",
      source: { kind: "content" as const, name: "capacity.md", text: "New draft" },
    };
    assert.equal((yield* library.save(next)).version, 11);
    assert.equal(
      (yield* Effect.flip(library.manage({ ...approval, action: "unapprove" }))).code,
      "version_conflict",
    );
    const stale = yield* Effect.flip(library.save({ ...next, operationId: "stale" }));
    assert.equal(stale.code, "version_conflict");
    assert.equal(stale.currentVersion, 11);
    assert.equal(
      (yield* library.save({ ...next, operationId: "same", baseVersion: 11 })).version,
      11,
    );
    assert.equal(
      (yield* Effect.flip(
        library.save({
          threadId: other,
          operationId: "restore-current",
          source: { kind: "restore", id, version: 11, baseVersion: 11 },
        }),
      )).code,
      "invalid_source",
    );
    const restore = {
      threadId: other,
      operationId: "restore",
      source: { kind: "restore" as const, id, version: 7, baseVersion: 11 },
    };
    assert.equal((yield* library.save(restore)).version, 12);
    assert.equal((yield* library.save(restore)).version, 12);
    assert.equal((yield* library.save(next)).version, 11);
    assert.equal(
      (yield* Effect.flip(library.save({ ...next, baseVersion: 11 }))).code,
      "operation_conflict",
    );
    const restored = yield* library.read({ id }, projectId);
    assert.equal(restored.markdown, "# Capacity plan 7");
    assert.equal(restored.item.threadId, other);
    assert.deepEqual(restored.approvedVersions, [8]);
    assert.isTrue((yield* library.read({ id, version: 8 })).item.approved);
    assert.isUndefined(restored.item.approved);
    assert.equal(
      (yield* Effect.flip(library.read({ id }, ProjectId.make("elsewhere")))).code,
      "not_found",
    );
    yield* sink.write({ events: [plan("again", "# Capacity plan 10")] });
    yield* library.drain;
    assert.equal((yield* library.read({ id })).item.version, 12);
    yield* sink.write({ events: [plan("continued", "# Another update")] });
    yield* library.drain;
    assert.equal((yield* library.read({ id })).item.version, 13);
    const fromOriginal = yield* library.save({
      threadId,
      operationId: "restore-at-source",
      source: { kind: "restore", id, version: 8, baseVersion: 13 },
    });
    assert.equal(fromOriginal.version, 14);
    assert.isUndefined(fromOriginal.approved);
    assert.equal(fromOriginal.turnItemId, "item");
    assert.notEqual(fromOriginal.sourceAvailable, false);
    assert.equal(restored.item.sourceAvailable, false);
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='2026-01-03T00:00:00.000Z' WHERE thread_id=${threadId}`;
    assert.deepEqual((yield* library.read({ id })).versions, [11, 12]);
    // A committed restore survives removal of the earlier draft's thread.
    assert.equal((yield* library.save(restore)).version, 12);
    assert.equal(
      (yield* Effect.flip(
        library.save({
          ...restore,
          operationId: "missing-old-revision",
          source: { ...restore.source, baseVersion: 12 },
        }),
      )).code,
      "not_found",
    );
    assert.equal(
      (yield* library.save({ ...next, operationId: "next", baseVersion: 12 })).version,
      15,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "groups body matches per visible revision and invalidates stale pages after nonmatching updates",
  () =>
    Effect.gen(function* () {
      const { library, settings, sink } = yield* prepare;
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      for (let version = 1; version <= 10; version++) {
        const body =
          version === 7
            ? "orchardwind --num-nodes\n" + "Detailed notes. ".repeat(50)
            : version === 3
              ? "cobalt"
              : "evergreen";
        yield* sink.write({
          events: [plan("update-" + version, `# Capacity plan ${version}\n${body}`)],
        });
      }
      yield* library.drain;
      const query = "orchardwind --num-nodes";
      const results = yield* library.list({ query });
      assert.lengthOf(results.items, 1);
      const [item] = results.items;
      assert.equal(item?.version, 10);
      assert.equal(item?.indexStatus, "full");
      assert.deepEqual(item?.matchedVersions, [7]);
      assert.notProperty(item!, "markdown");
      assert.notProperty(item!, "snippet");
      const preview = yield* library.read({ id: item!.id, version: 7, query });
      assert.include(preview.snippet!, "orchardwind");
      assert.equal(preview.item.version, 7);
      assert.isBelow(preview.snippet!.length, preview.markdown.length);
      assert.isEmpty((yield* library.list({ query: "orchardwind cobalt" })).items);
      assert.isEmpty((yield* library.list({ query: "---" })).items);
      yield* sink.write({ events: [plan("new", "Throughput\norchardwind", false, "other")] });
      yield* library.drain;
      const first = yield* library.list({ query: "orchardwind", limit: 1 });
      assert.equal(first.items[0]?.version, 1);
      assert.isString(first.nextCursor);
      const second = yield* library.list({
        query: "orchardwind",
        limit: 1,
        cursor: first.nextCursor!,
      });
      assert.equal(second.items[0]?.id, item!.id);
      assert.isNull(second.nextCursor);
      yield* sink.write({ events: [plan("update-11", "# Newest one\nno matching terms")] });
      yield* library.drain;
      assert.equal(
        (yield* Effect.flip(
          library.list({ query: "orchardwind", limit: 1, cursor: first.nextCursor! }),
        )).code,
        "cursor_expired",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "imports retained plans, snapshots active revisions before overwrite and checks current visibility on every read",
  () =>
    Effect.gen(function* () {
      const { sink, library, settings, sql } = yield* prepare;
      yield* sink.write({ events: [plan("old", "# Old draft")] });
      assert.equal((yield* Effect.flip(library.list({}))).code, "library_disabled");
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      const generation = yield* library.assetGeneration;
      assert.isTrue(library.isCurrentGeneration(generation));
      const old = (yield* library.list({ query: "increase cache" })).items;
      assert.equal(old.length, 1);
      const id = old[0]!.id;
      yield* sink.write({ events: [plan("stream", "# Partial", true)] });
      yield* sink.withProviderBatch(
        Effect.gen(function* () {
          yield* sink.write({ events: [plan("v2", "# More nodes")] });
          yield* sink.write({ events: [plan("v3", "# Larger disks")] });
        }),
      );
      yield* sink.write({ events: [plan("repeat", "# Larger disks")] });
      yield* library.drain;
      assert.equal((yield* library.read({ id, version: 1 })).markdown, "# Old draft");
      assert.equal((yield* library.read({ id, version: 2 })).markdown, "# More nodes");
      assert.equal((yield* library.read({ id })).item.version, 3);
      assert.equal((yield* library.list({ query: "Larger", projectId, threadId })).items.length, 1);
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = '2026-01-02' WHERE thread_id = ${threadId}`;
      assert.equal((yield* Effect.flip(library.read({ id }))).code, "not_found");
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${threadId}`;
      assert.equal((yield* library.read({ id })).markdown, "# Larger disks");
      yield* settings.updateSettings({ enableArtifactLibrary: false });
      assert.isFalse(library.isCurrentGeneration(generation));
      yield* library.drain;
      assert.equal((yield* Effect.flip(library.read({ id }))).code, "library_disabled");
      yield* sink.write({
        events: [runEvent("rollback", "run.updated", { ...run, status: "rolled_back" })],
      });
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      assert.isFalse(library.isCurrentGeneration(generation));
      assert.deepEqual((yield* library.list({})).items, []);
      assert.equal((yield* Effect.flip(library.read({ id }))).code, "not_found");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "finds technical headings and multiline requests without storing credentials in search metadata",
  () =>
    Effect.gen(function* () {
      const { sink, library, settings, sql } = yield* prepare;
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "technical-request",
            makeMessage(threadId, run.userMessageId, now, {
              role: "user",
              runId: run.id,
              text: [
                "Increase cache\tcapacity",
                "for the regional cluster. https://user:fakeurlvalue@example.test",
                "Authorization: Bearer fakebearervalue",
                'password="fakepass phrase"',
                "Deploy with ghp_fakesampletoken12345",
              ].join("\r\n"),
            }),
          ),
          plan("technical", "# Plan: CI/CD &amp; primary key in `ArtifactLibrary`"),
        ],
      });
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      const [item] = (yield* library.list({ query: "CI/CD primary key ArtifactLibrary" })).items;
      assert.equal(item?.title, "Plan: CI/CD & primary key in `ArtifactLibrary`");
      const results = yield* library.list({ query: "increase capacity regional cluster" });
      assert.equal(results.items[0]?.id, item?.id);
      yield* sink.write({ events: [plan("live", "# Token refresh: token=fakeheadingvalue")] });
      yield* library.drain;
      const [live] = (yield* library.list({ query: "token refresh" })).items;
      assert.equal(live?.version, 2);
      const rows = yield* sql`SELECT title,search_text FROM artifact_plan_versions`;
      assert.notMatch(JSON.stringify(rows), /fake|phrase|example\.test/iu);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "fences history before an immediate overwrite, and a fork cannot keep a deleted source visible",
  () =>
    Effect.gen(function* () {
      const { sink, library, settings, sql } = yield* prepare;
      yield* sink.write({ events: [plan("retained", "# Retained")] });
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* sink.write({ events: [plan("new", "# New")] });
      yield* library.drain;
      const [latest] = (yield* library.list({})).items;
      assert.equal(latest?.version, 2);
      assert.equal((yield* library.read({ id: latest!.id, version: 1 })).markdown, "# Retained");
      yield* settings.updateSettings({ enableArtifactLibrary: false });
      yield* sink.write({ events: [plan("while-off", "# Catch up")] });
      assert.equal((yield* sql`SELECT row_id FROM artifact_plan_versions`).length, 2);
      const fork = ThreadId.make("fork");
      yield* sink.write({
        events: [
          threadCreatedEvent(
            "fork",
            makeThread(fork, now, {
              projectId,
              forkedFrom: { type: "run", threadId, runId: run.id },
            }),
          ),
        ],
      });
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      assert.equal((yield* library.read({ id: latest!.id })).markdown, "# Catch up");
      assert.deepEqual((yield* library.list({ threadId: fork })).items, []);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-02' WHERE thread_id = ${threadId}`;
      yield* library.drain;
      assert.deepEqual((yield* library.list({})).items, []);
      assert.equal((yield* sql`SELECT row_id FROM artifact_plan_versions`).length, 0);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      assert.deepEqual(yield* fs.readDirectory(path.join(stateDir, "artifacts", "objects")), []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "reserves space for history and live writes, then recovers only matching sources on restart",
  () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const { sink, library, settings, sql } = yield* prepare;
        yield* sink.write({ events: [plan("old", "# Existing")] });
        yield* settings.updateSettings({ enableArtifactLibrary: true });
        yield* library.drain;
        yield* sink.write({
          events: [plan("live", "# Replacement"), plan("other", "# Another", false, "another")],
        });
        yield* library.drain;
        const page = yield* library.list({});
        assert.equal(page.failedCount, 3);
        assert.deepEqual(page.items, []);
        assert.equal(
          (yield* sql`SELECT row_id FROM artifact_plan_versions WHERE markdown IS NOT NULL`).length,
          0,
        );
      }).pipe(
        Effect.provide(Layer.fresh(layerWorker)),
        Effect.provideService(MinimumFreeBytes, Number.MAX_SAFE_INTEGER),
        Effect.scoped,
      );
      yield* Effect.gen(function* () {
        const library = yield* ArtifactLibrary.ArtifactLibrary;
        yield* library.drain;
        const page = yield* library.list({});
        assert.equal(page.failedCount, 1);
        assert.deepEqual(page.items.map((item) => item.title).sort(), ["Another", "Replacement"]);
        assert.equal(page.indexing, false);
      }).pipe(Effect.provide(Layer.fresh(ArtifactLibrary.layer)));
    }).pipe(Effect.provide(layerBase)),
);

it.effect(
  "does not re-import a source retained for a fork when it is deleted during installation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const linked = yield* Deferred.make<void>();
      const following = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const { sink, library, settings, sql } = yield* prepare;
        const fork = ThreadId.make("live-fork");
        yield* sink.write({
          events: [
            plan("completion", "# Draft"),
            threadCreatedEvent(
              "fork",
              makeThread(fork, now, {
                projectId,
                forkedFrom: { type: "run", threadId, runId: run.id },
              }),
            ),
          ],
        });
        yield* settings.updateSettings({ enableArtifactLibrary: true });
        yield* Deferred.await(linked);
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-02' WHERE thread_id = ${threadId}`;
        yield* Deferred.succeed(following, undefined);
        yield* library.drain;
        yield* settings.updateSettings({ enableArtifactLibrary: false });
        yield* library.drain;
        yield* settings.updateSettings({ enableArtifactLibrary: true });
        yield* library.drain;
        assert.equal(
          (yield* sql`SELECT 1 FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'item'`)
            .length,
          1,
        );
        assert.deepEqual(yield* sql`SELECT row_id FROM artifact_plan_versions`, []);
        const page = yield* library.list({});
        assert.deepEqual(page.items, []);
        assert.equal(page.failedCount, 0);
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        assert.deepEqual(yield* fs.readDirectory(path.join(stateDir, "artifacts", "objects")), []);
        assert.deepEqual(yield* fs.readDirectory(path.join(stateDir, "artifacts", "pending")), []);
      }).pipe(
        Effect.provide(layerWorker),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          link: (from, to) =>
            fs
              .link(from, to)
              .pipe(
                Effect.andThen(Deferred.succeed(linked, undefined)),
                Effect.andThen(Deferred.await(following)),
              ),
        }),
      );
    }).pipe(Effect.provide(layerBase)),
);

it.effect("a failed Library savepoint leaves the source command and thread projection intact", () =>
  Effect.gen(function* () {
    const { sink, library, settings, sql } = yield* prepare;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    yield* sql`CREATE TRIGGER abort_library BEFORE INSERT ON artifact_plan_versions
      WHEN NEW.markdown IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected capture failure'); END`;
    const committed = yield* sink.write({ events: [plan("source", "# Remains in chat")] });
    assert.equal(committed.length, 1);
    const [source] = yield* sql<{
      body: string;
    }>`SELECT json_extract(payload_json,'$.markdown') AS body
      FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'item'`;
    assert.equal(source?.body, "# Remains in chat");
    yield* library.drain;
    assert.equal((yield* library.list({})).failedCount, 1);
    assert.equal((yield* library.list({ threadId: ThreadId.make("other") })).failedCount, 0);
    yield* sql`UPDATE projection_projects SET archived_at = '2026-01-02' WHERE project_id = ${projectId}`;
    assert.equal((yield* library.list({})).failedCount, 0);
    yield* sql`UPDATE projection_projects SET archived_at = NULL WHERE project_id = ${projectId}`;
    yield* sql`DROP TRIGGER abort_library`;
    yield* settings.updateSettings({ enableArtifactLibrary: false });
    yield* library.drain;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    const page = yield* library.list({});
    assert.equal(page.failedCount, 0);
    assert.equal(page.items[0]?.title, "Remains in chat");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("retries activation after a failed pending-space check", () =>
  Effect.gen(function* () {
    const { library, settings, sql } = yield* prepare;
    yield* library.drain;
    yield* sql`ALTER TABLE artifact_plan_versions RENAME TO temporarily_unavailable`;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* Effect.exit(library.assetGeneration);
    yield* sql`ALTER TABLE temporarily_unavailable RENAME TO artifact_plan_versions`;
    yield* library.assetGeneration;
    const [state] = yield* sql`SELECT enabled FROM artifact_library_state`;
    assert.equal(state?.enabled, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reconciles a failed receipt immediately when collection is re-enabled", () =>
  Effect.gen(function* () {
    const { sink, library, settings, sql } = yield* prepare;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    yield* sql`CREATE TRIGGER abort_receipt BEFORE INSERT ON artifact_plan_versions
      BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END`;
    yield* sink.write({ events: [plan("source", "# Recovered")] });
    assert.equal((yield* Effect.flip(library.list({}))).code, "unavailable");
    yield* settings.updateSettings({ enableArtifactLibrary: false });
    yield* library.drain;
    yield* sql`DROP TRIGGER abort_receipt`;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    assert.equal((yield* library.list({})).items[0]?.title, "Recovered");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "binds each page cursor to its search and expires it on publication or a settings change",
  () =>
    Effect.gen(function* () {
      const { sink, library, settings, sql } = yield* prepare;
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      yield* sink.write({
        events: Array.from({ length: ARTIFACT_LIBRARY_PAGE_SIZE + 1 }, (_, index) =>
          plan(`event-${index}`, `# Design ${index}`, false, `item-${index}`),
        ),
      });
      yield* library.drain;
      const first = yield* library.list({ query: "design" });
      assert.equal(first.items.length, ARTIFACT_LIBRARY_PAGE_SIZE);
      assert.isString(first.nextCursor);
      const cursor = first.nextCursor!;
      const second = yield* library.list({ query: "design", cursor });
      assert.equal(second.items.length, 1);
      assert.equal(second.nextCursor, null);
      assert.isFalse(first.items.some(({ id }) => id === second.items[0]?.id));
      assert.equal(
        (yield* Effect.flip(library.list({ query: "disks", cursor }))).code,
        "cursor_expired",
      );
      yield* sink.write({ events: [plan("changed", "# Different", false, "item-0")] });
      yield* library.drain;
      assert.equal(
        (yield* Effect.flip(library.list({ query: "design", cursor }))).code,
        "cursor_expired",
      );
      const refreshed = yield* library.list({});
      assert.isString(refreshed.nextCursor);
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.handoff.state', 'departed')
        WHERE thread_id = ${threadId}`;
      assert.equal(
        (yield* Effect.flip(library.list({ cursor: refreshed.nextCursor! }))).code,
        "cursor_expired",
      );
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_remove(payload_json, '$.handoff') WHERE thread_id = ${threadId}`;
      const restored = yield* library.list({});
      assert.isString(restored.nextCursor);
      yield* settings.updateSettings({ enableArtifactLibrary: false });
      yield* library.drain;
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      assert.equal(
        (yield* Effect.flip(library.list({ cursor: restored.nextCursor! }))).code,
        "cursor_expired",
      );
      assert.deepEqual((yield* library.list({ query: "sign" })).items, []);
    }).pipe(Effect.provide(layerTest)),
);

const execution = (event: string, id: string, input: string, exitCode?: number, denied = false) =>
  turnItemUpdatedEvent(
    event,
    makeTurnItem(threadId, TurnItemId.make(id), DateTime.add(now, { seconds: 1 }), {
      type: "command_execution",
      runId: run.id,
      input,
      nativeItemRef: { driver: ProviderDriverKind.make("codex"), nativeId: id, strength: "strong" },
      ...(exitCode === undefined
        ? {}
        : {
            commandExecutionEvidence: exitCode === 0 ? ("succeeded" as const) : ("failed" as const),
          }),
      output: "output-canary-value",
      exitCode,
      ...(denied ? { toolNonExecutionKind: "denied" } : {}),
    }),
  );

it.effect(
  "finds confirmed live and historical commands by request, keeps repeated runs distinct and hides expired sanitization",
  () =>
    Effect.gen(function* () {
      const { sink, library, settings, sql } = yield* prepare;
      const cloud = "gcloud container clusters resize pool --num-nodes=5";
      yield* sink.write({
        events: [
          execution("past", "first", cloud, 0),
          execution("list", "list", "ls -la", 0),
          execution("script", "script", "kubectl get pods && cat canary", 0),
        ],
      });
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      const first = (yield* library.list({ kind: "command", query: "increase cache" })).items;
      assert.equal(first.length, 1);
      const id = first[0]!.id;
      const detail = yield* library.read({ id });
      assert.equal(detail.command, cloud);
      assert.equal(detail.request, "Increase cache capacity");
      assert.equal(detail.item.outcome, "succeeded");
      assert.equal(detail.item.exitCode, 0);
      assert.equal(detail.item.agent, "codex");
      yield* sink.write({ events: [execution("again", "second", cloud, 0)] });
      yield* sink.write({ events: [execution("replay", "second", cloud, 0)] });
      yield* sink.withProviderBatch(
        sink.write({
          events: [
            execution(
              "failed",
              "third",
              "az aks nodepool scale --name cache --password fakecanary",
              7,
            ),
            execution("unproven", "fourth", "gcloud neverRan"),
            execution("denied", "fifth", "gcloud neverRan", 0, true),
            execution("local", "local", "git status", 0),
            execution("masked", "masked", "kubectl --token fakecanary get pods", 0),
            plan("plan-command", "Setup"),
          ],
        }),
      );
      yield* library.drain;
      assert.lengthOf(yield* sql`SELECT id FROM artifact_commands`, 3);
      const page = yield* library.list({
        query: "cache",
        agent: "codex",
        kind: "command",
        limit: 2,
      });
      assert.equal(page.items.length, 2);
      assert.equal(page.items[0]?.outcome, "failed");
      assert.equal(page.items[0]?.redacted, true);
      const failed = yield* library.read({ id: page.items[0]!.id });
      assert.equal(failed.item.exitCode, 7);
      assert.include(failed.command!, "[redacted]");
      assert.isNotNull(page.nextCursor);
      assert.equal(
        (yield* library.list({
          kind: "command",
          query: "cache",
          agent: "codex",
          limit: 2,
          cursor: page.nextCursor!,
        })).items.length,
        1,
      );
      assert.equal(
        (yield* Effect.flip(library.list({ kind: "command", cursor: page.nextCursor! }))).code,
        "cursor_expired",
      );
      assert.lengthOf((yield* library.list({ kind: "artifact" })).items, 1);
      assert.lengthOf((yield* library.list({ query: "cache" })).items, 4);
      assert.lengthOf((yield* library.list({ agent: "other" })).items, 0);
      assert.lengthOf((yield* library.list({ from: "2026-02-01T00:00:00.000Z" })).items, 0);
      assert.lengthOf((yield* library.list({ to: "2025-12-01T00:00:00.000Z" })).items, 0);
      assert.notMatch(
        JSON.stringify(yield* sql`SELECT * FROM artifact_commands`),
        /fakecanary|output-canary|neverRan/,
      );
      yield* sql`UPDATE artifact_commands SET sanitizer_version=-1, command='old-terms' WHERE id=${id}`;
      yield* sql`INSERT INTO artifact_commands (item_id, thread_id, run_id, command, sanitizer_version)
        VALUES ('list', ${threadId}, ${run.id}, 'ls -la', 1)`;
      assert.equal((yield* Effect.flip(library.read({ id }))).code, "not_found");
      assert.lengthOf((yield* library.list({ kind: "command" })).items, 2);
      assert.lengthOf((yield* library.list({ kind: "command", query: "gcloud" })).items, 1);
      yield* library.drain;
      assert.equal((yield* library.read({ id })).command, cloud);
      assert.isEmpty(yield* sql`SELECT id FROM artifact_commands WHERE item_id='list'`);
      yield* sink.write({ events: [execution("revoked", "second", cloud, 0, true)] });
      yield* library.drain;
      assert.lengthOf((yield* library.list({ kind: "command", query: "gcloud" })).items, 1);
      yield* settings.updateSettings({ enableArtifactLibrary: false });
      yield* library.drain;
      yield* sink.write({
        events: [runEvent("remove", "run.updated", { ...run, status: "rolled_back" })],
      });
      assert.lengthOf(yield* sql`SELECT * FROM artifact_commands`, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "enriches one Monitor receipt through completion and removes a revoked source even with capture disabled",
  () =>
    Effect.gen(function* () {
      const { sink, library, settings, sql } = yield* prepare;
      const monitor = (event: string, outcome?: "unknown" | "failed", denied = false) =>
        turnItemUpdatedEvent(
          event,
          makeTurnItem(threadId, TurnItemId.make("monitor"), DateTime.add(now, { seconds: 4 }), {
            type: "dynamic_tool",
            toolName: "Monitor",
            input: { command: "az aks show --name staging" },
            runId: run.id,
            nativeItemRef: {
              driver: ProviderDriverKind.make("claudeAgent"),
              nativeId: "call",
              strength: "strong",
            },
            ...(outcome ? { commandExecutionEvidence: outcome } : {}),
            ...(denied ? { toolNonExecutionKind: "declined" } : {}),
          }),
        );
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* sink.write({ events: [monitor("unconfirmed")] });
      yield* library.drain;
      assert.isEmpty((yield* library.list({})).items);
      yield* sink.write({ events: [monitor("launched", "unknown")] });
      yield* library.drain;
      const [hit] = (yield* library.list({})).items;
      assert.equal(hit?.outcome, "unknown");
      yield* sink.write({ events: [monitor("finished", "failed")] });
      yield* library.drain;
      assert.equal((yield* library.read({ id: hit!.id })).item.outcome, "failed");
      assert.lengthOf((yield* library.list({})).items, 1);
      yield* settings.updateSettings({ enableArtifactLibrary: false });
      yield* library.drain;
      yield* sink.write({ events: [monitor("declined", "unknown", true)] });
      assert.isEmpty(yield* sql`SELECT * FROM artifact_commands`);
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      assert.isEmpty((yield* library.list({})).items);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "pauses command indexing before consuming chat's disk reserve and recovers from source after restart",
  () =>
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const checking = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let block = false;
      yield* Effect.gen(function* () {
        const { sink, library, settings, sql } = yield* prepare;
        yield* settings.updateSettings({ enableArtifactLibrary: true });
        yield* sink.write({
          events: [execution("paused", "reserve", "az aks show --name example", 0)],
        });
        yield* library.drain;
        const page = yield* library.list({ kind: "command" });
        assert.isEmpty(page.items);
        assert.equal(page.failedCount, 1);
        assert.equal((yield* library.list({ kind: "artifact" })).failedCount, 0);
        assert.equal((yield* library.list({ kind: "command", agent: "other" })).failedCount, 0);
        const [receipt] = yield* sql`SELECT command,request,command_words FROM artifact_commands`;
        assert.isNull(receipt?.command);
        assert.isNull(receipt?.request);
        assert.isNull(receipt?.command_words);
        yield* settings.updateSettings({ enableArtifactLibrary: false });
        yield* library.drain;
        block = true;
        yield* settings.updateSettings({ enableArtifactLibrary: true });
        yield* Deferred.await(checking);
        const rechecking = yield* library.list({ kind: "command" });
        yield* Deferred.succeed(resume, undefined);
        assert.equal(rechecking.failedCount, 0);
        assert.isTrue(rechecking.indexing);
      }).pipe(
        Effect.provide(Layer.fresh(layerWorker)),
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...base,
          get artifactLibraryEnabled() {
            return base.artifactLibraryEnabled ?? false;
          },
          withSettingsSnapshot: (use) =>
            Effect.gen(function* () {
              if (block) {
                yield* Deferred.succeed(checking, undefined);
                yield* Deferred.await(resume);
              }
              return yield* base.withSettingsSnapshot(use);
            }),
        }),
        Effect.provideService(MinimumFreeBytes, Number.MAX_SAFE_INTEGER),
        Effect.scoped,
      );
      yield* Effect.gen(function* () {
        const library = yield* ArtifactLibrary.ArtifactLibrary;
        yield* library.drain;
        const page = yield* library.list({ kind: "command", query: "increase cache" });
        assert.equal(page.failedCount, 0);
        assert.equal(page.items[0]?.title, "az aks show --name example");
      }).pipe(Effect.provide(Layer.fresh(ArtifactLibrary.layer)));
    }).pipe(Effect.provide(layerBase)),
);
