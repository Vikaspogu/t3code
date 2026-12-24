import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ArtifactContextRecord,
  type AuthSessionId,
  type OrchestrationMessageContext,
  type OrchestrationV2ConversationMessage,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { AttachmentClaimError } from "../orchestration-v2/AttachmentClaims.ts";
import type { ArtifactLibrary } from "./ArtifactLibrary.ts";

type Message = {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
};

function selections(message: Message) {
  const records = message.context?.records.filter(
    (record): record is ArtifactContextRecord =>
      record.kind === "artifact" && "artifactId" in record,
  );
  if (!records?.length) return [];
  const ids = new Set(
    collectComposerContextReferences(message.text)
      .filter((ref) => ref.kind === "artifact")
      .map((ref) => ref.contextId),
  );
  return records.filter((record) => ids.has(record.contextId));
}

// A message record can come from a fork, agent, or replay. Only the paired client's
// original send carries this private authority into the message commit.
const SelectedByClient = Context.Reference<
  | {
      readonly sessionId: AuthSessionId;
      readonly isCurrent: () => boolean;
      readonly records: readonly ArtifactContextRecord[];
    }
  | undefined
>("t3/artifactLibrary/SelectedByClient", { defaultValue: () => undefined });

export const makeSelectionSender = Effect.fn("ArtifactSelections.makeSender")(function* (
  library: ArtifactLibrary["Service"] | undefined,
) {
  const server = Option.getOrUndefined(yield* Effect.serviceOption(ServerEnvironment));
  return (
    session: Pick<AuthenticatedSession, "sessionId" | "scopes">,
    message: Message | undefined,
  ) =>
    <A, E, R>(dispatch: Effect.Effect<A, E, R>) => {
      if (!message || !message.context?.records.length) return dispatch;
      const records = selections(message);
      if (records.length === 0) return dispatch;
      const denied = new AttachmentClaimError({
        message: "This Library selection is unavailable. Remove it or select the item again.",
      });
      return Effect.gen(function* () {
        if (
          !library ||
          !server ||
          message.context?.guest ||
          !session.scopes.includes(AuthOrchestrationReadScope) ||
          !session.scopes.includes(AuthOrchestrationOperateScope)
        )
          return yield* denied;
        const environmentId = yield* server.getEnvironmentId;
        const generation = yield* library.assetGeneration.pipe(Effect.mapError(() => denied));
        for (const record of records) {
          if (record.environmentId !== environmentId) return yield* denied;
          yield* library
            .read({ id: record.artifactId, version: record.artifactVersion }, record.projectId)
            .pipe(Effect.mapError(() => denied));
        }
        return yield* dispatch.pipe(
          Effect.provideService(SelectedByClient, {
            sessionId: session.sessionId,
            records,
            isCurrent: () => library.isCurrentGeneration(generation),
          }),
        );
      });
    };
});

export const recordSelections = Effect.fn("ArtifactSelections.record")(function* (
  sql: SqlClient.SqlClient,
  message: OrchestrationV2ConversationMessage,
) {
  const sender = yield* SelectedByClient;
  if (
    !sender?.isCurrent() ||
    !message.runId ||
    message.context?.guest ||
    message.scheduledTaskId ||
    message.senderThreadId ||
    message.linkedSender ||
    message.notification
  )
    return;
  for (const record of selections(message)) {
    if (
      !sender.records.some(
        (selected) =>
          selected.contextId === record.contextId &&
          selected.environmentId === record.environmentId &&
          selected.projectId === record.projectId &&
          selected.artifactId === record.artifactId &&
          selected.artifactVersion === record.artifactVersion &&
          selected.createSeparately === record.createSeparately,
      )
    )
      continue;
    yield* sql`INSERT OR REPLACE INTO artifact_turn_selections
      (run_id,message_id,thread_id,session_id,project_id,artifact_id,version,create_separately)
      SELECT ${message.runId},${message.id},${message.threadId},${sender.sessionId},
             ${record.projectId},${record.artifactId},${record.artifactVersion},${record.createSeparately ? 1 : 0}
      FROM artifact_library_state WHERE enabled=1`;
  }
});

export const resolveSelection = Effect.fn("ArtifactSelections.resolve")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly id: string;
    readonly version: number;
  },
  createSeparately: boolean,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const [grant] = yield* sql<{ projectId: ProjectId }>`
    SELECT g.project_id AS "projectId" FROM artifact_turn_selections g
    JOIN auth_sessions s ON s.session_id=g.session_id AND s.revoked_at IS NULL AND s.expires_at>${now}
    JOIN orchestration_v2_projection_messages m ON m.message_id=g.message_id
      AND m.thread_id=g.thread_id AND m.run_id=g.run_id AND m.role='user'
    WHERE g.thread_id=${input.threadId} AND g.run_id=${input.runId} AND g.artifact_id=${input.id}
      AND g.version=${input.version} AND g.create_separately>=${createSeparately ? 1 : 0}
      AND ${AuthOrchestrationReadScope} IN (SELECT value FROM json_each(s.scopes))
      AND ${AuthOrchestrationOperateScope} IN (SELECT value FROM json_each(s.scopes))
    LIMIT 1`;
  return grant?.projectId;
});
