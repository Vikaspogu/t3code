import { ThreadId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { OpenItemsPage } from "../components/openItems/OpenItemsPage";

export const Route = createFileRoute("/_chat/open-items")({
  // Drop, never repair, an ID that ThreadId.make would reject or that looks cut short.
  validateSearch: (raw: Record<string, unknown>): { readonly threadId?: string } =>
    typeof raw.threadId === "string" &&
    raw.threadId.length > 0 &&
    raw.threadId.length <= 256 &&
    raw.threadId.trim() === raw.threadId
      ? { threadId: raw.threadId }
      : {},
  component: function OpenItemsRoute() {
    const { threadId } = Route.useSearch();
    return <OpenItemsPage draftThreadId={threadId ? ThreadId.make(threadId) : null} />;
  },
});
