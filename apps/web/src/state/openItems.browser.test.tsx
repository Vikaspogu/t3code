import { EnvironmentId, type OpenItemListResult } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";

const state = vi.hoisted(() => ({
  result: null as AsyncResult.AsyncResult<OpenItemListResult, unknown> | null,
  connected: true,
}));

vi.mock(import("../hooks/useSettings"), () => ({
  usePrimarySettings: (() => true) as never,
}));

vi.mock(import("./environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => EnvironmentId.make("primary"),
  useEnvironment: () =>
    state.connected
      ? ({ connection: { phase: "connected" }, serverConfig: {} } as never)
      : ({ connection: { phase: "disconnected" }, serverConfig: null } as never),
}));

vi.mock(import("./server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      openItemsLive: () => Atom.make(() => state.result),
    },
  } as never;
});

import { useOpenItems } from "./openItems";

function Probe() {
  const openItems = useOpenItems();
  return (
    <output data-testid="probe">
      {JSON.stringify({
        isPending: openItems.isPending,
        itemCount: openItems.items.length,
        hasError: openItems.error !== null,
      })}
    </output>
  );
}

describe("useOpenItems", () => {
  it("reports isPending false once a live streaming snapshot arrives", async () => {
    state.connected = true;
    state.result = AsyncResult.initial(true);
    {
      await using screen = await render(<Probe />);
      await expect
        .element(screen.getByTestId("probe"))
        .toHaveTextContent('{"isPending":true,"itemCount":0,"hasError":false}');
    }

    state.result = AsyncResult.success(
      { items: [], transitions: [], sourceHealth: [] },
      { waiting: true },
    );
    {
      await using screen = await render(<Probe />);
      await expect
        .element(screen.getByTestId("probe"))
        .toHaveTextContent('{"isPending":false,"itemCount":0,"hasError":false}');
    }
  });

  it("stays pending while disconnected before any snapshot arrives", async () => {
    state.connected = false;
    state.result = AsyncResult.initial(true);
    await using screen = await render(<Probe />);
    await expect
      .element(screen.getByTestId("probe"))
      .toHaveTextContent('{"isPending":true,"itemCount":0,"hasError":false}');
  });
});
