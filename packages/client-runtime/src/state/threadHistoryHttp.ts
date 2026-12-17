import type { ThreadId } from "@t3tools/contracts";
import { restoreHistoryPageBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";
import {
  compactHistoryUrlEntryId,
  cursorSupportsCompactEntryIds,
} from "@t3tools/shared/compactHistoryEntryId";

// The deadline covers the body download, and a page of a long thread over a slow
// Tailscale or relay link can take far longer than the server needs to build it.
const DEFAULT_THREAD_HISTORY_TIMEOUT_MS = 60_000;

export const fetchEnvironmentThreadHistoryPage = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadHistoryPage",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly threadId: ThreadId;
  readonly cursor: string;
  readonly throughEntryId?: string | undefined;
  readonly throughStart?: boolean | undefined;
  readonly view?: "work" | undefined;
  readonly detach?: boolean | undefined;
  readonly deferTurns?: boolean | undefined;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
  readonly timeoutMs?: number;
}) {
  const serverSupportsCompact = cursorSupportsCompactEntryIds(input.cursor);
  const initialThroughEntryId =
    input.throughEntryId === undefined
      ? undefined
      : compactHistoryUrlEntryId(input.throughEntryId, { serverSupportsCompact });
  const runRequest = (throughEntryId: string | undefined) => {
    const endpoint = {
      params: { threadId: input.threadId },
      query: {
        cursor: input.cursor,
        dedupeBodies: "1",
        compactIds: "1",
        compactItemBodies: "1",
        ...(input.view === undefined
          ? { deferWork: "1", ...(input.deferTurns === false ? {} : { deferTurns: "1" }) }
          : {}),
        ...(input.detach === true ? { detach: "1" } : {}),
        ...(input.view === undefined ? {} : { view: input.view }),
        ...(throughEntryId === undefined ? {} : { throughEntryId }),
        ...(input.throughStart === true ? { throughStart: "1" as const } : {}),
      },
    };
    return executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      group: "orchestration",
      method: "GET",
      url: (urls) => urls.threadHistoryPage(endpoint),
      timeoutMs: input.timeoutMs ?? DEFAULT_THREAD_HISTORY_TIMEOUT_MS,
      request: ({ client, headers }) =>
        client.threadHistoryPage({
          ...endpoint,
          headers: withOrchestrationProtocolHeader(headers),
        }),
    });
  };
  return yield* runRequest(initialThroughEntryId).pipe(
    Effect.catchIf(
      (err) =>
        !serverSupportsCompact &&
        input.throughEntryId !== undefined &&
        initialThroughEntryId === input.throughEntryId &&
        err._tag === "RemoteEnvironmentAuthUndeclaredStatusError" &&
        (err.status === 431 || err.status === 414),
      () =>
        runRequest(
          compactHistoryUrlEntryId(input.throughEntryId!, { serverSupportsCompact: true }),
        ),
    ),
    Effect.map(restoreHistoryPageBodies),
  );
});
