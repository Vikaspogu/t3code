import {
  EnvironmentId,
  OpenItemId,
  type OpenItem,
  type OpenItemAddInput,
  type OpenItemSourceHealth,
  type OpenItemTransition,
  type OpenItemUpdateInput,
  type ScheduledTask,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { useEffect, useState } from "react";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  items: [] as Array<OpenItem>,
  transitions: [] as Array<OpenItemTransition>,
  sourceHealth: [] as Array<OpenItemSourceHealth>,
  tasks: [] as Array<ScheduledTask>,
  tasksLoaded: true,
  listeners: new Set<() => void>(),
  now: new Date(2026, 11, 3, 10, 0),
  navigate: vi.fn(),
  // Set to hold the next store write open, so a test can act while the request is pending.
  hold: null as Promise<void> | null,
  lastWrite: null as Promise<boolean> | null,
  threads: [] as Array<Record<string, unknown>>,
  copy: vi.fn(),
}));

vi.mock(import("../../state/openItems"), async () => {
  const { useSyncExternalStore } = await import("react");
  const environmentId = EnvironmentId.make("primary");
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  };
  const commit = (items: Array<OpenItem>) => {
    state.lastWrite = (async () => {
      await state.hold;
      state.items = items;
      for (const listener of state.listeners) listener();
      return true;
    })();
    return state.lastWrite;
  };
  const stamp = () => state.now.toISOString();
  return {
    useOpenItems: () => ({
      environmentId,
      environmentIds: [environmentId],
      enabled: true,
      items: useSyncExternalStore(subscribe, () => state.items),
      itemEnvironmentById: new Map(state.items.map((item) => [item.id, environmentId])),
      transitions: state.transitions,
      sourceHealthByEnvironment: new Map([[environmentId, state.sourceHealth]]),
      sourceHealth: state.sourceHealth,
      error: null,
      isPending: false,
    }),
    useOpenItemsClock: () => state.now,
    useOpenItemsSourceHealthClock: () => state.now,
    useOpenItemActions: () => ({
      canWrite: true,
      canWriteItem: () => true,
      add: (input: OpenItemAddInput) =>
        commit([
          ...state.items,
          {
            id: OpenItemId.make(`item-${state.items.length + 1}`),
            title: input.title,
            direction: input.direction,
            status: "open",
            dueAt: input.dueAt ?? null,
            snoozedUntil: null,
            threadId: input.threadId ?? null,
            createdAt: stamp(),
            updatedAt: stamp(),
            closedAt: null,
          },
        ]),
      update: ({ id, ...patch }: OpenItemUpdateInput) =>
        commit(
          state.items.map((item) =>
            item.id === id
              ? {
                  ...item,
                  ...patch,
                  closedAt:
                    patch.status === undefined
                      ? item.closedAt
                      : patch.status === "done"
                        ? stamp()
                        : null,
                }
              : item,
          ),
        ),
      remove: (id: OpenItemId) => commit(state.items.filter((item) => item.id !== id)),
    }),
  };
});
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useRouter: (() => ({
    state: { location: { pathname: "/open-items", search: { threadId: "thread-1" } } },
    navigate: state.navigate,
  })) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  // The thread shell loads after the first render, as it does on a cold page load.
  useQuietThreadShell: ((ref: unknown) => {
    const [loaded, setLoaded] = useState(false);
    useEffect(() => setLoaded(true), []);
    return ref === null || !loaded ? null : { title: "Relay timeout" };
  }) as never,
  useVisibleThreadShells: (() => state.threads) as never,
}));
vi.mock(import("../../hooks/useCopyToClipboard"), () => ({
  useCopyToClipboard: (() => ({ copyToClipboard: state.copy, isCopied: false })) as never,
}));
vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown) => {
      if (atom === "tasks") {
        return [
          state.tasksLoaded ? AsyncResult.success({ tasks: state.tasks }) : AsyncResult.initial(),
        ];
      }
      return actual.useAtomValue(atom as never);
    }) as never,
  };
});
vi.mock(import("../../state/scheduledTasks"), () => ({
  scheduledTasksListAtom: (() => "tasks") as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: () => [],
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      runScheduledTaskNow: { permissionAtom: () => Atom.make(() => true) },
      retryOpenItemSource: { permissionAtom: () => Atom.make(() => true) },
    },
  } as never;
});
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => vi.fn()) as never,
}));

