import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import { createInboxReturnTracker } from "@t3tools/client-runtime/state/thread-inbox";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";
import {
  createPendingThreadOrder,
  createThreadMovePlanner,
  threadOrderAfterMove,
  threadDropLifecycle,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
  type ThreadMoveAvailability,
} from "./threadOrder";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { canSnooze, resolveSnoozePresets } from "@t3tools/client-runtime/state/thread-settled";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { describe, expect, it, vi } from "vite-plus/test";

import { m } from "../../i18n/messages";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { makeRawThreadShell, makeThreadShellFixture } from "../../test-fixtures";
import { threadJumpTarget } from "../keyboard/threadKeyboardShortcuts";
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  filterThreadListV2ActiveMoveOrder,
  getThreadListV2OrderedSection,
  resolveThreadListV2HermesHomes,
  resolveThreadListV2ShelfDot,
  layoutThreadListV2RowMenuActions,
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SwipeActions,
  resolveThreadListV2SnoozePresets,
  resolveThreadListV2SnoozePresetsByEnvironment,
  resolveThreadListV2RowStatus,
  resolveThreadListV2Status,
  resolveThreadListV2WokeAt,
  threadListV2ListItemsAreEqual,
  threadListV2RowAccessibilityLabel,
  threadListV2ShowMoreAccessibilityLabel,
  threadHasUnseenCompletion,
  type ThreadListV2ListItem,
} from "./threadListV2";

const environmentId = EnvironmentId.make("environment-1");
const decodeThreadShell = Schema.decodeUnknownSync(OrchestrationV2ThreadShell);

function makeThread(
  input: Partial<EnvironmentThreadShell> & Pick<EnvironmentThreadShell, "id" | "title">,
): EnvironmentThreadShell {
  return makeThreadShellFixture({
    environmentId,
    ...input,
  });
}

const NOW = "2026-06-02T00:00:00.000Z";

describe("resolveThreadListV2SnoozeMenuSelection", () => {
  it("recomputes the environment's presets instead of using old timestamps", () => {
    const presets = [{ kind: "after", minutes: 360 }] as const;
    const displayedPresets = resolveSnoozePresets(new Date(2026, 4, 8, 10), { presets });
    const selectedAt = new Date(2026, 4, 8, 10, 30);
    const selection = resolveThreadListV2SnoozeMenuSelection({
      event: "snooze:after:360",
      displayedPresets,
      now: selectedAt,
      presets,
    });

    expect(selection._tag).toBe("selected");
    if (selection._tag === "selected") {
      expect(selection.preset.snoozedUntil).toBe(
        new Date(selectedAt.getTime() + 6 * 60 * 60 * 1_000).toISOString(),
      );
    }
  });
});

describe("resolveThreadListV2SnoozePresets", () => {
  it("reads preset times from the list minute, not the clock at first render", () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: new Date(2026, 4, 8, 10) });
    const laterMinute = new Date(2026, 4, 8, 19, 15).toISOString();

    const presets = resolveThreadListV2SnoozePresets({
      secondary: "snooze",
      now: laterMinute,
      presets: undefined,
    });

    expect(presets.find((preset) => preset.id === "after:60")?.snoozedUntil).toBe(
      new Date(2026, 4, 8, 20, 15).toISOString(),
    );
    // The evening preset is gone by 19:15; a reading from 10:00 would still offer it.
    expect(presets.map((preset) => preset.id)).not.toContain("at:today:18:00");
  });
});

describe("resolveThreadListV2SnoozePresetsByEnvironment", () => {
  it("shares default presets and keeps custom settings and wake times per environment", () => {
    const otherDefault = EnvironmentId.make("environment-2");
    const custom = EnvironmentId.make("environment-3");
    const settings = new Map([
      [environmentId, undefined],
      [otherDefault, undefined],
      [custom, [{ kind: "after", minutes: 360 }] as const],
    ]);

    const presets = resolveThreadListV2SnoozePresetsByEnvironment(settings, NOW, m, "en");
    expect(presets.get(environmentId)).toBe(presets.get(otherDefault));
    expect(presets.get(custom)?.map(({ id }) => id)).toEqual(["after:360", "indefinite"]);
    expect(presets.get(custom)?.[0]?.snoozedUntil).toBe("2026-06-02T06:00:00.000Z");
  });
});

describe("layoutThreadListV2RowMenuActions", () => {
  const actions = (...ids: string[]): MenuAction[] => ids.map((id) => ({ id, title: id }));
  const leafIds = (items: readonly MenuAction[]): string[] =>
    items.flatMap((item) => (item.subactions ? leafIds(item.subactions) : [item.id!]));

  it("keeps every action once while nesting iOS secondary actions under More", () => {
    const full = {
      direct: actions("new-thread-on-branch", "copy-thread", "copy-thread-id", "settle", "snooze"),
      reorder: actions("arrange", "move-up", "move-down"),
      pin: actions("unpin"),
      secondary: actions("rename", "regenerate-title", "turn-into-project", "archive", "delete"),
    };
    const flat = layoutThreadListV2RowMenuActions({ ...full, nested: false });
    const nested = layoutThreadListV2RowMenuActions({ ...full, nested: true });

    expect(flat.map((action) => action.id)).toEqual(
      [...full.direct, ...full.reorder, ...full.pin, ...full.secondary].map((action) => action.id),
    );
    expect(nested.map((action) => action.id)).toEqual([
      "new-thread-on-branch",
      "copy-thread",
      "copy-thread-id",
      "settle",
      "snooze",
      "unpin",
      "more",
    ]);
    expect(nested.at(-1)?.subactions?.map((action) => action.id)).toEqual([
      "arrange-menu",
      "rename",
      "regenerate-title",
      "turn-into-project",
      "archive",
      "delete",
    ]);
    expect(leafIds(nested).toSorted()).toEqual(leafIds(flat).toSorted());

    // Slim rows only offer "Arrange threads…", which needs no submenu of its own.
    const slim = layoutThreadListV2RowMenuActions({
      ...full,
      reorder: actions("arrange"),
      nested: true,
    });
    expect(slim.at(-1)?.subactions?.[0]?.id).toBe("arrange");
  });
});

describe("resolveThreadListV2Status", () => {
  it.each(["preparing", "queued", "starting", "running", "waiting"] as const)(
    "qualifies a cached %s runtime while reconnecting",
    (status) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          status,
          activeRunId: RunId.make("run-disconnected"),
          latestRunId: RunId.make("run-disconnected"),
        }),
      );
      expect(resolveThreadListV2Status({ ...thread, connectionPhase: "reconnecting" })).toBe(
        "reconnecting",
      );
    },
  );

  it.each(["failed", "completed", "cancelled", "interrupted"] as const)(
    "preserves a cached %s outcome while disconnected",
    (status) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          status,
          latestRunId: RunId.make("run-ended"),
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
          lastVisitedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
        }),
      );
      const disconnected = { ...thread, connectionPhase: "reconnecting" as const };
      expect(resolveThreadListV2Status(disconnected)).toBe(
        status === "failed" ? "failed" : "ready",
      );
      expect(threadHasUnseenCompletion(disconnected)).toBe(threadHasUnseenCompletion(thread));
    },
  );

  it.each([
    ["connecting", "connecting"],
    ["reconnecting", "reconnecting"],
    ["offline", "offline"],
    ["error", "offline"],
    ["unsupported", "offline"],
    ["available", "offline"],
    ["connected", "working"],
    [undefined, "working"],
  ] as const)(
    "presents cached running work with connection phase %s",
    (connectionPhase, expected) => {
      const thread = makeThread({
        id: ThreadId.make("disconnected"),
        title: "Disconnected",
        runtime: {
          status: "running",
          activeRunId: RunId.make("run-disconnected"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: NOW,
        },
        connectionPhase,
      });
      expect(resolveThreadListV2Status(thread)).toBe(expected);
      expect(resolveThreadListV2Status({ ...thread, hasPendingApprovals: true })).toBe("approval");
      expect(resolveThreadListV2Status({ ...thread, hasPendingUserInput: true })).toBe("input");
    },
  );

  it("presents decoded thread waits as Waiting while preserving requests and older servers", () => {
    const raw = makeRawThreadShell({
      status: "running",
      activeRunId: RunId.make("run-wait"),
      latestRunId: RunId.make("run-wait"),
    });
    const present = (shell: unknown) => presentThreadShell(environmentId, decodeThreadShell(shell));

    expect(resolveThreadListV2Status(present(raw))).toBe("working");
    const blocked = present({ ...raw, blockedOnThreadWait: true });
    expect(
      resolveThreadListV2Status({
        ...blocked,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
      }),
    ).toBe("approval");
    expect(resolveThreadListV2Status({ ...blocked, hasPendingUserInput: true })).toBe("input");
    expect(resolveThreadListV2Status(blocked)).toBe("waiting");
    expect(resolveThreadListV2Status(present({ ...raw, blockedOnThreadWait: false }))).toBe(
      "working",
    );
  });

  it("settles a failure the user opened to ready in the row, keeping the raw status", () => {
    const failed = presentThreadShell(
      environmentId,
      makeRawThreadShell({
        status: "failed",
        latestRunId: RunId.make("run-failed"),
        latestRunCompletedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
        lastVisitedAt: DateTime.makeUnsafe(NOW),
      }),
    );

    expect(resolveThreadListV2Status(failed)).toBe("failed");
    expect(resolveThreadListV2RowStatus(failed)).toBe("ready");
    expect(resolveThreadListV2RowStatus({ ...failed, lastVisitedAt: null })).toBe("failed");
    expect(resolveThreadListV2RowStatus(failed, { preserveFailedStatus: true })).toBe("failed");
  });

  it("shows a waiting guest message as Request, after the agent's own requests", () => {
    const thread = presentThreadShell(
      environmentId,
      decodeThreadShell(makeRawThreadShell({ status: "running" })),
    );
    const guest = { ...thread, pendingGuestMessageCount: 1 };

    expect(resolveThreadListV2Status(guest)).toBe("request");
    expect(resolveThreadListV2Status({ ...guest, hasPendingUserInput: true })).toBe("input");
    expect(resolveThreadListV2Status({ ...guest, hasPendingApprovals: true })).toBe("approval");
  });

  it.each([
    { roster: "dev server", task: { kind: "command" }, status: "ready" },
    { roster: "dev server watchdog", task: { kind: "monitor" }, status: "ready" },
    { roster: "awaited command", task: { kind: "command", awaited: true }, status: "waiting" },
  ] as const)(
    "presents an unseen completion with a $roster roster as $status",
    ({ task, status }) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          latestRunId: RunId.make("run-background-completion"),
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
          lastVisitedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
          pendingBackgroundTasks: [{ taskId: "background-work", ...task }],
        }),
      );

      expect(resolveThreadListV2Status(thread)).toBe(status);
      expect(threadHasUnseenCompletion(thread)).toBe(true);
    },
  );

  it.each(["interrupted", "cancelled"] as const)(
    "does not present a %s run as an unseen completion",
    (status) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          latestRunId: RunId.make("run-stopped"),
          status,
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
          lastVisitedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
        }),
      );

      expect(threadHasUnseenCompletion(thread)).toBe(false);
    },
  );
});

describe("threadListV2ShowMoreAccessibilityLabel", () => {
  it.each([
    [1, "Show 1 more settled thread"],
    [2, "Show 2 more settled threads"],
    [26, "Show 25 more settled threads"],
  ])("announces the next page for %i hidden settled threads", (hiddenCount, expected) => {
    expect(threadListV2ShowMoreAccessibilityLabel(hiddenCount)).toBe(expected);
  });
});

describe("threadListV2RowAccessibilityLabel", () => {
  const row = {
    title: "Fix login",
    variant: "card",
    woke: false,
    statusLabel: undefined,
    timeLabel: "5m",
    snoozeWakeLabel: undefined,
    providerNameLabel: "Codex",
    hasQueuedMessages: false,
    regeneratingTitle: false,
  } as const;

  it("speaks the status or time the row shows beside its title", () => {
    expect(threadListV2RowAccessibilityLabel({ ...row, statusLabel: "Approval" })).toBe(
      "Fix login, Approval, Codex",
    );
    expect(threadListV2RowAccessibilityLabel(row)).toBe("Fix login, 5m, Codex");
    expect(threadListV2RowAccessibilityLabel({ ...row, woke: true, statusLabel: "Done" })).toBe(
      "Fix login, Woke, Codex",
    );
    expect(
      threadListV2RowAccessibilityLabel({
        ...row,
        variant: "slim",
        statusLabel: "Failed",
        snoozeWakeLabel: "in 2h",
      }),
    ).toBe("Fix login, in 2h, Codex");
  });
});

