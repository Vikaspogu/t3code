import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { MinimumFreeBytes } from "./ArtifactFiles.ts";
import { rebuildArtifactSearch } from "./ArtifactIndexSchema.ts";
import * as ArtifactLibrary from "./ArtifactLibrary.ts";
import { sanitizerVersion } from "./CommandSanitizer.ts";

const base = Layer.mergeAll(
  makePersistenceLayers().layerDatabase,
  ServerSettings.layerTest({ enableArtifactLibrary: true }),
  ServerConfig.layerTest("/work", { prefix: "artifact-search-" }),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

const threadId = ThreadId.make("source");
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
    VALUES('p','Reports','/work','[]','2026-01-01','2026-01-01')`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,
    runtime_mode,interaction_mode,created_at,updated_at,payload_json)
    VALUES('source','p','Source','codex','approval-required','default','2026-01-01','2026-01-01','{}')`;
  return sql;
});
const save = (operationId: string, text: string) =>
  Effect.flatMap(ArtifactLibrary.ArtifactLibrary, (library) =>
    library.save({
      operationId,
      threadId,
      source: { kind: "content", name: operationId + ".md", text },
    }),
  );

it.effect("checks indexing progress without walking the project's tool history", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    const library = yield* ArtifactLibrary.ArtifactLibrary;
    yield* library.drain;
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    yield* library.list({ projectId: ProjectId.make("p") }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    const progress = statements.find(
      ([query]) => query.includes("AS pending") && query.includes("artifact_commands"),
    );
    assert.ok(progress);
    const [query, params] = progress;
    const plan = (yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params))
      .map((row) => row.detail)
      .join("\n");
    assert.include(plan, "artifact_waiting_command");
    assert.include(plan, "artifact_command_policy");
    assert.notInclude(plan, "orchestration_v2_projection_turn_items_thread_type_idx");
  }).pipe(Effect.provide(ArtifactLibrary.layer.pipe(Layer.provideMerge(base)))),
);

