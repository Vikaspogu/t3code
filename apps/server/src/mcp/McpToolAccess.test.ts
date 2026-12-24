import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  ComposerContextId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderThreadId,
  RunId,
  RuntimeMode,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as SqlClient from "effect/sql/SqlClient";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeMessage,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ArtifactLibrary from "../artifactLibrary/ArtifactLibrary.ts";
import { makeSelectionSender } from "../artifactLibrary/ArtifactSelections.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const here = EnvironmentId.make("environment");
const projectId = ProjectId.make("project:mcp-test");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claude");
const supervisedThreadId = ThreadId.make("thread:supervised");
const planThreadId = ThreadId.make("thread:plan");
const fullAccessThreadId = ThreadId.make("thread:full-access");
const endedThreadId = ThreadId.make("thread:ended");
const backgroundThreadId = ThreadId.make("thread:background");
const oldProviderThreadId = ThreadId.make("thread:old-provider-background");
const archivedThreadId = ThreadId.make("thread:archived-background");
const unknownOwnerThreadId = ThreadId.make("thread:unknown-background-owner");

const seedThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  options: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly archivedAt?: DateTime.Utc | null;
  } = {},
) =>
  projections.apply({
    id: EventId.make(`thread:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: EPOCH,
    payload: {
      ...McpToolAccessTestkit.idleThreadProjection({
        ...McpToolAccessTestkit.liveThreadShell(threadId, options),
        projectId,
      }).thread,
      archivedAt: options.archivedAt ?? null,
    },
  });

const seedRun = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  status: "running" | "completed",
) => {
  const runId = RunId.make(`run:${threadId}`);
  return projections.apply({
    id: EventId.make(`run-${status}:${threadId}`),
    type: "run.updated",
    threadId,
    runId,
    occurredAt: EPOCH,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: codexInstanceId,
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
      providerThreadId: null,
      userMessageId: MessageId.make(`msg:${threadId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: EPOCH,
      startedAt: EPOCH,
      completedAt: status === "completed" ? EPOCH : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
};

const seedBackgroundProviderSubagent = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
) =>
  Effect.gen(function* () {
    yield* seedRun(projections, threadId, "completed");
    const driver = ProviderDriverKind.make(
      providerInstanceId === claudeInstanceId ? "claudeAgent" : "codex",
    );
    yield* projections.apply({
      id: EventId.make(`provider-thread:${threadId}`),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: EPOCH,
      payload: {
        id: ProviderThreadId.make(`provider-thread:${threadId}`),
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: "task:background", kind: "subagent" }],
        createdAt: EPOCH,
        updatedAt: EPOCH,
      },
    });
  });

const seedUnknownOwnerSubagent = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    yield* seedRun(projections, threadId, "completed");
    yield* projections.apply({
      id: EventId.make(`turn-item:${threadId}`),
      type: "turn-item.updated",
      threadId,
      runId: RunId.make(`run:${threadId}`),
      occurredAt: EPOCH,
      payload: {
        id: TurnItemId.make(`item:${threadId}`),
        threadId,
        runId: RunId.make(`run:${threadId}`),
        nodeId: NodeId.make(`node:${threadId}`),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: null,
        startedAt: EPOCH,
        completedAt: null,
        updatedAt: EPOCH,
        type: "subagent",
        subagentId: NodeId.make(`subagent:${threadId}`),
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        origin: "provider_native",
        prompt: "Background check",
        childThreadId: null,
        result: null,
      },
    });
  });

