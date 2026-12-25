import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  MessageId,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type ChatAttachment,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isProviderNativeImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const driver = ProviderDriverKind.make("hermes");
const instanceId = ProviderInstanceId.make("hermes-attachments-test");
const selection = { instanceId, model: "hermes-test" } as const;

interface RecordedTurn {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}

const makeAttachmentAdapter = (options: {
  readonly recorded: Ref.Ref<ReadonlyArray<RecordedTurn>>;
  readonly onStartTurn: (
    input: ProviderAdapter.ProviderAdapterTurnInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
  readonly filterCarriedAttachments?: ProviderAdapter.ProviderAdapterSessionRuntime["filterCarriedAttachments"];
}): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" } as const),
  openSession: (
    sessionInput: ProviderAdapter.ProviderAdapterOpenSessionInput,
  ): Effect.Effect<
    ProviderAdapter.ProviderAdapterSessionRuntime,
    ProviderAdapter.ProviderAdapterError,
    Scope.Scope
  > =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const now = yield* DateTime.now;
      const providerSession: OrchestrationV2ProviderSession = {
        id: sessionInput.providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: sessionInput.runtimePolicy.cwd ?? "/fallback",
        model: sessionInput.modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      let threadCounter = 0;

      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId,
        driver,
        providerSessionId: sessionInput.providerSessionId,
        providerSession,
        events: Stream.fromQueue(events),
        ...(options.filterCarriedAttachments === undefined
          ? {}
          : { filterCarriedAttachments: options.filterCarriedAttachments }),
        ensureThread: (threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput) =>
          DateTime.now.pipe(
            Effect.map((createdAt): OrchestrationV2ProviderThread => {
              threadCounter += 1;
              return {
                id: ProviderThreadId.make(
                  `provider-thread:${threadInput.threadId}:${threadCounter}`,
                ),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native-thread:${threadInput.threadId}:${threadCounter}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              };
            }),
          ),
        resumeThread: ({ providerThread }: { providerThread: OrchestrationV2ProviderThread }) =>
          Effect.succeed(providerThread),
        startTurn: (input: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.gen(function* () {
            yield* Ref.update(options.recorded, (turns) => [
              ...turns,
              { text: input.message.text, attachments: input.message.attachments },
            ]);
            yield* options.onStartTurn(input);
            const occurredAt = yield* DateTime.now;
            const providerTurnId = ProviderTurnId.make(`provider-turn:${input.attemptId}`);
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
                providerThreadId: input.providerThread.id,
                nodeId: input.rootNodeId,
                runAttemptId: input.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native-turn:${input.attemptId}`,
                  strength: "strong",
                },
                ordinal: input.providerTurnOrdinal,
                status: "completed",
                startedAt: occurredAt,
                completedAt: occurredAt,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: input.providerThread.id,
              providerTurnId,
              runOrdinal: PositiveInt.make(1),
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
        steerTurn: () => Effect.void,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      };
      return runtime;
    }),
});

const runScenario = (options: {
  readonly name: string;
  readonly onStartTurn: (
    input: ProviderAdapter.ProviderAdapterTurnInput,
    callIndex: number,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
  readonly filterCarriedAttachments?: ProviderAdapter.ProviderAdapterSessionRuntime["filterCarriedAttachments"];
  readonly firstAttachments: ReadonlyArray<ChatAttachment>;
  readonly firstText?: string;
  readonly secondText?: string;
}) =>
  Effect.gen(function* () {
    const recorded = yield* Ref.make<ReadonlyArray<RecordedTurn>>([]);
    let calls = 0;
    const adapter = makeAttachmentAdapter({
      recorded,
      onStartTurn: (input) => options.onStartTurn(input, ++calls),
      ...(options.filterCarriedAttachments === undefined
        ? {}
        : { filterCarriedAttachments: options.filterCarriedAttachments }),
    });
    const databaseLayer = SqlitePersistence.layerMemory;
    const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
      { name: options.name },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer },
    );

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`thread:${options.name}`);

      const waitForProjection = (
        predicate: (projection: OrchestrationV2ThreadProjection) => boolean,
      ) =>
        Effect.gen(function* () {
          const current = yield* orchestrator.getThreadProjection(threadId);
          if (predicate(current)) return current;
          yield* eventSink.stream({ threadId }).pipe(
            Stream.filterEffect(() =>
              orchestrator.getThreadProjection(threadId).pipe(Effect.map(predicate)),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.timeout("5 seconds"),
          );
          return yield* orchestrator.getThreadProjection(threadId);
        });

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${options.name}`),
        threadId,
        projectId: ProjectId.make(`project:${options.name}`),
        title: options.name,
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`msg1:${options.name}`),
        threadId,
        messageId: MessageId.make(`message-1:${options.name}`),
        text: options.firstText ?? "Check this attachment",
        attachments: options.firstAttachments,
        dispatchMode: { type: "start_immediately" },
        modelSelection: selection,
        createdBy: "user",
        creationSource: "web",
      });

      const afterFirst = yield* waitForProjection(
        (projection) => projection.runs[0]?.status === "failed",
      );

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`msg2:${options.name}`),
        threadId,
        messageId: MessageId.make(`message-2:${options.name}`),
        text: options.secondText ?? "Try again",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        modelSelection: selection,
        createdBy: "user",
        creationSource: "web",
      });

      const afterSecond = yield* waitForProjection(
        (projection) => projection.runs[1]?.status === "completed",
      );
      const turns = yield* Ref.get(recorded);
      return { afterFirst, afterSecond, turns };
    }).pipe(Effect.provide(runtimeLayer));
  });

