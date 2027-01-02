import { useAtomValue } from "@effect/atom-react";
import {
  agentsWaiting,
  groupOpenItemsBoard,
  inboxAttention,
  nextThreadWake,
  openItemWorkStatusLookup,
} from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItem } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { createContext, type ReactNode } from "react";
import { Platform } from "react-native";

import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { serverEnvironment } from "../../../state/server";
import { environmentThreadShells } from "../../../state/threads";
import {
  buildMobileInboxInputs,
  nextOpenItemsPriorityWake,
} from "../../open-items/open-items-environments";
import { openItemsAtom, openItemsEnvironmentIdsAtom } from "../../open-items/open-items-state";
import { useOpenItemsClock } from "../../open-items/useOpenItemsClock";

export const OpenItemsBadgeContext = createContext<string | undefined>(undefined);

const EMPTY_OPEN_ITEMS = {
  items: [] as ReadonlyArray<OpenItem>,
  environmentIdByItem: new Map<OpenItem, EnvironmentId>(),
  preferenceEnvironments: [] as ReadonlyArray<EnvironmentId>,
};

const badgeHiddenAtom = Atom.make((get) => {
  if (Platform.OS !== "android") return false;
  const preferences = get(mobilePreferencesAtom);
  return (
    AsyncResult.isSuccess(preferences) &&
    preferences.value.hiddenNavigationTabs?.includes("openItems")
  );
});

const badgeOpenItemsAtom = Atom.make((get) =>
  get(badgeHiddenAtom) ? EMPTY_OPEN_ITEMS : get(openItemsAtom),
);

const badgeLocalInboxAtom = Atom.make((get) => {
  if (get(badgeHiddenAtom)) return undefined;
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? preferences.value.openItemsInbox : undefined;
});

const badgeThreadsAtom = Atom.make((get) => {
  if (get(badgeHiddenAtom)) return [];
  const ids = get(openItemsEnvironmentIdsAtom);
  if (ids.length === 0) return [];
  return get(environmentThreadShells.visibleThreadShellsAtom).filter((thread) =>
    ids.includes(thread.environmentId),
  );
});

const badgeLinkedThreadsAtom = Atom.make((get) => {
  const { items, environmentIdByItem } = get(badgeOpenItemsAtom);
  const wanted = new Set<string>();
  for (const item of items) {
    if (item.status !== "open" || !item.inProgressAt || !item.workThreadId) continue;
    const environmentId = environmentIdByItem.get(item);
    if (environmentId) wanted.add(`${environmentId}:${item.workThreadId}`);
  }
  if (wanted.size === 0) return [];
  return get(environmentThreadShells.threadShellsAtom).filter((thread) =>
    wanted.has(`${thread.environmentId}:${thread.id}`),
  );
});

// Thread updates only need to redraw the tab bars when the count changes.
export function OpenItemsBadgeProvider({ children }: { readonly children: ReactNode }) {
  const locale = useFormattingLocale();
  const { items, environmentIdByItem, preferenceEnvironments } = useAtomValue(badgeOpenItemsAtom);
  const preferences = useAtomValue(
    serverEnvironment.openItemsPreferencesAcross(JSON.stringify(preferenceEnvironments)),
  );
  const localInbox = useAtomValue(badgeLocalInboxAtom);
  const threads = useAtomValue(badgeThreadsAtom);
  const linkedThreads = useAtomValue(badgeLinkedThreadsAtom);
  const now = useOpenItemsClock(items, (clock) =>
    Math.min(nextThreadWake(threads, clock), nextOpenItemsPriorityWake(preferences, clock)),
  );
  const resolveEnvironmentId = (item: OpenItem) => environmentIdByItem.get(item) ?? null;
  const workStatusOf = openItemWorkStatusLookup(linkedThreads, resolveEnvironmentId);
  const { overrides, rules, changeOf } = buildMobileInboxInputs(
    preferences,
    localInbox,
    resolveEnvironmentId,
    now,
  );
  const { count } = inboxAttention(groupOpenItemsBoard(items, now, { workStatusOf }), now, {
    overrides,
    rules,
    resolveEnvironmentId,
    workStatusOf,
    waiting: agentsWaiting(threads, now),
    lastSeen: () => null,
    changeOf,
  });
  const badge = count === 0 ? undefined : count > 99 ? "99+" : count.toLocaleString(locale);
  return <OpenItemsBadgeContext value={badge}>{children}</OpenItemsBadgeContext>;
}