describe("resolveThreadListV2SwipeActions", () => {
  it("offers snooze for a presented input request and moves it onto the snoozed shelf", () => {
    const raw = makeRawThreadShell({
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("question"),
        kind: "user_input",
        createdAt: DateTime.makeUnsafe(NOW),
      },
    });
    const thread = presentThreadShell(environmentId, raw);
    expect(thread.pendingUserInputAt).toBe(NOW);
    expect(
      resolveThreadListV2SwipeActions({
        variant: "card",
        settlementSupported: true,
        snoozeSupported: true,
        snoozable: canSnooze(thread, { now: NOW }),
      }).secondary,
    ).toBe("snooze");

    const layout = buildThreadListV2Items({
      threads: [{ ...thread, snoozedAt: NOW, snoozedUntil: "2026-06-03T00:00:00.000Z" }],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      snoozeEnvironmentIds: new Set([environmentId]),
    });
    expect(layout.snoozedCount).toBe(1);
  });
});

describe("search lists ranked matches", () => {
  const matchKey = (id: string) =>
    threadSearchMatchKey({ environmentId, threadId: ThreadId.make(id) });

  it("lists matches by rank across shelves, then threads listed for their messages", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("notes"), title: "Deploy notes" }),
        makeThread({ id: ThreadId.make("mentioned"), title: "Weekly notes" }),
        makeThread({ id: ThreadId.make("exact"), title: "Deploy", settledOverride: "settled" }),
      ],
      environmentId: null,
      searchQuery: "deploy",
      matchedThreadKeys: new Set([matchKey("mentioned"), matchKey("notes")]),
      settledShelfExpanded: false,
      now: NOW,
    });
    // The exact title leads even from a collapsed Settled shelf, and keeps its look.
    expect(layout.items.map((item) => [item.thread.id, item.variant])).toEqual([
      ["exact", "slim"],
      ["notes", "card"],
      ["mentioned", "card"],
    ]);
    expect([...layout.contentOnlyThreadKeys]).toEqual([matchKey("mentioned")]);
  });
});

describe("getThreadListV2OrderedSection", () => {
  it("uses each saved order and excludes settled, snoozed, and archived rows", () => {
    const threads = [
      makeThread({ id: ThreadId.make("active-later"), title: "Later", activeOrderKey: "t" }),
      makeThread({ id: ThreadId.make("active-first"), title: "First", activeOrderKey: "f" }),
      makeThread({ id: ThreadId.make("active-new"), title: "New" }),
      makeThread({
        id: ThreadId.make("pinned-later"),
        title: "Pinned later",
        pinnedAt: NOW,
        pinOrderKey: "t",
        activeOrderKey: "f",
      }),
      makeThread({
        id: ThreadId.make("pinned-first"),
        title: "Pinned first",
        pinnedAt: NOW,
        pinOrderKey: "f",
        activeOrderKey: "t",
      }),
      makeThread({ id: ThreadId.make("settled"), title: "Settled", settledOverride: "settled" }),
      makeThread({ id: ThreadId.make("archived"), title: "Archived", archivedAt: NOW }),
      makeThread({
        id: ThreadId.make("snoozed"),
        title: "Snoozed",
        snoozedUntil: "2026-06-03T10:00:00.000Z",
        snoozedAt: NOW,
      }),
      makeThread({
        id: ThreadId.make("pinned-snoozed"),
        title: "Pinned snoozed",
        pinnedAt: NOW,
        snoozedUntil: "2026-06-03T10:00:00.000Z",
        snoozedAt: NOW,
      }),
    ];
    expect(
      getThreadListV2OrderedSection({ threads, section: "active", now: NOW }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["active-new", "active-first", "active-later"]);
    expect(
      getThreadListV2OrderedSection({ threads, section: "pinned", now: NOW }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["pinned-first", "pinned-later"]);
  });
});

describe("buildThreadListV2Items", () => {
  it("renders activity matches directly and keeps only the selected thread outside the filter", () => {
    const instanceId = ProviderInstanceId.make("hermes-shared");
    const otherEnvironment = EnvironmentId.make("environment-2");
    const request = makeThread({
      id: ThreadId.make("request"),
      title: "Request",
      providerInstanceId: instanceId,
      hasPendingApprovals: true,
    });
    const stale = { ...request, id: ThreadId.make("stale"), environmentId: otherEnvironment };
    const coding = makeThread({
      id: ThreadId.make("coding"),
      title: "Coding",
      hasPendingApprovals: true,
    });
    const pin = { ...coding, id: ThreadId.make("pin"), pinnedAt: NOW, hasPendingApprovals: false };
    const running = makeThread({
      id: ThreadId.make("running"),
      title: "Running",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: NOW,
      },
    });
    const settledUnread = makeThread({
      id: ThreadId.make("settled-unread"),
      title: "Settled unread",
      settledOverride: "settled",
      lastVisitedAt: "2026-06-01T00:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-settled"),
        status: "completed",
        requestedAt: NOW,
        startedAt: NOW,
        completedAt: NOW,
        assistantMessageId: null,
      },
    });
    const snoozedIdle = makeThread({
      id: ThreadId.make("snoozed-idle"),
      title: "Snoozed idle",
      snoozedUntil: "2026-06-03T10:00:00.000Z",
      snoozedAt: NOW,
    });
    const threads = [request, stale, coding, pin, running, settledUnread, snoozedIdle];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      selectedThreadKey: `${otherEnvironment}:${stale.id}`,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: false }],
        lens: "needs-you",
        liveEnvironmentIds: new Set([environmentId]),
      },
    });
    expect(layout.items.map(({ thread }) => thread.id)).toEqual([coding.id, request.id, stale.id]);
    expect(layout.conversationCounts).toEqual({
      all: 6,
      "needs-you": 2,
      completed: 1,
      running: 1,
      unknown: 1,
    });

    const completedLayout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: false }],
        lens: "completed",
        liveEnvironmentIds: new Set([environmentId]),
      },
    });
    expect(completedLayout.items.map(({ thread }) => thread.id)).toEqual([settledUnread.id]);

    const runningLayout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: false,
      pinnedShelfExpanded: false,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: false }],
        lens: "running",
        liveEnvironmentIds: new Set([environmentId]),
      },
    });
    expect(runningLayout.items.map(({ thread }) => thread.id)).toEqual([running.id]);
    expect(runningLayout.workingCount).toBe(0);
    expect(runningLayout.pinnedCount).toBe(0);
  });

  it("shows coding and Hermes together when the conversation lens is All", () => {
    const instanceId = ProviderInstanceId.make("hermes-shared");
    const coding = makeThread({
      id: ThreadId.make("coding"),
      title: "Coding",
      hasPendingApprovals: true,
    });
    const hermes = makeThread({
      id: ThreadId.make("hermes"),
      title: "Hermes",
      providerInstanceId: instanceId,
    });
    const layout = buildThreadListV2Items({
      threads: [coding, hermes],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: true }],
        lens: "all",
        liveEnvironmentIds: new Set([environmentId]),
      },
    });

    expect(new Set(layout.items.map(({ thread }) => thread.id))).toEqual(
      new Set([coding.id, hermes.id]),
    );
    expect(layout.conversationCounts).toEqual({
      all: 2,
      "needs-you": 1,
      completed: 0,
      running: 0,
      unknown: 0,
    });
    expect(layout.hermesHomes).toHaveLength(1);
    const listItems = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      hermesHomes: layout.hermesHomes,
      idleCount: layout.idleCount,
      idleShelfExpanded: true,
    });
    expect(
      listItems.map((item) =>
        item.type === "v2-thread" ? [item.item.thread.id, item.item.hermesHome] : item.type,
      ),
    ).toEqual(["v2-hermes-home", [hermes.id, true], "v2-idle-shelf", [coding.id, undefined]]);

    const collapsedLayout = buildThreadListV2Items({
      threads: [coding, hermes],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: true }],
        lens: "all",
        liveEnvironmentIds: new Set([environmentId]),
        collapsedHomeKeys: new Set([JSON.stringify([environmentId, instanceId])]),
      },
    });
    expect(collapsedLayout.items.map(({ thread }) => thread.id)).toEqual([coding.id]);
    expect(collapsedLayout.hermesHomes?.[0]).toMatchObject({
      collapsed: true,
      loadedCount: 1,
    });

    const completedThread = makeThread({
      id: ThreadId.make("done-thread"),
      title: "Completed",
      lastVisitedAt: "2026-06-01T00:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-done"),
        status: "completed",
        requestedAt: "2026-06-01T12:00:00.000Z",
        startedAt: "2026-06-01T12:00:00.000Z",
        completedAt: "2026-06-01T12:05:00.000Z",
        assistantMessageId: null,
      },
    });
    const completedLayout = buildThreadListV2Items({
      threads: [coding, hermes, completedThread],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: true }],
        lens: "completed",
        liveEnvironmentIds: new Set([environmentId]),
      },
    });
    expect(completedLayout.items.map(({ thread }) => thread.id)).toEqual([completedThread.id]);
    expect(completedLayout.conversationCounts).toEqual({
      all: 3,
      "needs-you": 1,
      completed: 1,
      running: 0,
      unknown: 0,
    });

    const needsYouLayout = buildThreadListV2Items({
      threads: [coding, hermes],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: true }],
        lens: "needs-you",
        liveEnvironmentIds: new Set([environmentId]),
      },
    });
    expect(needsYouLayout.items.map(({ thread }) => thread.id)).toEqual([coding.id]);
    const hermesDraft = {
      kind: "draft" as const,
      key: "draft-task:draft-hermes",
      environmentId,
      projectId: coding.projectId,
      projectTitle: undefined,
      projectCwd: undefined,
      title: "Hermes draft",
      createdAt: NOW,
      draftKey: "draft-hermes",
      draft: {
        text: "Hermes draft",
        attachments: [],
        updatedAt: NOW,
        providerScope: { environmentId, instanceId },
      },
    };
    const draftExpanded = buildThreadListV2ListItems({
      ...buildThreadListV2Items({
        threads: [coding, hermes],
        pendingTasks: [hermesDraft],
        environmentId: null,
        searchQuery: "",
        now: NOW,
        conversation: {
          homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: true }],
          lens: "all",
          liveEnvironmentIds: new Set([environmentId]),
        },
      }),
      pendingTasks: [hermesDraft],
      idleShelfExpanded: true,
    });
    expect(
      draftExpanded.map((item) =>
        item.type === "v2-thread"
          ? [item.item.thread.id, item.item.hermesHome]
          : item.type === "v2-pending"
            ? [item.pendingTask.key, item.hermesHome]
            : item.type,
      ),
    ).toEqual([
      "v2-hermes-home",
      ["draft-task:draft-hermes", true],
      [hermes.id, true],
      "v2-idle-shelf",
      [coding.id, undefined],
    ]);

    const collapsedHomeWithDraft = buildThreadListV2Items({
      threads: [coding, hermes],
      pendingTasks: [hermesDraft],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: true }],
        lens: "all",
        liveEnvironmentIds: new Set([environmentId]),
        collapsedHomeKeys: new Set([JSON.stringify([environmentId, instanceId])]),
      },
    });
    expect(collapsedHomeWithDraft.hermesHomes?.[0]?.loadedCount).toBe(2);
    expect(collapsedHomeWithDraft.hermesHomes?.[0]?.pendingTasks ?? []).toEqual([]);

    const collapsedHomeWithOpenDraft = buildThreadListV2Items({
      threads: [coding, hermes],
      pendingTasks: [hermesDraft],
      activePendingKey: hermesDraft.key,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: true }],
        lens: "all",
        liveEnvironmentIds: new Set([environmentId]),
        collapsedHomeKeys: new Set([JSON.stringify([environmentId, instanceId])]),
      },
    });
    expect(collapsedHomeWithOpenDraft.hermesHomes?.[0]?.pendingTasks?.map((d) => d.key)).toEqual([
      hermesDraft.key,
    ]);
  });
  it("searches across conversation homes and lenses within the selected environment", () => {
    const instanceId = ProviderInstanceId.make("hermes-shared");
    const target = makeThread({
      id: ThreadId.make("digest"),
      title: "Hermes digest",
      providerInstanceId: instanceId,
    });
    const other = {
      ...target,
      id: ThreadId.make("remote"),
      environmentId: EnvironmentId.make("other"),
    };
    const layout = buildThreadListV2Items({
      threads: [target, other],
      environmentId,
      searchQuery: "Hermes digest",
      now: NOW,
      conversation: {
        homes: [{ environmentId, instanceId, displayName: "Hermes", enabled: true }],
        lens: "needs-you",
        liveEnvironmentIds: new Set([environmentId]),
      },
    });
    expect(layout.items.map(({ thread }) => thread.id)).toEqual([target.id]);
  });
  it("hides snoozed threads and counts them — visibility parity with web", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "Snoozed",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("woken"),
          title: "Woken",
          snoozedUntil: "2026-06-01T18:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["active", "woken"]);
    expect(layout.snoozedCount).toBe(1);
  });

  it("moves a settled pinned thread into the settled shelf — parity with web (#7969)", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("pinned-settled"),
          title: "Pinned while settled",
          pinnedAt: "2026-06-01T12:00:00.000Z",
          settledOverride: "settled",
          settledAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["active", "pinned-settled"]);
    expect(layout.items.map((item) => item.pinned)).toEqual([false, false]);
    expect(layout.settledCount).toBe(1);
  });

  it("snooze hides a pinned thread and wake restores it to the pinned block", () => {
    const snoozedInput = {
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("pinned-snoozed"),
          title: "Pinned and snoozed",
          pinnedAt: "2026-06-01T12:00:00.000Z",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T11:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
    };

    const whileSnoozed = buildThreadListV2Items({ ...snoozedInput, now: NOW });
    expect(whileSnoozed.items.map((item) => item.thread.id)).toEqual(["active"]);
    expect(whileSnoozed.snoozedCount).toBe(1);

    const afterWake = buildThreadListV2Items({ ...snoozedInput, now: "2026-06-03T10:00:00.000Z" });
    expect(afterWake.items.map((item) => item.thread.id)).toEqual(["pinned-snoozed", "active"]);
    expect(afterWake.items[0]?.pinned).toBe(true);
    expect(afterWake.snoozedCount).toBe(0);
  });

  it("builds snoozed rows between active and settled when the shelf is expanded", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "Settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
        makeThread({
          id: ThreadId.make("later"),
          title: "Wakes later",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("sooner"),
          title: "Wakes sooner",
          snoozedUntil: "2026-06-02T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual([
      "active",
      "sooner",
      "later",
      "settled",
    ]);
    expect(layout.items.map((item) => item.snoozed)).toEqual([false, true, true, false]);
    expect(layout.snoozedShelfHeaderIndex).toBe(1);
    expect(layout.snoozedCount).toBe(2);
  });

  it("keeps the selected thread on a collapsed shelf", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({
          id: ThreadId.make("open"),
          title: "Open",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("other"),
          title: "Other",
          snoozedUntil: "2026-06-03T10:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      selectedThreadKey: `${environmentId}:open`,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["open"]);
    expect(layout.items[0]?.snoozed).toBe(true);
    expect(layout.snoozedCount).toBe(2);
  });

  it("collapses pinned threads behind a shelf, keeping the selected one", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({
          id: ThreadId.make("open"),
          title: "Open",
          pinnedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("other"),
          title: "Other",
          pinnedAt: "2026-06-01T11:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      pinnedShelfExpanded: false,
      selectedThreadKey: `${environmentId}:open`,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["open"]);
    expect(layout.items[0]?.pinned).toBe(true);
    expect(layout.pinnedCount).toBe(2);
    expect(layout.pinnedShelfHeaderIndex).toBe(1);
  });

  it("keeps snoozed threads visible on environments without the snooze capability", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "Snoozed",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      snoozeEnvironmentIds: new Set(),
      now: NOW,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["snoozed"]);
    expect(layout.snoozedCount).toBe(0);
  });

  it("partitions settled threads into a slim shelf", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "Settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
        makeThread({
          id: ThreadId.make("settled-2"),
          title: "Settled 2",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant])).toEqual([
      ["active", "card"],
      ["settled", "slim"],
      ["settled-2", "slim"],
    ]);
    expect(layout.items.map((item) => item.isLast)).toEqual([false, false, true]);
    expect(layout.settledCount).toBe(2);
    expect(layout.settledShelfHeaderIndex).toBe(1);
  });

  it("keeps settled threads in the tail and filters by search query", () => {
    const { items } = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("match"), title: "Fix login bug" }),
        makeThread({ id: ThreadId.make("miss"), title: "Greeting" }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "Fix login again",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "login",
      now: NOW,
    });

    expect(items.map((item) => [item.thread.id, item.variant])).toEqual([
      ["match", "card"],
      ["settled", "slim"],
    ]);
  });

  it("forgives a typo even when a hidden thread matches the query exactly", () => {
    const { items } = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("visible"), title: "Restore drag handles" }),
        makeThread({ id: ThreadId.make("archived"), title: "Drga notes", archivedAt: NOW }),
      ],
      environmentId: null,
      searchQuery: "drga",
      now: NOW,
    });

    expect(items.map((item) => item.thread.id)).toEqual(["visible"]);
  });

  it("scopes the flat list to every environment member of a logical project", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const projectId = ProjectId.make("project-1");
    const { items } = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("local"), projectId, title: "Local" }),
        makeThread({
          environmentId: remoteEnvironmentId,
          id: ThreadId.make("remote"),
          projectId,
          title: "Remote",
        }),
      ],
      environmentId: null,
      projectRefs: [
        { environmentId, projectId },
        { environmentId: remoteEnvironmentId, projectId },
      ],
      searchQuery: "",
      now: NOW,
    });

    expect(items.map((item) => item.thread.id)).toEqual(["local", "remote"]);
  });
});

