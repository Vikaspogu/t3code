import { openItemsEnvironmentIds } from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import {
  openItemsPreferenceAtom,
  saveMobilePreferences,
  storedMobilePreferencesAtom,
} from "../../state/preferences";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { mergeOpenItemsResults, openItemsSourceTasks } from "./open-items-environments";

const initialPinAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    saveMobilePreferences.run(get.registry, {
      transform: (current) =>
        current.openItemsEnvironmentId === null && !current.openItemsPreferenceUnavailable
          ? { openItemsEnvironmentId: environmentId }
          : {},
    }),
  ),
);

export const openItemsScopeAtom = Atom.make((get) => {
  const preference = get(openItemsPreferenceAtom);
  if (preference === "unavailable") {
    return { status: "unavailable", retry: storedMobilePreferencesAtom } as const;
  }
  if (preference === "loading") return { status: "loading" } as const;
  if (preference === "setup") {
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return { status: "loading" } as const;
    const [only] = catalog.entries.keys();
    if (
      catalog.entries.size === 1 &&
      only !== undefined &&
      openItemsEnvironmentIds(
        get(connectedEnvironmentIdsAtom),
        get(environmentServerConfigsAtom),
        only,
      ).length > 0
    ) {
      const pin = initialPinAtom(only);
      const result = get(pin);
      if (
        result._tag === "Failure" ||
        (result._tag === "Success" && result.value.openItemsEnvironmentId == null)
      ) {
        return { status: "unavailable", retry: pin } as const;
      }
      return { status: "loading" } as const;
    }
    return { status: "setup" } as const;
  }
  return { status: "ready", selection: preference.selection } as const;
});

export const openItemsEnvironmentIdsAtom = Atom.make((get) => {
  const scope = get(openItemsScopeAtom);
  return openItemsEnvironmentIds(
    get(connectedEnvironmentIdsAtom),
    get(environmentServerConfigsAtom),
    scope.status === "ready" ? scope.selection : undefined,
  );
}).pipe(
  // Action handlers compare this array by identity, including across disconnect/reconnect.
  Atom.withEquality<readonly EnvironmentId[]>(
    (a, b) => a.length === b.length && a.every((id, i) => id === b[i]),
  ),
  Atom.withLabel("mobile:open-items:environments"),
);

// Keep the entry point reachable when the saved environment goes away.
export const openItemsEnabledAtom = Atom.make((get) => {
  const scope = get(openItemsScopeAtom);
  if (scope.status === "unavailable") return true;
  if (scope.status === "setup") {
    return (
      openItemsEnvironmentIds(
        get(connectedEnvironmentIdsAtom),
        get(environmentServerConfigsAtom),
        null,
      ).length > 0
    );
  }
  if (scope.status !== "ready") return false;
  if (scope.selection === null) return get(openItemsEnvironmentIdsAtom).length > 0;
  const config = get(environmentServerConfigsAtom).get(scope.selection);
  return (
    config?.settings.openItemsEnabled ?? !get(connectedEnvironmentIdsAtom).includes(scope.selection)
  );
}).pipe(Atom.withLabel("mobile:open-items:enabled"));

export const openItemsAtom = Atom.make((get) =>
  mergeOpenItemsResults(
    get(openItemsEnvironmentIdsAtom).map(
      (environmentId) =>
        [
          environmentId,
          get(serverEnvironment.openItemsLive({ environmentId, input: {} })),
        ] as const,
    ),
  ),
).pipe(Atom.withLabel("mobile:open-items"));

export const openItemsSourceTasksAtom = Atom.make((get) =>
  openItemsSourceTasks(
    get(openItemsEnvironmentIdsAtom).map(
      (environmentId) =>
        [
          environmentId,
          get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} })),
        ] as const,
    ),
  ),
).pipe(Atom.withLabel("mobile:open-items:source-tasks"));
