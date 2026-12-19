import { ThreadId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { OpenItemsPage } from "../components/openItems/OpenItemsPage";
import type { OpenItemsTab } from "../components/openItems/OpenItemsWorkbench";

const OPEN_ITEMS_TABS: ReadonlySet<string> = new Set<OpenItemsTab>([
  "needs-you",
  "all-open",
  "snoozed",
  "in-progress",
  "waiting",
  "done",
]);

export const Route = createFileRoute("/_chat/open-items")({
  // Drop, never repair, an ID that ThreadId.make would reject or that looks cut short.
  validateSearch: (
    raw: Record<string, unknown>,
  ): {
    readonly threadId?: string;
    readonly focusItem?: string;
    readonly briefing?: string;
    readonly tab?: OpenItemsTab;
  } => {
    const { threadId, focusItem, tab, briefing } = raw;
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
      ...(typeof tab === "string" && OPEN_ITEMS_TABS.has(tab) ? { tab: tab as OpenItemsTab } : {}),
      ...(typeof briefing === "string" &&
      briefing.length > 0 &&
      briefing.length <= 256 &&
      briefing.trim() === briefing
        ? { briefing }
        : {}),
    };
  },
  component: function OpenItemsRoute() {
    const navigate = Route.useNavigate();
    const { threadId, focusItem, tab, briefing } = Route.useSearch();
    const handleClearUrlTab = () => {
      if (tab === undefined) return;
      void navigate({
        search: ({ tab: _prevTab, ...rest }) => rest,
        replace: true,
      });
    };
    return (
      <OpenItemsPage
        key={focusItem ?? "open-items"}
        draftThreadId={threadId ? ThreadId.make(threadId) : null}
        focusItem={focusItem}
        briefing={briefing}
        initialTab={tab}
        onClearUrlTab={handleClearUrlTab}
      />
    );
  },
});