describe("collapsed shelf dots", () => {
  const run = (completedAt: string) => ({
    runId: RunId.make("run-dot"),
    status: "completed" as const,
    requestedAt: completedAt,
    startedAt: completedAt,
    completedAt,
    assistantMessageId: null,
  });

  const done = makeThread({
    id: ThreadId.make("done"),
    title: "Done",
    lastVisitedAt: "2026-06-01T00:00:00.000Z",
    latestRun: run("2026-06-02T00:00:00.000Z"),
  });
  const failed = makeThread({
    id: ThreadId.make("failed"),
    title: "Failed",
    runtime: {
      status: "failed",
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: "Run failed",
      updatedAt: NOW,
    },
  });
  const needsYou = makeThread({
    id: ThreadId.make("needs-you"),
    title: "Needs you",
    hasPendingApprovals: true,
  });
  const working = makeThread({
    id: ThreadId.make("working"),
    title: "Working",
    runtime: {
      status: "running",
      activeRunId: RunId.make("run-active"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: NOW,
    },
  });
  const quiet = makeThread({ id: ThreadId.make("quiet"), title: "Quiet" });
  it("resolveThreadListV2ShelfDot prefers the most urgent state", () => {
    expect(resolveThreadListV2ShelfDot([quiet])).toBeNull();
    expect(resolveThreadListV2ShelfDot([done])).toBe("unread");
    expect(resolveThreadListV2ShelfDot([done, working])).toBe("unread");
    expect(resolveThreadListV2ShelfDot([done, failed])).toBe("failed");
    expect(resolveThreadListV2ShelfDot([done, failed, needsYou])).toBe("attention");
  });

  it("buildThreadListV2Items dots a collapsed shelf and skips the visible selected thread", () => {
    const pinned = makeThread({
      id: ThreadId.make("pinned-done"),
      title: "Pinned done",
      pinnedAt: "2026-06-01T00:00:00.000Z",
      pinOrderKey: "a",
      lastVisitedAt: "2026-06-01T00:00:00.000Z",
      latestRun: run("2026-06-02T00:00:00.000Z"),
    });
    const layout = buildThreadListV2Items({
      threads: [pinned, makeThread({ id: ThreadId.make("active"), title: "Active" })],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      pinnedShelfExpanded: false,
      selectedThreadKey: "environment-1:pinned-done",
    });
    expect(layout.pinnedShelfDot).toBeNull();

    const collapsedLayout = buildThreadListV2Items({
      threads: [pinned, makeThread({ id: ThreadId.make("active"), title: "Active" })],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      pinnedShelfExpanded: false,
      selectedThreadKey: null,
    });
    expect(collapsedLayout.pinnedShelfDot).toBe("unread");
    expect(collapsedLayout.workingShelfDot).toBeNull();
    expect(collapsedLayout.snoozedShelfDot).toBeNull();
    expect(collapsedLayout.settledShelfDot).toBeNull();
    const defaultCollapsedSnoozed = makeThread({
      id: ThreadId.make("snoozed-done"),
      title: "Snoozed done",
      snoozedUntil: "2026-06-02T01:00:00.000Z",
      lastVisitedAt: "2026-06-01T00:00:00.000Z",
      latestRun: run("2026-06-02T00:00:00.000Z"),
    });
    expect(
      buildThreadListV2Items({
        threads: [defaultCollapsedSnoozed],
        environmentId: null,
        searchQuery: "",
        now: NOW,
      }).snoozedShelfDot,
    ).toBe("unread");
    expect(
      buildThreadListV2ListItems({
        items: collapsedLayout.items,
        pendingTasks: [],
        pinnedCount: collapsedLayout.pinnedCount,
        pinnedShelfExpanded: false,
        pinnedShelfHeaderIndex: collapsedLayout.pinnedShelfHeaderIndex,
        pinnedShelfDot: collapsedLayout.pinnedShelfDot,
        workingShelfDot: collapsedLayout.workingShelfDot,
        snoozedShelfDot: collapsedLayout.snoozedShelfDot,
        settledShelfDot: collapsedLayout.settledShelfDot,
      }),
    ).toContainEqual(expect.objectContaining({ type: "v2-pinned-shelf", dot: "unread" }));
  });

  it("keeps one urgent preview and counts every pinned status", () => {
    const pinned = (thread: EnvironmentThreadShell, pinOrderKey: string) => ({
      ...thread,
      pinnedAt: NOW,
      pinOrderKey,
    });
    const layout = buildThreadListV2Items({
      threads: [
        pinned(quiet, "a"),
        pinned(working, "b"),
        pinned(done, "c"),
        pinned(needsYou, "d"),
        pinned(failed, "e"),
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      pinnedShelfExpanded: false,
      pinnedStatusEnabled: true,
      selectedThreadKey: `${environmentId}:quiet`,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["needs-you", "quiet", "active"]);
    expect(layout.pinnedSummary).toEqual({ attention: 1, failed: 1, done: 1, working: 1 });
    expect(layout.pinnedHiddenCount).toBe(3);
    expect(layout.pinnedShelfDot).toBe("attention");

    const items = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      pinnedCount: layout.pinnedCount,
      pinnedShelfExpanded: false,
      pinnedShelfHeaderIndex: layout.pinnedShelfHeaderIndex,
      pinnedSummary: layout.pinnedSummary,
      pinnedHiddenCount: layout.pinnedHiddenCount,
      idleCount: layout.idleCount,
      idleShelfExpanded: true,
    });
    expect(items[0]).toMatchObject({
      type: "v2-pinned-shelf",
      summary: { attention: 1, failed: 1, done: 1, working: 1 },
      hiddenCount: 3,
    });
    expect(threadJumpTarget(items, "thread.jump.1")).toMatchObject({
      item: { thread: { id: "needs-you" } },
    });
    expect(threadJumpTarget(items, "thread.jump.2")).toMatchObject({
      item: { thread: { id: "quiet" } },
    });
    expect(threadJumpTarget(items, "thread.jump.3")).toMatchObject({
      item: { thread: { id: "active" } },
    });
    expect(threadJumpTarget(items, "thread.jump.4")).toBeNull();
    expect(items.map((item) => item.type)).toEqual([
      "v2-pinned-shelf",
      "v2-thread",
      "v2-thread",
      "v2-idle-shelf",
      "v2-thread",
    ]);
  });
  it("uses the first failed pin as the preview without duplicating a selected route", () => {
    const failedPin = { ...failed, pinnedAt: NOW, pinOrderKey: "a" };
    const quietPin = { ...quiet, pinnedAt: NOW, pinOrderKey: "b" };
    const input = {
      threads: [quietPin, failedPin],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      pinnedShelfExpanded: false,
      pinnedStatusEnabled: true,
    };
    const layout = buildThreadListV2Items(input);
    expect(layout.items.map((item) => item.thread.id)).toEqual(["failed"]);
    expect(layout.items[0]?.compactPinnedPreview).toBe(true);
    expect(layout.items[0]?.preserveFailedStatus).toBe(true);
    expect(layout.pinnedSummary).toEqual({ attention: 0, failed: 1, done: 0, working: 0 });
    expect(layout.pinnedHiddenCount).toBe(1);

    const selected = buildThreadListV2Items({
      ...input,
      selectedThreadKey: `${environmentId}:failed`,
    });
    expect(selected.items.map((item) => item.thread.id)).toEqual(["failed"]);
    expect(selected.items[0]?.compactPinnedPreview).toBe(true);
    expect(selected.items[0]?.preserveFailedStatus).toBe(true);

    const selectedItems = buildThreadListV2ListItems({
      items: selected.items,
      pendingTasks: [],
      pinnedCount: selected.pinnedCount,
      pinnedShelfExpanded: false,
      pinnedShelfHeaderIndex: selected.pinnedShelfHeaderIndex,
      pinnedSummary: selected.pinnedSummary,
      pinnedHiddenCount: selected.pinnedHiddenCount,
    });
    expect(selectedItems.map((item) => item.type)).toEqual(["v2-pinned-shelf", "v2-thread"]);
    expect(threadJumpTarget(selectedItems, "thread.jump.1")).toMatchObject({
      item: { thread: { id: "failed" } },
    });
    expect(threadJumpTarget(selectedItems, "thread.jump.2")).toBeNull();

    const legacy = buildThreadListV2Items({
      ...input,
      pinnedStatusEnabled: false,
      selectedThreadKey: `${environmentId}:quiet`,
    });
    expect(legacy.items.map((item) => item.thread.id)).toEqual(["quiet"]);
    expect(legacy.items[0]?.compactPinnedPreview).toBeUndefined();
    expect(legacy.items[0]?.preserveFailedStatus).toBeUndefined();
    expect(legacy.pinnedSummary).toBeNull();
    expect(legacy.pinnedHiddenCount).toBe(0);
    expect(legacy.pinnedShelfDot).toBe("failed");
  });

  it("counts preparing pins as working while they remain hidden", () => {
    const preparing = {
      ...working,
      pinnedAt: NOW,
      runtime: { ...working.runtime!, status: "preparing" as const },
    };
    const layout = buildThreadListV2Items({
      threads: [preparing, quiet, makeThread({ id: ThreadId.make("active"), title: "Active" })],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      pinnedShelfExpanded: false,
      idleShelfExpanded: false,
      selectedThreadKey: `${environmentId}:active`,
      pinnedStatusEnabled: true,
    });
    expect(layout.items.map((item) => item.thread.id)).toEqual(["active"]);
    expect(layout.pinnedSummary).toEqual({ attention: 0, failed: 0, done: 0, working: 1 });
    expect(layout.pinnedHiddenCount).toBe(1);
    expect(layout.pinnedShelfDot).toBe("working");
    const items = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      pinnedCount: layout.pinnedCount,
      pinnedShelfExpanded: false,
      pinnedShelfHeaderIndex: layout.pinnedShelfHeaderIndex,
      pinnedSummary: layout.pinnedSummary,
      pinnedHiddenCount: layout.pinnedHiddenCount,
      idleCount: layout.idleCount,
      idleShelfExpanded: false,
    });
    expect(items).toMatchObject([
      { type: "v2-pinned-shelf" },
      { type: "v2-idle-shelf" },
      { type: "v2-thread", item: { thread: { id: "active" } } },
    ]);
    expect(threadJumpTarget(items, "thread.jump.1")).toMatchObject({
      item: { thread: { id: "active" } },
    });
    expect(threadJumpTarget(items, "thread.jump.2")).toBeNull();
  });
});
describe("buildThreadListV2Items settled paging", () => {
  it("caps the settled tail at settledLimit and reports the hidden count", () => {
    const threads = [
      makeThread({ id: ThreadId.make("active"), title: "Active" }),
      ...Array.from({ length: 4 }, (_, index) =>
        makeThread({
          id: ThreadId.make(`settled-${index}`),
          title: `Settled ${index}`,
          settledOverride: "settled",
          settledAt: `2026-06-01T0${index}:10:00.000Z`,
          latestUserMessageAt: `2026-06-01T0${index}:00:00.000Z`,
          latestRun: {
            runId: RunId.make(`run-${index}`),
            status: "completed",
            requestedAt: `2026-06-01T0${index}:00:00.000Z`,
            startedAt: `2026-06-01T0${index}:00:00.000Z`,
            completedAt: `2026-06-01T0${index}:10:00.000Z`,
            assistantMessageId: null,
          },
        }),
      ),
    ];

    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      settledLimit: 2,
      now: NOW,
    });

    expect(layout.hiddenSettledCount).toBe(2);
    expect(layout.items.filter((item) => item.variant === "slim")).toHaveLength(2);
    expect(layout.items.map((item) => item.thread.id)).toEqual([
      "active",
      "settled-3",
      "settled-2",
    ]);
  });

  it("lists only loaded settled rows and counts the threads the shell left out", () => {
    const settled = (index: number) =>
      makeThread({
        id: ThreadId.make(`settled-${index}`),
        title: `Settled ${index}`,
        settledOverride: "settled",
        settledAt: `2026-06-0${index}T00:00:00.000Z`,
      });
    const threads = [settled(1), settled(2), settled(3)];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      settledLimit: 10,
      now: NOW,
      // settled-1 came back mid-session, below the loaded range; the route keeps it visible.
      isListedSettled: (thread) => thread.id !== "settled-1",
      unloadedSettledCount: 40,
      selectedThreadKey: `${threads[0]!.environmentId}:settled-1`,
    });
    expect(layout.items.map((item) => item.thread.id)).toEqual([
      "settled-3",
      "settled-2",
      "settled-1",
    ]);
    expect(layout.settledCount).toBe(43);
    expect(layout.hiddenSettledCount).toBe(40);

    // A scope whose settled threads are all older still shows its Settled header.
    const unloadedOnly = buildThreadListV2Items({
      threads: [],
      environmentId: null,
      searchQuery: "",
      settledLimit: 10,
      now: NOW,
      unloadedSettledCount: 5,
    });
    expect(unloadedOnly.settledCount).toBe(5);
    expect(unloadedOnly.settledShelfHeaderIndex).toBe(0);
  });
});

