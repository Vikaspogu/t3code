import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  type ArtifactLibraryManageInput,
  type ArtifactLibraryItem,
  type ChatAttachment,
  MessageId,
  EventId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as DateTime from "effect/DateTime";

import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { safeFileName } from "./CommandSanitizer.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { docxFixture, docxParagraph } from "../../testkit/docxFixture.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import { attachmentStoragePaths } from "../attachmentPaths.ts";
import { createAttachmentId, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import removeAutoIndexedUploads from "../persistence/Migrations/204_RemoveAutoIndexedUploads.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeArtifactFiles, MinimumFreeBytes } from "./ArtifactFiles.ts";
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
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "artifact-checkout-" });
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
      workspaceRoot: workspace,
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
    fs,
    path,
    workspace,
    library: yield* ArtifactLibrary.ArtifactLibrary,
    settings: yield* ServerSettings.ServerSettingsService,
    sql: yield* SqlClient.SqlClient,
  };
});

it.effect("saves a committed response and replays a lost reply without creating another item", () =>
  Effect.gen(function* () {
    const { library, settings } = yield* prepare;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    const input = {
      operationId: "message-save",
      threadId,
      source: { kind: "message" as const, messageId: run.userMessageId },
    };
    const saved = yield* library.save(input);
    assert.equal((yield* library.save(input)).id, saved.id);
    assert.equal((yield* library.read({ id: saved.id })).markdown, "Increase cache capacity");
    assert.equal((yield* library.list({})).items.length, 1);
    assert.equal(
      (yield* Effect.flip(
        library.save({ ...input, source: { kind: "message", messageId: MessageId.make("other") } }),
      )).code,
      "operation_conflict",
    );
  }).pipe(Effect.provide(layerTest)),
);

const action = (item: ArtifactLibraryItem, action: ArtifactLibraryManageInput["action"]) => ({
  action,
  id: item.id,
  version: item.version,
  versions: [item.version],
});
const workspaceSave = (path: string, operationId = "checkout-report") => ({
  threadId,
  operationId,
  source: { kind: "workspace" as const, path },
});
const deletion = "2026-01-03T00:00:00.000Z";

