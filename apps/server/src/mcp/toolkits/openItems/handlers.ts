import {
  OpenItemError,
  OrchestratorMcpFailure,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as OpenItems from "../../../openItems/OpenItemsService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { OpenItemsToolkit } from "./tools.ts";

const OPEN_ITEMS_OFF_MESSAGE =
  "Open items is off on this machine. The user can turn it on in Settings → Labs.";
const SUBAGENT_REFUSED_MESSAGE =
  "Delegated subagents cannot access Open items. Hand the task back to the parent thread.";

const serviceFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const linkedCallers = { refused: "add Open items on this environment" } as const;

const requireOpenItemsAccess = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.openItems !== true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: OPEN_ITEMS_OFF_MESSAGE,
    });
  }
  if (scope.client?.linked === true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Linked environments cannot access Open items on this environment.",
    });
  }
  if (scope.thread?.subagent === true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: SUBAGENT_REFUSED_MESSAGE,
    });
  }
  if (scope.thread !== undefined) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const callerShell = yield* threads
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.mapError(serviceFailure));
    if (callerShell !== null && callerShell.lineage.relationshipToParent === "subagent") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: SUBAGENT_REFUSED_MESSAGE,
      });
    }
    return {
      scope,
      callerShell: callerShell !== null && callerShell.deletedAt === null ? callerShell : undefined,
    };
  }
  return { scope, callerShell: undefined };
});

export const layer = McpToolAccess.toLayer(OpenItemsToolkit, {
  t3_open_items_report: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadId = scope.thread?.threadId;
      if (threadId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only an active scheduled Open items run can report Open items.",
        });
      }
      const scheduledTasks = yield* ScheduledTasks.ScheduledTaskService;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const authorize = Effect.gen(function* () {
        // ponytail: list() reads webhook files under the writer lock; add a single-task read if reports get slow.
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(Effect.mapError((error) => new OpenItemError({ message: error.message })));
        const task = tasks.find((candidate) => candidate.id === input.scheduledTaskId);
        if (
          task === undefined ||
          !task.enabled ||
          task.openItemsEnabled !== true ||
          task.threadId !== threadId
        ) {
          return yield* new OpenItemError({
            message: "Only this thread's scheduled Open items task can report Open items.",
          });
        }
        const projection = yield* threads
          .getThreadProjection(threadId)
          .pipe(Effect.mapError((error) => new OpenItemError({ message: error.message })));
        let run = projection.runs.find(ThreadManagementService.isActiveRun);
        if (run === undefined) {
          return yield* new OpenItemError({
            message: "Only an active scheduled Open items run can report Open items.",
          });
        }
        // A restart continuation resumes the scheduled run, which still owns the dispatch.
        for (
          let hops = 0;
          run.restartContinuationOfRunId !== undefined && hops < projection.runs.length;
          hops++
        ) {
          const resumed = projection.runs.find(
            (candidate) => candidate.id === run?.restartContinuationOfRunId,
          );
          if (resumed === undefined) break;
          run = resumed;
        }
        const messages = yield* threads
          .getMessagesById(threadId, [run.userMessageId])
          .pipe(Effect.mapError((error) => new OpenItemError({ message: error.message })));
        const message = messages.get(run.userMessageId);
        // A task recreated under the same ID must not accept a run that predates it.
        if (
          message?.scheduledTaskId !== task.id ||
          DateTime.toEpochMillis(message.createdAt) < Date.parse(task.createdAt)
        ) {
          return yield* new OpenItemError({
            message: "Only the active run for this scheduled task can report Open items.",
          });
        }
        // The service matches this run against the dispatch it prepared for the same message.
        return run.userMessageId;
      });
      const openItems = yield* OpenItems.OpenItemsService;
      return yield* openItems.report(input, () => authorize).pipe(Effect.mapError(serviceFailure));
    }),
  ),
  t3_open_items_add: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const { scope, callerShell } = yield* requireOpenItemsAccess;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const projects = yield* ProjectService.ProjectService;

        let resolvedThreadId: ThreadId | null = null;
        let linkedProjectId: ProjectId | null = null;
        if (input.threadId !== undefined && input.threadId !== null) {
          const shell =
            scope.thread?.threadId === input.threadId && callerShell !== undefined
              ? callerShell
              : yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(serviceFailure));
          if (shell === null || shell.deletedAt !== null) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The thread was not found.",
            });
          }
          resolvedThreadId = shell.id;
          linkedProjectId = shell.projectId;
        } else if (input.threadId === undefined && callerShell !== undefined) {
          resolvedThreadId = callerShell.id;
          linkedProjectId = callerShell.projectId;
        }

        let resolvedProjectId: ProjectId | null = null;
        if (input.projectId !== undefined && input.projectId !== null) {
          const project = yield* projects
            .getById(input.projectId)
            .pipe(Effect.mapError(serviceFailure));
          if (Option.isNone(project)) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The project was not found.",
            });
          }
          resolvedProjectId = project.value.id;
        } else if (input.projectId === undefined) {
          resolvedProjectId = linkedProjectId;
        }

        const openItems = yield* OpenItems.OpenItemsService;
        return yield* openItems
          .add({
            title: input.title,
            ...(input.issueUrl === undefined ? {} : { issueUrl: input.issueUrl }),
            direction: input.direction ?? "needs_me",
            ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
            ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
            threadId: resolvedThreadId,
            projectId: resolvedProjectId,
          })
          .pipe(Effect.mapError(serviceFailure));
      }),
    { linkedCallers },
  ),
  t3_open_items_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* requireOpenItemsAccess;
      const openItems = yield* OpenItems.OpenItemsService;
      return yield* openItems.queryItems(input).pipe(Effect.mapError(serviceFailure));
    }),
  ),
});