describe("buildThreadListV2Items settled sort reuse", () => {
  const otherEnvironmentId = EnvironmentId.make("environment-2");

  function makeSettled(
    id: string,
    settledAt: string,
    overrides: Partial<EnvironmentThreadShell> = {},
  ): EnvironmentThreadShell {
    return makeThread({
      id: ThreadId.make(id),
      title: id,
      settledOverride: "settled",
      settledAt,
      ...overrides,
    });
  }

  function settledOrder(
    threads: ReadonlyArray<EnvironmentThreadShell>,
    scope: EnvironmentId | null = null,
  ) {
    return buildThreadListV2Items({
      threads,
      environmentId: scope,
      searchQuery: "",
      now: NOW,
    })
      .items.filter((item) => item.variant === "slim")
      .map((item) => `${item.thread.environmentId}:${item.thread.id}`);
  }

  const older = makeSettled("older", "2026-06-01T01:00:00.000Z");
  const newer = makeSettled("newer", "2026-06-01T03:00:00.000Z");
  const middle = makeSettled("middle", "2026-06-01T02:00:00.000Z");

  it("re-sorts when a settled row is replaced, added, or removed", () => {
    expect(settledOrder([older, newer])).toEqual([
      `${environmentId}:newer`,
      `${environmentId}:older`,
    ]);
    const resettledOlder = makeSettled("older", "2026-06-01T04:00:00.000Z");
    expect(settledOrder([resettledOlder, newer])).toEqual([
      `${environmentId}:older`,
      `${environmentId}:newer`,
    ]);
    expect(settledOrder([resettledOlder, newer, middle])).toEqual([
      `${environmentId}:older`,
      `${environmentId}:newer`,
      `${environmentId}:middle`,
    ]);
    expect(settledOrder([newer, middle])).toEqual([
      `${environmentId}:newer`,
      `${environmentId}:middle`,
    ]);
  });

  it("recomputes when builds alternate between environments", () => {
    const remoteOlder = makeSettled("remote-older", "2026-06-01T01:30:00.000Z", {
      environmentId: otherEnvironmentId,
    });
    const remoteNewer = makeSettled("remote-newer", "2026-06-01T05:00:00.000Z", {
      environmentId: otherEnvironmentId,
    });
    const threads = [older, newer, remoteOlder, remoteNewer];

    for (let round = 0; round < 2; round += 1) {
      expect(settledOrder(threads, environmentId)).toEqual([
        `${environmentId}:newer`,
        `${environmentId}:older`,
      ]);
      expect(settledOrder(threads, otherEnvironmentId)).toEqual([
        `${otherEnvironmentId}:remote-newer`,
        `${otherEnvironmentId}:remote-older`,
      ]);
    }
  });
});

function makePendingTask(id: string): PendingNewTask {
  const creation = {
    projectId: ProjectId.make("project-1"),
    workspaceMode: "worktree" as const,
    branch: null,
    worktreePath: null,
  };
  return {
    kind: "pending",
    key: `pending-task:${id}`,
    environmentId,
    projectId: creation.projectId,
    projectTitle: undefined,
    projectCwd: undefined,
    branch: null,
    title: id,
    createdAt: NOW,
    message: {
      environmentId,
      threadId: ThreadId.make(`thread-${id}`),
      messageId: MessageId.make(id),
      commandId: CommandId.make(`command-${id}`),
      text: id,
      attachments: [],
      createdAt: NOW,
      creation,
    },
    creation,
  };
}

describe("buildThreadListV2ListItems", () => {
  const layout = buildThreadListV2Items({
    threads: [
      makeThread({ id: ThreadId.make("active"), title: "active" }),
      makeThread({
        id: ThreadId.make("settled"),
        title: "settled",
        settledOverride: "settled",
        settledAt: NOW,
      }),
    ],
    environmentId: null,
    searchQuery: "",
    now: NOW,
  });

  it("leads the list with unsent drafts and queued tasks, preserving section dividers", () => {
    const items = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [
        {
          kind: "draft",
          key: "draft-task:new-task:unsent",
          environmentId,
          projectId: ProjectId.make("project-1"),
          projectTitle: undefined,
          projectCwd: undefined,
          title: "unsent",
          createdAt: NOW,
          draftKey: "new-task:unsent",
          draft: {
            text: "unsent",
            attachments: [],
            project: { environmentId, projectId: ProjectId.make("project-1"), createdAt: NOW },
          },
        },
        makePendingTask("queued-1"),
        makePendingTask("queued-2"),
      ],
      settledCount: layout.settledCount,
      settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
    });

    expect(
      items.map((item) =>
        item.type === "v2-pending"
          ? item.pendingTask.title
          : item.type === "v2-thread"
            ? item.item.thread.id
            : item.type === "v2-snoozed-shelf"
              ? "snoozed-shelf"
              : "settled-shelf",
      ),
    ).toEqual(["unsent", "queued-1", "queued-2", "active", "settled-shelf", "settled"]);
    expect(threadJumpTarget(items, "thread.jump.1")).toMatchObject({
      pendingTask: { draftKey: "new-task:unsent" },
    });
    expect(
      items.flatMap((item) => (item.type === "v2-pending" ? [item.showPendingDivider] : [])),
    ).toEqual([true, false, false]);
    expect(
      items.map((item) =>
        item.type === "v2-thread" || item.type === "v2-pending" ? item.showTrailingDivider : null,
      ),
    ).toEqual([true, true, true, false, null, false]);
  });

  it("places queued tasks above active rows and a collapsed snoozed shelf", () => {
    const snoozedLayout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "active" }),
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "snoozed",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    const items = buildThreadListV2ListItems({
      items: snoozedLayout.items,
      pendingTasks: [makePendingTask("queued")],
      snoozedCount: snoozedLayout.snoozedCount,
      snoozedShelfExpanded: false,
      snoozedShelfHeaderIndex: snoozedLayout.snoozedShelfHeaderIndex,
      settledCount: snoozedLayout.settledCount,
      settledShelfHeaderIndex: snoozedLayout.settledShelfHeaderIndex,
    });

    expect(items.map((item) => item.type)).toEqual([
      "v2-pending",
      "v2-thread",
      "v2-snoozed-shelf",
      "v2-settled-shelf",
      "v2-thread",
    ]);
    expect(threadJumpTarget(items, "thread.jump.1")).toMatchObject({
      type: "v2-pending",
      pendingTask: { key: "pending-task:queued" },
    });
    expect(threadJumpTarget(items, "thread.jump.2")).toMatchObject({
      item: { thread: { id: "active" } },
    });
    expect(threadJumpTarget(items, "thread.jump.3")).toMatchObject({
      item: { thread: { id: "settled" } },
    });
    expect(threadJumpTarget(items, "thread.jump.4")).toBeNull();
  });

  it("collapses the pinned and idle shelves down to their selected row", () => {
    const pinnedLayout = buildThreadListV2Items({
      threads: [
        makeThread({
          id: ThreadId.make("pinned-a"),
          title: "pinned-a",
          pinnedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("pinned-b"),
          title: "pinned-b",
          pinnedAt: "2026-06-01T11:00:00.000Z",
        }),
        makeThread({ id: ThreadId.make("active"), title: "active" }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      pinnedShelfExpanded: false,
      selectedThreadKey: `${environmentId}:pinned-a`,
    });
    const items = buildThreadListV2ListItems({
      items: pinnedLayout.items,
      pendingTasks: [],
      pinnedCount: pinnedLayout.pinnedCount,
      pinnedShelfExpanded: false,
      pinnedShelfHeaderIndex: pinnedLayout.pinnedShelfHeaderIndex,
    });

    expect(
      items.map((item) => (item.type === "v2-thread" ? item.item.thread.id : item.type)),
    ).toEqual(["v2-pinned-shelf", "pinned-a", "active"]);
    expect(items[0]).toMatchObject({ count: 2, expanded: false });

    const idleLayout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("pinned-a"), title: "pinned-a", pinnedAt: NOW }),
        makeThread({ id: ThreadId.make("idle-a"), title: "idle-a" }),
        makeThread({ id: ThreadId.make("idle-b"), title: "idle-b" }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      idleShelfExpanded: false,
      selectedThreadKey: `${environmentId}:idle-b`,
    });
    const idleItems = buildThreadListV2ListItems({
      items: idleLayout.items,
      pendingTasks: [],
      pinnedCount: idleLayout.pinnedCount,
      pinnedShelfHeaderIndex: idleLayout.pinnedShelfHeaderIndex,
      idleCount: idleLayout.idleCount,
      idleShelfExpanded: false,
    });
    expect(
      idleItems.map((item) => (item.type === "v2-thread" ? item.item.thread.id : item.type)),
    ).toEqual(["v2-pinned-shelf", "pinned-a", "v2-idle-shelf", "idle-b"]);
    expect(idleItems[2]).toMatchObject({ count: 2, expanded: false });
  });
});

