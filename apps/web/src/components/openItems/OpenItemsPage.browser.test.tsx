import {
  EnvironmentId,
  OpenItemId,
  type OpenItem,
  type OpenItemAddInput,
  type OpenItemUpdateInput,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { useEffect, useState } from "react";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  items: [] as Array<OpenItem>,
  listeners: new Set<() => void>(),
  now: new Date(2026, 11, 3, 10, 0),
  navigate: vi.fn(),
  // Set to hold the next store write open, so a test can act while the request is pending.
  hold: null as Promise<void> | null,
  lastWrite: null as Promise<boolean> | null,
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
      enabled: true,
      items: useSyncExternalStore(subscribe, () => state.items),
      error: null,
      isPending: false,
    }),
    useOpenItemsClock: () => state.now,
    useOpenItemActions: () => ({
      canWrite: true,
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
}));

import { OpenItemsPage } from "./OpenItemsPage";

describe("OpenItemsPage", () => {
  it("adds an item, marks it done, and reopens it", async () => {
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

  it("adds an item from a thread with its title and link, then clears the thread from the URL", async () => {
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
    state.items = [];
    await using screen = await render(<OpenItemsPage draftThreadId={null} />);
    await userEvent.fill(screen.getByLabelText("New open item"), "Reply to Ana");
    const dueDate = screen.getByLabelText("Due date");
    await userEvent.fill(dueDate, "10000-01-01");

    await expect.element(dueDate).toHaveAttribute("aria-invalid", "true");
    await expect.element(screen.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  });
});