import { OpenItemsPage } from "./OpenItemsPage";

describe("OpenItemsPage", () => {
  it("lists threads whose agent waits on you and opens them", async () => {
    state.items = [];
    state.navigate.mockClear();
    const waiting = {
      environmentId: EnvironmentId.make("primary"),
      id: ThreadId.make("thread-1"),
      title: "Relay timeout",
      hasPendingApprovals: true,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      archivedAt: null,
      deletedAt: null,
      snoozedUntil: null,
      updatedAt: new Date(2026, 11, 3, 9, 0).toISOString(),
    };
    state.threads = [
      waiting,
      { ...waiting, id: ThreadId.make("thread-2"), hasPendingApprovals: false },
      // Open items live on the primary server, so another environment's thread never lists here.
      { ...waiting, environmentId: EnvironmentId.make("secondary"), title: "Secondary wait" },
    ];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const section = screen.getByRole("region", { name: "Agents waiting" });
    await expect.element(section.getByText("Needs approval")).toBeVisible();
    expect(section.getByRole("listitem").all()).toHaveLength(1);
    await expect
      .element(screen.getByText("Nothing open.", { exact: false }))
      .not.toBeInTheDocument();

    await userEvent.click(section.getByRole("button", { name: "Relay timeout" }));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "primary", threadId: "thread-1" },
    });
  });

  it("adds an item, marks it done, and reopens it", async () => {
    state.threads = [];
    state.items = [];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    await userEvent.fill(screen.getByLabelText("New open item"), "Reply to Ana");
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));

    const needsYou = screen.getByRole("region", { name: "Needs you" });
    await expect.element(needsYou.getByText("Reply to Ana")).toBeVisible();

    await userEvent.click(needsYou.getByRole("button", { name: "Done", exact: true }));
    const doneToday = screen.getByRole("region", { name: "Done today" });
    await expect.element(doneToday.getByText("Reply to Ana")).toBeVisible();
    await expect.element(needsYou).not.toBeInTheDocument();

    await userEvent.click(doneToday.getByRole("button", { name: "Reopen" }));
    await expect
      .element(screen.getByRole("region", { name: "Needs you" }).getByText("Reply to Ana"))
      .toBeVisible();
    await expect.element(doneToday).not.toBeInTheDocument();
  });

  it("sums up the last 7 days and copies them as Markdown", async () => {
    state.threads = [];
    const item = (id: string, patch: Partial<OpenItem>): OpenItem => ({
      id: OpenItemId.make(id),
      title: id,
      direction: "needs_me",
      status: "open",
      dueAt: null,
      snoozedUntil: null,
      threadId: null,
      createdAt: new Date(2026, 10, 20).toISOString(),
      updatedAt: new Date(2026, 10, 20).toISOString(),
      closedAt: null,
      ...patch,
    });
    state.items = [
      item("Ship relay fix", { status: "done", closedAt: new Date(2026, 11, 1).toISOString() }),
      item("Old close", { status: "done", closedAt: new Date(2026, 10, 25).toISOString() }),
      item("Reply to Ana", {}),
      item("Review from Bo", { direction: "waiting_on_other" }),
    ];
    state.copy.mockClear();
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);

    const week = screen.getByRole("region", { name: "Last 7 days" });
    await expect.element(week.getByRole("definition").first()).toHaveTextContent("1");
    await userEvent.click(week.getByRole("button", { name: "Copy as Markdown" }));
    expect(state.copy).toHaveBeenCalledWith(
      [
        "## Last 7 days",
        "",
        "### Closed (1)",
        "- Ship relay fix",
        "",
        "### Still need you (1)",
        "- Reply to Ana",
        "",
        "### Waiting on others (1)",
        "- Review from Bo",
        "",
        "### Open the longest (2)",
        "- Reply to Ana",
        "- Review from Bo",
      ].join("\n"),
      undefined,
    );
  });

  it("adds an item from a thread with its title and link, then clears the thread from the URL", async () => {
    state.threads = [];
    state.items = [];
    state.navigate.mockClear();
    const threadId = ThreadId.make("thread-1");
    await using screen = await render(<OpenItemsPage draftThreadId={threadId} />);

    await expect.element(screen.getByLabelText("New open item")).toHaveValue("Relay timeout");
    await expect.element(screen.getByText("Linked to Relay timeout")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));

    await expect
      .element(screen.getByRole("region", { name: "Needs you" }).getByText("Relay timeout").first())
      .toBeVisible();
    expect(state.items[0]?.threadId).toBe(threadId);
    expect(state.navigate).toHaveBeenCalledWith({ to: "/open-items", search: {}, replace: true });
  });

  it("locks the add form and the title editor while their requests are pending", async () => {
    state.threads = [];
    state.items = [];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const newItem = screen.getByLabelText("New open item");

    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.fill(newItem, "Reply to Ana");
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    await expect.element(newItem).toHaveAttribute("readonly");
    release();
    await expect.element(newItem).toHaveValue("");
    await expect.element(newItem).not.toHaveAttribute("readonly");

    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const editor = screen.getByLabelText("Open item title");
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.fill(editor, "Reply to Ana today");
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).toHaveAttribute("readonly");
    await userEvent.keyboard("{Escape}");
    await expect.element(editor).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    await expect.element(editor).toHaveAttribute("readonly");
    release();
    await expect.element(screen.getByText("Reply to Ana today")).toBeVisible();
    state.hold = null;
  });

  it("leaves the URL alone when an add from a thread finishes after the page closed", async () => {
    state.threads = [];
    state.items = [];
    state.navigate.mockClear();
    await using screen = await render(<OpenItemsPage draftThreadId={ThreadId.make("thread-1")} />);
    await expect.element(screen.getByLabelText("New open item")).toHaveValue("Relay timeout");

    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    await screen.unmount();
    release();
    await state.lastWrite;

    expect(state.items).toHaveLength(1);
    expect(state.navigate).not.toHaveBeenCalled();
    state.hold = null;
  });

  it("keeps an unsaved title edit when the item moves to another section", async () => {
    state.threads = [];
    state.items = [];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.fill(screen.getByLabelText("New open item"), "Reply to Ana");
    await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    await userEvent.fill(screen.getByLabelText("Open item title"), "Reply to Ana today");

    // Another device, or a snooze ending, moves the item while it is being edited.
    state.items = state.items.map((item) => ({ ...item, direction: "waiting_on_other" }));
    for (const listener of state.listeners) listener();

    const waiting = screen.getByRole("region", { name: "Waiting on others" });
    await expect
      .element(waiting.getByLabelText("Open item title"))
      .toHaveValue("Reply to Ana today");
  });

  it("keeps a reopened title edit when an earlier save finishes", async () => {
    state.threads = [];
    state.items = [];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    for (const title of ["Reply to Ana", "Ping Bo"]) {
      await userEvent.fill(screen.getByLabelText("New open item"), title);
      await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
      await expect.element(screen.getByText(title)).toBeVisible();
    }
    const openEditor = async (row: number) => {
      await userEvent.click(screen.getByRole("button", { name: "More actions" }).nth(row));
      await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    };

    await openEditor(0);
    let release = () => {};
    state.hold = new Promise((resolve) => (release = resolve));
    await userEvent.fill(screen.getByLabelText("Open item title"), "Reply to Ana today");
    await userEvent.keyboard("{Enter}");
    await openEditor(1);
    await openEditor(0);
    await userEvent.fill(screen.getByLabelText("Open item title"), "Reply to Ana tomorrow");
    release();
    await state.lastWrite;

    await expect
      .element(screen.getByLabelText("Open item title"))
      .toHaveValue("Reply to Ana tomorrow");
    state.hold = null;
  });

  it("refuses to add an item with a due date it cannot read", async () => {
    state.threads = [];
    state.items = [];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.fill(screen.getByLabelText("New open item"), "Reply to Ana");
    const dueDate = screen.getByLabelText("Due date");
    await userEvent.fill(dueDate, "10000-01-01");

    await expect.element(dueDate).toHaveAttribute("aria-invalid", "true");
    await expect.element(screen.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  });

  it("filters by source, dismisses an item, and lists this week's history", async () => {
    const stamp = state.now.toISOString();
    const base = {
      direction: "needs_me",
      status: "open",
      dueAt: null,
      snoozedUntil: null,
      threadId: null,
      createdAt: stamp,
      updatedAt: stamp,
      closedAt: null,
    } as const;
    state.threads = [];
    state.items = [
      { ...base, id: OpenItemId.make("local"), title: "Write the release notes" },
      {
        ...base,
        id: OpenItemId.make("jira"),
        title: "Answer the PLAT-12 question",
        direction: "maybe",
        source: {
          kind: "jira",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "PLAT-12",
          messageId: "1001",
          url: "https://jira.example.com/browse/PLAT-12",
          excerpt: "Can you confirm the rollout date?",
        },
      },
    ];
    state.transitions = [
      {
        id: "t-2",
        itemId: OpenItemId.make("agent-done"),
        title: "Reply to Priya about rollout",
        kind: "closed",
        createdAt: new Date(2026, 11, 2, 11, 0).toISOString(),
        closedBy: "agent",
        evidence: "Priya: reviewed, thanks — shipping today.",
      },
      {
        id: "t-reopen",
        itemId: OpenItemId.make("reopened-1"),
        title: "Review Jira PLAT-123",
        kind: "reopened",
        createdAt: new Date(2026, 11, 1, 14, 0).toISOString(),
      },
      {
        id: "t-1",
        itemId: OpenItemId.make("old"),
        title: "Merged the docs fix",
        kind: "closed",
        createdAt: new Date(2026, 11, 2, 9, 0).toISOString(),
      },
      {
        id: "t-0",
        itemId: OpenItemId.make("older"),
        title: "Too old to show",
        kind: "dismissed",
        createdAt: new Date(2026, 10, 20, 9, 0).toISOString(),
      },
    ];
    try {
      await using screen = await render(<OpenItemsPage draftThreadId={null} />);
      const needsYou = screen.getByRole("region", { name: "Needs you" });
      await expect.element(needsYou.getByText("Needs review")).toBeInTheDocument();
      await expect
        .element(needsYou.getByRole("button", { name: "Open in Jira" }))
        .toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Jira", exact: true }));
      await expect.element(needsYou.getByText("Write the release notes")).not.toBeInTheDocument();
      await expect.element(needsYou.getByText("Answer the PLAT-12 question")).toBeInTheDocument();

      await userEvent.click(needsYou.getByRole("button", { name: "Dismiss" }));
      await expect.poll(() => state.items.map((item) => item.id)).toEqual(["local"]);

      const history = screen.getByRole("region", { name: "This week" });
      await expect.element(history.getByText("Reply to Priya about rollout")).toBeInTheDocument();
      await expect.element(history.getByText("Closed by agent · Wed")).toBeInTheDocument();
      await expect
        .element(history.getByText('Evidence: "Priya: reviewed, thanks — shipping today."'))
        .toBeInTheDocument();
      await expect.element(history.getByText("Review Jira PLAT-123")).toBeInTheDocument();
      await expect.element(history.getByText("Reopened · Tue")).toBeInTheDocument();
      const expandButton = history.getByRole("button", { name: "Expand" });
      await expect.element(expandButton).toHaveAttribute("aria-expanded", "false");
      await userEvent.click(expandButton);
      const collapseButton = history.getByRole("button", { name: "Collapse" });
      await expect.element(collapseButton).toHaveAttribute("aria-expanded", "true");
      await userEvent.click(collapseButton);
      await expect
        .element(history.getByRole("button", { name: "Expand" }))
        .toHaveAttribute("aria-expanded", "false");
      await expect.element(history.getByText("Merged the docs fix")).toBeInTheDocument();
      expect(history.getByText("Too old to show").elements()).toHaveLength(0);
    } finally {
      state.transitions = [];
    }
  });

  it("shows the empty state and Sources section on the full page", async () => {
    state.threads = [];
    state.items = [];
    state.transitions = [];
    state.tasks = [
      {
        id: ScheduledTaskId.make("task-1"),
        title: "Work follow-ups",
        prompt: "Check follow-ups",
        enabled: true,
        openItemsEnabled: true,
        lastRunStatus: "succeeded",
        lastRunAt: new Date(2026, 11, 3, 9, 48).toISOString(),
        nextRunAt: null,
        lastRunError: null,
        threadId: null,
      } as ScheduledTask,
    ];
    state.sourceHealth = [
      {
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        source: "slack",
        lastSuccessAt: new Date(2026, 11, 3, 9, 48).toISOString(),
        consecutiveFailures: 0,
        nextAllowedAt: null,
        lastError: null,
      },
    ];
    try {
      await using screen = await render(<OpenItemsPage draftThreadId={null} />);
      await expect
        .element(screen.getByText("Nothing open. Add what you need to follow up on."))
        .toBeVisible();
      const sources = screen.getByRole("region", { name: "Sources" });
      await expect.element(sources.getByText("Work follow-ups")).toBeVisible();
      await expect.element(sources.getByText("ok", { exact: true })).toBeVisible();
      await expect.element(sources.getByText("last ok 12m ago")).toBeVisible();
    } finally {
      state.tasks = [];
      state.sourceHealth = [];
    }
  });

  it("shows configured source filter pills even when items come from one source", async () => {
    const stamp = state.now.toISOString();
    state.threads = [];
    state.items = [
      {
        id: OpenItemId.make("outlook-1"),
        title: "Review PSIRT bug",
        direction: "needs_me",
        status: "open",
        dueAt: null,
        snoozedUntil: null,
        threadId: null,
        createdAt: stamp,
        updatedAt: stamp,
        closedAt: null,
        source: {
          kind: "outlook",
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          conversationKey: "conv-1",
          messageId: "msg-1",
          url: "https://outlook.office.com/mail/id/1",
          excerpt: "Please review the S3 bucket findings.",
        },
      },
    ];
    state.sourceHealth = [
      {
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        source: "slack",
        lastSuccessAt: null,
        consecutiveFailures: 1,
        nextAllowedAt: null,
        lastError: "rate_limited",
      },
      {
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        source: "outlook",
        lastSuccessAt: stamp,
        consecutiveFailures: 0,
        nextAllowedAt: null,
        lastError: null,
      },
    ];
    try {
      await using screen = await render(<OpenItemsPage draftThreadId={null} />);
      await userEvent.click(screen.getByRole("button", { name: "Slack", exact: true }));
      await expect.element(screen.getByText("No open items from Slack.")).toBeVisible();
      await expect.element(screen.getByText("Review PSIRT bug")).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Outlook", exact: true }));
      await expect.element(screen.getByText("Review PSIRT bug")).toBeVisible();
    } finally {
      state.sourceHealth = [];
    }
  });

  it("hides the empty sources hint until scheduled tasks finish loading", async () => {
    state.threads = [];
    state.items = [];
    state.transitions = [];
    state.tasks = [];
    state.tasksLoaded = false;
    try {
      await using screen = await render(<OpenItemsPage draftThreadId={null} />);
      const sources = screen.getByRole("region", { name: "Sources" });
      await expect.element(sources).toBeVisible();
      expect(
        sources.getByText("No sources. Turn on Send to Open items in a scheduled task.").elements(),
      ).toHaveLength(0);
    } finally {
      state.tasksLoaded = true;
    }
  });

  it("hides Refresh and offers Set up source when no Open items tasks exist", async () => {
    state.threads = [];
    state.items = [];
    state.transitions = [];
    state.tasks = [];
    state.tasksLoaded = true;
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    const sources = screen.getByRole("region", { name: "Sources" });
    expect(sources.getByRole("button", { name: "Refresh" }).elements()).toHaveLength(0);
    await userEvent.click(sources.getByRole("button", { name: "Set up source" }));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/settings/scheduled-tasks",
      search: { environmentId: EnvironmentId.make("primary") },
    });
  });
});