describe("pending mobile thread moves", () => {
  function fixture(section: "active" | "pinned" = "active") {
    const rows = ["a", "b", "c"].map((id, index) =>
      makeThread({
        id: ThreadId.make(id),
        title: id === "a" ? "hidden" : "match",
        createdAt: `2026-06-01T0${3 - index}:00:00.000Z`,
        pinnedAt: section === "pinned" ? `2026-06-01T0${3 - index}:00:00.000Z` : null,
      }),
    );
    const ordered = getThreadListV2OrderedSection({ threads: rows, section, now: NOW });
    const orderedIds = ordered.map((row) => `${row.environmentId}:${row.id}`);
    const movedId = orderedIds[2]!;
    const assignments = planPinnedReorder({
      orderedIds: orderedIds.toSpliced(2, 1).toSpliced(1, 0, movedId),
      keysById: new Map(orderedIds.map((id) => [id, null])),
      movedId,
    })!;
    const pending = createPendingThreadOrder({
      section,
      ordered,
      movedId,
      direction: "up",
      assignments,
    });
    const update = (current: EnvironmentThreadShell[], assignment: (typeof assignments)[number]) =>
      current.map((row) =>
        `${row.environmentId}:${row.id}` === assignment.id
          ? {
              ...row,
              [section === "pinned" ? "pinOrderKey" : "activeOrderKey"]: assignment.orderKey,
            }
          : row,
      );
    return { rows, assignments, pending, update };
  }

  function layout(
    rows: EnvironmentThreadShell[],
    pendingOrder: PendingThreadOrder | null,
    searchQuery = "",
  ) {
    return buildThreadListV2Items({
      threads: rows,
      pendingOrder,
      environmentId: null,
      searchQuery,
      now: NOW,
    }).items.map((item) => item.thread.id);
  }

  it.each(["active", "pinned"] as const)(
    "holds %s order through every intermediate key upsert",
    (section) => {
      const { rows, assignments, pending, update } = fixture(section);
      let current = rows;
      let hold: PendingThreadOrder | null = pending;
      const desired = pending.orderedIds.map((id) => id.split(":")[1]);
      expect(layout(current, hold)).toEqual(desired);
      for (const assignment of assignments) {
        current = update(current, assignment);
        hold = reconcilePendingThreadOrder(
          hold!,
          getThreadListV2OrderedSection({ threads: current, section, now: NOW }),
        );
        expect(hold).not.toBeNull();
        expect(layout(current, hold)).toEqual(desired);
      }
      expect(reconcilePendingThreadOrder({ ...hold!, commandsComplete: true }, current)).toBeNull();
      expect(layout(current, null)).toEqual(desired);
    },
  );

  it("keeps the action guard pending when receipts precede canonical shells", () => {
    const { rows, assignments, pending, update } = fixture();
    let hold: PendingThreadOrder | null = { ...pending, commandsComplete: true };
    let current = rows;
    expect(reconcilePendingThreadOrder(hold, current)).toBe(hold);
    for (const [index, assignment] of assignments.entries()) {
      current = update(current, assignment);
      hold = reconcilePendingThreadOrder(hold!, current);
      expect(hold === null).toBe(index === assignments.length - 1);
      expect(layout(current, hold)).toEqual(["a", "c", "b"]);
    }
  });

  it("releases for real section membership and foreign key changes", () => {
    const { rows, pending } = fixture();
    expect(reconcilePendingThreadOrder(pending, rows.slice(1))).toBeNull();
    const newRow = makeThread({ id: ThreadId.make("new"), title: "new" });
    expect(reconcilePendingThreadOrder(pending, [...rows, newRow])).toBeNull();
    expect(
      reconcilePendingThreadOrder(
        pending,
        rows.map((row, index) => (index === 0 ? { ...row, activeOrderKey: "zz" } : row)),
      ),
    ).toBeNull();
    const settled = rows.map((row, index) =>
      index === 0 ? { ...row, settledOverride: "settled" as const } : row,
    );
    expect(layout(settled, pending)).toEqual(layout(settled, null));
  });

  it("does not hide a concurrent return to a previously confirmed key", () => {
    const { rows, assignments, pending, update } = fixture();
    const confirmed = reconcilePendingThreadOrder(pending, update(rows, assignments[0]!))!;
    expect(reconcilePendingThreadOrder(confirmed, rows)).toBeNull();
  });

  it("preserves the hold for activity but releases for a reopened sort anchor", () => {
    const { rows, pending } = fixture();
    expect(
      reconcilePendingThreadOrder(
        pending,
        rows.map((row) => ({ ...row, updatedAt: NOW })),
      ),
    ).toBe(pending);
    expect(
      reconcilePendingThreadOrder(
        pending,
        rows.map((row, index) => (index === 0 ? { ...row, unsettledAt: NOW } : row)),
      ),
    ).toBeNull();
  });
});

describe("mobile move availability", () => {
  const oldEnvironment = EnvironmentId.make("older-server");
  function rows(section: "active" | "pinned", keys: readonly (string | null)[]) {
    return keys.map((key, index) =>
      makeThread({
        id: ThreadId.make(`move-${index}`),
        title: `Move ${index}`,
        environmentId: index === 1 ? oldEnvironment : environmentId,
        activeOrderKey: section === "active" ? key : null,
        pinOrderKey: section === "pinned" ? key : null,
        pinnedAt: section === "pinned" ? NOW : null,
      }),
    );
  }

  it.each(["active", "pinned"] as const)(
    "keeps unsupported keyed %s neighbors as usable anchors",
    (section) => {
      const ordered = rows(section, ["bb", "dd", "ff"]);
      const plan = createThreadMovePlanner({
        ordered,
        section,
        reorderableEnvironmentIds: new Set([environmentId]),
      });
      const assignments = plan(`${environmentId}:move-0`, "down");
      expect(assignments).toHaveLength(1);
      expect(assignments![0]!.id).toBe(`${environmentId}:move-0`);
      expect(assignments![0]!.orderKey > "dd").toBe(true);
      expect(assignments![0]!.orderKey < "ff").toBe(true);
      expect(plan(`${oldEnvironment}:move-1`, "up")).toBeNull();
      expect(plan(`${environmentId}:move-0`, "up")).toBeNull();
    },
  );

  it.each(["active", "pinned"] as const)(
    "disables %s moves requiring unsupported keyless materialization",
    (section) => {
      const ordered = rows(section, [null, null, null]);
      const plan = createThreadMovePlanner({
        ordered,
        section,
        reorderableEnvironmentIds: new Set([environmentId]),
      });
      expect(plan(`${environmentId}:move-0`, "down")).toBeNull();
      expect(plan(`${environmentId}:move-2`, "up")).toBeNull();
      const supported = createThreadMovePlanner({
        ordered,
        section,
        reorderableEnvironmentIds: new Set([environmentId, oldEnvironment]),
      });
      expect(supported(`${environmentId}:move-0`, "down")).toHaveLength(3);
    },
  );

  it.each(["active", "pinned"] as const)(
    "reserves snoozed %s keys when moving visible rows",
    (section) => {
      const ordered = rows(section, ["bb", "dd", "ff"]);
      const input = { ordered, section, reorderableEnvironmentIds: new Set([environmentId]) };
      const collision = createThreadMovePlanner(input)(`${environmentId}:move-0`, "down")![0]!
        .orderKey;
      const hidden = {
        ...ordered[0]!,
        id: ThreadId.make("snoozed"),
        snoozedAt: NOW,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
        pinOrderKey: section === "pinned" ? collision : null,
        activeOrderKey: section === "active" ? collision : null,
      };
      const assignments = createThreadMovePlanner({ ...input, allThreads: [...ordered, hidden] })(
        `${environmentId}:move-0`,
        "down",
      );
      expect(assignments).toHaveLength(1);
      expect(assignments![0]!.orderKey).not.toBe(collision);
      expect(assignments![0]!.orderKey > "dd" && assignments![0]!.orderKey < "ff").toBe(true);
    },
  );
});

describe("thread drag destinations", () => {
  it("moves across multiple rows while keeping hidden anchors in place", () => {
    expect(
      threadOrderAfterMove(["a", "hidden", "b", "c"], "c", {
        targetId: "a",
        placement: "before",
      }),
    ).toEqual(["c", "a", "hidden", "b"]);
    expect(
      threadOrderAfterMove(["a", "hidden", "b", "c"], "a", {
        targetId: "b",
        placement: "after",
      }),
    ).toEqual(["hidden", "b", "a", "c"]);
  });

  it.each(["active", "pinned"] as const)(
    "persists a dropped %s row and holds its order until confirmed",
    (section) => {
      const ordered = ["a", "b", "c", "d"].map((id) =>
        makeThread({
          id: ThreadId.make(id),
          title: id,
          pinnedAt: section === "pinned" ? NOW : null,
        }),
      );
      const ids = ordered.map((row) => `${row.environmentId}:${row.id}`);
      const direction = { targetId: ids[0]!, placement: "before" as const };
      const assignments = createThreadMovePlanner({
        ordered,
        section,
        reorderableEnvironmentIds: new Set([environmentId]),
      })(ids[3]!, direction)!;
      const pending = createPendingThreadOrder({
        section,
        ordered,
        movedId: ids[3]!,
        direction,
        assignments,
      });
      expect(pending.orderedIds).toEqual([ids[3], ids[0], ids[1], ids[2]]);
      const field = section === "pinned" ? "pinOrderKey" : "activeOrderKey";
      const confirmed = ordered.map((row) => ({
        ...row,
        [field]:
          assignments.find((a) => a.id === `${row.environmentId}:${row.id}`)?.orderKey ??
          row[field],
      }));
      expect(
        getThreadListV2OrderedSection({ threads: confirmed, section, now: NOW }).map(
          (row) => `${row.environmentId}:${row.id}`,
        ),
      ).toEqual(pending.orderedIds);
      expect(
        reconcilePendingThreadOrder({ ...pending, commandsComplete: true }, confirmed),
      ).toBeNull();
    },
  );

  it("moves past an old server's keyless row by writing only the moved row", () => {
    const old = EnvironmentId.make("old-server");
    const ordered = [environmentId, old, environmentId].map((env, index) =>
      makeThread({
        id: ThreadId.make(String(index)),
        title: String(index),
        environmentId: env,
      }),
    );
    expect(
      createThreadMovePlanner({
        ordered,
        section: "active",
        reorderableEnvironmentIds: new Set([environmentId]),
      })(`${environmentId}:2`, { targetId: `${environmentId}:0`, placement: "before" }),
    ).toEqual([{ id: `${environmentId}:2`, orderKey: expect.any(String) }]);
  });
});

it("moves past an old server one step or in a long drop", () => {
  const old = EnvironmentId.make("old-server");
  const ordered = [
    makeThread({ id: ThreadId.make("a"), title: "a" }),
    makeThread({ id: ThreadId.make("b"), title: "b", environmentId: old }),
    makeThread({ id: ThreadId.make("c"), title: "c", activeOrderKey: "h" }),
    makeThread({ id: ThreadId.make("d"), title: "d", activeOrderKey: "p" }),
  ];
  const planner = createThreadMovePlanner({
    ordered,
    section: "active",
    reorderableEnvironmentIds: new Set([environmentId]),
  });
  const movedId = `${environmentId}:a`;
  expect(planner(movedId, "up")).toBeNull();
  expect(planner(movedId, "down")?.map(({ id }) => id)).toEqual([movedId]);
  const assignments = planner(movedId, { targetId: `${environmentId}:d`, placement: "after" });
  expect(assignments).toHaveLength(1);
  expect(assignments![0]!.id).toBe(movedId);
  expect(assignments![0]!.orderKey > "p").toBe(true);
});

