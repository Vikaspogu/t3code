import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProjectRemovalPreviewInput,
  type ProjectWriteFileInput,
  type ReviewDiffPreviewInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import { makeAtomRuntime } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createProjectEnvironmentAtoms } from "./projectCommands.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";

const decodePreviewInput = Schema.decodeUnknownSync(ProjectRemovalPreviewInput);

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("project-commands"),
  label: "Project commands",
  httpBaseUrl: "https://project-commands.example.test",
  wsBaseUrl: "wss://project-commands.example.test",
});

it.effect(
  "isolates unsaved language queries at the same mixed-case file and revision on two hosts",
  () => {
    const hosts = [
      Story.Host.define("one", { httpBaseUrl: "https://one.example.test" }),
      Story.Host.define("two", { httpBaseUrl: "https://two.example.test" }),
    ];
    return Story.make({ name: "project-language", hosts })(
      ...hosts.flatMap((host) => [
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host),
      ]),
      Story.do("query both environments", (state) =>
        Effect.gen(function* () {
          const runtime = yield* makeAtomRuntime(state);
          const projects = createProjectEnvironmentAtoms(runtime, {
            projectAtom: () => Atom.make(null),
          });
          const document = {
            cwd: "/Work/Tree",
            relativePath: "Src/Index.ts",
            documentId: "editor",
            version: 1,
            action: "hover",
            position: { line: 0, character: 2 },
          } as const;
          const seen = new Map<string, unknown>();
          for (const host of hosts) {
            state.host(host).setRpcHandler(WS_METHODS.projectsLanguage, ({ socket, request }) =>
              Effect.sync(() => {
                seen.set(host.environmentId, request.payload);
                socket.sendExitSuccess(request.id, { version: 1, hover: host.environmentId });
              }),
            );
          }
          yield* Effect.forEach(
            hosts,
            ({ environmentId }) =>
              projects.language
                .run(state.atomRegistry, {
                  environmentId,
                  input: { ...document, contents: environmentId },
                })
                .pipe(
                  Effect.tap((result) =>
                    Effect.sync(() => expect(result.hover).toBe(environmentId)),
                  ),
                ),
            { concurrency: "unbounded" },
          );
          for (const { environmentId } of hosts) {
            expect(seen.get(environmentId)).toEqual({ ...document, contents: environmentId });
          }
        }),
      ),
    );
  },
);

