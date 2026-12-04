import type { EnvironmentId, OpenItem, ServerSettings } from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

export function openItemsEnvironmentIds(
  connectedIds: ReadonlyArray<EnvironmentId>,
  configs: ReadonlyMap<
    EnvironmentId,
    { readonly settings: Pick<ServerSettings, "openItemsEnabled"> }
  >,
) {
  return connectedIds.filter((id) => configs.get(id)?.settings.openItemsEnabled === true);
}

/** Merges each environment's live snapshot into one list that remembers where each item lives. */
export function mergeOpenItemsResults<E>(
  results: ReadonlyArray<
    readonly [
      EnvironmentId,
      AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<OpenItem> } | null, E>,
    ]
  >,
) {
  const items: OpenItem[] = [];
  const environmentIdByItem = new Map<OpenItem, EnvironmentId>();
  let isPending = false;
  let failure: Cause.Cause<E> | null = null;
  let openCount = 0;

  for (const [environmentId, result] of results) {
    if (result._tag === "Failure") failure ??= result.cause;
    if (result._tag === "Initial") isPending = true;
    const snapshot = AsyncResult.getOrElse(result, () => null);
    for (const item of snapshot?.items ?? []) {
      items.push(item);
      environmentIdByItem.set(item, environmentId);
      if (item.status === "open") openCount++;
    }
  }

  return { items, environmentIdByItem, isPending, failure, openCount };
}