describe("cross-section thread drops", () => {
  it.each(["pinned", "active"] as const)("inserts into an empty %s section", (section) => {
    const thread = makeThread({ id: ThreadId.make("source"), title: "source" });
    const id = `${thread.environmentId}:${thread.id}`;
    const destination = { section, targetId: null, placement: "before" as const };
    expect(threadOrderAfterMove([], id, destination)).toEqual([id]);
    const plan = createThreadMovePlanner({
      ordered: [],
      allThreads: [thread],
      section,
      reorderableEnvironmentIds: new Set([environmentId]),
    })(id, destination);
    expect(plan).toHaveLength(1);
    expect(plan![0]!.id).toBe(id);
  });
  it("places an incoming row between existing anchors without rewriting them", () => {
    const a = makeThread({ id: ThreadId.make("a"), title: "a", pinOrderKey: "h" });
    const b = makeThread({ id: ThreadId.make("b"), title: "b", pinOrderKey: "z" });
    const source = makeThread({ id: ThreadId.make("source"), title: "source" });
    const id = `${environmentId}:source`;
    const destination = {
      section: "pinned" as const,
      targetId: `${environmentId}:b`,
      placement: "before" as const,
    };
    const plan = createThreadMovePlanner({
      ordered: [a, b],
      allThreads: [a, b, source],
      section: "pinned",
      reorderableEnvironmentIds: new Set([environmentId]),
    })(id, destination);
    expect(plan).toHaveLength(1);
    expect(plan![0]!.orderKey > "h" && plan![0]!.orderKey < "z").toBe(true);
    expect(
      threadOrderAfterMove([`${environmentId}:a`, `${environmentId}:b`], id, destination),
    ).toEqual([`${environmentId}:a`, id, `${environmentId}:b`]);
  });
  it("rejects removed targets and unsupported incoming sources", () => {
    expect(
      threadOrderAfterMove(["a"], "source", {
        section: "active",
        targetId: "gone",
        placement: "before",
      }),
    ).toBeNull();
    const source = makeThread({ id: ThreadId.make("source"), title: "source" });
    expect(
      createThreadMovePlanner({
        ordered: [],
        allThreads: [source],
        section: "active",
        reorderableEnvironmentIds: new Set(),
      })(`${environmentId}:source`, { section: "active", targetId: null, placement: "before" }),
    ).toBeNull();
  });
  it("clears pinning, settlement and snooze when returning a parked thread to Active", () => {
    const thread = makeThread({
      id: ThreadId.make("parked"),
      title: "parked",
      pinnedAt: NOW,
      settledOverride: "settled",
      snoozedAt: NOW,
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    });
    expect(threadDropLifecycle(thread, "active", NOW)).toEqual({
      pin: false,
      unpin: true,
      unsettle: true,
      unsnooze: true,
    });
    expect(threadDropLifecycle(thread, "pinned", NOW)).toEqual({
      pin: true,
      unpin: false,
      unsettle: false,
      unsnooze: false,
    });
  });
});

it("excludes subagents from navigation, search and ordering while retaining user forks", () => {
  const root = makeThread({ id: ThreadId.make("root"), title: "Root" });
  const child = makeThread({
    id: ThreadId.make("child"),
    title: "Child",
    lineage: { parentThreadId: root.id, rootThreadId: root.id, relationshipToParent: "subagent" },
  });
  const fork = makeThread({
    id: ThreadId.make("fork"),
    title: "Fork",
    lineage: { parentThreadId: root.id, rootThreadId: root.id, relationshipToParent: "fork" },
  });
  const threads = [root, child, fork];
  expect(
    buildThreadListV2Items({ threads, environmentId: null, searchQuery: "", now: NOW }).items.map(
      (item) => item.thread.id,
    ),
  ).toEqual([fork.id, root.id]);
  expect(
    buildThreadListV2Items({ threads, environmentId: null, searchQuery: "Child", now: NOW }).items,
  ).toEqual([]);
  expect(
    getThreadListV2OrderedSection({ threads, section: "active", now: NOW }).map(
      (thread) => thread.id,
    ),
  ).toEqual([fork.id, root.id]);
});

const BASE_MS = Date.parse(NOW);
const isoAt = (ms: number) => new Date(ms).toISOString();
const MINUTE_MS = 60_000;

function buildTickList(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  clockMs: number,
  pendingTasks: ReadonlyArray<PendingNewTask>,
  options?: {
    readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
    readonly queuedThreadKeys?: ReadonlySet<string>;
    readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
    readonly shelfPreferencesLoading?: boolean;
  },
): ThreadListV2ListItem[] {
  const now = isoAt(clockMs);
  const layout = buildThreadListV2Items({
    threads,
    environmentId: null,
    searchQuery: "",
    now,
    snoozedShelfExpanded: true,
  });
  return buildThreadListV2ListItems({
    items: layout.items,
    pendingTasks,
    snoozedCount: layout.snoozedCount,
    snoozedShelfExpanded: true,
    snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
    settledCount: layout.settledCount,
    settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
    snoozeLabelNow: now,
    ...(options?.snoozeEnvironmentIds
      ? { snoozeEnvironmentIds: options.snoozeEnvironmentIds }
      : {}),
    ...(options?.queuedThreadKeys ? { queuedThreadKeys: options.queuedThreadKeys } : {}),
    ...(options?.moveAvailability ? { moveAvailability: options.moveAvailability } : {}),
    ...(options?.shelfPreferencesLoading !== undefined
      ? { shelfPreferencesLoading: options.shelfPreferencesLoading }
      : {}),
  });
}

function itemsByThreadKey(items: ReadonlyArray<ThreadListV2ListItem>) {
  const byKey = new Map<string, ThreadListV2ListItem>();
  for (const item of items) byKey.set(item.key, item);
  return byKey;
}

describe("threadListV2ListItemsAreEqual", () => {
  const thread = makeThread({
    id: ThreadId.make("eq"),
    title: "eq",
    latestUserMessageAt: isoAt(BASE_MS - 5 * MINUTE_MS),
  });
  const layout = buildThreadListV2Items({
    threads: [
      thread,
      makeThread({ id: ThreadId.make("eq-pinned"), title: "eq pinned", pinnedAt: NOW }),
    ],
    environmentId: null,
    searchQuery: "",
    now: NOW,
  });
  const queued = makePendingTask("eq-queued");
  const build = () =>
    buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [queued],
      pinnedCount: layout.pinnedCount,
      pinnedShelfHeaderIndex: layout.pinnedShelfHeaderIndex,
      snoozeLabelNow: NOW,
    });

  it.each([
    { type: "v2-pinned-shelf", key: "v2-pinned-shelf" },
    { type: "v2-working-shelf", key: "v2-working-shelf" },
    { type: "v2-snoozed-shelf", key: "v2-snoozed-shelf" },
    { type: "v2-settled-shelf", key: "v2-settled-shelf" },
  ] as const)("notices a changed status dot on $type", (header) => {
    const previous = {
      ...header,
      count: 3,
      expanded: false,
      disabled: false,
      dot: null,
      ...(header.type === "v2-pinned-shelf" ? { summary: null, hiddenCount: 0 } : {}),
    };
    expect(threadListV2ListItemsAreEqual(previous, { ...previous, dot: "attention" })).toBe(false);
  });

  it.each(["attention", "failed", "done", "working"] as const)(
    "notices a changed pinned %s count and hidden count",
    (category) => {
      const summary = { attention: 0, failed: 0, done: 0, working: 0 };
      const previous = {
        type: "v2-pinned-shelf",
        key: "v2-pinned-shelf",
        count: 3,
        expanded: false,
        disabled: false,
        dot: null,
        summary,
        hiddenCount: 2,
      } as const;
      expect(
        threadListV2ListItemsAreEqual(previous, {
          ...previous,
          summary: { ...summary, [category]: 1 },
        }),
      ).toBe(false);
      expect(threadListV2ListItemsAreEqual(previous, { ...previous, hiddenCount: 1 })).toBe(false);
    },
  );

  it("notices a changed preserve-failure marker", () => {
    const previous = build().find((item) => item.type === "v2-thread" && item.item.pinned);
    expect(previous?.type).toBe("v2-thread");
    if (previous?.type !== "v2-thread") throw new Error("missing pinned row");
    expect(
      threadListV2ListItemsAreEqual(previous, {
        ...previous,
        item: { ...previous.item, preserveFailedStatus: true },
      }),
    ).toBe(false);
  });

  it("treats rebuilt wrappers over identical rows as equal", () => {
    const first = build();
    const second = build();
    expect(first.length).toBe(second.length);
    for (let index = 0; index < first.length; index += 1) {
      expect(first[index]).not.toBe(second[index]);
      expect(threadListV2ListItemsAreEqual(first[index]!, second[index]!)).toBe(true);
    }
  });

  it("notices a changed wake countdown label", () => {
    const snoozedLayout = buildThreadListV2Items({
      threads: [
        makeThread({
          id: ThreadId.make("wake"),
          title: "wake",
          snoozedAt: NOW,
          snoozedUntil: isoAt(BASE_MS + 61 * MINUTE_MS),
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
    });
    const earlier = buildThreadListV2ListItems({
      items: snoozedLayout.items,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });
    const later = buildThreadListV2ListItems({
      items: snoozedLayout.items,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: isoAt(BASE_MS + MINUTE_MS),
    });
    const rows = (items: ThreadListV2ListItem[]) => {
      const row = items.find((item) => item.key === `v2-thread:${environmentId}:wake`);
      expect(row?.type).toBe("v2-thread");
      if (row?.type !== "v2-thread") throw new Error("missing snoozed row");
      return row;
    };
    expect(rows(earlier).snoozeWakeLabelText).toBe("2h");
    expect(rows(later).snoozeWakeLabelText).toBe("1h");
    expect(threadListV2ListItemsAreEqual(rows(earlier), rows(later))).toBe(false);
  });

  it("notices a trailing-divider flip caused by a neighbour change", () => {
    const threadA = makeThread({ id: ThreadId.make("flip-a"), title: "flip a" });
    const threadB = makeThread({ id: ThreadId.make("flip-b"), title: "flip b" });
    const bare = buildThreadListV2ListItems({
      items: buildThreadListV2Items({
        threads: [threadA, threadB],
        environmentId: null,
        searchQuery: "",
        now: NOW,
      }).items,
      pendingTasks: [],
      snoozeLabelNow: NOW,
    });
    const settledB = makeThread({
      id: ThreadId.make("flip-b"),
      title: "flip b",
      settledOverride: "settled",
      settledAt: NOW,
    });
    const withSettled = buildThreadListV2ListItems({
      items: buildThreadListV2Items({
        threads: [threadA, settledB],
        environmentId: null,
        searchQuery: "",
        now: NOW,
      }).items,
      pendingTasks: [],
      settledCount: 1,
      settledShelfHeaderIndex: 1,
      snoozeLabelNow: NOW,
    });
    const firstA = bare[0]!;
    const secondA = withSettled[0]!;
    expect(firstA.type === "v2-thread" && firstA.showTrailingDivider).toBe(true);
    expect(secondA.type === "v2-thread" && secondA.showTrailingDivider).toBe(false);
    expect(threadListV2ListItemsAreEqual(firstA, secondA)).toBe(false);
  });
});

describe("thread list Woke marker", () => {
  const wokeAt = isoAt(BASE_MS - MINUTE_MS);
  const thread = makeThread({
    id: ThreadId.make("woke"),
    title: "Woke",
    latestUserMessageAt: isoAt(BASE_MS - 90 * MINUTE_MS),
    snoozedAt: isoAt(BASE_MS - 60 * MINUTE_MS),
    snoozedUntil: wokeAt,
    lastVisitedAt: null,
  });

  it("keeps a timer wake through a plain visit until acknowledgement reaches its timestamp", () => {
    expect(resolveThreadListV2WokeAt(thread, { now: NOW })).toBe(wokeAt);
    expect(
      resolveThreadListV2WokeAt(
        { ...thread, lastVisitedAt: isoAt(BASE_MS - 30 * MINUTE_MS) },
        { now: NOW },
      ),
    ).toBe(wokeAt);
    expect(
      resolveThreadListV2WokeAt({ ...thread, lastVisitedAt: wokeAt }, { now: NOW }),
    ).toBeNull();
    expect(resolveThreadListV2WokeAt({ ...thread, lastVisitedAt: "invalid" }, { now: NOW })).toBe(
      wokeAt,
    );
  });

  it("stays hidden while snoozed, after settling, and on servers without visited tracking", () => {
    expect(resolveThreadListV2WokeAt(thread, { now: isoAt(BASE_MS - 2 * MINUTE_MS) })).toBeNull();
    expect(
      resolveThreadListV2WokeAt({ ...thread, settledOverride: "settled" }, { now: NOW }),
    ).toBeNull();
    expect(
      resolveThreadListV2WokeAt({ ...thread, lastVisitedAt: undefined }, { now: NOW }),
    ).toBeNull();
    expect(resolveThreadListV2WokeAt({ ...thread, snoozedUntil: null }, { now: NOW })).toBeNull();
  });

  it("keeps an early failure wake acknowledged after the scheduled time passes", () => {
    const completedAt = isoAt(BASE_MS - 2 * MINUTE_MS);
    const failed = makeThread({
      ...thread,
      snoozedUntil: isoAt(BASE_MS + MINUTE_MS),
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: "Run failed",
        updatedAt: completedAt,
      },
      latestRun: {
        runId: RunId.make("woke-run"),
        status: "failed",
        requestedAt: isoAt(BASE_MS - 3 * MINUTE_MS),
        startedAt: isoAt(BASE_MS - 3 * MINUTE_MS),
        completedAt,
        assistantMessageId: null,
      },
    });
    expect(resolveThreadListV2WokeAt(failed, { now: NOW })).toBe(completedAt);
    expect(
      resolveThreadListV2WokeAt(
        { ...failed, lastVisitedAt: completedAt },
        { now: isoAt(BASE_MS + 2 * MINUTE_MS) },
      ),
    ).toBeNull();
  });

  it("updates a recycled row at the wake boundary even without a new shell or minute tick", () => {
    const waking = { ...thread, snoozedUntil: isoAt(BASE_MS + 30_000) };
    const layout = (now: string) =>
      buildThreadListV2Items({
        threads: [waking],
        environmentId: null,
        searchQuery: "",
        now,
        snoozeEnvironmentIds: new Set<EnvironmentId>(),
      });
    const list = (now: string) =>
      buildThreadListV2ListItems({
        items: layout(now).items,
        pendingTasks: [],
        snoozeLabelNow: isoAt(BASE_MS),
      });
    const before = list(NOW)[0]!;
    const after = list(isoAt(BASE_MS + 37_500))[0]!;
    expect(before.type === "v2-thread" && before.item.wokeAt).toBeNull();
    expect(after.type === "v2-thread" && after.item.wokeAt).toBe(waking.snoozedUntil);
    expect(after.type === "v2-thread" && after.timeLabel).toBe("");
    expect(threadListV2ListItemsAreEqual(before, after)).toBe(false);
  });
});