const makeSeededThreadsLayer = () => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-tool-access-",
    name: "mcp-tool-access",
    environmentDescriptor: descriptorOf(here, "Here"),
  });
  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      yield* seedThread(projections, supervisedThreadId, { runtimeMode: "approval-required" });
      yield* seedRun(projections, supervisedThreadId, "running");

      yield* seedThread(projections, planThreadId, {
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      yield* seedRun(projections, planThreadId, "running");

      yield* seedThread(projections, fullAccessThreadId);
      yield* seedRun(projections, fullAccessThreadId, "running");

      yield* seedThread(projections, endedThreadId);

      yield* seedThread(projections, backgroundThreadId);
      yield* seedBackgroundProviderSubagent(projections, backgroundThreadId, codexInstanceId);

      yield* seedThread(projections, oldProviderThreadId);
      yield* seedBackgroundProviderSubagent(projections, oldProviderThreadId, claudeInstanceId);

      yield* seedThread(projections, archivedThreadId, { archivedAt: EPOCH });
      yield* seedBackgroundProviderSubagent(projections, archivedThreadId, codexInstanceId);

      yield* seedThread(projections, unknownOwnerThreadId);
      yield* seedUnknownOwnerSubagent(projections, unknownOwnerThreadId);
    }),
  );
  return seed.pipe(Layer.provideMerge(layerBase));
};

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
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
});

const clientCaller = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const ProbeToolkit = Toolkit.make(
  Tool.make("reads", probe),
  Tool.make("reads_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("acts_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("writes", probe),
  Tool.make("writes_with_capability", probe),
  Tool.make("writes_threads", {
    ...probe,
    parameters: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
  }),
  Tool.make("starts_threads", {
    ...probe,
    parameters: Schema.Struct({
      runtimeMode: Schema.optional(RuntimeMode),
      interactionMode: Schema.optional(ProviderInteractionMode),
    }),
  }),
  Tool.make("writes_environment", probe),
  Tool.make("writes_owner_work", probe),
);
const ran = Effect.succeed({ ran: "ran" });
const probeHandlers: McpToolAccess.Handlers<typeof ProbeToolkit.tools> = {
  reads: McpToolAccess.reads(() => ran),
  reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
  acts_as_caller: McpToolAccess.actsAsCaller(() => ran),
  writes: McpToolAccess.writes(() => ran, { linkedCallers: { refused: "drive the probe" } }),
  writes_with_capability: McpToolAccess.writesWithCapability(() => ran),
  writes_threads: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    () => ran,
  ),
  starts_threads: McpToolAccess.startsThreads(
    (input) => input,
    (_, modes) => Effect.succeed({ ran: `${modes.runtimeMode}/${modes.interactionMode}` }),
    "stamped",
  ),
  writes_environment: McpToolAccess.writesEnvironment(() => ran),
  writes_owner_work: McpToolAccess.writesOwnerWork("drive owner work", () => ran),
};
const layerProbeHandlers = McpToolAccess.toLayer(ProbeToolkit, probeHandlers);

const unchecked = () => ran;

// `@ts-expect-error` fails the build if one ever compiles. Never called.
export const refusedAtCompileTime = () => {
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a handler that skips its declaration
    reads: unchecked,
  });
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a declaration's fields copied onto an unchecked handler
    reads: Object.assign(
      unchecked,
      McpToolAccess.reads(() => ran),
    ),
  });
  // @ts-expect-error a declaration built outside McpToolAccess
  McpToolAccess.Declaration.make(unchecked);
  // @ts-expect-error a declaration constructed directly
  new McpToolAccess.Declaration(unchecked); // oxlint-disable-line eslint/no-new -- This type-contract test checks direct construction.
  // @ts-expect-error a handlers layer built outside McpToolAccess
  McpToolAccess.HandlersLayer.make(Layer.empty);
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- never-called compile-time probe; the registration's inferred error type is irrelevant
  McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    // @ts-expect-error a handlers layer that skipped `McpToolAccess.toLayer`
    ProbeToolkit.toLayer({
      reads: unchecked,
      reads_as_caller: unchecked,
      acts_as_caller: unchecked,
      writes: unchecked,
      writes_with_capability: unchecked,
      writes_threads: unchecked,
      starts_threads: unchecked,
      writes_environment: unchecked,
      writes_owner_work: unchecked,
    }),
  );
};

const probeServer = () =>
  McpHttpServer.toolkitRegistration(ProbeToolkit, layerProbeHandlers).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(makeSeededThreadsLayer()),
  );

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.Struct({ ran: Schema.String }), Schema.Struct({ code: Schema.String })]),
  ),
);