it.effect("keeps a thread's newest deliveries ahead of later imports and other threads", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    const library = yield* ArtifactLibrary.ArtifactLibrary;
    yield* library.drain;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,
      runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES('other','p','Other','codex','approval-required','default','2026-01-01','2026-01-01','{}')`;
    yield* sql`
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<12002)
      INSERT INTO artifact_plan_versions
        (project_id,thread_id,item_id,source_sequence,updated_at,size_bytes,artifact_id,version,title,kind,index_status)
      SELECT 'p', CASE WHEN n<=2002 THEN 'source' ELSE 'other' END, 'delivery:'||n,0,
        CASE WHEN n<=2 THEN '2026-02-01' WHEN n<=2002 THEN '2026-01-01' ELSE '2026-03-01' END,
        10,'file-'||n,1,'Report '||n,'file','metadata' FROM ids`;
    const page = yield* library.list({ threadId, kind: "artifact", limit: 2 });
    assert.sameMembers(
      page.items.map((item) => item.id),
      ["file-1", "file-2"],
    );
    assert.isString(page.nextCursor);
  }).pipe(Effect.provide(ArtifactLibrary.layer.pipe(Layer.provideMerge(base)))),
);

it.effect("pages eligible commands by execution time when history was imported out of order", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    const library = yield* ArtifactLibrary.ArtifactLibrary;
    yield* library.drain;
    yield* sql`
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<2002)
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,ordinal,type,status,updated_at,payload_json)
      SELECT 'item-'||n,'source',n,'command_execution','completed',
        CASE WHEN n<=2 THEN '2026-02-01' ELSE '2026-01-01' END,'{}' FROM ids`;
    yield* sql`INSERT INTO artifact_commands
        (id,item_id,thread_id,updated_at,command,sanitizer_version,indexed)
      SELECT 'cmd:'||ordinal,turn_item_id,thread_id,updated_at,'kubectl get pods',${sanitizerVersion},1
      FROM orchestration_v2_projection_turn_items ORDER BY ordinal`;
    yield* sql`INSERT INTO artifact_commands
        (item_id,thread_id,updated_at,command,sanitizer_version,indexed)
      VALUES('missing','source','2026-03-01','hidden',${sanitizerVersion},1)`;
    const input = { projectId: ProjectId.make("p"), limit: 1 };
    const first = yield* library.list(input);
    assert.equal(first.items[0]?.id, "cmd:2");
    assert.isString(first.nextCursor);
    const second = yield* library.list({ ...input, cursor: first.nextCursor! });
    assert.equal(second.items[0]?.id, "cmd:1");
    assert.isString(second.nextCursor);
  }).pipe(Effect.provide(ArtifactLibrary.layer.pipe(Layer.provideMerge(base)))),
);

it.effect(
  "withdraws body and command terms on removal without reusing keys or exposing sensitive lines",
  () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const library = yield* ArtifactLibrary.ArtifactLibrary;
      const original = yield* save(
        "first",
        "Café annual --num-nodes\nToken=fakehiddenvalue\norchard",
      );
      yield* library.drain;
      const [row] = yield* sql<{
        id: number;
      }>`SELECT rowid AS id FROM artifact_search WHERE artifact_search MATCH 'orchard'`;
      assert.ok(row);
      assert.lengthOf((yield* library.list({ query: "CAFE\u0301 --num-nodes" })).items, 1);
      assert.isEmpty((yield* library.list({ query: "fakehiddenvalue" })).items);
      assert.isEmpty((yield* library.list({ query: '"annual" OR *' })).items);
      assert.notInclude(
        (yield* library.read({ ...original, query: "annual" })).snippet!,
        "fakehiddenvalue",
      );
      yield* library.manage({ id: original.id, version: 1, versions: [1], action: "delete" });
      assert.isEmpty(
        yield* sql`SELECT rowid FROM artifact_search WHERE artifact_search MATCH 'orchard'`,
      );
      yield* save("second", "another body");
      yield* library.drain;
      assert.isEmpty((yield* library.list({ query: "orchard" })).items);
      const [newer] = yield* sql<{
        id: number;
      }>`SELECT rowid AS id FROM artifact_search WHERE artifact_search MATCH 'another'`;
      assert.isAbove(newer!.id, row.id);
      yield* sql`INSERT INTO artifact_commands(item_id,thread_id,sanitizer_version,indexed) VALUES('c','source',1,1)`;
      yield* sql`INSERT INTO artifact_search(rowid,text) SELECT -row_id,'obsolete' FROM artifact_commands`;
      yield* sql`UPDATE artifact_commands SET sanitizer_version=0,command_words=NULL`;
      assert.isEmpty(
        yield* sql`SELECT rowid FROM artifact_search WHERE artifact_search MATCH 'obsolete'`,
      );
    }).pipe(Effect.provide(ArtifactLibrary.layer.pipe(Layer.provideMerge(base)))),
);

it.effect(
  "falls back to metadata with no stale FTS table if the runtime cannot delete results",
  () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      yield* sql`DROP TABLE artifact_search`;
      yield* sql`CREATE VIRTUAL TABLE artifact_search USING fts5(text,content='',detail=none)`;
      yield* Effect.gen(function* () {
        const library = yield* ArtifactLibrary.ArtifactLibrary;
        yield* save("forecast", "textonly");
        yield* library.drain;
        const page = yield* library.list({ query: "forecast" });
        assert.isTrue(page.metadataOnly);
        assert.equal(page.items[0]?.indexStatus, "metadata");
        assert.isEmpty((yield* library.list({ query: "textonly" })).items);
        assert.isEmpty(yield* sql`SELECT 1 FROM sqlite_schema WHERE name='artifact_search'`);
        assert.equal((yield* library.read(page.items[0]!)).markdown, "textonly");
      }).pipe(Effect.provide(ArtifactLibrary.layer));
    }).pipe(Effect.provide(base)),
);

it.effect(
  "pauses before the disk reserve, resumes a rebuild, and retries only failed extraction",
  () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const content = "managed body";
      const item = yield* Effect.gen(function* () {
        const library = yield* ArtifactLibrary.ArtifactLibrary;
        const saved = yield* save("quarterly", content);
        yield* library.drain;
        assert.isFalse(yield* rebuildArtifactSearch(sql, 0));
        assert.lengthOf((yield* library.list({ query: "managed" })).items, 1);
        return saved;
      }).pipe(Effect.provide(Layer.fresh(ArtifactLibrary.layer)), Effect.scoped);
      assert.isTrue(yield* rebuildArtifactSearch(sql, Number.MAX_SAFE_INTEGER));
      yield* Effect.gen(function* () {
        const library = yield* ArtifactLibrary.ArtifactLibrary;
        yield* library.drain;
        assert.isTrue((yield* library.list({})).indexPaused);
        assert.isEmpty(yield* sql`SELECT rowid FROM artifact_search`);
        assert.equal((yield* library.read(item)).markdown, content);
      }).pipe(
        Effect.provide(Layer.fresh(ArtifactLibrary.layer)),
        Effect.provideService(MinimumFreeBytes, Number.MAX_SAFE_INTEGER),
        Effect.scoped,
      );
      const [row] = yield* sql<{ digest: string }>`SELECT digest FROM artifact_plan_versions`;
      const file = path.join(config.stateDir, "artifacts", "objects", row!.digest);
      yield* fs.writeFileString(file, "X" + content.slice(1));
      yield* Effect.gen(function* () {
        const library = yield* ArtifactLibrary.ArtifactLibrary;
        yield* library.drain;
        const result = yield* library.list({ query: "quarterly" });
        assert.equal(result.indexFailures, 1);
        assert.equal(result.items[0]?.indexStatus, "unavailable");
        assert.isEmpty((yield* library.list({ query: "managed" })).items);
        yield* fs.writeFileString(file, content);
        yield* library.retry;
        yield* library.drain;
        assert.equal((yield* library.list({ query: "managed" })).items[0]?.indexStatus, "full");
        assert.deepEqual(yield* fs.readDirectory(path.dirname(file)), [row!.digest]);
      }).pipe(Effect.provide(Layer.fresh(ArtifactLibrary.layer)), Effect.scoped);
    }).pipe(Effect.provide(base)),
);

it.effect("uses the latest visible head and binds navigation to the reader and visibility", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    const library = yield* ArtifactLibrary.ArtifactLibrary;
    const visible = yield* save("throughput", "sharedword orchard");
    yield* save("more", "sharedword");
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,
      runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES('elsewhere','p','Other','codex','approval-required','default','2026-01-01','2026-01-01','{"lineage":{"sideChat":true}}')`;
    yield* sql`INSERT INTO artifact_plan_versions(thread_id,item_id,source_sequence,updated_at,size_bytes,digest,
        artifact_id,version,title,search_text,title_words,kind,file_name,mime_type)
      SELECT 'elsewhere','new-head',1,updated_at,size_bytes,digest,artifact_id,2,'Hidden headline',
        'hidden headline','hidden headline',kind,file_name,mime_type FROM artifact_plan_versions
        WHERE artifact_id=${visible.id}`;
    yield* library.drain;
    const first = (yield* library.list({ query: "orchard" })).items[0]!;
    assert.equal(first.version, 1);
    assert.deepEqual(first.matchedVersions, [1]);
    assert.isEmpty((yield* library.list({ query: "hidden" })).items);
    assert.equal(
      (yield* Effect.flip(library.read({ id: visible.id, version: 2, query: "orchard" }))).code,
      "not_found",
    );
    const reader = { sessionId: "a", scopes: ["read"] };
    const input = { query: "sharedword", limit: 1 };
    const { nextCursor } = yield* library.list(input, reader);
    assert.isString(nextCursor);
    const next = { ...input, cursor: nextCursor! };
    for (const other of [
      { ...reader, sessionId: "b" },
      { ...reader, scopes: ["read", "operate"] },
    ]) {
      assert.equal((yield* Effect.flip(library.list(next, other))).code, "cursor_expired");
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='elsewhere'`;
    assert.equal((yield* Effect.flip(library.list(next, reader))).code, "cursor_expired");
    const latest = (yield* library.list({ query: "orchard" })).items[0]!;
    assert.equal(latest.version, 2);
    assert.deepEqual(latest.matchedVersions, [2, 1]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='2026-01-02' WHERE thread_id='elsewhere'`;
    assert.equal((yield* library.list({ query: "orchard" })).items[0]?.version, 1);
    assert.isEmpty(
      yield* sql`SELECT rowid FROM artifact_search WHERE artifact_search MATCH 'hidden'`,
    );
  }).pipe(Effect.provide(ArtifactLibrary.layer.pipe(Layer.provideMerge(base)))),
);
