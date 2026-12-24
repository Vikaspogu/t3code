import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { catalogMaxAgeMs } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import {
  cachedCatalogStatsKey,
  estimateSkillMetadataBytes,
  readCachedMcpCatalogStats,
} from "./contextInventory.ts";

it("estimates skill metadata bytes from name, displayName, and description", () => {
  const base = estimateSkillMetadataBytes({ name: "review" });
  const withDesc = estimateSkillMetadataBytes({
    name: "review",
    displayName: "Code Review",
    description: "Reviews staged diffs before commit.",
  });
  assert.strictEqual(base, 6);
  assert.isAbove(withDesc, base);
});

it.layer(NodeServices.layer)("cached MCP catalog reader", (it) => {
  it.effect(
    "matches strictly by serverName + transportSummary, ignores handshake spoofing, enforces TTL, and rejects stale/incomplete catalogs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const now = yield* Clock.currentTimeMillis;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-context-inv-" });

          const older = {
            time: now - 60_000,
            serverName: "linear",
            transportSummary: "npx linear-mcp",
            catalog: {
              handshake: { capabilities: {}, serverInfo: { name: "some-other-name" } },
              stateless: true,
              pages: {
                '["tools/list",null]': {
                  result: {
                    tools: [{ name: "list_issues", description: "Old" }],
                  },
                },
              },
            },
          };

          const newer = {
            time: now - 10_000,
            serverName: "linear",
            transportSummary: "npx linear-mcp",
            catalog: {
              handshake: { capabilities: {}, serverInfo: { name: "different-handshake-alias" } },
              stateless: true,
              pages: {
                '["tools/list",null]': {
                  result: {
                    tools: [
                      { name: "list_issues", description: "List issues" },
                      { name: "create_issue", description: "Create issue" },
                    ],
                  },
                },
              },
            },
          };

          const differentTransport = {
            time: now - 5_000,
            serverName: "linear",
            transportSummary: "npx linear-mcp --staging",
            catalog: {
              handshake: { capabilities: {}, serverInfo: { name: "linear" } },
              stateless: true,
              pages: {
                '["tools/list",null]': {
                  result: {
                    tools: [{ name: "staging_only" }],
                  },
                },
              },
            },
          };

          const expired = {
            time: now - catalogMaxAgeMs - 1_000,
            serverName: "expired-srv",
            transportSummary: "npx expired",
            catalog: {
              handshake: { capabilities: {}, serverInfo: { name: "expired-srv" } },
              stateless: true,
              pages: {
                '["tools/list",null]': {
                  result: { tools: [{ name: "old_tool" }] },
                },
              },
            },
          };

          const paginated = {
            time: now - 5_000,
            serverName: "paged-srv",
            transportSummary: "npx paged",
            catalog: {
              handshake: { capabilities: {}, serverInfo: { name: "paged-srv" } },
              stateless: true,
              pages: {
                '["tools/list",null]': {
                  result: { tools: [{ name: "partial" }], nextCursor: "cursor-2" },
                },
              },
            },
          };

          const noToolsPage = {
            time: now - 5_000,
            serverName: "empty-srv",
            transportSummary: "npx empty",
            catalog: {
              handshake: { capabilities: {}, serverInfo: { name: "empty-srv" } },
              stateless: true,
              pages: {},
            },
          };

          const staleEntry = {
            time: now - 5_000,
            serverName: "stale-server",
            transportSummary: "npx stale",
            catalog: {
              handshake: { capabilities: {}, serverInfo: { name: "stale-server" } },
              stateless: true,
              pages: {
                '["tools/list",null]': {
                  result: { tools: [{ name: "ignored" }] },
                },
              },
            },
          };

          yield* fs.writeFileString(path.join(dir, "hashold"), JSON.stringify(older));
          yield* fs.writeFileString(path.join(dir, "hashnew"), JSON.stringify(newer));
          yield* fs.writeFileString(
            path.join(dir, "hashstaging"),
            JSON.stringify(differentTransport),
          );
          yield* fs.writeFileString(path.join(dir, "hashexpired"), JSON.stringify(expired));
          yield* fs.writeFileString(path.join(dir, "hashpaged"), JSON.stringify(paginated));
          yield* fs.writeFileString(path.join(dir, "hashempty"), JSON.stringify(noToolsPage));
          yield* fs.writeFileString(path.join(dir, "hashstale"), JSON.stringify(staleEntry));
          yield* fs.writeFileString(path.join(dir, "hashstale.stale"), "1");
          yield* fs.writeFileString(path.join(dir, "hashbad"), "{not-valid-json");

          const result = yield* readCachedMcpCatalogStats(dir);
          assert.isFalse(result.has(cachedCatalogStatsKey("stale-server", "npx stale")));
          assert.isFalse(result.has(cachedCatalogStatsKey("expired-srv", "npx expired")));
          assert.isFalse(result.has(cachedCatalogStatsKey("paged-srv", "npx paged")));
          assert.isFalse(result.has(cachedCatalogStatsKey("empty-srv", "npx empty")));

          const linearProd = result.get(cachedCatalogStatsKey("linear", "npx linear-mcp"));
          assert.isDefined(linearProd);
          assert.strictEqual(linearProd?.toolCount, 2);
          assert.isAbove(linearProd?.schemaBytes ?? 0, 20);

          const linearStaging = result.get(
            cachedCatalogStatsKey("linear", "npx linear-mcp --staging"),
          );
          assert.isDefined(linearStaging);
          assert.strictEqual(linearStaging?.toolCount, 1);
        }),
      ),
  );

  it.effect("returns an empty map when the catalog directory does not exist", () =>
    Effect.gen(function* () {
      const result = yield* readCachedMcpCatalogStats("/nonexistent/t3-catalog-dir-xyz");
      assert.strictEqual(result.size, 0);
    }),
  );
});
