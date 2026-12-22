import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { OpenItemId, ProjectId, ThreadId, type OpenItem } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { AcpMcpBridgeError, type McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { openItemsCommand } from "./openItems.ts";
import { ThreadToolSessionConnector } from "./thread.ts";

const makeItem = (overrides: Partial<OpenItem> = {}): OpenItem => ({
  id: OpenItemId.make("item-1"),
  title: "Clean up stale worktrees",
  direction: "needs_me",
  status: "open",
  dueAt: "2026-05-01T17:00:00Z",
  snoozedUntil: null,
  threadId: ThreadId.make("thread-1"),
  projectId: ProjectId.make("project-1"),
  source: null,
  createdAt: "2026-04-20T00:00:00.000Z",
  updatedAt: "2026-04-20T00:00:00.000Z",
  closedAt: null,
  ...overrides,
});

const runCli = (args: ReadonlyArray<string>, call: McpToolSession["call"]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-items-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<{
      readonly tool: string;
      readonly input: Readonly<Record<string, unknown>>;
    }> = [];
    const error = yield* Command.runWith(openItemsCommand, { version: "0.0.0" })([
      ...args,
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () =>
        Effect.succeed({
          call: (tool, input) => {
            calls.push({ tool, input });
            return call(tool, input);
          },
        }),
      ),
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    return {
      error,
      calls,
      lines: yield* TestConsole.logLines,
      errors: yield* TestConsole.errorLines,
    };
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

it.effect("add forwards flags to t3_open_items_add and prints the new item ID", () =>
  Effect.gen(function* () {
    const item = makeItem({
      direction: "waiting_on_other",
      counterparty: "Alex",
    });
    const added = yield* runCli(
      [
        "add",
        "Clean up stale worktrees",
        "--direction",
        "waiting_on_other",
        "--due",
        "2026-05-01T17:00:00Z",
        "--counterparty",
        "Alex",
        "--issue-url",
        "https://github.com/acme/app/issues/42",
        "--thread",
        "thread-1",
        "--project",
        "project-1",
      ],
      () => Effect.succeed({ structuredContent: { item } }),
    );
    assert.isUndefined(added.error);
    assert.deepStrictEqual(added.calls, [
      {
        tool: "t3_open_items_add",
        input: {
          title: "Clean up stale worktrees",
          direction: "waiting_on_other",
          dueAt: "2026-05-01T17:00:00Z",
          counterparty: "Alex",
          issueUrl: "https://github.com/acme/app/issues/42",
          threadId: "thread-1",
          projectId: "project-1",
        },
      },
    ]);
    assert.strictEqual(added.lines.at(-1), "item-1");
  }),
);

it.effect("list forwards filters to t3_open_items_list and validates --limit", () =>
  Effect.gen(function* () {
    const item = makeItem();
    const listed = yield* runCli(
      [
        "list",
        "--query",
        "worktrees",
        "--status",
        "all",
        "--direction",
        "needs_me",
        "--thread",
        "thread-1",
        "--project",
        "project-1",
        "--limit",
        "10",
        "--offset",
        "20",
      ],
      () => Effect.succeed({ structuredContent: { items: [item], hasMore: false } }),
    );
    assert.isUndefined(listed.error);
    assert.deepStrictEqual(listed.calls, [
      {
        tool: "t3_open_items_list",
        input: {
          status: "all",
          query: "worktrees",
          direction: "needs_me",
          threadId: "thread-1",
          projectId: "project-1",
          limit: 10,
          offset: 20,
        },
      },
    ]);
    assert.include(
      listed.lines.join("\n"),
      "item-1  open  needs_me  2026-05-01T17:00:00Z  Clean up stale worktrees",
    );

    const badLimit = yield* runCli(["list", "--limit", "0"], () =>
      Effect.die("should not call server"),
    );
    assert.deepStrictEqual(badLimit.calls, []);
    assert.include(badLimit.errors.join("\n"), "`--limit` must be between 1 and 100.");

    const badOffset = yield* runCli(["list", "--offset", "-1"], () =>
      Effect.die("should not call server"),
    );
    assert.deepStrictEqual(badOffset.calls, []);
    assert.include(badOffset.errors.join("\n"), "`--offset` must be 0 or greater.");
  }),
);

it.effect("reports a clear message when Open items is disabled on the server", () =>
  Effect.gen(function* () {
    const result = yield* runCli(["add", "Check later"], () =>
      Effect.fail(
        new AcpMcpBridgeError({
          message: "Tool 't3_open_items_add' not found",
          rpcError: { code: -32602, message: "Tool 't3_open_items_add' not found" },
        }),
      ),
    );
    assert.include(
      result.errors.join("\n"),
      "Open items is off on this machine. The user can turn it on in Settings → Labs.",
    );
  }),
);