const call = (
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((outcome) => ("code" in outcome ? outcome.code : outcome.ran)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const supervised = threadCaller(supervisedThreadId);
const plan = threadCaller(planThreadId);
const fullAccess = threadCaller(fullAccessThreadId);
const ended = threadCaller(endedThreadId);
const background = threadCaller(backgroundThreadId);
const oldProviderBackground = threadCaller(oldProviderThreadId);
const archivedBackground = threadCaller(archivedThreadId);
const unknownOwnerBackground = threadCaller(unknownOwnerThreadId);
const mismatchedProvider = {
  ...background,
  thread: { ...background.thread!, providerInstanceId: ProviderInstanceId.make("claude") },
};
const supervisedClient = clientCaller("approval-required");
const fullAccessClient = clientCaller("full-access");
const readOnlyClient = clientCaller("read-only");
const linkedClient: McpInvocationContext.McpInvocationScope = {
  ...supervisedClient,
  client: { ...supervisedClient.client!, linked: true },
};
// A full-access link's agents can do anything this environment's user can.
const fullAccessLinkedClient: McpInvocationContext.McpInvocationScope = {
  ...fullAccessClient,
  client: { ...fullAccessClient.client!, linked: true },
};
// An administrator's ceiling narrows every client to it.
const atCeilingClient: McpInvocationContext.McpInvocationScope = {
  ...fullAccessClient,
  runtimeModeCeiling: "auto",
  client: {
    ...fullAccessClient.client!,
    narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
  },
};
const previewOnly = { ...fullAccess, capabilities: new Set(["preview"] as const) };

it.layer(probeServer())("local tool access", (it) => {
  it.effect.each([
    ["reads", ended, {}, "ran"],
    ["reads", readOnlyClient, {}, "ran"],

    ["writes", readOnlyClient, {}, "capability_denied"],
    ["writes_threads", readOnlyClient, { threadId: supervisedThreadId }, "capability_denied"],
    ["starts_threads", readOnlyClient, {}, "capability_denied"],
    ["writes_environment", readOnlyClient, {}, "capability_denied"],

    ["reads_as_caller", ended, {}, "ran"],
    ["acts_as_caller", supervised, {}, "ran"],
    ["acts_as_caller", ended, {}, "parent_not_active"],
    ["acts_as_caller", background, {}, "ran"],
    ["acts_as_caller", oldProviderBackground, {}, "parent_not_active"],
    ["acts_as_caller", mismatchedProvider, {}, "parent_not_active"],
    ["acts_as_caller", archivedBackground, {}, "parent_not_active"],
    ["acts_as_caller", unknownOwnerBackground, {}, "parent_not_active"],

    ["writes", supervised, {}, "ran"],
    ["writes", ended, {}, "parent_not_active"],
    ["writes", supervisedClient, {}, "ran"],
    ["writes", previewOnly, {}, "capability_denied"],
    ["writes_environment", previewOnly, {}, "capability_denied"],

    ["writes_with_capability", previewOnly, {}, "ran"],
    ["writes_with_capability", readOnlyClient, {}, "capability_denied"],
    ["writes_with_capability", ended, {}, "parent_not_active"],
    ["writes", linkedClient, {}, "capability_denied"],
    ["writes_with_capability", linkedClient, {}, "capability_denied"],
    ["writes", fullAccessLinkedClient, {}, "ran"],

    ["writes_threads", supervised, {}, "ran"],
    ["writes_threads", supervised, { threadId: planThreadId }, "ran"],
    [
      "writes_threads",
      supervised,
      { threadId: fullAccessThreadId },
      "runtime_mode_escalation_denied",
    ],
    [
      "writes_threads",
      plan,
      { threadId: supervisedThreadId },
      "interaction_mode_escalation_denied",
    ],
    ["writes_threads", ended, { threadId: supervisedThreadId }, "parent_not_active"],
    ["writes_threads", supervisedClient, { threadId: supervisedThreadId }, "ran"],
    [
      "writes_threads",
      supervisedClient,
      { threadId: fullAccessThreadId },
      "runtime_mode_escalation_denied",
    ],
    ["writes_threads", supervised, { threadId: "thread:missing" }, "ran"],

    ["starts_threads", supervised, {}, "approval-required/default"],
    [
      "starts_threads",
      supervised,
      { runtimeMode: "full-access" },
      "runtime_mode_escalation_denied",
    ],
    ["starts_threads", plan, {}, "approval-required/plan"],
    ["starts_threads", plan, { interactionMode: "default" }, "interaction_mode_escalation_denied"],
    ["starts_threads", fullAccess, { runtimeMode: "auto", interactionMode: "plan" }, "auto/plan"],
    ["starts_threads", ended, {}, "parent_not_active"],

    ["writes_environment", fullAccess, {}, "ran"],
    ["writes_environment", supervised, {}, "capability_denied"],
    ["writes_environment", fullAccessClient, {}, "ran"],

    ["writes_owner_work", fullAccess, {}, "ran"],
    ["writes_owner_work", supervised, {}, "capability_denied"],
    ["writes_owner_work", ended, {}, "parent_not_active"],
    ["writes_owner_work", readOnlyClient, {}, "capability_denied"],
    ["writes_owner_work", linkedClient, {}, "capability_denied"],
    ["writes_owner_work", atCeilingClient, {}, "ran"],
    ["writes_environment", atCeilingClient, {}, "capability_denied"],
  ] as const)("%s from %o with %o: %s", ([tool, scope, args, expected]) =>
    call(tool, scope, args).pipe(Effect.map((outcome) => expect(outcome).toBe(expected))),
  );

  // A full-access caller elsewhere, sending through a link approved for auto.
  it.effect(
    "a refused thread write names the link's access when it, not the caller, set the limit",
    () =>
      Effect.gen(function* () {
        const autoLink = clientCaller("auto");
        const scope: McpInvocationContext.McpInvocationScope = {
          ...autoLink,
          client: {
            ...autoLink.client!,
            linked: true,
            narrowedTo: { runtimeMode: "full-access", interactionMode: "default" },
          },
        };
        const { content } = yield* McpServer.McpServer.pipe(
          Effect.flatMap((server) =>
            server.callTool({
              name: "writes_threads",
              arguments: { threadId: fullAccessThreadId },
            }),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
        const text = content.map((part) => (part.type === "text" ? part.text : "")).join("");

        expect(text).toContain("runtime_mode_escalation_denied");
        expect(text).not.toContain("this caller's auto/default limit");
        expect(text).toMatch(/link[^.]*\bauto\b/i);
      }),
  );

  it.effect("a linked write refusal names the action its tool declared", () =>
    McpServer.McpServer.pipe(
      Effect.flatMap((server) => server.callTool({ name: "writes", arguments: {} })),
      Effect.map(({ content }) =>
        expect(content.map((part) => (part.type === "text" ? part.text : "")).join("")).toContain(
          "it cannot drive the probe.",
        ),
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, linkedClient),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    ),
  );

  it.effect("runs two history reads at a time, so a burst leaves SQLite readers for the UI", () =>
    Effect.gen(function* () {
      let running = 0;
      let mostRunning = 0;
      const HistoryToolkit = Toolkit.make(Tool.make("reads", probe));
      const built = yield* HistoryToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(
            McpToolAccess.toLayer(HistoryToolkit, {
              reads: McpToolAccess.readsHistory(() =>
                Effect.gen(function* () {
                  mostRunning = Math.max(mostRunning, ++running);
                  // Every caller that got in is counted before the first one leaves.
                  yield* Effect.yieldNow;
                  running--;
                  return { ran: "ran" };
                }),
              ),
            }),
          ),
        ),
      );
      yield* Effect.forEach(
        Array.from({ length: 6 }),
        () => built.handle("reads", {}).pipe(Stream.unwrap, Stream.runDrain),
        { concurrency: "unbounded", discard: true },
      );
      expect(mostRunning).toBe(2);
    }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccessClient)),
  );

  // Discovery hides these tools. The handler must refuse on its own if that ever changes.
  it.effect.each(["reads_as_caller", "acts_as_caller"] as const)(
    "%s refuses an outside client behind discovery",
    (tool) =>
      Effect.gen(function* () {
        const built = yield* ProbeToolkit;
        const { result } = yield* built
          .handle(tool, {})
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
        expect(result).toMatchObject({ code: "thread_credential_required" });
      }).pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(layerProbeHandlers)),
        Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccessClient),
      ),
  );
});