it.effect("previews archived threads and side chats for deletion even when search is off", () =>
  Effect.gen(function* () {
    const { library, settings, sql, sink } = yield* prepare;
    const side = ThreadId.make("side");
    yield* sink.write({
      events: [
        threadCreatedEvent(
          "side-thread",
          makeThread(side, now, {
            projectId,
            lineage: {
              parentThreadId: threadId,
              rootThreadId: threadId,
              relationshipToParent: "fork",
              sideChat: true,
            },
          }),
        ),
      ],
    });
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.save({
      threadId,
      operationId: "test",
      source: { kind: "content", name: "draft.md", text: "Draft" },
    });
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=${deletion} WHERE thread_id=${threadId}`;
    for (const enabled of [true, false]) {
      if (!enabled) yield* settings.updateSettings({ enableArtifactLibrary: false });
      assert.deepEqual(yield* library.removal({ threadId }), { removed: 1, kept: 0, pending: 0 });
      assert.deepEqual(yield* library.removal({ threadId: side }), {
        removed: 0,
        kept: 0,
        pending: 0,
      });
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${deletion} WHERE thread_id IN (${threadId},${side})`;
    for (const id of [threadId, side])
      assert.equal((yield* Effect.flip(library.removal({ threadId: id }))).code, "not_found");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("withdraws invalid pending copies on rollback without blocking later deletion", () =>
  Effect.gen(function* () {
    const { settings, library, fs, path, sink, sql } = yield* prepare;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createAttachmentId(threadId, "html")!);
    const bytes = "<p>Proposal</p>";
    yield* fs.writeFileString(path.join(attachmentsDir, `${id}.html`), bytes);
    yield* sink.write({
      events: [
        messageUpdatedEvent(
          "proposal",
          makeMessage(threadId, MessageId.make("proposal"), now, {
            runId: run.id,
            attachments: [
              {
                id,
                type: "file",
                name: "proposal.html",
                mimeType: "text/html",
                sizeBytes: bytes.length,
              },
            ],
          }),
        ),
      ],
    });
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    const [item] = (yield* library.list({})).items;
    assert.equal(
      (yield* Effect.flip(library.manage(action(item!, "keep")))).code,
      "insufficient_space",
    );
    assert.equal((yield* library.removal({ threadId })).pending, 1);
    yield* settings.updateSettings({ enableArtifactLibrary: false });
    yield* sink.write({
      events: [runEvent("rollback", "run.updated", { ...run, status: "rolled_back" })],
    });
    assert.deepEqual(yield* library.removal({ threadId }), { kept: 0, removed: 0, pending: 0 });
    assert.deepEqual(yield* library.protectedAttachments([id]), []);
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${deletion} WHERE thread_id=${threadId}`;
    yield* sql`UPDATE projection_projects SET deleted_at=${deletion} WHERE project_id=${projectId}`;
  }).pipe(
    Effect.provide(layerWorker),
    Effect.provideService(MinimumFreeBytes, Number.MAX_SAFE_INTEGER),
    Effect.provide(layerBase),
  ),
);

it.effect(
  "keeps a workspace snapshot independent of its checkout, purges source metadata and collects once",
  () =>
    Effect.gen(function* () {
      const { library, settings, sql, workspace, fs, path } = yield* prepare;
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      const report = "Increase the pool by 2";
      yield* fs.writeFileString(path.join(workspace, "report.md"), report);
      const saved = yield* library.save(workspaceSave("report.md"));
      const other = yield* library.save({
        threadId,
        operationId: "report-copy",
        source: { kind: "content", name: "second.md", text: report },
      });
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const objects = path.join(stateDir, "artifacts", "objects");
      assert.lengthOf(yield* fs.readDirectory(objects), 1);
      assert.equal((yield* library.list({})).usage?.bytes, report.length);
      yield* fs.remove(path.join(workspace, "report.md"));
      yield* fs.remove(workspace, { recursive: true });
      assert.equal((yield* library.save(workspaceSave("report.md"))).id, saved.id);
      assert.equal((yield* library.read(saved)).markdown, report);
      yield* library.manage(action(saved, "keep"));
      yield* library.manage(action(saved, "unkeep"));
      yield* sql`UPDATE artifact_plan_versions SET title_words=NULL WHERE artifact_id=${saved.id}`;
      yield* library.manage(action(saved, "keep"));
      assert.deepEqual(yield* library.removal({ threadId }), { kept: 1, removed: 1, pending: 0 });
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=${deletion} WHERE thread_id=${threadId}`;
      assert.lengthOf((yield* library.list({})).items, 0);
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=NULL WHERE thread_id=${threadId}`;
      assert.lengthOf((yield* library.list({})).items, 2);
      yield* settings.updateSettings({ enableArtifactLibrary: false });
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${deletion} WHERE thread_id=${threadId}`;
      yield* library.drain;
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      assert.equal((yield* Effect.flip(library.read(other))).code, "not_found");
      const retained = yield* library.read(saved);
      assert.equal(retained.markdown, report);
      assert.equal(retained.item.sourceAvailable, false);
      assert.equal(retained.item.detached, true);
      assert.lengthOf((yield* library.list({ query: "report" })).items, 1);
      assert.notEqual(retained.item.threadId, threadId);
      assert.lengthOf((yield* library.list({ threadId })).items, 0);
      assert.lengthOf((yield* library.list({ projectId })).items, 1);
      yield* library.manage(action(saved, "delete"));
      yield* library.drain;
      assert.lengthOf(yield* fs.readDirectory(objects), 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!symlinksSupported)(
  "refuses traversal, links out of the checkout, secret paths and unsupported types without claiming anything",
  () =>
    Effect.gen(function* () {
      const { fs, path, workspace, settings, library, sql } = yield* prepare;
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      const outside = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(outside, "report.md"), "should never be read");
      yield* fs.symlink(outside, path.join(workspace, "linked"));
      for (const file of [".env.txt", "payload.exe", "secrets.json"])
        yield* fs.writeFileString(path.join(workspace, file), "unsafe");
      for (const file of [
        "../report.md",
        path.join(outside, "report.md"),
        "linked/report.md",
        ".env.txt",
        "payload.exe",
        "secrets.json",
        "https://example.org/report.md",
      ]) {
        assert.equal(
          (yield* Effect.flip(library.save(workspaceSave(file)))).code,
          "invalid_source",
        );
      }
      assert.lengthOf(yield* sql`SELECT * FROM artifact_save_receipts`, 0);
    }).pipe(Effect.provide(layerTest)),
);

const layerRender = HtmlRender.layer.pipe(
  Layer.provideMerge(ThreadViewers.layer),
  Layer.provide(PreviewBrowser.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(layerWorker),
);
it.effect(
  "a published page survives a restart without an echo, and publishing while disabled creates no receipt",
  () =>
    Effect.gen(function* () {
      const id = yield* Effect.gen(function* () {
        const { settings, library, sql } = yield* prepare;
        const render = yield* HtmlRender.HtmlRender;
        const publish = (title: string) =>
          render.publish({
            threadId,
            title,
            height: 160,
            localImages: false,
            html: "<p>Preview body</p>",
          });
        yield* publish("Not captured");
        assert.lengthOf(yield* sql`SELECT row_id FROM artifact_plan_versions`, 0);
        yield* settings.updateSettings({ enableArtifactLibrary: true });
        const reference = yield* publish("Capacity mockup");
        yield* library.drain;
        const rows = (yield* library.list({})).items;
        assert.lengthOf(rows, 1);
        const item = rows[0]!;
        assert.equal(item.sourceAvailable, false);
        assert.equal(item.fileName, "Capacity mockup.html");
        assert.equal(item.saveState, "saved");
        const old = yield* library.assetGeneration;
        assert.include(
          new TextDecoder().decode((yield* library.asset(item, old)).bytes),
          "Preview body",
        );
        yield* settings.updateSettings({ enableArtifactLibrary: false });
        assert.equal((yield* Effect.flip(library.asset(item, old))).code, "library_disabled");
        yield* settings.updateSettings({ enableArtifactLibrary: true });
        yield* library.drain;
        assert.equal((yield* Effect.flip(library.asset(item, old))).code, "not_found");
        return { item, reference };
      }).pipe(Effect.provide(Layer.fresh(layerRender)), Effect.scoped);
      yield* Effect.gen(function* () {
        const library = yield* ArtifactLibrary.ArtifactLibrary;
        yield* library.drain;
        assert.deepEqual(
          (yield* library.list({})).items.map((entry) => entry.id),
          [id.item.id],
        );
        const generation = yield* library.assetGeneration;
        assert.include(
          new TextDecoder().decode((yield* library.asset(id.item, generation)).bytes),
          "Preview body",
        );
        const config = yield* ServerConfig.ServerConfig;
        yield* library.manage(action(id.item, "delete"));
        yield* library.drain;
        assert.isNull(
          resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId: id.reference.attachmentId,
          }),
        );
      }).pipe(Effect.provide(Layer.fresh(layerWorker)), Effect.scoped);
    }).pipe(Effect.provide(layerBase)),
);

it.effect(
  "indexes only assistant attachments on import and live updates, deduplicates echoes and retains an independent copy",
  () =>
    Effect.gen(function* () {
      const { settings, library, fs, path, sink, sql } = yield* prepare;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const id = ChatAttachmentId.make(createAttachmentId(threadId, "html")!);
      const bytes = "<p>Weekly capacity</p>";
      const attachment = {
        id,
        type: "file" as const,
        name: "capacity.html",
        mimeType: "text/html",
        sizeBytes: bytes.length,
      };
      const message = (
        key: string,
        file: ChatAttachment,
        role: "assistant" | "user" = "assistant",
      ) =>
        messageUpdatedEvent(
          key,
          makeMessage(threadId, MessageId.make(key), now, {
            role,
            attachments: [file],
            runId: run.id,
          }),
        );
      const screenshot = ChatAttachmentId.make(createAttachmentId(threadId, "png")!);
      const upload = ChatAttachmentId.make(createAttachmentId(threadId, "html")!);
      yield* fs.writeFileString(path.join(attachmentsDir, `${id}.html`), bytes);
      yield* sink.write({
        events: [
          message("archived-message", attachment),
          message(
            "screenshot",
            {
              type: "image",
              id: screenshot,
              name: "input.png",
              mimeType: "image/png",
              sizeBytes: 42,
            },
            "user",
          ),
        ],
      });
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      assert.isEmpty(yield* library.protectedAttachments([screenshot]));
      const [saved] = (yield* library.list({})).items;
      assert.equal(saved?.messageId, "archived-message");
      yield* library.publishHtml({
        threadId,
        title: "Duplicate",
        attachmentId: id,
        sizeBytes: bytes.length,
      });
      const second = ChatAttachmentId.make(createAttachmentId(threadId, "html")!);
      yield* fs.writeFileString(path.join(attachmentsDir, `${second}.html`), bytes);
      yield* library.publishHtml({
        threadId,
        title: "Publish first",
        attachmentId: second,
        sizeBytes: bytes.length,
      });
      yield* sink.write({
        events: [
          message("upload", { ...attachment, id: upload }, "user"),
          message("live-message", { ...attachment, id: second }),
        ],
      });
      yield* library.drain;
      assert.isEmpty(yield* library.protectedAttachments([upload]));
      const all = (yield* library.list({})).items;
      assert.lengthOf(all, 2);
      assert.equal(all.find((item) => item.id !== saved!.id)?.messageId, "live-message");
      yield* library.manage(action(saved!, "keep"));
      yield* library.manage(action(saved!, "unkeep"));
      yield* library.drain;
      assert.equal((yield* library.list({})).usage?.bytes, bytes.length * 2);
      yield* library.manage(action(saved!, "keep"));
      assert.deepEqual(yield* library.protectedAttachments([id]), [id]);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${deletion} WHERE thread_id=${threadId}`;
      yield* fs.remove(path.join(attachmentsDir, `${id}.html`));
      yield* library.drain;
      const data = yield* library.asset(saved!, yield* library.assetGeneration);
      assert.equal(new TextDecoder().decode(data.bytes), bytes);
      assert.equal((yield* library.read(saved!)).item.messageId, undefined);
      assert.lengthOf((yield* library.list({})).items, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps a failed copy claimed through restart and lets only a verified retry or cancellation release it",
  () =>
    Effect.gen(function* () {
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const id = ChatAttachmentId.make(createAttachmentId(threadId, "html")!);
      const text = "<p>Saved even after restart</p>";
      const saved = yield* Effect.gen(function* () {
        const { library, settings, sql, fs, path } = yield* prepare;
        yield* fs.writeFileString(path.join(attachmentsDir, `${id}.html`), text);
        yield* settings.updateSettings({ enableArtifactLibrary: true });
        yield* library.publishHtml({
          threadId,
          attachmentId: id,
          title: "Capacity",
          sizeBytes: text.length,
        });
        yield* library.drain;
        const [item] = (yield* library.list({})).items;
        assert.equal(
          (yield* Effect.flip(library.manage(action(item!, "keep")))).code,
          "insufficient_space",
        );
        assert.deepEqual(yield* library.protectedAttachments([id]), [id]);
        assert.equal((yield* library.removal({ threadId })).pending, 1);
        yield* Effect.flip(
          sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${deletion} WHERE thread_id=${threadId}`,
        );
        yield* library.manage(action(item!, "cancel"));
        assert.equal((yield* library.removal({ threadId })).pending, 0);
        yield* Effect.flip(library.manage(action(item!, "keep")));
        // A process can die between recording the digest and installing its file.
        const files = yield* makeArtifactFiles();
        const digest = yield* files.hash(new TextEncoder().encode(text));
        yield* sql`UPDATE artifact_plan_versions SET digest=${digest} WHERE attachment_id=${id}`;
        return item!;
      }).pipe(
        Effect.provide(Layer.fresh(layerWorker)),
        Effect.provideService(MinimumFreeBytes, Number.MAX_SAFE_INTEGER),
        Effect.scoped,
      );
      yield* Effect.gen(function* () {
        const library = yield* ArtifactLibrary.ArtifactLibrary;
        yield* library.drain;
        assert.equal((yield* library.read(saved)).item.keepPending, true);
        yield* library.manage(action(saved, "retry"));
        assert.equal((yield* library.read(saved)).item.kept, true);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${deletion} WHERE thread_id=${threadId}`;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.remove(path.join(attachmentsDir, `${id}.html`), { force: true });
        assert.equal(
          new TextDecoder().decode(
            (yield* library.asset(saved, yield* library.assetGeneration)).bytes,
          ),
          text,
        );
      }).pipe(Effect.provide(Layer.fresh(layerWorker)), Effect.scoped);
    }).pipe(Effect.provide(layerBase)),
);
it.effect(
  "recovers an installed snapshot after a failed commit without rereading a removed workspace",
  () =>
    Effect.gen(function* () {
      const { settings, library, fs, workspace, path, sql } = yield* prepare;
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* fs.writeFileString(path.join(workspace, "report.md"), "Completed report");
      const input = workspaceSave("./report.md");
      yield* sql`CREATE TRIGGER fail_commit BEFORE UPDATE OF save_state ON artifact_plan_versions
      WHEN OLD.save_state='saving' AND NEW.save_state='saved'
      BEGIN SELECT RAISE(ABORT,'injected commit error'); END`;
      assert.equal((yield* Effect.flip(library.save(input))).code, "unavailable");
      assert.equal((yield* library.removal({ threadId })).pending, 1);
      yield* sql`DROP TRIGGER fail_commit`;
      yield* fs.remove(path.join(workspace, "report.md"));
      const saved = yield* library.save(input);
      assert.equal((yield* library.read(saved)).markdown, "Completed report");
      assert.equal((yield* library.removal({ threadId })).pending, 0);
      assert.equal((yield* library.list({})).items.length, 1);
    }).pipe(Effect.provide(layerTest)),
);
it.effect(
  "labels a saved URL as link only, never imports the target, and replays the same receipt",
  () =>
    Effect.gen(function* () {
      const { settings, library, sink } = yield* prepare;
      const messageId = MessageId.make("link");
      const url = "https://example.invalid/report.pdf";
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "link",
            makeMessage(threadId, messageId, now, { text: url, runId: run.id }),
          ),
        ],
      });
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      const input = {
        threadId,
        operationId: "link-1",
        source: { kind: "message" as const, messageId },
      };
      const result = yield* library.save(input);
      assert.equal(result.saveState, "linked");
      assert.equal((yield* library.read(result)).markdown, url);
      assert.equal((yield* library.save(input)).id, result.id);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("rolls back an aborted HTML publication without leaving a file or a receipt", () =>
  Effect.gen(function* () {
    const { settings, library, fs, sql } = yield* prepare;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const render = yield* HtmlRender.HtmlRender;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* sql`CREATE TRIGGER abort_publication AFTER INSERT ON artifact_plan_versions WHEN NEW.kind='html'
      BEGIN SELECT RAISE(ABORT,'publication cancelled'); END`;
    yield* Effect.flip(
      render.publish({
        threadId,
        title: "Incomplete",
        html: "<p>Not ready</p>",
        height: 100,
        localImages: false,
      }),
    );
    yield* library.drain;
    assert.lengthOf(yield* fs.readDirectory(attachmentsDir), 0);
    assert.lengthOf(yield* sql`SELECT * FROM artifact_plan_versions`, 0);
  }).pipe(Effect.provide(layerRender.pipe(Layer.provideMerge(layerBase)))),
);

it.effect(
  "retries a missing attachment, accounts for all Office sidecars, and releases only the last reference",
  () =>
    Effect.gen(function* () {
      const { settings, library, sink, sql, fs, path } = yield* prepare;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const id = ChatAttachmentId.make(createAttachmentId(threadId, "docx")!);
      const messageId = MessageId.make("report");
      const file = path.join(attachmentsDir, `${id}.docx`);
      const paths = attachmentStoragePaths(file);
      const [original, latest] = paths;
      const old = paths.at(-1)!;
      const document = docxFixture(docxParagraph("Seabreeze capacity"));
      const attachment = {
        id,
        type: "file" as const,
        name: "report.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: document.length,
      };
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "report",
            makeMessage(threadId, messageId, now, { runId: run.id, attachments: [attachment] }),
          ),
        ],
      });
      yield* library.drain;
      const [missing] = (yield* library.list({})).items;
      assert.equal(missing?.saveState, "missing");
      yield* fs.writeFile(original!, document);
      for (const target of [latest!, old]) yield* fs.writeFileString(target, "stale!");
      yield* library.manage(action(missing!, "retry"));
      yield* library.drain;
      const result = yield* library.list({});
      assert.equal(result.items[0]?.saveState, "saved");
      assert.equal(result.usage?.bytes, document.length + 12);
      assert.equal(result.items[0]?.indexStatus, "full");
      assert.equal((yield* library.list({ query: "seabreeze" })).items[0]?.id, missing?.id);
      assert.isEmpty((yield* library.list({ query: "stale" })).items);
      assert.include(
        (yield* library.read({ id: missing!.id, query: "seabreeze" })).snippet!,
        "Seabreeze",
      );
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id=${messageId}`;
      yield* library.drain;
      for (const target of [original!, latest!, old]) assert.isFalse(yield* fs.exists(target));
      assert.equal((yield* library.list({})).usage?.bytes, 0);
    }).pipe(Effect.provide(layerTest)),
);
it.effect("removes previously indexed uploads without deleting chat files or kept copies", () =>
  Effect.gen(function* () {
    const { settings, library, sink, fs, path, sql } = yield* prepare;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const uploads = ["reference.txt", "kept.txt"].map((name) => ({
      type: "file" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId, "txt")!),
      name,
      mimeType: "text/plain",
      sizeBytes: 6,
    }));
    const messageId = MessageId.make("uploads");
    yield* sink.write({
      events: [
        messageUpdatedEvent(
          "uploads",
          makeMessage(threadId, messageId, now, { role: "user", attachments: uploads }),
        ),
      ],
    });
    for (const { id, name } of uploads) {
      yield* fs.writeFileString(path.join(attachmentsDir, `${id}.txt`), "report");
      yield* sql`INSERT INTO artifact_plan_versions(
        thread_id,item_id,source_sequence,updated_at,size_bytes,artifact_id,version,title,
        kind,file_name,mime_type,attachment_id,message_id,search_text)
        VALUES (${threadId},'attachment:'||${id},0,${DateTime.formatIso(now)},6,lower(hex(randomblob(16))),1,
          ${name},'file',${name},'text/plain',${id},${messageId},replace(${name},'.',' '))`;
    }
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    const [uploaded] = (yield* library.list({ query: "reference" })).items;
    const [kept] = (yield* library.list({ query: "kept" })).items;
    assert.isDefined(uploaded);
    assert.isDefined(kept);
    yield* library.manage(action(kept!, "keep"));
    yield* removeAutoIndexedUploads;
    yield* library.drain;
    assert.equal((yield* Effect.flip(library.read(uploaded!))).code, "not_found");
    assert.isEmpty((yield* library.list({ query: "reference" })).items);
    assert.isTrue((yield* library.read(kept!)).item.kept);
    for (const { id } of uploads)
      assert.equal(yield* fs.readFileString(path.join(attachmentsDir, `${id}.txt`)), "report");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not reimport dismissed attachments or remove the original chat copy", () =>
  Effect.gen(function* () {
    const { settings, library, sink, fs, path } = yield* prepare;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createAttachmentId(threadId, "html")!);
    const file = path.join(attachmentsDir, `${id}.html`);
    yield* fs.writeFileString(file, "report");
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    const attachment = {
      id,
      type: "file" as const,
      name: "report.html",
      mimeType: "text/html",
      sizeBytes: 6,
    };
    yield* sink.write({
      events: [
        messageUpdatedEvent(
          "dismissed",
          makeMessage(threadId, MessageId.make("attached"), now, {
            runId: run.id,
            attachments: [attachment],
          }),
        ),
      ],
    });
    yield* library.drain;
    const [saved] = (yield* library.list({})).items;
    yield* library.manage(action(saved!, "delete"));
    yield* settings.updateSettings({ enableArtifactLibrary: false });
    yield* library.drain;
    yield* settings.updateSettings({ enableArtifactLibrary: true });
    yield* library.drain;
    assert.lengthOf((yield* library.list({})).items, 0);
    assert.equal(yield* fs.readFileString(file), "report");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers interrupted saves and reports a missing managed copy after restart", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const objects = path.join(stateDir, "artifacts", "objects");
    const interrupted = yield* Effect.gen(function* () {
      const { library, settings, sql } = yield* prepare;
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      const item = yield* library.save({
        threadId,
        operationId: "before-crash",
        source: { kind: "content", name: "report.md", text: "Before the crash" },
      });
      yield* sql`UPDATE artifact_plan_versions SET save_state='saving' WHERE artifact_id=${item.id}`;
      return item;
    }).pipe(Effect.provide(Layer.fresh(layerWorker)), Effect.scoped);
    const recover = Effect.gen(function* () {
      const library = yield* ArtifactLibrary.ArtifactLibrary;
      yield* library.drain;
      return (yield* library.list({})).items[0]!;
    }).pipe(Effect.provide(Layer.fresh(layerWorker)), Effect.scoped);
    const saved = yield* recover;
    assert.equal(saved.id, interrupted.id);
    assert.equal(saved.saveState, "saved");
    const [digest] = yield* fs.readDirectory(objects);
    yield* fs.remove(path.join(objects, digest!));
    const orphan = path.join(objects, "0".repeat(64));
    yield* fs.writeFileString(orphan, "Interrupted install");
    const gap = yield* recover;
    assert.equal(gap.saveState, "missing");
    assert.isFalse(yield* fs.exists(orphan));
  }).pipe(Effect.provide(layerBase)),
);

it("safeFileName keeps generated filenames intact while still redacting secrets", () => {
  const generated = "openai_codex_gpt-image-2-medium_20270101_074825_fa7da44f.png";
  assert.strictEqual(safeFileName(generated), generated);

  const preview = "morning-brief-2026-12-30-preview-Cb9JZPUI.html";
  assert.strictEqual(safeFileName(preview), preview);

  const withSecret = safeFileName("report_ghp_1234567890abcdefghijklmnopqrstuvwxyz.png");
  assert.isString(withSecret);
  assert.notInclude(withSecret!, "ghp_1234567890");
  assert.isTrue(withSecret!.endsWith(".png"));
  assert.notStrictEqual(withSecret, ".png");

  const secretOnly = safeFileName("ghp_1234567890abcdefghijklmnopqrstuvwxyz.png");
  assert.isNull(secretOnly);
  assert.strictEqual(safeFileName("password-reset-guide.pdf"), "password-reset-guide.pdf");
  assert.strictEqual(safeFileName("report password=example-value.png"), "report.png");
  assert.isNull(safeFileName("api_key=abc123.txt"));
  assert.isNull(safeFileName("sk_test_1234567890abcdef.png"));
  assert.isNull(safeFileName("xoxe-1234567890abcdef.png"));
  assert.strictEqual(
    safeFileName("report_wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY01.png"),
    "report.png",
  );
  assert.isNull(safeFileName("wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY01.png"));
});
