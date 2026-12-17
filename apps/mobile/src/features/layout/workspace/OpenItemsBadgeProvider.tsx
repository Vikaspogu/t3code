import { useAtomValue } from "@effect/atom-react";
import {
  agentsWaiting,
  nextThreadWake,
  openItemsBadge,
} from "@t3tools/client-runtime/state/open-items";
import { Atom } from "effect/reactivity";
import { createContext, type ReactNode } from "react";

import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { environmentThreadShells } from "../../../state/threads";
import { openItemsAtom, openItemsEnvironmentIdsAtom } from "../../open-items/open-items-state";
import { useOpenItemsClock } from "../../open-items/useOpenItemsClock";

export const OpenItemsBadgeContext = createContext<string | undefined>(undefined);

const badgeThreadsAtom = Atom.make((get) => {
  const ids = get(openItemsEnvironmentIdsAtom);
  if (ids.length === 0) return [];
  return get(environmentThreadShells.visibleThreadShellsAtom).filter((thread) =>
    ids.includes(thread.environmentId),
  );
});

// Thread updates only need to redraw the tab bars when the count changes.
export function OpenItemsBadgeProvider({ children }: { readonly children: ReactNode }) {
  const locale = useFormattingLocale();
  const { items } = useAtomValue(openItemsAtom);
  const threads = useAtomValue(badgeThreadsAtom);
  const now = useOpenItemsClock(items, (clock) => nextThreadWake(threads, clock));
  const count = openItemsBadge(items, now).count + agentsWaiting(threads, now).length;
  const badge = count === 0 ? undefined : count > 99 ? "99+" : count.toLocaleString(locale);
  return <OpenItemsBadgeContext value={badge}>{children}</OpenItemsBadgeContext>;
}