const box = EnvironmentId.make("environment-box");
const linkedProbe = {
  ...probe,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
  }),
};
const LinkedProbeToolkit = Toolkit.make(
  Tool.make("reads", linkedProbe),
  Tool.make("writes", linkedProbe),
  Tool.make("writes_with_capability", linkedProbe),
  Tool.make("writes_threads", linkedProbe),
  Tool.make("starts_threads", linkedProbe),
  Tool.make("writes_environment", linkedProbe),
);
/** Runs here, and tells whether `environmentId` reached the handler. */
const ranHere = <P extends object>(params: P) =>
  Effect.succeed({ ran: "environmentId" in params ? "saw environmentId" : "here" });

const makeLinkedProbeServer = () => {
  const layerThreads = makeSeededThreadsLayer();
  // Stands in for the linked environment's MCP transport, answering with where the call went.
  const layerPeerClient = Layer.succeed(
    PeerMcpClient.PeerMcpClient,
    PeerMcpClient.PeerMcpClient.of({
      call: (input) =>
        // oxlint-disable-next-line t3code/no-inline-schema-compile -- each tool call carries its own response schema
        Schema.decodeEffect(input.success)({
          ran: `${input.tool} in ${input.environmentId}`,
        }).pipe(Effect.orDie),
    }),
  );
  const layerPeerForwarding = PeerForwarding.layer.pipe(
    Layer.provide(layerPeerClient),
    Layer.provide(layerThreads),
  );
  return McpHttpServer.toolkitRegistration(
    LinkedProbeToolkit,
    McpToolAccess.toLayer(LinkedProbeToolkit, {
      reads: McpToolAccess.reads(ranHere),
      writes: McpToolAccess.writes(ranHere),
      writes_with_capability: McpToolAccess.writesWithCapability(ranHere),
      writes_threads: McpToolAccess.writesThreads((input) => [input.threadId], ranHere),
      starts_threads: McpToolAccess.startsThreads((input) => input, ranHere, "stamped"),
      writes_environment: McpToolAccess.writesEnvironment(ranHere),
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerPeerForwarding),
    Layer.provideMerge(layerThreads),
  );
};

it.layer(makeLinkedProbeServer())("linked tool access", (it) => {
  it.effect.each([
    ["reads", supervised, { environmentId: box }, "reads in environment-box"],
    ["reads", supervised, { environmentId: here }, "here"],
    ["reads", supervised, {}, "here"],

    // The caller is checked here before anything goes.
    ["writes", readOnlyClient, { environmentId: box }, "capability_denied"],
    ["writes", supervised, { environmentId: box }, "writes in environment-box"],
    ["writes_with_capability", readOnlyClient, { environmentId: box }, "capability_denied"],
    [
      "starts_threads",
      plan,
      { environmentId: box, interactionMode: "default" },
      "interaction_mode_escalation_denied",
    ],
    ["starts_threads", plan, { environmentId: box }, "starts_threads in environment-box"],
    ["writes_environment", supervised, { environmentId: box }, "capability_denied"],
    [
      "writes_environment",
      fullAccess,
      { environmentId: box },
      "writes_environment in environment-box",
    ],

    // A thread id names a thread where the call runs, and is checked there.
    [
      "writes_threads",
      supervised,
      { environmentId: box, threadId: fullAccessThreadId },
      "writes_threads in environment-box",
    ],
    [
      "writes_threads",
      supervised,
      { environmentId: here, threadId: fullAccessThreadId },
      "runtime_mode_escalation_denied",
    ],
  ] as const)("a linked %s from %o with %o: %s", ([tool, scope, args, expected]) =>
    call(tool, scope, args).pipe(Effect.map((outcome) => expect(outcome).toBe(expected))),
  );
});

it.effect("refuses to build a thread-bound tool that outside clients would be offered", () =>
  Effect.gen(function* () {
    const CallerToolkit = Toolkit.make(Tool.make("reads_as_caller", probe));
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(
        McpToolAccess.toLayer(CallerToolkit, {
          reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
        }),
      ),
    ).pipe(Effect.scoped, Effect.exit);
    expect(Exit.isFailure(built) && Cause.pretty(built.cause)).toContain(
      "reads_as_caller acts as its calling thread",
    );
  }),
);

