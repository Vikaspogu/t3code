import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OpenItem,
  type OpenItemAddInput,
  OpenItemId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as OpenItems from "../../../openItems/OpenItemsService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as OpenItemsHandlers from "./handlers.ts";
import { OpenItemsToolkit } from "./tools.ts";

const scheduledTaskId = ScheduledTaskId.make("scheduled-task:slack");
const otherScheduledTaskId = ScheduledTaskId.make("scheduled-task:other");
const threadId = ThreadId.make("thread:slack-source");
const otherThreadId = ThreadId.make("thread:other");
const projectId = ProjectId.make("project:main");
const otherProjectId = ProjectId.make("project:other");
const userMessageId = MessageId.make("message:scheduled-run");

const makeScope = (
  overrides: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  openItems: true,
  issuedAt: 0,
  ...overrides,
});

const makeItem = (overrides: Partial<OpenItem> = {}): OpenItem => ({
  id: OpenItemId.make("item-1"),
  title: "Clean up old worktrees",
  direction: "needs_me",
  status: "open",
  dueAt: null,
  snoozedUntil: null,
  threadId,
  projectId,
  source: null,
  createdAt: "2026-01-02T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  closedAt: null,
  ...overrides,
});

const callReport = Effect.gen(function* () {
  const built = yield* OpenItemsToolkit;
  const { result } = yield* built
    .handle("t3_open_items_report", { scheduledTaskId, proposals: [] })
    .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
  return result;
});

const provideReport = (
  taskThreadId: ThreadId,
  openItemsEnabled = true,
  runTaskId: ScheduledTaskId | null = scheduledTaskId,
  enabled = true,
  taskCreatedAt = "2026-01-01T00:00:00.000Z",
  restartContinuation = false,
) =>
  callReport.pipe(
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
                      openItemsEnabled,
                      enabled,
                      createdAt: taskCreatedAt,
                    } as never,
                  ],
                }),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
              getThreadProjection: () =>
                Effect.succeed({
                  runs: restartContinuation
                    ? [
                        { id: "run:scheduled", status: "interrupted", userMessageId },
                        {
                          id: "run:continuation",
                          status: "running",
                          userMessageId: MessageId.make("message:continuation"),
                          restartContinuationOfRunId: "run:scheduled",
                        },
                      ]
                    : [{ status: "running", userMessageId }],
                } as never),
              getMessagesById: () =>
                Effect.succeed(
                  new Map([
                    [
                      userMessageId,
                      {
                        id: userMessageId,
                        scheduledTaskId: runTaskId ?? undefined,
                        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
                      } as never,
                    ],
                  ]),
                ),
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(OpenItems.OpenItemsService)({
              report: (_input, authorize) =>
                authorize().pipe(
                  Effect.as({ accepted: 0, duplicates: 0, rejected: [], sources: [], checks: [] }),
                ),
            }),
          ),
        ),
      ),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope()),
  );

const makeThreadShell = (
  id: ThreadId,
  shellProjectId: ProjectId,
  options: { readonly subagent?: boolean; readonly deleted?: boolean } = {},
) => ({
  ...McpToolAccessTestkit.liveThreadShell(id),
  projectId: shellProjectId,
  deletedAt: options.deleted ? DateTime.makeUnsafe("2026-01-02T00:00:00.000Z") : null,
  lineage: {
    parentThreadId: options.subagent ? threadId : null,
    parentRunId: null,
    relationshipToParent: options.subagent ? ("subagent" as const) : null,
  },
});

