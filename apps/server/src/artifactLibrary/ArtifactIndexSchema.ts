import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as SqlClient from "effect/sql/SqlClient";

const probeArtifactSearch = Effect.fn("ArtifactSearch.probe")(function* (sql: SqlClient.SqlClient) {
  // Test deletion too. A contentless table without delete support can retain
  // withdrawn terms forever. Zero is outside both real rowid ranges.
  yield* sql`INSERT INTO artifact_search(rowid, text) VALUES(0,'libraryprobe')`;
  const lookup = sql`SELECT 1 FROM artifact_search WHERE artifact_search MATCH 'libraryprobe' AND rowid=0`;
  const [hit] = yield* lookup;
  yield* sql`DELETE FROM artifact_search WHERE rowid=0`;
  return !!hit && (yield* lookup).length === 0;
});

// Only an unsupported SQL feature is a metadata fallback. A full disk or
// another I/O failure must be reported and retried, not mistaken for one.
export const createArtifactSearch = Effect.fn("ArtifactSearch.create")(function* (
  sql: SqlClient.SqlClient,
) {
  const supported = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`CREATE VIRTUAL TABLE IF NOT EXISTS artifact_search USING fts5(
      text, content='', contentless_delete=1, detail=none, tokenize='ascii'
    )`;
        return yield* probeArtifactSearch(sql);
      }),
    )
    .pipe(
      Effect.catchIf(
        (e) => Predicate.hasProperty(e.reason.cause, "errcode") && e.reason.cause.errcode === 1,
        () => Effect.succeed(false),
      ),
    );
  if (!supported) {
    yield* sql`DROP TRIGGER IF EXISTS artifact_version_forget`;
    yield* sql`DROP TRIGGER IF EXISTS artifact_version_reindex`;
    yield* sql`DROP TRIGGER IF EXISTS artifact_execution_forget`;
    yield* sql`DROP TRIGGER IF EXISTS artifact_execution_reindex`;
    yield* sql`DROP TABLE IF EXISTS artifact_search`;
    return false;
  }
  yield* sql`CREATE TRIGGER IF NOT EXISTS artifact_version_forget AFTER DELETE ON artifact_plan_versions
    WHEN OLD.version IS NOT NULL BEGIN
      DELETE FROM artifact_search WHERE rowid=OLD.row_id;
    END`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS artifact_version_reindex
    AFTER UPDATE OF search_text,detached,save_state,title,file_name ON artifact_plan_versions
    WHEN OLD.version IS NOT NULL AND (
      NEW.search_text IS NOT OLD.search_text OR NEW.detached IS NOT OLD.detached
      OR NEW.save_state IS NOT OLD.save_state OR NEW.title IS NOT OLD.title OR NEW.file_name IS NOT OLD.file_name)
    BEGIN
      DELETE FROM artifact_search WHERE rowid=OLD.row_id;
      UPDATE artifact_plan_versions SET index_status='indexing' WHERE row_id=NEW.row_id;
      UPDATE artifact_library_state SET generation=generation+1;
    END`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS artifact_execution_forget AFTER DELETE ON artifact_commands
    BEGIN DELETE FROM artifact_search WHERE rowid=-OLD.row_id; END`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS artifact_execution_reindex
    AFTER UPDATE OF sanitizer_version,command_words,request_words ON artifact_commands
    BEGIN
      DELETE FROM artifact_search WHERE rowid=-OLD.row_id;
      UPDATE artifact_commands SET indexed=0 WHERE row_id=OLD.row_id;
    END`;
  return true;
});

export const openArtifactSearch = Effect.fn("ArtifactSearch.open")(
  function* (sql: SqlClient.SqlClient) {
    const [table] =
      yield* sql`SELECT 1 FROM sqlite_schema WHERE name='artifact_search' AND type='table'`;
    return !!table && (yield* createArtifactSearch(sql));
  },
  (effect, sql) => sql.withTransaction(effect),
);

// Keep object claims intact. The regular worker resumes these jobs after the
// offline repair, and can pause between batches if the disk fills up.
export const rebuildArtifactSearch = Effect.fn("ArtifactSearch.rebuild")(function* (
  sql: SqlClient.SqlClient,
  free: number,
) {
  const [installed] =
    yield* sql`SELECT 1 FROM sqlite_schema WHERE name='artifact_search' AND type='table'`;
  if (!installed) return false;
  const [space] = yield* sql<{ bytes: number }>`SELECT
    coalesce((SELECT sum(CASE WHEN version IS NULL THEN octet_length(markdown) ELSE size_bytes END)
      FROM artifact_plan_versions WHERE version IS NULL OR (save_state='saving' AND operation_id IS NOT NULL)
        OR (keep_pending=1 AND attachment_id IS NOT NULL)),0) +
    (SELECT page_count FROM pragma_page_count)*(SELECT page_size FROM pragma_page_size) AS bytes`;
  if (!space || free < space.bytes) return false;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      if (!(yield* createArtifactSearch(sql))) return false;
      yield* sql`INSERT INTO artifact_search(artifact_search) VALUES('delete-all')`;
      yield* sql`UPDATE artifact_plan_versions SET index_status='indexing' WHERE version IS NOT NULL AND index_status<>'indexing'`;
      yield* sql`UPDATE artifact_commands SET indexed=0 WHERE indexed=1`;
      yield* sql`UPDATE artifact_library_state SET generation=generation+1`;
      return true;
    }),
  );
});
