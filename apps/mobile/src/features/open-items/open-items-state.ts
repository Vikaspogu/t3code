import { Atom } from "effect/reactivity";

import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import {
  mergeOpenItemsResults,
  openItemsEnvironmentIds,
  openItemsSourceTasks,
} from "./open-items-environments";

export const openItemsEnvironmentIdsAtom = Atom.make((get) =>
  openItemsEnvironmentIds(get(connectedEnvironmentIdsAtom), get(environmentServerConfigsAtom)),
).pipe(Atom.withLabel("mobile:open-items:environments"));

export const openItemsEnabledAtom = Atom.make(
  (get) => get(openItemsEnvironmentIdsAtom).length > 0,
).pipe(Atom.withLabel("mobile:open-items:enabled"));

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
