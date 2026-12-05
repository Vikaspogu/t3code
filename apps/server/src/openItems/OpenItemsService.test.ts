import * as NodeServices from "@effect/platform-node/NodeServices";
import { OpenItemError, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OpenItems from "./OpenItemsService.ts";

const authorize = () => Effect.void;
const layer = OpenItems.layer.pipe(
  Layer.provide(Layer.merge(SqlitePersistence.layerMemory, SecureRandom.layerWebCrypto)),
);

const listTitles = Effect.gen(function* () {
  const service = yield* OpenItems.OpenItemsService;
  const [first] = yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
  return first?.items.map((item) => `${item.title}:${item.status}`) ?? [];
});

it.layer(layer)("OpenItemsService", (it) => {
  it.effect("Done stamps closedAt once and Reopen clears it", () =>
    Effect.gen(function* () {
      const service = yield* OpenItems.OpenItemsService;
      const { item } = yield* service.add({ title: "Reply to Alex", direction: "needs_me" });
      assert.strictEqual(item.closedAt, null);

      const done = yield* service.update({ id: item.id, status: "done" });
      assert.isNotNull(done.item.closedAt);

      yield* TestClock.adjust(Duration.minutes(5));
      const renamed = yield* service.update({ id: item.id, title: "Reply to Alex today" });
      assert.strictEqual(renamed.item.closedAt, done.item.closedAt);

      const reopened = yield* service.update({ id: item.id, status: "open" });
      assert.strictEqual(reopened.item.closedAt, null);

      yield* service.delete({ id: item.id });
      const history = yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual(history[0]?.transitions?.map((entry) => entry.kind).sort(), [
        "closed",
        "dismissed",
        "reopened",
      ]);
      assert.strictEqual(
        history[0]?.transitions?.find((entry) => entry.kind === "closed")?.itemId,
        item.id,
      );
      assert.deepStrictEqual(yield* listTitles, []);

      const missing = yield* service.update({ id: item.id, status: "done" }).pipe(Effect.flip);
      assert.strictEqual(missing._tag, "OpenItemError");
      assert.strictEqual(missing.itemId, item.id);
    }),
  );

  it.effect("source reports dedupe by message and preserve user triage", () =>
    Effect.gen(function* () {
      const service = yield* OpenItems.OpenItemsService;
      const scheduledTaskId = ScheduledTaskId.make("scheduled-task:slack-test");
      assert.deepStrictEqual(yield* service.report({ scheduledTaskId, proposals: [] }, authorize), {
        accepted: 0,
        duplicates: 0,
        rejected: [],
      });
      const proposal = {
        title: "Reply to Priya",
        direction: "needs_me" as const,
        source: "slack" as const,
        conversationKey: "channel:D123",
        messageId: "1712345678.000100",
        url: "https://app.slack.com/client/T123/D123/p1712345678000100",
        excerpt: "Can you review the rollout plan?",
      };
      const first = yield* service.report(
        {
          scheduledTaskId,
          proposals: [
            proposal,
            { ...proposal, messageId: "bad", url: "https://user@evil.test/message" },
            {
              ...proposal,
              messageId: "mismatch",
              url: "https://app.slack.com/client/T123/D999/p1712345678000100",
            },
          ],
        },
        authorize,
      );
      assert.deepStrictEqual(first, {
        accepted: 1,
        duplicates: 0,
        rejected: [
          {
            messageId: "bad",
            message: "Expected a slack link matching the source's native IDs.",
          },
          {
            messageId: "mismatch",
            message: "Expected a slack link matching the source's native IDs.",
          },
        ],
      });
      const snapshot = yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
      const item = snapshot[0]?.items[0];
      assert.strictEqual(item?.title, proposal.title);
      assert.deepStrictEqual(item?.source, {
        kind: "slack",
        scheduledTaskId,
        conversationKey: proposal.conversationKey,
        messageId: proposal.messageId,
        url: proposal.url,
        excerpt: proposal.excerpt,
      });

      yield* service.update({ id: item!.id, status: "done", title: "Already handled" });
      const duplicate = yield* service.report(
        { scheduledTaskId, proposals: [proposal] },
        authorize,
      );
      assert.deepStrictEqual(duplicate, { accepted: 0, duplicates: 1, rejected: [] });
      const denied = yield* service
        .report({ scheduledTaskId, proposals: [{ ...proposal, messageId: "denied" }] }, () =>
          Effect.fail(new OpenItemError({ message: "Run is not active." })),
        )
        .pipe(Effect.flip);
      assert.strictEqual(denied.message, "Run is not active.");
      const afterDuplicate = yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
      assert.strictEqual(afterDuplicate[0]?.items[0]?.status, "done");
      assert.strictEqual(afterDuplicate[0]?.items[0]?.title, "Already handled");

      yield* service.delete({ id: item!.id });
      yield* service.report({ scheduledTaskId, proposals: [proposal] }, authorize);
      const canonicalDuplicate = yield* service.report(
        {
          scheduledTaskId,
          proposals: [{ ...proposal, conversationKey: "D123", messageId: "1712345678000100" }],
        },
        authorize,
      );
      assert.deepStrictEqual(canonicalDuplicate, { accepted: 0, duplicates: 1, rejected: [] });
      assert.deepStrictEqual(yield* listTitles, []);
      const concurrentProposal = {
        ...proposal,
        messageId: "1712345678.000200",
        url: "https://app.slack.com/client/T123/D123/p1712345678000200",
      };
      const reports = yield* Effect.all(
        [
          service.report({ scheduledTaskId, proposals: [concurrentProposal] }, authorize),
          service.report({ scheduledTaskId, proposals: [concurrentProposal] }, authorize),
        ],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(
        reports.reduce((sum, result) => sum + result.accepted, 0),
        1,
      );
      assert.strictEqual(
        reports.reduce((sum, result) => sum + result.duplicates, 0),
        1,
      );
      const concurrentSnapshot = yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
      const concurrentItem = concurrentSnapshot[0]?.items.find(
        (item) =>
          item.source?.kind === "slack" && item.source.messageId === concurrentProposal.messageId,
      );
      yield* service.delete({ id: concurrentItem!.id });
    }),
  );
  it.effect("Outlook and Jira reports enforce their native links and preserve Maybe", () =>
    Effect.gen(function* () {
      const service = yield* OpenItems.OpenItemsService;
      const outlookTask = ScheduledTaskId.make("scheduled-task:outlook-test");
      const outlookProposal = {
        title: "Reply to the budget thread",
        direction: "maybe" as const,
        source: "outlook" as const,
        conversationKey: "conv-1",
        messageId: "<budget@example.com>",
        url: "https://outlook.office.com/mail/inbox/id/<budget@example.com>",
        excerpt: "Can you confirm the budget?",
      };
      const outlook = yield* service.report(
        {
          scheduledTaskId: outlookTask,
          proposals: [
            outlookProposal,
            { ...outlookProposal, messageId: "bad", url: "https://evil.test/bad" },
          ],
        },
        authorize,
      );
      assert.deepStrictEqual(outlook, {
        accepted: 1,
        duplicates: 0,
        rejected: [
          {
            messageId: "bad",
            message: "Expected a outlook link matching the source's native IDs.",
          },
        ],
      });
      const [outlookSnapshot] = yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
      const item = outlookSnapshot?.items.find((candidate) => candidate.source?.kind === "outlook");
      assert.strictEqual(item?.direction, "maybe");
      const confirmed = yield* service.update({ id: item!.id, direction: "needs_me" });
      assert.strictEqual(confirmed.item.direction, "needs_me");

      const jiraTask = ScheduledTaskId.make("scheduled-task:jira-test");
      const jira = yield* service.report(
        {
          scheduledTaskId: jiraTask,
          proposals: [
            {
              title: "Answer the rollout question",
              direction: "waiting_on_other" as const,
              source: "jira" as const,
              conversationKey: "OPS-123",
              messageId: "10042",
              url: "https://jira.example.com/browse/OPS-123?focusedCommentId=10042#comment-10042",
              excerpt: "What is the rollout status?",
            },
            {
              title: "Jira under a context path",
              direction: "needs_me" as const,
              source: "jira" as const,
              conversationKey: "OPS-125",
              messageId: "10043",
              url: "https://company.example.com/jira/browse/OPS-125?focusedCommentId=10043",
              excerpt: "Jira Data Center often serves from /jira.",
            },
            {
              title: "Insecure link",
              direction: "needs_me" as const,
              source: "jira" as const,
              conversationKey: "OPS-124",
              messageId: "http",
              url: "http://jira.example.com/browse/OPS-124",
              excerpt: "Plain HTTP is rejected.",
            },
          ],
        },
        authorize,
      );
      assert.strictEqual(jira.accepted, 2);
      assert.deepStrictEqual(
        jira.rejected.map((entry) => entry.messageId),
        ["http"],
      );
      const otherSite = yield* service.report(
        {
          scheduledTaskId: jiraTask,
          proposals: [
            {
              title: "Answer the rollout question",
              direction: "waiting_on_other" as const,
              source: "jira" as const,
              conversationKey: "OPS-123",
              messageId: "10042",
              url: "https://jira.other.example/browse/OPS-123?focusedCommentId=10042",
              excerpt: "What is the rollout status?",
            },
          ],
        },
        authorize,
      );
      assert.strictEqual(otherSite.accepted, 1);
      const [snapshot] = yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual(
        snapshot?.items
          .filter((candidate) => candidate.source?.kind === "jira")
          .map((candidate) => candidate.source?.conversationKey)
          .toSorted(),
        ["OPS-123", "OPS-123", "OPS-125"],
      );
      for (const candidate of snapshot?.items ?? []) yield* service.delete({ id: candidate.id });
    }),
  );

  it.effect("closed items leave the list after the closed window", () =>
    Effect.gen(function* () {
      const service = yield* OpenItems.OpenItemsService;
      const kept = yield* service.add({ title: "Still open", direction: "waiting_on_other" });
      yield* TestClock.adjust(Duration.minutes(1));
      const closed = yield* service.add({ title: "Finished", direction: "needs_me" });
      yield* service.update({ id: closed.item.id, status: "done" });
      assert.deepStrictEqual(yield* listTitles, ["Still open:open", "Finished:done"]);

      yield* TestClock.adjust(Duration.days(OpenItems.OPEN_ITEMS_CLOSED_WINDOW_DAYS + 1));
      assert.deepStrictEqual(yield* listTitles, ["Still open:open"]);

      yield* service.delete({ id: kept.item.id });
    }),
  );

  it.effect("every live subscriber sees a change and a late subscriber starts from it", () =>
    Effect.gen(function* () {
      const service = yield* OpenItems.OpenItemsService;
      const watch = Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const fiber = yield* service.subscribe().pipe(
          Stream.tap(() => Deferred.succeed(ready, undefined)),
          Stream.take(2),
          Stream.map(({ items }) => items.map((item) => item.title)),
          Stream.runCollect,
          Effect.forkScoped,
        );
        // The first snapshot proves the subscription exists before the write.
        yield* Deferred.await(ready);
        return fiber;
      });
      const first = yield* watch;
      const second = yield* watch;

      const { item } = yield* service.add({ title: "Ping Sam", direction: "waiting_on_other" });
      assert.deepStrictEqual(yield* Fiber.join(first), [[], ["Ping Sam"]]);
      assert.deepStrictEqual(yield* Fiber.join(second), [[], ["Ping Sam"]]);
      assert.deepStrictEqual(yield* listTitles, ["Ping Sam:open"]);

      yield* service.delete({ id: item.id });
    }).pipe(Effect.scoped),
  );
});

it.effect("items survive a restart and keep a link to a thread that no longer exists", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(yield* fs.makeTempDirectoryScoped(), "state.sqlite");
    // A fresh layer per run opens the same file the way a restarted server would.
    const run = <A, E>(effect: Effect.Effect<A, E, OpenItems.OpenItemsService>) =>
      effect.pipe(
        Effect.provide(
          OpenItems.layer.pipe(
            Layer.provide(
              Layer.merge(SqlitePersistence.layerFromPath(dbPath), SecureRandom.layerWebCrypto),
            ),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
    // No thread with this id was ever created on this server.
    const threadId = ThreadId.make("thread:deleted");

    const added = yield* run(
      Effect.gen(function* () {
        const service = yield* OpenItems.OpenItemsService;
        return yield* service.add({ title: "Follow up", direction: "needs_me", threadId });
      }),
    );
    const [afterRestart] = yield* run(
      Effect.gen(function* () {
        const service = yield* OpenItems.OpenItemsService;
        return yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
      }),
    );

    assert.deepStrictEqual(afterRestart?.items, [added.item]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