describe("buildThreadListV2ListItems row-state stamps", () => {
  const readyThread = makeThread({
    id: ThreadId.make("stamp-ready"),
    title: "stamp ready",
    latestUserMessageAt: isoAt(BASE_MS - 5 * MINUTE_MS),
  });
  const settledThread = makeThread({
    id: ThreadId.make("stamp-settled"),
    title: "stamp settled",
    settledOverride: "settled",
    settledAt: isoAt(BASE_MS - 3 * 24 * 60 * MINUTE_MS),
  });
  const allEnvironments = new Set<EnvironmentId>([environmentId]);

  it("ages a read row from its latest reply", () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: BASE_MS });
    const label = (latestUserMessageAt: string, completedAt: string) => {
      const thread = makeThread({
        id: ThreadId.make("stamp-read"),
        title: "stamp read",
        latestUserMessageAt,
        lastVisitedAt: isoAt(BASE_MS),
        latestRun: {
          runId: RunId.make("stamp-read-run"),
          status: "completed",
          requestedAt: latestUserMessageAt,
          startedAt: latestUserMessageAt,
          completedAt,
          assistantMessageId: null,
        },
      });
      const row = buildTickList([thread], BASE_MS, [])[0]!;
      return row.type === "v2-thread" ? row.timeLabel : null;
    };
    expect(label(isoAt(BASE_MS - 40 * MINUTE_MS), isoAt(BASE_MS - 2 * MINUTE_MS))).toBe("2m");
  });

  it("stamps queued outbox messages onto the matching row and notices removal", () => {
    const queued = buildTickList([readyThread, settledThread], BASE_MS, [], {
      queuedThreadKeys: new Set([`${environmentId}:stamp-ready`]),
      snoozeEnvironmentIds: allEnvironments,
    });
    const plain = buildTickList([readyThread, settledThread], BASE_MS, [], {
      queuedThreadKeys: new Set<string>(),
      snoozeEnvironmentIds: allEnvironments,
    });
    const byKey = (items: ThreadListV2ListItem[]) => itemsByThreadKey(items);
    const readyQueued = byKey(queued).get(`v2-thread:${environmentId}:stamp-ready`)!;
    const readyPlain = byKey(plain).get(`v2-thread:${environmentId}:stamp-ready`)!;
    const settledQueued = byKey(queued).get(`v2-thread:${environmentId}:stamp-settled`)!;
    const settledPlain = byKey(plain).get(`v2-thread:${environmentId}:stamp-settled`)!;
    expect(readyQueued.type === "v2-thread" && readyQueued.hasQueuedMessages).toBe(true);
    expect(readyPlain.type === "v2-thread" && readyPlain.hasQueuedMessages).toBe(false);
    expect(threadListV2ListItemsAreEqual(readyQueued, readyPlain)).toBe(false);
    expect(threadListV2ListItemsAreEqual(settledQueued, settledPlain)).toBe(true);
  });

  it("notices move-availability changes on card rows without a shell update", () => {
    const permissive = new Map([
      [`${environmentId}:stamp-ready`, { canMoveUp: true, canMoveDown: true }],
      [`${environmentId}:stamp-settled`, { canMoveUp: true, canMoveDown: true }],
    ]);
    const blocked = new Map([
      [`${environmentId}:stamp-settled`, { canMoveUp: true, canMoveDown: true }],
    ]);
    const open = buildTickList([readyThread, settledThread], BASE_MS, [], {
      moveAvailability: permissive,
      snoozeEnvironmentIds: allEnvironments,
    });
    const closed = buildTickList([readyThread, settledThread], BASE_MS, [], {
      moveAvailability: blocked,
      snoozeEnvironmentIds: allEnvironments,
    });
    const readyOpen = itemsByThreadKey(open).get(`v2-thread:${environmentId}:stamp-ready`)!;
    const readyClosed = itemsByThreadKey(closed).get(`v2-thread:${environmentId}:stamp-ready`)!;
    expect(readyOpen.type === "v2-thread" && readyOpen.canMoveUp).toBe(true);
    expect(readyClosed.type === "v2-thread" && readyClosed.canMoveUp).toBe(false);
    expect(threadListV2ListItemsAreEqual(readyOpen, readyClosed)).toBe(false);
    const settledOpen = itemsByThreadKey(open).get(`v2-thread:${environmentId}:stamp-settled`)!;
    const settledClosed = itemsByThreadKey(closed).get(`v2-thread:${environmentId}:stamp-settled`)!;
    expect(settledOpen.type === "v2-thread" && settledOpen.canMoveUp).toBe(false);
    expect(threadListV2ListItemsAreEqual(settledOpen, settledClosed)).toBe(true);
  });
});

describe("Working section beta", () => {
  const running = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: NOW,
  };
  const finishedAt = (id: string, completedAt: string) =>
    makeThread({
      id: ThreadId.make(id),
      title: id,
      createdAt: "2026-06-01T00:00:00.000Z",
      latestRun: {
        runId: RunId.make(`run-${id}`),
        status: "completed",
        requestedAt: "2026-06-01T00:00:00.000Z",
        startedAt: "2026-06-01T00:00:00.000Z",
        completedAt,
        assistantMessageId: null,
      },
    });
  const threads = [
    finishedAt("finished-early", "2026-06-01T01:00:00.000Z"),
    finishedAt("finished-late", "2026-06-01T03:00:00.000Z"),
    makeThread({ id: ThreadId.make("working"), title: "working", runtime: running }),
    makeThread({
      id: ThreadId.make("asks-approval"),
      title: "asks-approval",
      createdAt: "2026-06-01T02:00:00.000Z",
      runtime: running,
      hasPendingApprovals: true,
    }),
    makeThread({
      id: ThreadId.make("pinned-working"),
      title: "pinned-working",
      runtime: running,
      pinnedAt: "2026-06-01T00:00:00.000Z",
    }),
  ];
  const build = (input: Partial<Parameters<typeof buildThreadListV2Items>[0]> = {}) =>
    buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      ...input,
    });
  const ids = (layout: ReturnType<typeof buildThreadListV2Items>) =>
    layout.items.map((item) => item.thread.id);

  it("folds unpinned working threads into a collapsed shelf", () => {
    const layout = build();
    expect(ids(layout)).toEqual([
      "pinned-working",
      "finished-late",
      "asks-approval",
      "finished-early",
    ]);
    expect(layout.workingCount).toBe(1);
    expect(layout.workingShelfHeaderIndex).toBe(4);

    const off = build({ workingShelfEnabled: false });
    expect(ids(off)).toContain("working");
    expect(off.workingCount).toBe(0);
  });

  it("preserves pins and Working membership across connection loss and recovery", () => {
    const before = build({ workingShelfExpanded: true });
    for (const connectionPhase of ["reconnecting", "offline", "connected"] as const) {
      const layout = build({
        workingShelfExpanded: true,
        threads: threads.map((thread) => ({ ...thread, connectionPhase })),
      });
      expect(ids(layout)).toEqual(ids(before));
      expect(layout.workingCount).toBe(before.workingCount);
      expect(layout.items[0]?.thread.id).toBe("pinned-working");
      expect(layout.items[0]?.thread.runtime?.status).toBe("running");
    }
  });

  it("keeps an inactive row in Working during the shared grace and returns it on expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const tracker = createInboxReturnTracker();
    const working = makeThread({ id: ThreadId.make("grace"), title: "grace", runtime: running });
    const inactive = { ...working, runtime: null };
    const render = () =>
      build({
        threads: [inactive],
        workingShelfExpanded: true,
        isWorking: tracker.isWorking,
        inboxReturnAt: tracker.returnedAt,
      });
    try {
      tracker.observe([working]);
      tracker.observe([inactive]);
      expect(render().workingCount).toBe(1);
      expect(render().items[0]?.thread.runtime).toBeNull();
      vi.advanceTimersByTime(2_000);
      expect(render().workingCount).toBe(0);
      expect(ids(render())).toEqual(["grace"]);
      expect(tracker.returnedAt(inactive)).toBe(Date.parse(NOW) + 2_000);
    } finally {
      tracker.observe(null);
      vi.useRealTimers();
    }
  });

  it("orders the inbox by the latest return this device observed", () => {
    const layout = build({
      inboxReturnAt: (thread) =>
        thread.id === "finished-early" ? Date.parse("2026-06-01T04:00:00.000Z") : undefined,
    });
    expect(ids(layout).slice(1)).toEqual(["finished-early", "finished-late", "asks-approval"]);
  });

  it("places the shelf after queued tasks and before snoozed and settled threads", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "active" }),
        makeThread({ id: ThreadId.make("working"), title: "working", runtime: running }),
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "snoozed",
          runtime: running,
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
    });
    const items = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [makePendingTask("queued")],
      workingCount: layout.workingCount,
      workingShelfExpanded: true,
      workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
      snoozedCount: layout.snoozedCount,
      snoozedShelfExpanded: true,
      snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
      settledCount: layout.settledCount,
      settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
    });
    expect(
      items.map((item) =>
        item.type === "v2-thread"
          ? item.item.thread.id
          : item.type === "v2-pending"
            ? item.pendingTask.title
            : item.type,
      ),
    ).toEqual([
      "queued",
      "active",
      "v2-working-shelf",
      "working",
      "v2-snoozed-shelf",
      "snoozed",
      "v2-settled-shelf",
      "settled",
    ]);
  });
});

describe("queued messages keep a settled thread active", () => {
  const threads = [
    makeThread({ id: ThreadId.make("active"), title: "Active" }),
    makeThread({ id: ThreadId.make("settled"), title: "Settled", settledOverride: "settled" }),
    makeThread({
      id: ThreadId.make("settled-queued"),
      title: "Settled with outbox",
      settledOverride: "settled",
    }),
  ];
  const queuedThreadKeys = new Set([`${environmentId}:settled-queued`]);

  it("lists the thread in the active block instead of the settled shelf", () => {
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      queuedThreadKeys,
    });
    expect(layout.items.map((item) => [item.thread.id, item.variant] as const)).toEqual([
      ["active", "card"],
      ["settled-queued", "card"],
      ["settled", "slim"],
    ]);
    expect(layout.settledCount).toBe(1);
  });
});

