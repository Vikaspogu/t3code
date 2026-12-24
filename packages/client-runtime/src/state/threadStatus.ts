import { msg } from "gt-i18n";

import { resolveThreadConnectionStatus, type EnvironmentThreadShell } from "./models.ts";
import { hasUnseenRunFailure } from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "action"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

export type ThreadAttentionBucket = "attention" | "done" | "active" | "degraded" | "idle";

export type ThreadAttentionClassification = {
  readonly bucket: ThreadAttentionBucket;
  readonly status: ThreadListStatus;
  readonly priority: number;
  readonly hasUnseenCompletion: boolean;
};

type ThreadAttentionRule = {
  readonly bucket: ThreadAttentionBucket;
  readonly priority: number;
};

// Lower priority values surface first in workspace badges and activity feeds.
const DONE_ATTENTION_PRIORITY = 10;

const THREAD_ATTENTION_RULES: Record<ThreadListStatus, ThreadAttentionRule> = {
  failed: { bucket: "attention", priority: 0 },
  approval: { bucket: "attention", priority: 1 },
  input: { bucket: "attention", priority: 2 },
  action: { bucket: "attention", priority: 3 },
  request: { bucket: "attention", priority: 4 },
  limited: { bucket: "attention", priority: 5 },
  offline: { bucket: "degraded", priority: 20 },
  reconnecting: { bucket: "degraded", priority: 21 },
  connecting: { bucket: "degraded", priority: 22 },
  working: { bucket: "active", priority: 30 },
  preparing: { bucket: "active", priority: 31 },
  waiting: { bucket: "active", priority: 32 },
  ready: { bucket: "idle", priority: 40 },
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "latestRunQuiet"> | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput & ThreadUnseenCompletionInput;

export function classifyThreadAttention(
  thread: ThreadListRowStatusInput,
): ThreadAttentionClassification {
  const status = resolveThreadListRowStatus(thread);
  const unseenCompletion = hasUnseenCompletion(thread);

  if (status === "ready" && unseenCompletion) {
    return {
      bucket: "done",
      status,
      priority: DONE_ATTENTION_PRIORITY,
      hasUnseenCompletion: unseenCompletion,
    };
  }

  const rule = THREAD_ATTENTION_RULES[status];
  return {
    bucket: rule.bucket,
    status,
    priority: rule.priority,
    hasUnseenCompletion: unseenCompletion,
  };
}

export type WorkspaceAttentionSummary = {
  readonly total: number;
  readonly counts: Readonly<Record<ThreadAttentionBucket, number>>;
  readonly top: ThreadAttentionClassification | null;
};

export function summarizeWorkspaceAttention(
  threads: ReadonlyArray<ThreadListRowStatusInput>,
): WorkspaceAttentionSummary {
  const counts: Record<ThreadAttentionBucket, number> = {
    attention: 0,
    done: 0,
    active: 0,
    degraded: 0,
    idle: 0,
  };

  let top: ThreadAttentionClassification | null = null;

  for (const thread of threads) {
    const classified = classifyThreadAttention(thread);
    counts[classified.bucket] += 1;

    if (top === null || classified.priority < top.priority) {
      top = classified;
    }
  }

  return {
    total: threads.length,
    counts,
    top,
  };
}

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  // A scheduled check that said nothing has no result to mark Done.
  if (thread.source?.latestRunQuiet === true) return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

/** Input with no question to answer: the agent waits on work only the user can finish. */
function waitsOnlyOnUserAction(
  thread: Pick<
    ThreadListStatusInput,
    "pendingSubagentRequest" | "source" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    thread.pendingSubagentRequest !== "user_input" &&
    thread.source?.pendingRuntimeRequest?.kind !== "user_input" &&
    (thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)
  );
}

export type AgentRequestInput = Pick<
  ThreadListStatusInput,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingBackgroundTasks"
  | "source"
>;

export const THREAD_WORK_MESSAGES = {
  blocked: msg("Blocked on you"),
  reply_requested: msg("Reply requested"),
  waiting_on_other: msg("Waiting on others"),
  finished: msg("Ready for review"),
};

function questionStatus(thread: Pick<AgentRequestInput, "source">) {
  const request = thread.source?.pendingRuntimeRequest;
  // userOnly describes who may answer. Only blocking says whether the agent can keep working.
  if (request?.kind !== "user_input" || request.blocking === undefined) return "needs_input";
  return request.blocking ? "blocked" : "reply_requested";
}

export function waitsOnAnotherThread(
  thread: Pick<ThreadListStatusInput, "runtime" | "blockedOnThreadWait">,
) {
  return thread.runtime?.status === "running" && thread.blockedOnThreadWait === true;
}

export function threadListStatusMessage(
  status: ThreadListStatus,
  thread: Pick<ThreadListStatusInput, "source" | "runtime" | "blockedOnThreadWait"> & {
    readonly id?: string;
    readonly latestRun?: EnvironmentThreadShell["latestRun"];
  },
) {
  // OpenItemsService reserves this namespace at launch. Only label the existing unread
  // completion, without subscribing every sidebar row to the full Open Items snapshot.
  if (
    status === "ready" &&
    thread.latestRun?.status === "completed" &&
    thread.id?.startsWith("open-item-work:")
  )
    return THREAD_WORK_MESSAGES.finished;
  if (status === "waiting" && waitsOnAnotherThread(thread))
    return THREAD_WORK_MESSAGES.waiting_on_other;
  if (status !== "input") return undefined;
  const question = questionStatus(thread);
  return question === "needs_input" ? undefined : THREAD_WORK_MESSAGES[question];
}

export function resolveAgentRequestStatus(thread: AgentRequestInput) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "needs_approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return waitsOnlyOnUserAction(thread) ? "needs_action" : questionStatus(thread);
  }
  return null;
}

export type AgentRequestStatus = NonNullable<ReturnType<typeof resolveAgentRequestStatus>>;

export function resolveThreadRequest(thread: ThreadListStatusInput) {
  const status = resolveAgentRequestStatus(thread);
  if (status === "needs_approval") return "approval";
  if (status === "needs_action") return "action";
  if (status !== null) return "input";
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  return null;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request;
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (waitsOnAnotherThread(thread)) return "waiting";
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}
