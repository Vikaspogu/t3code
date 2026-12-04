import { EnvironmentId, OpenItemId, type OpenItem } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { mergeOpenItemsResults, openItemsEnvironmentIds } from "./open-items-environments";

it("uses every connected environment that enables open items and has a config", () => {
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const disabled = EnvironmentId.make("disabled");
  const disconnected = EnvironmentId.make("disconnected");
  const noConfig = EnvironmentId.make("no-config");
  const enabledConfig = { settings: { openItemsEnabled: true } };
  const configs = new Map([
    [laptop, enabledConfig],
    [server, enabledConfig],
    [disabled, { settings: { openItemsEnabled: false } }],
    [disconnected, enabledConfig],
  ]);

  expect(openItemsEnvironmentIds([laptop, disabled, noConfig, server], configs)).toEqual([
    laptop,
    server,
  ]);
});

it("merges every environment's items, counts open ones, and keeps pending and failure", () => {
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const item = (id: string, status: OpenItem["status"]): OpenItem => ({
    id: OpenItemId.make(id),
    title: id,
    direction: "needs_me",
    status,
    dueAt: null,
    snoozedUntil: null,
    threadId: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    closedAt: status === "open" ? null : "2026-03-02T00:00:00.000Z",
  });
  const laptopItem = item("laptop-open", "open");
  const cause = Cause.fail("offline");

  const merged = mergeOpenItemsResults([
    [laptop, AsyncResult.success({ items: [laptopItem, item("laptop-done", "done")] })],
    [server, AsyncResult.success({ items: [item("server-open", "open")] })],
    [EnvironmentId.make("loading"), AsyncResult.initial()],
    [EnvironmentId.make("broken"), AsyncResult.failure(cause)],
  ]);

  expect(merged.items.map((entry) => entry.id)).toEqual([
    "laptop-open",
    "laptop-done",
    "server-open",
  ]);
  expect(merged.environmentIdByItem.get(laptopItem)).toBe(laptop);
  expect(merged.openCount).toBe(2);
  expect(merged.isPending).toBe(true);
  expect(merged.failure).toBe(cause);
});
