import { ThreadId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { OpenItemsPage } from "../components/openItems/OpenItemsPage";

export const Route = createFileRoute("/_chat/open-items")({
  // Drop, never repair, an ID that ThreadId.make would reject or that looks cut short.
  validateSearch: (
    raw: Record<string, unknown>,
  ): { readonly threadId?: string; readonly focusItem?: string } => {
    const { threadId, focusItem } = raw;
    return {
      ...(typeof threadId === "string" &&
      threadId.length > 0 &&
      threadId.length <= 256 &&
      threadId.trim() === threadId
        ? { threadId }
        : {}),
      ...(typeof focusItem === "string" &&
      focusItem.length > 0 &&
      focusItem.length <= 512 &&
      focusItem.trim() === focusItem
        ? { focusItem }
        : {}),
    };
  },
  component: function OpenItemsRoute() {
    const { threadId, focusItem } = Route.useSearch();
    return (
      <OpenItemsPage
        key={focusItem ?? "open-items"}
        draftThreadId={threadId ? ThreadId.make(threadId) : null}
        focusItem={focusItem}
      />
    );
  },
});
