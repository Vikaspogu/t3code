import { OpenItemError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as OpenItems from "../../../openItems/OpenItemsService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { OpenItemsToolkit } from "./tools.ts";

const serviceFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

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
});
