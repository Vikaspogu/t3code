import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as OpenItems from "../../../openItems/OpenItemsService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as OpenItemsHandlers from "./handlers.ts";
import { OpenItemsToolkit } from "./tools.ts";

const scheduledTaskId = ScheduledTaskId.make("scheduled-task:slack");
const otherScheduledTaskId = ScheduledTaskId.make("scheduled-task:other");
const threadId = ThreadId.make("thread:slack-source");
const userMessageId = MessageId.make("message:scheduled-run");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const call = Effect.gen(function* () {
  const built = yield* OpenItemsToolkit;
  const { result } = yield* built
    .handle("t3_open_items_report", { scheduledTaskId, proposals: [] })
    .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
  return result;
});

const provide = (
  taskThreadId: ThreadId,
  source: "slack" | null = "slack",
  runTaskId: ScheduledTaskId | null = scheduledTaskId,
  enabled = true,
) =>
  call.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(OpenItemsHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mock(ScheduledTasks.ScheduledTaskService)({
              list: () =>
                Effect.succeed({
                  tasks: [
                    {
                      id: scheduledTaskId,
                      threadId: taskThreadId,
                      openItemsSource: source,
                      enabled,
                    } as never,
                  ],
                }),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
              getThreadProjection: () =>
                Effect.succeed({
                  runs: [{ status: "running", userMessageId }],
                } as never),
              getMessagesById: () =>
                Effect.succeed(
                  new Map([
                    [
                      userMessageId,
                      { id: userMessageId, scheduledTaskId: runTaskId ?? undefined } as never,
                    ],
                  ]),
                ),
            }),
            Layer.mock(OpenItems.OpenItemsService)({
              report: (_input, authorize) =>
                authorize().pipe(Effect.as({ accepted: 0, duplicates: 0, rejected: [] })),
            }),
          ),
        ),
      ),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );

it.effect("reports only for the active run of the source task's own thread", () =>
  Effect.gen(function* () {
    expect(yield* provide(threadId)).toMatchObject({ accepted: 0 });
    const wrongThread = yield* provide(ThreadId.make("thread:other"));
    expect(wrongThread).toMatchObject({ code: "orchestration_error" });
    const ordinaryTask = yield* provide(threadId, null);
    expect(ordinaryTask).toMatchObject({ code: "orchestration_error" });
    const ordinaryTurn = yield* provide(threadId, "slack", null);
    expect(ordinaryTurn).toMatchObject({ code: "orchestration_error" });
    const otherRun = yield* provide(threadId, "slack", otherScheduledTaskId);
    expect(otherRun).toMatchObject({ code: "orchestration_error" });
    const pausedTask = yield* provide(threadId, "slack", scheduledTaskId, false);
    expect(pausedTask).toMatchObject({ code: "orchestration_error" });
  }),
);
