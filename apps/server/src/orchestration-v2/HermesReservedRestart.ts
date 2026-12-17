import { HermesSessionStore } from "@t3tools/provider-hermes/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { originalHermesRun } from "./HermesRestartRecovery.ts";
import type { ProjectionRuntimeRecoveryState, ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { restartContinuationBlocked, restartStopRequested } from "./RestartContinuation.ts";

class HermesReservationReadError extends Schema.TaggedError<
  HermesReservationReadError,
  { readonly brand: unique symbol }
>()("HermesReservationReadError", { message: Schema.String, cause: Schema.Defect() }) {}

/** A reservation is evidence of an attempted start, even before T3 has a provider turn. */
export const hermesReservedRestartCandidate = Effect.fn("hermesReservedRestartCandidate")(
  function* (
    projection: ProjectionRuntimeRecoveryState,
    getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"],
  ) {
    const candidate = originalHermesRun(projection);
    const sessionId = candidate?.providerThread.nativeThreadRef?.nativeId;
    if (!candidate || !sessionId) return;
    const directory = HermesSessionStore.stateDirectoryFromEnv();
    if (!directory) return;
    const { run, attempt, providerThread } = candidate;
    if (
      run.status !== "running" ||
      attempt.providerTurnId !== null ||
      restartContinuationBlocked(projection, run, yield* DateTime.now, false) ||
      projection.providerTurns.some((turn) => turn.runAttemptId === attempt.id) ||
      (yield* restartStopRequested(getThreadRecords, projection.thread, run))
    )
      return;

    const { providerTurns } = yield* getThreadRecords(projection.thread.id, ["providerTurns"], {
      providerTurnThreadIds: [providerThread.id],
    });
    if (providerTurns.some((turn) => turn.runAttemptId === attempt.id)) return;
    const reserved = yield* Effect.try({
      try: () =>
        HermesSessionStore.hasReservedTurn(
          directory,
          projection.thread.id,
          run.id,
          sessionId,
          attempt.id,
        ),
      catch: (cause) =>
        new HermesReservationReadError({
          message: "Could not read the durable Hermes reservation",
          cause,
        }),
    });
    if (!reserved) return;
    return {
      ...candidate,
      providerTurnOrdinal:
        providerTurns.reduce((ordinal, turn) => Math.max(ordinal, turn.ordinal), 0) + 1,
    };
  },
);