const videoAttachment: ChatAttachment = {
  type: "file",
  id: ChatAttachmentId.make("thread-video-1"),
  name: "spice-rack.mp4",
  mimeType: "video/mp4",
  sizeBytes: 2048,
};

const imageAttachment: ChatAttachment = {
  type: "image",
  id: ChatAttachmentId.make("thread-image-1"),
  name: "ribeye.jpg",
  mimeType: "image/jpeg",
  sizeBytes: 1024,
};

it.effect(
  "does not replay rejected attachments on follow-up turns and surfaces an actionable error",
  () =>
    Effect.gen(function* () {
      const { afterFirst, afterSecond, turns } = yield* runScenario({
        name: "rejected-attachment-no-poison-loop",
        firstAttachments: [videoAttachment],
        onStartTurn: (input) => {
          if (
            input.message.attachments.some(
              (attachment) => !isProviderNativeImageAttachment(attachment),
            )
          ) {
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail:
                  "Hermes only supports PNG, JPEG, GIF, and WebP images and video attachments (MP4, M4V, MOV, WebM, MKV, AVI, MPEG, 3GP, WMV, FLV)",
                reason: "unsupported_attachment",
              }),
            );
          }
          return Effect.void;
        },
      });

      const firstError = afterFirst.turnItems.find((item) => item.type === "error");
      assert.isDefined(firstError);
      if (firstError?.type === "error") {
        assert.equal(firstError.failure.class, "validation_error");
        assert.equal(firstError.failure.code, "unsupported_attachment");
        assert.equal(firstError.failure.retryable, false);
        assert.include(
          firstError.failure.message,
          "Hermes only supports PNG, JPEG, GIF, and WebP images and video attachments",
        );
        assert.notEqual(firstError.failure.message, "Provider turn failed.");
      }

      assert.equal(afterSecond.runs[1]?.status, "completed");
      assert.equal(turns.length, 2);
      assert.deepEqual(
        turns[0]?.attachments.map((attachment) => attachment.id),
        [videoAttachment.id],
      );
      assert.deepEqual(turns[1]?.attachments, []);
    }),
);

it.effect("replays valid missed attachments after a transient turn-start failure", () =>
  Effect.gen(function* () {
    const { afterSecond, turns } = yield* runScenario({
      name: "transient-failure-replays-valid-attachment",
      firstAttachments: [imageAttachment],
      onStartTurn: (input, callIndex) =>
        callIndex === 1
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver,
                threadId: input.threadId,
                providerThreadId: input.providerThread.id,
                runId: input.runId,
                cause: new Error("Temporary gateway disconnect"),
                refusedBeforePrompt: true,
              }),
            )
          : Effect.void,
    });

    assert.equal(afterSecond.runs[1]?.status, "completed");
    assert.equal(turns.length, 2);
    assert.deepEqual(
      turns[1]?.attachments.map((attachment) => attachment.id),
      [imageAttachment.id],
    );
  }),
);

it.effect(
  "uses session.filterCarriedAttachments to unstick a thread whose earlier failure lacked a typed code",
  () =>
    Effect.gen(function* () {
      const { afterSecond, turns } = yield* runScenario({
        name: "legacy-failure-filtered-by-session",
        firstAttachments: [videoAttachment, imageAttachment],
        filterCarriedAttachments: (carried) => carried.filter(isProviderNativeImageAttachment),
        onStartTurn: (input) => {
          if (
            input.message.attachments.some(
              (attachment) => !isProviderNativeImageAttachment(attachment),
            )
          ) {
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "Hermes G3 accepts one image attachment per turn",
              }),
            );
          }
          return Effect.void;
        },
      });

      assert.equal(afterSecond.runs[1]?.status, "completed");
      assert.equal(turns.length, 2);
      assert.deepEqual(
        turns[1]?.attachments.map((attachment) => attachment.id),
        [imageAttachment.id],
      );
    }),
);