const runManualTool = <Name extends "t3_open_items_add" | "t3_open_items_list">(
  name: Name,
  input: Record<string, unknown>,
  options: {
    readonly scope?: McpInvocationContext.McpInvocationScope;
    readonly shells?: ReadonlyMap<ThreadId, ReturnType<typeof makeThreadShell>>;
    readonly projects?: ReadonlySet<ProjectId>;
    readonly added?: Array<OpenItemAddInput>;
    readonly queried?: Array<OpenItems.OpenItemsQueryInput>;
    readonly queryResult?: OpenItems.OpenItemsQueryResult;
  } = {},
) => {
  const shells =
    options.shells ??
    new Map([
      [threadId, makeThreadShell(threadId, projectId)],
      [otherThreadId, makeThreadShell(otherThreadId, otherProjectId)],
    ]);
  const projects = options.projects ?? new Set([projectId, otherProjectId]);
  const added = options.added ?? [];
  const queried = options.queried ?? [];
  const queryResult = options.queryResult ?? { items: [], hasMore: false };

  return Effect.gen(function* () {
    const built = yield* OpenItemsToolkit;
    const { result } = yield* built
      .handle(name, input as never)
      .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
    return result;
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(OpenItemsHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed((shells.get(id) ?? null) as never),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeed(projects.has(id) ? Option.some({ id } as never) : Option.none()),
            }),
            Layer.mock(OpenItems.OpenItemsService)({
              add: (addInput) => {
                added.push(addInput);
                return Effect.succeed({
                  item: makeItem({
                    title: addInput.title,
                    direction: addInput.direction,
                    dueAt: addInput.dueAt ?? null,
                    threadId: addInput.threadId ?? null,
                    projectId: addInput.projectId ?? null,
                  }),
                });
              },
              queryItems: (queryInput = {}) => {
                queried.push(queryInput);
                return Effect.succeed(queryResult);
              },
            }),
          ),
        ),
      ),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, options.scope ?? makeScope()),
  );
};

it.effect("reports only for the active run of the source task's own thread", () =>
  Effect.gen(function* () {
    expect(yield* provideReport(threadId)).toMatchObject({ accepted: 0 });
    const wrongThread = yield* provideReport(otherThreadId);
    expect(wrongThread).toMatchObject({ code: "orchestration_error" });
    const ordinaryTask = yield* provideReport(threadId, false);
    expect(ordinaryTask).toMatchObject({ code: "orchestration_error" });
    const ordinaryTurn = yield* provideReport(threadId, true, null);
    expect(ordinaryTurn).toMatchObject({ code: "orchestration_error" });
    const otherRun = yield* provideReport(threadId, true, otherScheduledTaskId);
    expect(otherRun).toMatchObject({ code: "orchestration_error" });
    const pausedTask = yield* provideReport(threadId, true, scheduledTaskId, false);
    expect(pausedTask).toMatchObject({ code: "orchestration_error" });
    const recreatedTask = yield* provideReport(
      threadId,
      true,
      scheduledTaskId,
      true,
      "2026-01-03T00:00:00.000Z",
    );
    expect(recreatedTask).toMatchObject({ code: "orchestration_error" });
    const resumedRun = yield* provideReport(
      threadId,
      true,
      scheduledTaskId,
      true,
      "2026-01-01T00:00:00.000Z",
      true,
    );
    expect(resumedRun).toMatchObject({ accepted: 0 });
  }),
);

it.effect(
  "adds manual Open items with automatic thread and project linking, opt-out, and validation",
  () =>
    Effect.gen(function* () {
      const added: Array<OpenItemAddInput> = [];

      const autoLinked = yield* runManualTool(
        "t3_open_items_add",
        { title: "Clean up stale worktrees", issueUrl: "https://github.com/acme/app/issues/42" },
        { added },
      );
      expect(autoLinked).toMatchObject({
        item: {
          title: "Clean up stale worktrees",
          direction: "needs_me",
          threadId,
          projectId,
        },
      });
      expect(added.at(-1)).toMatchObject({
        title: "Clean up stale worktrees",
        issueUrl: "https://github.com/acme/app/issues/42",
        direction: "needs_me",
        threadId,
        projectId,
      });

      const unlinkedThread = yield* runManualTool(
        "t3_open_items_add",
        { title: "Standalone follow-up", threadId: null },
        { added },
      );
      expect(unlinkedThread).toMatchObject({
        item: { threadId: null, projectId: null },
      });

      const unlinkedProjectOnly = yield* runManualTool(
        "t3_open_items_add",
        { title: "Thread-only follow-up", projectId: null },
        { added },
      );
      expect(unlinkedProjectOnly).toMatchObject({
        item: { threadId, projectId: null },
      });

      const explicitOtherThread = yield* runManualTool(
        "t3_open_items_add",
        { title: "Other thread task", threadId: otherThreadId, direction: "waiting_on_other" },
        { added },
      );
      expect(explicitOtherThread).toMatchObject({
        item: { threadId: otherThreadId, projectId: otherProjectId, direction: "waiting_on_other" },
      });

      const missingThread = yield* runManualTool("t3_open_items_add", {
        title: "Bad thread",
        threadId: ThreadId.make("thread:missing"),
      });
      expect(missingThread).toMatchObject({ code: "invalid_request" });

      const missingProject = yield* runManualTool("t3_open_items_add", {
        title: "Bad project",
        projectId: ProjectId.make("project:missing"),
      });
      expect(missingProject).toMatchObject({ code: "invalid_request" });
    }),
);

