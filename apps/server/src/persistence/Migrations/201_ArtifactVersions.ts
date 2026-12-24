import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE artifact_plan_versions ADD COLUMN approved INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE artifact_plan_versions ADD COLUMN base_row INTEGER`;
  yield* sql`ALTER TABLE artifact_plan_versions ADD COLUMN copied_from INTEGER`;
  // A deleted head must never let an old reference or stale base target new content.
  yield* sql`CREATE TABLE artifact_retired_versions(artifact_id TEXT PRIMARY KEY, version INTEGER NOT NULL)`;
  yield* sql`CREATE TRIGGER artifact_retire_version AFTER DELETE ON artifact_plan_versions
    WHEN OLD.version IS NOT NULL BEGIN
      INSERT INTO artifact_retired_versions(artifact_id,version)
        SELECT OLD.artifact_id,OLD.version WHERE EXISTS(
          SELECT 1 FROM artifact_plan_versions WHERE artifact_id=OLD.artifact_id)
        ON CONFLICT(artifact_id) DO UPDATE SET version=max(version,excluded.version);
      DELETE FROM artifact_retired_versions WHERE artifact_id=OLD.artifact_id AND NOT EXISTS(
        SELECT 1 FROM artifact_plan_versions WHERE artifact_id=OLD.artifact_id);
    END`;
});