it.live(
  "does not replay rejected attachments across fresh-session recovery on the same driver",
  () =>
    Effect.gen(function* () {
      const recorded = yield* Ref.make<ReadonlyArray<RecordedTurn>>([]);
      let resumeAttempts = 0;
      const baseAdapter = makeAttachmentAdapter({
        recorded,
        onStartTurn: (input) => {
          if (
            input.message.attachments.some(
              (attachment) => !isProviderNativeImageAttachment(attachment),
            )
          ) {
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail:
                  "Hermes only supports PNG, JPEG, GIF, and WebP images and video attachments (MP4, M4V, MOV, WebM, MKV, AVI, MPEG, 3GP, WMV, FLV)",
                reason: "unsupported_attachment",
              }),
            );
          }
          return Effect.void;
        },
      });
      const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
        ...baseAdapter,
        openSession: (sessionInput) =>
          baseAdapter.openSession(sessionInput).pipe(
            Effect.map((session) => ({
              ...session,
              resumeThread: (resumeInput) => {
                resumeAttempts += 1;
                return Effect.fail(
                  new ProviderAdapter.ProviderAdapterResumeThreadError({
                    driver,
                    providerSessionId: session.providerSessionId,
                    providerThreadId: resumeInput.providerThread.id,
                    cause: new Error(`Synthetic resume failure #${resumeAttempts}`),
                  }),
                );
              },
            })),
          ),
      };
      const databaseLayer = SqlitePersistence.layerMemory;
      const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
        { name: "rejected-attachment-fresh-session-recovery" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("thread:rejected-attachment-fresh-session-recovery");

        const waitForProjection = (
          predicate: (projection: OrchestrationV2ThreadProjection) => boolean,
        ) =>
          Effect.gen(function* () {
            const current = yield* orchestrator.getThreadProjection(threadId);
            if (predicate(current)) return current;
            yield* eventSink.stream({ threadId }).pipe(
              Stream.filterEffect(() =>
                orchestrator.getThreadProjection(threadId).pipe(Effect.map(predicate)),
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.timeout("5 seconds"),
            );
            return yield* orchestrator.getThreadProjection(threadId);
          });

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:fresh-session-recovery"),
          threadId,
          projectId: ProjectId.make("project:fresh-session-recovery"),
          title: "Fresh session recovery",
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg1:fresh-session-recovery"),
          threadId,
          messageId: MessageId.make("message-1:fresh-session-recovery"),
          text: "Inspect this video",
          attachments: [videoAttachment],
          dispatchMode: { type: "start_immediately" },
          modelSelection: selection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* waitForProjection((projection) => projection.runs[0]?.status === "failed");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg2:fresh-session-recovery"),
          threadId,
          messageId: MessageId.make("message-2:fresh-session-recovery"),
          text: "Try again without video",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection: selection,
          createdBy: "user",
          creationSource: "web",
        });

        const afterSecond = yield* waitForProjection(
          (projection) =>
            projection.runs[1]?.status === "completed" || projection.runs[1]?.status === "failed",
        );
        const turns = yield* Ref.get(recorded);
        assert.isAtLeast(resumeAttempts, 1);
        assert.isAtLeast(afterSecond.contextHandoffs.length, 1);
        assert.equal(afterSecond.runs[1]?.status, "completed");
        assert.deepEqual(turns[1]?.attachments, []);
      }).pipe(Effect.provide(runtimeLayer));
    }),
);

