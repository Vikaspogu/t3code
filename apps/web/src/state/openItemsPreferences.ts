import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  OPEN_ITEMS_REVIEW_HISTORY_LIMIT,
  OpenItemSavedView,
  type EnvironmentId,
  type OpenItem,
  type OpenItemsPreferenceChange,
  type OpenItemsPreferences,
} from "@t3tools/contracts";
import { Schema } from "effect";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import {
  OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY,
  OPEN_ITEM_PRIORITY_RULES_KEY,
  OpenItemPriorityOverridesSchema,
  OpenItemPriorityRules,
  openItemSelectionKey,
  setOpenItemPriorityOverride,
  type OpenItemPriority,
  type OpenItemPriorityRule,
  type OpenItemPriorityOverrideEntry,
} from "../components/openItems/openItemsBoard.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { useStableCallback } from "../hooks/useStableCallback";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

const ReviewRevisions = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String));
export const savedViewsKey = (owner: string) => `t3code:open-items:views:v1:${owner}`;
export const SavedViews = Schema.Array(OpenItemSavedView);

function unscoped(rule: OpenItemPriorityRule) {
  const { scope, phrase, priority, enabled } = rule;
  return { scope, phrase, priority, enabled };
}

export function useOpenItemPreferenceState(
  ids: readonly EnvironmentId[],
  items: readonly OpenItem[],
  ownerOf: (item: OpenItem) => EnvironmentId | null,
) {
  const synced = useAtomValue(serverEnvironment.openItemsPreferencesAcross(JSON.stringify(ids)));
  const [localReviews, setLocalReviews] = useLocalStorage(
    "t3code:open-items:reviews:v1",
    {},
    ReviewRevisions,
  );
  const [localPriorities, setLocalPriorities] = useLocalStorage(
    OPEN_ITEM_PRIORITY_OVERRIDES_STORAGE_KEY,
    {},
    OpenItemPriorityOverridesSchema,
  );
  const [localRules, setLocalRules] = useLocalStorage(
    OPEN_ITEM_PRIORITY_RULES_KEY,
    [],
    OpenItemPriorityRules,
  );

  const rules = localRules.filter((rule) => !ids.some((id) => id === rule.environmentId));
  const overrides: Record<string, OpenItemPriorityOverrideEntry> = { ...localPriorities };
  for (const [environmentId, state] of synced) {
    for (const rule of state.data?.rules ?? []) rules.push({ environmentId, ...rule });
    for (const item of items) {
      if (ownerOf(item) !== environmentId) continue;
      const key = openItemSelectionKey(environmentId, item.id);
      const value = state.priorities.get(item.id);
      if (value) overrides[key] = value;
      else delete overrides[key];
    }
  }
  return {
    synced,
    localReviews,
    setLocalReviews,
    localPriorities,
    setLocalPriorities,
    localRules,
    setLocalRules,
    rules,
    overrides,
  };
}

export function useOpenItemPreferences(
  ids: readonly EnvironmentId[],
  items: readonly OpenItem[],
  ownerOf: (item: OpenItem) => EnvironmentId | null,
) {
  const {
    synced,
    localReviews,
    setLocalReviews,
    localPriorities,
    setLocalPriorities,
    localRules,
    setLocalRules,
    rules,
    overrides,
  } = useOpenItemPreferenceState(ids, items, ownerOf);
  const gt = useGT();
  const update = useAtomCommand(serverEnvironment.updateOpenItemsPreferences, {
    reportFailure: false,
  });
  const save = useStableCallback(
    async (environmentId: EnvironmentId, input: OpenItemsPreferenceChange) => {
      if (!synced.get(environmentId)?.writable) return false;
      const result = await update({ environmentId, input });
      if (result._tag === "Success") return true;
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save inbox preferences`,
            description: String(squashAtomCommandFailure(result)),
          }),
        );
      }
      return false;
    },
  );

  const attempted = useRef(new Set<EnvironmentId>());
  const importPreferences = useEffectEvent((id: EnvironmentId) => {
    const key = `t3code:open-items:imported:v1:${id}`;
    if (readLocalStorageValue(key, false, Schema.Boolean)) return;
    const preferences: OpenItemsPreferences = {
      reviewed: Object.entries(localReviews[id] ?? {})
        .slice(-OPEN_ITEMS_REVIEW_HISTORY_LIMIT)
        .map(([id, revision]) => ({ id, revision })),
      priorities: items.flatMap((item) => {
        if (ownerOf(item) !== id) return [];
        const value = localPriorities[openItemSelectionKey(id, item.id)];
        return value ? [{ id: item.id, ...value }] : [];
      }),
      rules: localRules.filter((rule) => rule.environmentId === id).map(unscoped),
      views: readLocalStorageValue(savedViewsKey(id), [], SavedViews),
    };
    if (Object.values(preferences).some((entries) => entries.length)) {
      void save(id, { kind: "import", preferences }).then((ok) => {
        if (ok) writeLocalStorageValue(key, true, false, Schema.Boolean);
        else attempted.current.delete(id);
      });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Import each browser's existing data only after its owning server has granted write access.
  useEffect(() => {
    for (const [id, state] of synced) {
      if (!state.writable || attempted.current.has(id)) continue;
      attempted.current.add(id);
      importPreferences(id);
    }
  }, [synced]);

  const canEdit = (id: EnvironmentId | null) => id !== null && (synced.get(id)?.writable ?? true);
  const setPriority = (item: OpenItem, priority: OpenItemPriority | null, now: number) => {
    const id = ownerOf(item);
    if (!id || !canEdit(id)) return;
    if (synced.has(id)) void save(id, { kind: "priority", id: item.id, priority });
    else
      setLocalPriorities((current) =>
        setOpenItemPriorityOverride(current, openItemSelectionKey(id, item.id), priority, now),
      );
  };
  const saveRules = (id: EnvironmentId, next: readonly OpenItemPriorityRule[]) => {
    const shared = synced.get(id);
    if (shared) {
      if (shared.data)
        void save(id, { kind: "rules", previous: shared.data.rules, rules: next.map(unscoped) });
    } else {
      setLocalRules(next);
    }
  };
  return {
    synced,
    save,
    canEdit,
    setPriority,
    rules,
    editableRules: (id: EnvironmentId) =>
      synced.has(id) ? rules.filter((rule) => rule.environmentId === id) : localRules,
    overrides,
    saveRules,
    localReviews,
    setLocalReviews,
  };
}

export type InboxPreferences = ReturnType<typeof useOpenItemPreferences>;