it.effect("preflights all grouped removals and binds the decision to each server", () => {
  const first = Story.Host.define("one", { httpBaseUrl: "https://one.example.test" });
  const second = Story.Host.define("two", { httpBaseUrl: "https://two.example.test" });
  const hosts = [first, second];
  const projectId = ProjectId.make("same");
  const members = hosts.map(({ environmentId }) => ({ environmentId, id: projectId }));
  return Story.make({ name: "project-removal", hosts })(
    ...hosts.flatMap((host) => [
      Story.Client.registerBearer(host),
      Story.Client.awaitConnected(host),
    ]),
    Story.do("cancel, reject a stale group, and confirm a fresh warning", (state) =>
      Effect.gen(function* () {
        const runtime = yield* makeAtomRuntime(state);
        const projects = createProjectEnvironmentAtoms(runtime, {
          projectAtom: () => Atom.make(null),
        });
        const registry = state.atomRegistry;
        let changed = false;
        const deleted: unknown[] = [];
        for (const host of hosts) {
          const server = state.host(host);
          const commandId = `delete-${host.environmentId}`;
          server.setRpcHandler(WS_METHODS.projectsPreviewRemoval, ({ socket, request }) =>
            Effect.sync(() => {
              const input = decodePreviewInput(request.payload);
              const recheck = input.keptItemsConfirmation && input.offset === undefined;
              if (recheck && changed && host === second) {
                socket.sendExitFail(request.id, {
                  _tag: "ProjectRemovalPreviewError",
                  message: "Changed",
                });
                return;
              }
              socket.sendExitSuccess(request.id, {
                commandId,
                keptItemsConfirmation: `ref-${host.environmentId}`,
                titles: recheck ? [] : [`${host.environmentId}-${input.offset}`],
                nextOffset: host === first && input.offset === 0 ? 1 : null,
              });
            }),
          );
          server.setRpcHandler(WS_METHODS.projectsMutate, ({ socket, request }) =>
            Effect.sync(() => {
              deleted.push(request.payload);
              socket.sendExitFail(request.id, {
                _tag: "ProjectMutationError",
                commandId,
                message: "Rejected",
              });
            }),
          );
        }
        const errors: unknown[] = [];
        const prepare = (approve: boolean) =>
          Effect.promise(() =>
            projects.prepareRemoval(
              registry,
              members,
              () => Atom.make(true),
              (titles) => {
                expect(titles).toEqual([
                  `${first.environmentId}-0`,
                  `${first.environmentId}-1`,
                  `${second.environmentId}-0`,
                ]);
                return approve;
              },
              (error) => errors.push(error),
            ),
          );
        expect(yield* prepare(false)).toBeNull();
        expect(errors).toHaveLength(0);
        changed = true;
        expect(yield* prepare(true)).toBeNull();
        expect(errors).toHaveLength(1);
        expect(deleted).toHaveLength(0);

        changed = false;
        const confirmed = yield* prepare(true);
        expect(confirmed).not.toBeNull();
        for (const member of members) {
          yield* projects.delete
            .run(registry, {
              environmentId: member.environmentId,
              input: { projectId, force: true, ...confirmed!(member) },
            })
            .pipe(Effect.flip);
        }
        expect(deleted).toEqual(
          hosts.map(({ environmentId }) => ({
            type: "project.delete",
            projectId,
            force: true,
            commandId: `delete-${environmentId}`,
            keptItemsConfirmation: `ref-${environmentId}`,
          })),
        );
      }),
    ),
  );
});

it.effect("saving a file refreshes uncommitted diffs of the repositories that contain it", () =>
  Effect.gen(function* () {
    const reads = new Map<string, number>();
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.sync(() => {
            const key = `${input.cwd}@${input.commitSha ?? "working-tree"}`;
            reads.set(key, (reads.get(key) ?? 0) + 1);
            return { cwd: input.cwd, generatedAt: DateTime.makeUnsafe(0), sources: [] };
          }),
        [WS_METHODS.projectsWriteFile]: (input: ProjectWriteFileInput) =>
          Effect.succeed({ relativePath: input.relativePath }),
      },
    } as unknown as RpcSession.RpcSession;
    const state: SupervisorConnectionState = {
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    };
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: yield* SubscriptionRef.make(state),
      session: yield* SubscriptionRef.make(Option.some(rpcSession)),
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
      _environmentId,
      effect,
    ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
      _environmentId,
      stream,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            followStream,
            stateChanges: () => SubscriptionRef.changes(supervisor.state),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size)),
        ),
      ),
    );
    const projects = createProjectEnvironmentAtoms(runtime, { projectAtom: () => Atom.make(null) });
    const review = createReviewEnvironmentAtoms(runtime);
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const previews = [
      { cwd: "/workspace/nested" },
      { cwd: "/workspace/nested", commitSha: "abc123" },
      { cwd: "/elsewhere" },
    ].map((input) => review.diffPreview({ environmentId: TARGET.environmentId, input }));
    const settle = Effect.forEach(previews, (preview) =>
      // getResult resumes inside the query's listener and only unsubscribes once this yields.
      AtomRegistry.getResult(registry, preview, { suspendOnWaiting: true }).pipe(
        Effect.tap(() => Effect.yieldNow),
      ),
    );
    for (const preview of previews) registry.mount(preview);
    yield* settle;

    yield* projects.writeFile.run(registry, {
      environmentId: TARGET.environmentId,
      input: { cwd: "/workspace", relativePath: "nested/src/a.ts", contents: "saved" },
    });
    yield* settle;

    expect(Object.fromEntries(reads)).toEqual({
      "/workspace/nested@working-tree": 2,
      "/workspace/nested@abc123": 1,
      "/elsewhere@working-tree": 1,
    });
  }),
);