describe("filterThreadListV2ActiveMoveOrder", () => {
  it("groups disabled Hermes home threads separately from Idle threads", () => {
    const hermesInstanceId = ProviderInstanceId.make("hermes-disabled");
    const hermesOne = makeThread({
      id: ThreadId.make("hermes-1"),
      title: "Hermes 1",
      providerInstanceId: hermesInstanceId,
    });
    const hermesTwo = makeThread({
      id: ThreadId.make("hermes-2"),
      title: "Hermes 2",
      providerInstanceId: hermesInstanceId,
    });
    const idleOne = makeThread({
      id: ThreadId.make("idle-1"),
      title: "Idle 1",
    });
    const homes = [
      {
        environmentId,
        instanceId: hermesInstanceId,
        displayName: "Hermes",
        enabled: false,
      },
    ];
    expect(
      filterThreadListV2ActiveMoveOrder({
        ordered: [hermesOne, idleOne, hermesTwo],
        thread: hermesOne,
        homes,
      }).map((row) => row.id),
    ).toEqual(["hermes-1", "hermes-2"]);
    expect(
      filterThreadListV2ActiveMoveOrder({
        ordered: [hermesOne, idleOne, hermesTwo],
        thread: idleOne,
        homes,
      }).map((row) => row.id),
    ).toEqual(["idle-1"]);
  });

  it("resolves Hermes homes per environment when only some environments report settings.providerInstances", () => {
    const envA = EnvironmentId.make("environment-a");
    const envB = EnvironmentId.make("environment-b");
    const hermesA = ProviderInstanceId.make("hermes-a");
    const hermesB = ProviderInstanceId.make("hermes-b");
    const homes = resolveThreadListV2HermesHomes({
      environmentIds: (function* () {
        yield envA;
        yield envB;
      })(),
      configs: new Map([
        [
          envB,
          {
            settings: {
              providerInstances: {
                [hermesB]: {
                  driver: ProviderDriverKind.make("hermes"),
                  conversationHome: true,
                  displayName: "Hermes B",
                  enabled: true,
                },
              },
            },
          },
        ],
      ]),
      providersByEnvironmentId: new Map([
        [
          envA,
          [
            {
              instanceId: hermesA,
              driverKind: "hermes",
              displayName: "Hermes A",
              enabled: true,
            },
          ],
        ],
      ]),
    });
    expect(homes.map((home) => [home.environmentId, home.instanceId])).toEqual([
      [envA, hermesA],
      [envB, hermesB],
    ]);
    expect(
      resolveThreadListV2HermesHomes({
        environmentIds: [envB],
        configs: new Map([
          [
            envB,
            {
              settings: { providerInstances: {} },
              providers: [
                {
                  instanceId: hermesB,
                  driverKind: "hermes",
                  displayName: "Hermes B",
                  enabled: true,
                },
              ],
            },
          ],
        ]),
        providersByEnvironmentId: new Map([
          [
            envB,
            [
              {
                instanceId: hermesB,
                driverKind: "hermes",
                displayName: "Hermes B",
                enabled: true,
              },
            ],
          ],
        ]),
      }),
    ).toEqual([]);
  });

  it("preserves compactPinnedPreview and preserveFailedStatus for the collapsed pinned preview under a non-all activity lens", () => {
    const approvalPinned = makeThread({
      id: ThreadId.make("thread-approval-pinned"),
      title: "Approval pinned",
      pinnedAt: "2026-04-01T10:00:00.000Z",
      hasPendingApprovals: true,
    });
    const attentionLayout = buildThreadListV2Items({
      threads: [approvalPinned],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      pinnedShelfExpanded: false,
      pinnedStatusEnabled: true,
      conversation: {
        lens: "needs-you",
        homes: [],
        collapsedHomeKeys: new Set(),
        liveEnvironmentIds: new Set([approvalPinned.environmentId]),
      },
    });
    expect(attentionLayout.items).toHaveLength(1);
    expect(attentionLayout.items[0]?.compactPinnedPreview).toBe(true);

    const failedPinned = makeThread({
      id: ThreadId.make("thread-failed-pinned"),
      title: "Failed pinned",
      pinnedAt: "2026-04-01T10:00:00.000Z",
      runtime: {
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        status: "failed",
        activeRunId: null,
        updatedAt: NOW,
        lastError: null,
      },
    });
    const failedLayout = buildThreadListV2Items({
      threads: [failedPinned],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      pinnedShelfExpanded: false,
      pinnedStatusEnabled: true,
      selectedThreadKey: `${failedPinned.environmentId}:${failedPinned.id}`,
      conversation: {
        lens: "needs-you",
        homes: [],
        collapsedHomeKeys: new Set(),
        liveEnvironmentIds: new Set([failedPinned.environmentId]),
      },
    });
    expect(failedLayout.items).toHaveLength(1);
    expect(failedLayout.items[0]?.compactPinnedPreview).toBe(true);
    expect(failedLayout.items[0]?.preserveFailedStatus).toBe(true);
  });

  it("renders settled activity-filter results as cards while preserving settled and snoozed state", () => {
    const settledUnread = makeThread({
      id: ThreadId.make("thread-settled-unread"),
      title: "Settled unread",
      settledOverride: "settled",
      settledAt: "2026-04-01T10:00:00.000Z",
      lastVisitedAt: "2026-04-01T09:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-settled-unread"),
        status: "completed",
        requestedAt: "2026-04-01T09:50:00.000Z",
        startedAt: "2026-04-01T09:50:00.000Z",
        completedAt: "2026-04-01T09:55:00.000Z",
        assistantMessageId: null,
      },
    });
    const completedLayout = buildThreadListV2Items({
      threads: [settledUnread],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      conversation: {
        lens: "completed",
        homes: [],
        collapsedHomeKeys: new Set(),
        liveEnvironmentIds: new Set([settledUnread.environmentId]),
      },
    });
    expect(completedLayout.items).toHaveLength(1);
    expect(completedLayout.items[0]).toMatchObject({
      variant: "card",
      settled: true,
      snoozed: false,
    });
    expect(
      resolveThreadListV2SwipeActions({
        variant: "card",
        settled: true,
        settlementSupported: true,
        snoozeSupported: true,
        snoozable: false,
      }),
    ).toEqual({ primary: "unsettle", secondary: null });
  });

  it("retains open queued creations in collapsed Hermes homes and appends retained pending rows with outsideFilter under a non-all lens", () => {
    const runningThread = makeThread({
      id: ThreadId.make("thread-running"),
      title: "Running thread",
      runtime: {
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        status: "running",
        activeRunId: RunId.make("run-running"),
        updatedAt: NOW,
        lastError: null,
      },
    });
    const hermesCreation = {
      projectId: runningThread.projectId,
      workspaceMode: "local" as const,
      branch: null,
      worktreePath: null,
    };
    const hermesQueued: PendingNewTask = {
      kind: "pending",
      key: "pending-task:hermes-queued",
      environmentId: runningThread.environmentId,
      projectId: runningThread.projectId,
      projectTitle: undefined,
      projectCwd: undefined,
      title: "Queued Hermes chat",
      branch: null,
      createdAt: NOW,
      creation: hermesCreation,
      message: {
        environmentId: runningThread.environmentId,
        threadId: ThreadId.make("thread-hermes-queued"),
        messageId: "msg-hermes-queued" as never,
        commandId: "cmd-hermes-queued" as never,
        text: "Queued Hermes chat",
        attachments: [],
        modelSelection: {
          instanceId: ProviderInstanceId.make("hermes-1"),
          model: "hermes",
        },
        creation: hermesCreation,
        createdAt: NOW,
      },
    };
    const codingDraft: PendingNewTask = {
      kind: "draft",
      key: "draft-task:new-task:coding-draft",
      environmentId: runningThread.environmentId,
      projectId: runningThread.projectId,
      projectTitle: undefined,
      projectCwd: undefined,
      title: "New conversation",
      createdAt: NOW,
      draftKey: "new-task:coding-draft",
      draft: {
        text: "",
        attachments: [],
        project: {
          environmentId: runningThread.environmentId,
          projectId: runningThread.projectId,
          createdAt: NOW,
        },
      },
    };
    const home = {
      environmentId: runningThread.environmentId,
      instanceId: ProviderInstanceId.make("hermes-1"),
      displayName: "Hermes",
      enabled: true,
    };
    const homeKey = JSON.stringify([home.environmentId, home.instanceId]);
    const allLensLayout = buildThreadListV2Items({
      threads: [runningThread],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      selectedThreadKey: `${runningThread.environmentId}:thread-hermes-queued`,
      conversation: {
        lens: "all",
        homes: [home],
        collapsedHomeKeys: new Set([homeKey]),
        liveEnvironmentIds: new Set([runningThread.environmentId]),
      },
    });
    const collapsedHermesItems = buildThreadListV2ListItems({
      items: allLensLayout.items,
      pendingTasks: [hermesQueued],
      hermesHomes: allLensLayout.hermesHomes,
      selectedThreadKey: `${runningThread.environmentId}:thread-hermes-queued`,
      lens: "all",
      workingCount: allLensLayout.workingCount,
      snoozedCount: allLensLayout.snoozedCount,
      settledCount: allLensLayout.settledCount,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
      settledShelfExpanded: true,
      snoozeLabelNow: NOW,
    });
    expect(collapsedHermesItems.map((entry) => entry.key)).toContain(`v2-${hermesQueued.key}`);

    const runningLensLayout = buildThreadListV2Items({
      threads: [runningThread],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      selectedThreadKey: `${runningThread.environmentId}:thread-hermes-queued`,
      conversation: {
        lens: "running",
        homes: [home],
        collapsedHomeKeys: new Set([homeKey]),
        liveEnvironmentIds: new Set([runningThread.environmentId]),
      },
    });
    const filteredItems = buildThreadListV2ListItems({
      items: runningLensLayout.items,
      pendingTasks: [hermesQueued, codingDraft],
      hermesHomes: runningLensLayout.hermesHomes,
      activePendingKey: codingDraft.key,
      selectedThreadKey: `${runningThread.environmentId}:thread-hermes-queued`,
      lens: "running",
      workingCount: runningLensLayout.workingCount,
      snoozedCount: runningLensLayout.snoozedCount,
      settledCount: runningLensLayout.settledCount,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
      settledShelfExpanded: true,
      snoozeLabelNow: NOW,
    });

    expect(
      filteredItems.map((entry) =>
        entry.type === "v2-pending"
          ? {
              type: entry.type,
              key: entry.key,
              showPendingDivider: entry.showPendingDivider,
              outsideFilter: entry.outsideFilter,
            }
          : { type: entry.type, key: entry.key },
      ),
    ).toEqual([
      {
        type: "v2-thread",
        key: `v2-thread:${runningThread.environmentId}:${runningThread.id}`,
      },
      {
        type: "v2-pending",
        key: `v2-${hermesQueued.key}`,
        showPendingDivider: false,
        outsideFilter: true,
      },
      {
        type: "v2-pending",
        key: `v2-${codingDraft.key}`,
        showPendingDivider: false,
        outsideFilter: undefined,
      },
    ]);
  });

  it("treats a quote-only searchQuery as empty so an active lens and retained open draft stay in filtered mode", () => {
    const runningThread = makeThread({
      id: ThreadId.make("thread-running-quote"),
      title: "Running thread",
      environmentId: EnvironmentId.make("env-1"),
      updatedAt: "2026-04-06T12:00:00.000Z",
    });
    const openDraft: PendingNewTask = {
      kind: "draft",
      key: "draft-task:new-task:open-quote",
      environmentId: runningThread.environmentId,
      projectId: runningThread.projectId,
      projectTitle: undefined,
      projectCwd: undefined,
      title: "Open draft while quote typed",
      createdAt: NOW,
      draftKey: "new-task:open-quote",
      draft: {
        text: "",
        attachments: [],
        project: {
          environmentId: runningThread.environmentId,
          projectId: runningThread.projectId,
          createdAt: NOW,
        },
      },
    };
    const layout = buildThreadListV2Items({
      threads: [],
      environmentId: null,
      searchQuery: '"',
      now: NOW,
      activePendingKey: openDraft.key,
      pendingTasks: [openDraft],
      conversation: {
        lens: "running",
        homes: [],
        collapsedHomeKeys: new Set(),
        liveEnvironmentIds: new Set([runningThread.environmentId]),
      },
    });
    expect(layout.conversationCounts?.running).toBe(0);
    const items = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [openDraft],
      activePendingKey: openDraft.key,
      lens: "running",
      workingCount: layout.workingCount,
      snoozedCount: layout.snoozedCount,
      settledCount: layout.settledCount,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
      settledShelfExpanded: true,
      snoozeLabelNow: NOW,
    });
    expect(items).toEqual([
      expect.objectContaining({
        type: "v2-pending",
        key: `v2-${openDraft.key}`,
        outsideFilter: true,
      }),
    ]);
  });
});