it.effect(
  "blocks delegated subagents and disabled Open items on add and list, while allowing CLI clients",
  () =>
    Effect.gen(function* () {
      const subagentScope = makeScope({
        thread: {
          threadId,
          providerSessionId: `provider:${threadId}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
          subagent: true,
        },
      });
      expect(
        yield* runManualTool(
          "t3_open_items_add",
          { title: "Subagent task" },
          { scope: subagentScope },
        ),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* runManualTool("t3_open_items_list", {}, { scope: subagentScope }),
      ).toMatchObject({
        code: "capability_denied",
      });

      const subagentShells = new Map([
        [threadId, makeThreadShell(threadId, projectId, { subagent: true })],
      ]);
      expect(
        yield* runManualTool(
          "t3_open_items_add",
          { title: "Lineage subagent" },
          { shells: subagentShells },
        ),
      ).toMatchObject({ code: "capability_denied" });

      const disabledScope = makeScope({ openItems: false });
      expect(
        yield* runManualTool("t3_open_items_add", { title: "Disabled" }, { scope: disabledScope }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* runManualTool("t3_open_items_list", {}, { scope: disabledScope }),
      ).toMatchObject({
        code: "capability_denied",
      });

      const cliWriteScope = makeScope({
        thread: undefined,
        client: { sessionId: "cli-1", label: "t3 open-items cli", access: "full-access" },
      });
      expect(
        yield* runManualTool("t3_open_items_add", { title: "From CLI" }, { scope: cliWriteScope }),
      ).toMatchObject({ item: { title: "From CLI", threadId: null, projectId: null } });

      const cliReadOnlyScope = makeScope({
        thread: undefined,
        client: { sessionId: "cli-ro", label: "reader", access: "read-only" },
      });
      expect(
        yield* runManualTool(
          "t3_open_items_add",
          { title: "Blocked RO" },
          { scope: cliReadOnlyScope },
        ),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* runManualTool("t3_open_items_list", {}, { scope: cliReadOnlyScope }),
      ).toMatchObject({
        items: [],
        hasMore: false,
      });
    }),
);

it.effect("lists and searches Open items with direction, thread, project, and limit filters", () =>
  Effect.gen(function* () {
    const first = makeItem({
      id: OpenItemId.make("item-1"),
      title: "Clean up worktrees",
      direction: "needs_me",
      threadId,
      projectId,
    });
    const third = makeItem({
      id: OpenItemId.make("item-3"),
      title: "Archived cleanup",
      status: "done",
      direction: "needs_me",
      threadId,
      projectId,
    });

    const queried: Array<OpenItems.OpenItemsQueryInput> = [];
    const filtered = yield* runManualTool(
      "t3_open_items_list",
      {
        query: "cleanup",
        status: "all",
        threadId,
        projectId,
        direction: "needs_me",
        limit: 10,
        offset: 5,
      },
      { queried, queryResult: { items: [first, third], hasMore: true } },
    );
    expect(filtered).toEqual({ items: [first, third], hasMore: true });
    expect(queried).toEqual([
      {
        query: "cleanup",
        status: "all",
        threadId,
        projectId,
        direction: "needs_me",
        limit: 10,
        offset: 5,
      },
    ]);
  }),
);

it.effect("refuses linked remote callers on both add and list", () =>
  Effect.gen(function* () {
    const linkedScope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("env-1"),
      requestNamespace: "linked-env",
      thread: undefined,
      client: {
        sessionId: "linked",
        label: "linked peer",
        access: "full-access",
        linked: true,
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
      openItems: true,
    };

    const addFailure = yield* runManualTool(
      "t3_open_items_add",
      { title: "Should fail" },
      { scope: linkedScope },
    );
    expect(addFailure).toMatchObject({ code: "capability_denied" });

    const listFailure = yield* runManualTool("t3_open_items_list", {}, { scope: linkedScope });
    expect(listFailure).toMatchObject({ code: "capability_denied" });
  }),
);