it.live("stops replaying a carried image once a retry fails with attachment_unreadable", () =>
  Effect.gen(function* () {
    const recorded = yield* Ref.make<ReadonlyArray<RecordedTurn>>([]);
    let startAttempts = 0;
    const adapter = makeAttachmentAdapter({
      recorded,
      onStartTurn: (turnInput) => {
        startAttempts += 1;
        if (startAttempts === 1) {
          return Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "Transient upstream timeout",
            }),
          );
        }
        if (turnInput.message.attachments.length > 0) {
          return Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "Attachment image could not be read from disk",
              reason: "attachment_unreadable",
            }),
          );
        }
        return Effect.void;
      },
    });
    const databaseLayer = SqlitePersistence.layerMemory;
    const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
      { name: "carried-attachment-unreadable" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer },
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:carried-attachment-unreadable");
      const waitForProjection = (
        predicate: (projection: OrchestrationV2ThreadProjection) => boolean,
      ) =>
        Effect.gen(function* () {
          const current = yield* orchestrator.getThreadProjection(threadId);
          if (predicate(current)) return current;
          yield* eventSink.stream({ threadId }).pipe(
            Stream.filterEffect(() =>
              orchestrator.getThreadProjection(threadId).pipe(Effect.map(predicate)),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.timeout("5 seconds"),
          );
          return yield* orchestrator.getThreadProjection(threadId);
        });

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:carried-attachment-unreadable"),
        threadId,
        projectId: ProjectId.make("project:carried-attachment-unreadable"),
        title: "carried-attachment-unreadable",
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("msg1:carried-attachment-unreadable"),
        threadId,
        messageId: MessageId.make("message-1:carried-attachment-unreadable"),
        text: "First attempt with image",
        attachments: [imageAttachment],
        dispatchMode: { type: "start_immediately" },
        modelSelection: selection,
        createdBy: "user",
        creationSource: "web",
      });
      yield* waitForProjection((projection) => projection.runs[0]?.status === "failed");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("msg2:carried-attachment-unreadable"),
        threadId,
        messageId: MessageId.make("message-2:carried-attachment-unreadable"),
        text: "Try again",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        modelSelection: selection,
        createdBy: "user",
        creationSource: "web",
      });
      yield* waitForProjection((projection) => projection.runs[1]?.status === "failed");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("msg3:carried-attachment-unreadable"),
        threadId,
        messageId: MessageId.make("message-3:carried-attachment-unreadable"),
        text: "Try again after unreadable failure",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        modelSelection: selection,
        createdBy: "user",
        creationSource: "web",
      });
      const afterThird = yield* waitForProjection(
        (projection) =>
          projection.runs[2]?.status === "completed" || projection.runs[2]?.status === "failed",
      );
      const turns = yield* Ref.get(recorded);
      assert.equal(afterThird.runs[2]?.status, "completed");
      assert.deepEqual(
        turns[1]?.attachments.map((attachment) => attachment.id),
        [imageAttachment.id],
      );
      assert.deepEqual(turns[2]?.attachments, []);
    }).pipe(Effect.provide(runtimeLayer));
  }),
);

it.live(
  "stops replaying earlier carried attachments when a follow-up turn with attachments fails too_many_attachments",
  () =>
    Effect.gen(function* () {
      const recorded = yield* Ref.make<ReadonlyArray<RecordedTurn>>([]);
      let startAttempts = 0;
      const adapter = makeAttachmentAdapter({
        recorded,
        onStartTurn: (turnInput) => {
          startAttempts += 1;
          if (startAttempts === 1) {
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "Transient upstream timeout",
              }),
            );
          }
          if (turnInput.message.attachments.length >= 2) {
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "Too many attachments",
                reason: "too_many_attachments",
              }),
            );
          }
          return Effect.void;
        },
      });
      const databaseLayer = SqlitePersistence.layerMemory;
      const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
        { name: "carried-too-many-attachments" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("thread:carried-too-many-attachments");
        const waitForProjection = (
          predicate: (projection: OrchestrationV2ThreadProjection) => boolean,
        ) =>
          Effect.gen(function* () {
            const current = yield* orchestrator.getThreadProjection(threadId);
            if (predicate(current)) return current;
            yield* eventSink.stream({ threadId }).pipe(
              Stream.filterEffect(() =>
                orchestrator.getThreadProjection(threadId).pipe(Effect.map(predicate)),
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.timeout("5 seconds"),
            );
            return yield* orchestrator.getThreadProjection(threadId);
          });

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:carried-too-many-attachments"),
          threadId,
          projectId: ProjectId.make("project:carried-too-many-attachments"),
          title: "carried-too-many-attachments",
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg1:carried-too-many-attachments"),
          threadId,
          messageId: MessageId.make("message-1:carried-too-many-attachments"),
          text: "First image fails transiently",
          attachments: [imageAttachment],
          dispatchMode: { type: "start_immediately" },
          modelSelection: selection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* waitForProjection((projection) => projection.runs[0]?.status === "failed");

        const secondImage: ChatAttachment = {
          ...imageAttachment,
          id: "img-second",
          name: "second.png",
        };
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg2:carried-too-many-attachments"),
          threadId,
          messageId: MessageId.make("message-2:carried-too-many-attachments"),
          text: "Second image pushes batch over limit",
          attachments: [secondImage],
          dispatchMode: { type: "start_immediately" },
          modelSelection: selection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* waitForProjection((projection) => projection.runs[1]?.status === "failed");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg3:carried-too-many-attachments"),
          threadId,
          messageId: MessageId.make("message-3:carried-too-many-attachments"),
          text: "Plain text should not replay rejected carried images",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection: selection,
          createdBy: "user",
          creationSource: "web",
        });
        const afterThird = yield* waitForProjection(
          (projection) =>
            projection.runs[2]?.status === "completed" || projection.runs[2]?.status === "failed",
        );
        const turns = yield* Ref.get(recorded);
        assert.equal(afterThird.runs[2]?.status, "completed");
        assert.deepEqual(
          turns[1]?.attachments.map((attachment) => attachment.id),
          [imageAttachment.id, secondImage.id],
        );
        assert.deepEqual(turns[2]?.attachments, []);
      }).pipe(Effect.provide(runtimeLayer));
    }),
);
