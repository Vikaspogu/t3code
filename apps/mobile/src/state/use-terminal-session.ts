import { useAtomValue } from "@effect/atom-react";
import {
  combineTerminalSessionState,
  EMPTY_TERMINAL_BUFFER_STATE,
  EMPTY_TERMINAL_SESSION_STATE,
  terminalOutputReplay,
  type KnownTerminalSession,
  type TerminalSessionState,
} from "@t3tools/client-runtime/state/terminal";
import {
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  ThreadId,
  type EnvironmentId,
  type TerminalAttachInput,
  type TerminalSummary,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import { useEnvironmentQuery } from "./query";
import { terminalEnvironment } from "./terminal";
import { useEnvironmentScope } from "./session";

type LegacyTerminalSessionState = TerminalSessionState & { readonly buffer: string };
const EMPTY_LEGACY_TERMINAL_SESSION_STATE: LegacyTerminalSessionState = {
  ...EMPTY_TERMINAL_SESSION_STATE,
  buffer: "",
};

export function useAttachedTerminalSession(input: {
  readonly environmentId: EnvironmentId | null;
  readonly terminal: TerminalAttachInput | null;
  readonly materializeBuffer?: boolean;
}): LegacyTerminalSessionState {
  const canRead = useEnvironmentScope(input.environmentId, AuthTerminalReadScope);
  const canOperate = useEnvironmentScope(input.environmentId, AuthTerminalOperateScope);
  const attach = useEnvironmentQuery(
    input.environmentId !== null && input.terminal !== null
      ? canOperate
        ? terminalEnvironment.attach({
            environmentId: input.environmentId,
            input: input.terminal,
          })
        : canRead
          ? terminalEnvironment.observe({
              environmentId: input.environmentId,
              input: { threadId: input.terminal.threadId, terminalId: input.terminal.terminalId },
            })
          : null
      : null,
  );
  const metadata = useEnvironmentQuery(
    input.environmentId === null || !canRead
      ? null
      : terminalEnvironment.metadata({
          environmentId: input.environmentId,
          input: null,
        }),
  );
  const output = attach.data?.output ?? EMPTY_TERMINAL_BUFFER_STATE.output;
  const materializeBuffer = input.materializeBuffer ?? true;
  // Older installed binaries are fed this as initialBuffer; clearing it would recreate their emulator.
  const buffer = materializeBuffer ? terminalOutputReplay(output) : "";

  return useMemo(() => {
    if (input.environmentId === null || input.terminal === null) {
      return EMPTY_LEGACY_TERMINAL_SESSION_STATE;
    }
    const summary =
      metadata.data?.find(
        (terminal) =>
          terminal.threadId === input.terminal?.threadId &&
          terminal.terminalId === input.terminal?.terminalId,
      ) ?? null;
    const state = {
      ...combineTerminalSessionState(summary, attach.data ?? EMPTY_TERMINAL_BUFFER_STATE),
      buffer,
    };
    return attach.error === null ? state : { ...state, error: attach.error, status: "error" };
  }, [attach.data, attach.error, buffer, input.environmentId, input.terminal, metadata.data]);
}

export function useKnownTerminalSessions(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}) {
  const canRead = useEnvironmentScope(input.environmentId, AuthTerminalReadScope);
  const metadata = useEnvironmentQuery(
    input.environmentId === null || !canRead
      ? null
      : terminalEnvironment.metadata({
          environmentId: input.environmentId,
          input: null,
        }),
  );
  const sessions = useMemo((): ReadonlyArray<KnownTerminalSession> | null => {
    if (input.environmentId === null || metadata.data === null || metadata.error !== null) {
      return null;
    }
    return metadata.data
      .filter((summary) => input.threadId === null || summary.threadId === input.threadId)
      .map((summary) => ({
        target: {
          environmentId: input.environmentId!,
          threadId: ThreadId.make(summary.threadId),
          terminalId: summary.terminalId,
        },
        state: combineTerminalSessionState(summary, EMPTY_TERMINAL_BUFFER_STATE),
      }))
      .sort((left, right) =>
        left.target.terminalId.localeCompare(right.target.terminalId, undefined, {
          numeric: true,
        }),
      );
  }, [input.environmentId, input.threadId, metadata.data, metadata.error]);
  return { sessions, isPending: metadata.isPending, error: metadata.error };
}

const EMPTY_RUNNING_TERMINAL_IDS: ReadonlyArray<string> = [];
const EMPTY_RUNNING_TERMINAL_IDS_BY_THREAD: ReadonlyMap<string, ReadonlyArray<string>> = new Map();
const EMPTY_RUNNING_TERMINAL_IDS_ATOM = Atom.make(EMPTY_RUNNING_TERMINAL_IDS);
const runningTerminalIdsIndexByMetadata = new WeakMap<
  ReadonlyArray<TerminalSummary>,
  ReadonlyMap<string, ReadonlyArray<string>>
>();

export function indexRunningTerminalIdsByThread(
  metadata: ReadonlyArray<TerminalSummary>,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const cached = runningTerminalIdsIndexByMetadata.get(metadata);
  if (cached !== undefined) return cached;
  const grouped = new Map<string, string[]>();
  for (const summary of metadata) {
    if (summary.status !== "running" || !summary.hasRunningSubprocess) continue;
    const existing = grouped.get(summary.threadId);
    if (existing) {
      existing.push(summary.terminalId);
    } else {
      grouped.set(summary.threadId, [summary.terminalId]);
    }
  }
  for (const ids of grouped.values()) {
    if (ids.length > 1) {
      ids.sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
    }
  }
  runningTerminalIdsIndexByMetadata.set(metadata, grouped);
  return grouped;
}

const environmentRunningTerminalIdsByThreadAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const result = get(
      terminalEnvironment.metadata({
        environmentId,
        input: null,
      }),
    );
    return result._tag === "Success"
      ? indexRunningTerminalIdsByThread(result.value)
      : EMPTY_RUNNING_TERMINAL_IDS_BY_THREAD;
  }),
);

const threadRunningTerminalIdsAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
  let previous = EMPTY_RUNNING_TERMINAL_IDS;
  return Atom.make((get) => {
    const next =
      get(environmentRunningTerminalIdsByThreadAtom(environmentId)).get(threadId) ??
      EMPTY_RUNNING_TERMINAL_IDS;
    if (
      previous.length === next.length &&
      previous.every((terminalId, index) => terminalId === next[index])
    ) {
      return previous;
    }
    previous = next;
    return next;
  });
});

export function useThreadRunningTerminalIds(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly enabled?: boolean;
}): ReadonlyArray<string> {
  const enabled =
    input.enabled !== false && input.environmentId !== null && input.threadId !== null;
  const canRead = useEnvironmentScope(enabled ? input.environmentId : null, AuthTerminalReadScope);
  const atom = useMemo(
    () =>
      enabled && canRead && input.environmentId !== null && input.threadId !== null
        ? threadRunningTerminalIdsAtom(JSON.stringify([input.environmentId, input.threadId]))
        : EMPTY_RUNNING_TERMINAL_IDS_ATOM,
    [canRead, enabled, input.environmentId, input.threadId],
  );
  return useAtomValue(atom);
}
