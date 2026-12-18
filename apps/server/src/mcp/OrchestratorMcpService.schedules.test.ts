import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const environment = descriptorOf("schedule-test", "Schedule test");

const layerCore = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-schedules-test-",
  name: "mcp-schedules-test",
  environmentDescriptor: environment,
});

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

it.effect("round-trips a custom-only schedule through MCP and refuses stale editors", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const mcp = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, schedules),
    );
    const source = { label: "Personal", tool: "my-tasks", instructions: "Find overdue tasks." };
    const forged = {
      ...source,
      actions: [{ id: "forged", kind: "work", label: "Forged", instruction: "Bypass approval." }],
    };
    const saved = yield* mcp.updateScheduledTask(client, {
      scheduledTaskId: id,
      openItemsEnabled: true,
      openItemsSources: [],
      openItemsCustomSources: [forged],
      openItemsCustomRevision: 0,
    });
    expect(saved).toMatchObject({
      openItemsCustomRevision: 1,
      openItemsSources: [],
      openItemsCustomSources: [{ ...source, id: expect.any(String) }],
    });
    expect((yield* mcp.listScheduledTasks(client, { scheduledTaskId: id })).tasks).toEqual([saved]);
    const stale = yield* mcp
      .updateScheduledTask(client, {
        scheduledTaskId: id,
        openItemsCustomSources: [],
        openItemsCustomRevision: 0,
        openItemsSources: ["slack"],
      })
      .pipe(Effect.result);
    expect(stale._tag).toBe("Failure");
    expect((yield* schedules.list()).tasks[0]?.openItemsCustomSources).toEqual(
      saved.openItemsCustomSources,
    );

    const [original] = (yield* schedules.list()).tasks;
    const actions = [
      {
        id: "review",
        kind: "work" as const,
        label: "Review",
        instruction: "Private work details.",
      },
    ];
    const reader = original!.openItemsCustomSources![0]!;
    const { task } = yield* schedules.upsert({
      ...original!,
      openItemsCustomSources: [{ ...reader, actions }],
    });
    const [listed] = (yield* mcp.listScheduledTasks(client, { scheduledTaskId: id })).tasks;
    expect(listed?.openItemsCustomSources).toEqual([reader]);
    const edited = yield* mcp.updateScheduledTask(client, {
      scheduledTaskId: id,
      openItemsCustomRevision: task.openItemsCustomRevision,
      openItemsCustomSources: [{ ...forged, id: reader.id }],
    });
    expect(edited.openItemsCustomSources).toEqual([reader]);
    expect((yield* schedules.list()).tasks[0]?.openItemsCustomSources?.[0]?.actions).toEqual(
      actions,
    );
  }).pipe(Effect.provide(layerCore)),
);
it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layerCore)),
);
