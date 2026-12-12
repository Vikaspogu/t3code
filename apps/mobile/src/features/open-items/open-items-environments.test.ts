import {
  EnvironmentId,
  OpenItemId,
  ScheduledTaskId,
  type OpenItem,
  type OpenItemTransition,
  type ScheduledTask,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import {
  mergeOpenItemsResults,
  openItemSections,
  openItemSourceUrl,
  openItemsEnvironmentIds,
  openItemsSourceTasks,
  openItemsThisWeek,
} from "./open-items-environments";

const openItem = (id: string, patch: Partial<OpenItem> = {}): OpenItem => ({
  id: OpenItemId.make(id),
  title: id,
  direction: "needs_me",
  status: "open",
  dueAt: null,
  snoozedUntil: null,
  threadId: null,
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
  closedAt: null,
  ...patch,
});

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

it("merges every environment's items and transitions, and keeps pending and failure", () => {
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
  const transition: OpenItemTransition = {
    id: "t1",
    itemId: OpenItemId.make("server-open"),
    title: "server-open",
    kind: "closed",
    createdAt: "2026-03-02T00:00:00.000Z",
  };

  const merged = mergeOpenItemsResults([
    [laptop, AsyncResult.success({ items: [laptopItem, item("laptop-done", "done")] })],
    [
      server,
      AsyncResult.success({ items: [item("server-open", "open")], transitions: [transition] }),
    ],
    [EnvironmentId.make("loading"), AsyncResult.initial()],
    [EnvironmentId.make("broken"), AsyncResult.failure(cause)],
  ]);

  expect(merged.items.map((entry) => entry.id)).toEqual([
    "laptop-open",
    "laptop-done",
    "server-open",
  ]);
  expect(merged.environmentIdByItem.get(laptopItem)).toBe(laptop);
  expect(merged.transitions).toEqual([transition]);
  expect(merged.isPending).toBe(true);
  expect(merged.failure).toBe(cause);
});

it("groups needs review into Needs you and snoozed items into Later", () => {
  const now = new Date("2026-03-05T12:00:00.000Z");
  const needsMe = openItem("needs-me");
  const review = openItem("review", { direction: "maybe" });
  const inProgress = openItem("in-progress", {
    direction: "needs_me",
    inProgressAt: "2026-03-05T10:00:00.000Z",
  });
  const inProgressReview = openItem("in-progress-review", {
    direction: "maybe",
    inProgressAt: "2026-03-05T11:00:00.000Z",
  });
  const waiting = openItem("waiting", { direction: "waiting_on_other" });
  const snoozed = openItem("snoozed", { snoozedUntil: "2026-03-06T09:00:00.000Z" });

  const sections = openItemSections(
    [needsMe, review, inProgress, inProgressReview, waiting, snoozed],
    now,
  );

  expect(sections.needsMe).toEqual([needsMe, review]);
  expect(sections.inProgress).toEqual([inProgress, inProgressReview]);
  expect([...sections.needsReview]).toEqual([review]);
  expect(sections.waitingOnOther).toEqual([waiting]);
  expect(sections.later).toEqual([snoozed]);
});

it("only opens HTTPS source links", () => {
  const source = (url: string) =>
    openItem("slack", {
      source: {
        kind: "slack",
        scheduledTaskId: ScheduledTaskId.make("slack-task"),
        conversationKey: "C1",
        messageId: "p1",
        url,
        excerpt: "hi",
      },
    });
  expect(openItemSourceUrl(source("https://acme.slack.com/archives/C1/p1"))).toBe(
    "https://acme.slack.com/archives/C1/p1",
  );
  expect(openItemSourceUrl(source("javascript:alert(1)"))).toBeNull();
  expect(openItemSourceUrl(source("not a url"))).toBeNull();
  expect(openItemSourceUrl(openItem("t3"))).toBeNull();
});

it("keeps the last seven local days of history, newest first", () => {
  const now = new Date(2026, 2, 10, 12);
  const at = (day: number, kind: OpenItemTransition["kind"]): OpenItemTransition => ({
    id: `${kind}-${day}`,
    itemId: OpenItemId.make("item"),
    title: "item",
    kind,
    createdAt: new Date(2026, 2, day, 8).toISOString(),
  });

  expect(
    openItemsThisWeek([at(3, "closed"), at(4, "dismissed"), at(9, "reopened")], now).map(
      (transition) => transition.id,
    ),
  ).toEqual(["reopened-9", "dismissed-4"]);
});

it("lists only scheduled tasks that report Open items", () => {
  const environmentId = EnvironmentId.make("laptop");
  const slack = { id: "slack", openItemsEnabled: true } as unknown as ScheduledTask;
  const plain = { id: "plain" } as unknown as ScheduledTask;

  expect(
    openItemsSourceTasks([[environmentId, AsyncResult.success({ tasks: [slack, plain] })]]),
  ).toEqual([{ environmentId, task: slack }]);
});
