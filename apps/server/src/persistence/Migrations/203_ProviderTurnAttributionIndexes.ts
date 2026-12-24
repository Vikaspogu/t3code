import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Index turn completion/start timestamps so usage attribution queries seek
 * directly to the requested window instead of scanning full turn history.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_completed_at_idx
    ON orchestration_v2_projection_provider_turns(completed_at)
    WHERE completed_at IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_started_uncompleted_idx
    ON orchestration_v2_projection_provider_turns(started_at)
    WHERE completed_at IS NULL
  `;
});
