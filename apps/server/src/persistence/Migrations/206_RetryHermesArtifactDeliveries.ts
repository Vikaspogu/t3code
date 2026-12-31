import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The old Hermes route returned 404 even for available files. Replay through the
  // existing importer, which skips saved and dismissed deliveries.
  yield* sql`UPDATE artifact_library_state SET delivery_after='',
    delivery_through=coalesce((SELECT max(run_id) FROM orchestration_v2_projection_runs),'')
    WHERE delivery_through IS NOT NULL`;
});