it.effect(
  "limits Library tools to the active project and an exact user selection on this turn",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const library = yield* ArtifactLibrary.ArtifactLibrary;
      const server = yield* McpServer.McpServer;
      const remote = ProjectId.make("other-project");
      const source = ThreadId.make("other-thread");
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES (${projectId},'Local','/local','[]','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),
       (${remote},'Other','/other','[]','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`;
      const runId = RunId.make(`run:${fullAccessThreadId}`);
      const messageId = MessageId.make(`msg:${fullAccessThreadId}`);
      const message = makeMessage(fullAccessThreadId, messageId, EPOCH, { role: "user", runId });
      yield* sink.write({
        events: [
          threadCreatedEvent("source", makeThread(source, EPOCH, { projectId: remote })),
          messageUpdatedEvent("first", message),
        ],
      });
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      const item = yield* library.save({
        threadId: source,
        operationId: "other-save",
        source: { kind: "content", name: "forecast.md", text: "orchard forecast" },
      });
      yield* library.drain;
      const local: McpInvocationContext.McpInvocationScope = {
        ...fullAccess,
        artifactLibrary: true,
        capabilities: new Set(["orchestration", "artifact-library"]),
      };
      const invoke = (name: string, args: Record<string, unknown>, scope = local) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
      const read = { id: item.id, version: item.version };
      const proxy = { ...local, toolExposure: "deferred-proxy" as const };
      const discover = (enabled: boolean) =>
        invoke(
          "tool_search",
          { query: "search_artifacts read_artifact save_artifact" },
          { ...proxy, artifactLibrary: enabled },
        );
      expect((yield* discover(false)).structuredContent).toEqual({ tools: [] });
      expect((yield* discover(true)).structuredContent).toMatchObject({
        tools: expect.arrayContaining(
          ["search_artifacts", "read_artifact", "save_artifact"].map((name) =>
            expect.objectContaining({ name, inputSchema: expect.anything() }),
          ),
        ),
      });
      for (const scope of [
        fullAccess,
        clientCaller("full-access"),
        { ...local, thread: ended.thread },
        { ...local, client: { ...clientCaller("full-access").client!, linked: true } },
      ]) {
        const result = yield* invoke("read_artifact", read, scope).pipe(Effect.result);
        if (result._tag === "Failure") expect(result.failure.message).toContain("not found");
        else expect(result.success.isError).toBe(true);
      }
      expect(
        (yield* invoke("search_artifacts", { query: "orchard" })).structuredContent,
      ).toMatchObject({ items: [] });
      expect((yield* invoke("read_artifact", { ...read, environmentId: "other" })).isError).toBe(
        true,
      );
      const sessionId = AuthSessionId.make("selected-from-here");
      const time = yield* DateTime.now;
      const session = {
        sessionId,
        subject: "reader",
        method: "browser-session-cookie" as const,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        client: {
          label: null,
          ipAddress: null,
          userAgent: null,
          deviceType: "desktop" as const,
          os: null,
          browser: null,
        },
        issuedAt: time,
        expiresAt: DateTime.add(time, { minutes: 10 }),
      };
      const sessions = yield* AuthSessions.make;
      yield* sessions.create(session);
      const record = {
        kind: "artifact" as const,
        version: 1 as const,
        contextId: ComposerContextId.make("selected"),
        label: "Forecast",
        artifactId: item.id,
        artifactVersion: item.version,
        projectId: remote,
        environmentId: here,
      };
      const selected = {
        ...message,
        context: { version: 1 as const, records: [record] },
        text: formatComposerContextReference(record),
      };
      const send = yield* makeSelectionSender(library);
      const update = (id: string, value: typeof message) =>
        sink.write({ events: [messageUpdatedEvent(id, value)] });
      yield* update("untrusted", selected);
      expect((yield* invoke("read_artifact", read)).isError).toBe(true);
      yield* update("unbound", { ...selected, text: "@Forecast" }).pipe(
        send(session, { ...selected, text: "@Forecast" }),
      );
      expect((yield* invoke("read_artifact", read)).isError).toBe(true);
      yield* Effect.gen(function* () {
        yield* settings.updateSettings({ enableArtifactLibrary: false });
        yield* library.drain;
        yield* settings.updateSettings({ enableArtifactLibrary: true });
        yield* library.drain;
        yield* update("expired", selected);
      }).pipe(send(session, selected));
      expect((yield* invoke("read_artifact", read)).isError).toBe(true);
      yield* update("trusted", selected).pipe(send(session, selected));
      expect(yield* sql`SELECT * FROM artifact_turn_selections`).toHaveLength(1);
      const chosen = yield* invoke("read_artifact", read);
      expect(chosen.isError, JSON.stringify(chosen.content)).not.toBe(true);
      expect(chosen.structuredContent).toEqual(
        expect.objectContaining({
          markdown: "orchard forecast",
          item: expect.objectContaining(read),
        }),
      );
      expect((yield* invoke("read_artifact", { id: item.id })).isError).toBe(true);
      expect(
        (yield* invoke("read_artifact", read, { ...local, thread: plan.thread })).isError,
      ).toBe(true);
      const save = { operationId: "agent-forecast", name: "forecast.md", text: "New month" };
      expect(
        (yield* invoke("save_artifact", { ...save, id: item.id, baseVersion: 1 })).isError,
      ).toBe(true);
      expect(
        (yield* invoke("save_artifact", { ...save, createSeparately: true, from: read })).isError,
      ).toBe(true);
      expect(chosen.structuredContent).not.toHaveProperty("versions");
      expect(chosen.structuredContent).not.toHaveProperty("approvedVersions");
      const copy = {
        ...selected,
        context: { version: 1 as const, records: [{ ...record, createSeparately: true as const }] },
      };
      yield* update("explicit-copy", copy).pipe(send(session, copy));
      const create = { ...save, createSeparately: true, from: read };
      const copied = yield* invoke("save_artifact", create);
      expect(copied.isError, JSON.stringify(copied.content)).not.toBe(true);
      expect(copied.structuredContent).toMatchObject({ item: { projectId, version: 1 } });
      expect((yield* invoke("save_artifact", create)).structuredContent).toEqual(
        copied.structuredContent,
      );
      yield* library.drain;
      const [saved] = (yield* library.list({ projectId, query: "month" })).items;
      expect(saved!.id).not.toBe(item.id);
      expect(
        (yield* invoke(
          "tool_call",
          { name: "search_artifacts", arguments: { query: "month" } },
          proxy,
        )).structuredContent,
      ).toMatchObject({ items: [{ id: saved!.id }] });
      const revise = {
        ...save,
        id: saved!.id,
        baseVersion: 1,
        operationId: "update",
        text: "July",
      };
      expect((yield* invoke("save_artifact", revise)).structuredContent).toMatchObject({
        item: { version: 2 },
      });
      const stale = yield* invoke("save_artifact", { ...revise, operationId: "other-turn" });
      expect(stale.isError).toBe(true);
      expect(JSON.stringify(stale.content)).toContain("version_conflict");
      expect((yield* invoke("read_artifact", { id: saved!.id })).structuredContent).toMatchObject({
        markdown: "July",
        versions: [1, 2],
      });
      expect((yield* library.read(read)).markdown).toBe("orchard forecast");
      yield* sessions.revoke({ sessionId, revokedAt: time });
      expect((yield* invoke("read_artifact", read)).isError).toBe(true);
      yield* settings.updateSettings({ enableArtifactLibrary: false });
      expect((yield* invoke("search_artifacts", { query: "orchard" })).isError).toBe(true);
      yield* settings.updateSettings({ enableArtifactLibrary: true });
      yield* library.drain;
      expect(yield* sql`SELECT 1 FROM artifact_turn_selections`).toHaveLength(0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpHttpServer.layerArtifactLibraryToolkit,
          McpHttpServer.layerToolSearch,
        ).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(ArtifactLibrary.layer),
          Layer.provideMerge(makeSeededThreadsLayer()),
        ),
      ),
    ),
);
