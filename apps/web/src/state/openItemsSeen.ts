import {
  openItemReviewState,
  openItemReviewRevision,
} from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItem } from "@t3tools/contracts";
import type { InboxPreferences } from "./openItemsPreferences";
import { useEffect, useState, useSyncExternalStore } from "react";

import {
  isOpenItemUnseen,
  openItemArrivalMs,
  OPEN_ITEMS_LAST_SEEN_STORAGE_KEY,
} from "../components/openItems/openItemsBoard.logic";

import { useStableCallback } from "../hooks/useStableCallback";

export type OpenItemsLastSeenMap = Readonly<Record<string, number>>;

type Listener = () => void;

const DEFAULT_ENVIRONMENT_KEY = "__default__";
const EMPTY_MAP: OpenItemsLastSeenMap = Object.freeze({});

const listeners = new Set<Listener>();
let storageListenerInstalled = false;
let storageBlocked = false;
let memoryWatermarks: OpenItemsLastSeenMap = EMPTY_MAP;
let cachedRaw: string | null | undefined;
let cachedSnapshot: OpenItemsLastSeenMap = EMPTY_MAP;

function environmentStorageKey(environmentId: EnvironmentId | null): string {
  return environmentId ?? DEFAULT_ENVIRONMENT_KEY;
}

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function ensureStorageListener() {
  if (storageListenerInstalled || typeof window === "undefined") return;
  storageListenerInstalled = true;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === OPEN_ITEMS_LAST_SEEN_STORAGE_KEY) {
      cachedRaw = undefined;
      emitChange();
    }
  });
}

function parseWatermarkMap(raw: string | null): OpenItemsLastSeenMap | null {
  if (raw === null) return EMPTY_MAP;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const entries: Record<string, number> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        entries[key] = Math.floor(value);
        count += 1;
      }
    }
    return count > 0 ? Object.freeze(entries) : EMPTY_MAP;
  } catch {
    return null;
  }
}

// A cached or empty fallback is fine for a badge, but cannot identify a new device.
export function readInitialOpenItemsSetup() {
  if (typeof window === "undefined") return "pending";
  try {
    const raw = window.localStorage.getItem(OPEN_ITEMS_LAST_SEEN_STORAGE_KEY);
    if (raw === null) return "pending";
    const history = parseWatermarkMap(raw);
    return history && Object.keys(history).length > 0 ? "ready" : "unavailable";
  } catch {
    return "unavailable";
  }
}

function readOpenItemsLastSeenMap(): OpenItemsLastSeenMap {
  if (typeof window === "undefined") return memoryWatermarks;
  try {
    const raw = window.localStorage.getItem(OPEN_ITEMS_LAST_SEEN_STORAGE_KEY);
    if (storageBlocked) {
      return memoryWatermarks;
    }
    if (raw === cachedRaw) {
      return cachedSnapshot;
    }
    cachedRaw = raw;
    cachedSnapshot = parseWatermarkMap(raw) ?? EMPTY_MAP;
    memoryWatermarks = cachedSnapshot;
    return cachedSnapshot;
  } catch {
    storageBlocked = true;
    return memoryWatermarks;
  }
}

export function readOpenItemsLastSeenAt(environmentId: EnvironmentId | null): number | null {
  const map = readOpenItemsLastSeenMap();
  const value = map[environmentStorageKey(environmentId)];
  return value !== undefined ? value : null;
}

export function lookupOpenItemsLastSeenAt(
  map: OpenItemsLastSeenMap,
  environmentId: EnvironmentId | null,
): number | null {
  const value = map[environmentStorageKey(environmentId)];
  return value !== undefined ? value : null;
}

export function buildOpenItemsWatermarks<
  T extends { readonly id: string; readonly createdAt: string },
>(
  items: ReadonlyArray<T>,
  environmentIds: ReadonlyArray<EnvironmentId>,
  resolveEnvironmentId: (item: T) => EnvironmentId | null,
): Map<EnvironmentId | null, number> {
  const watermarks = new Map<EnvironmentId | null, number>();
  for (const envId of environmentIds) {
    watermarks.set(envId, 0);
  }
  for (const item of items) {
    const envId = resolveEnvironmentId(item);
    const arrivalMs = openItemArrivalMs(item);
    if (!Number.isFinite(arrivalMs) || arrivalMs < 0) continue;
    const prev = watermarks.get(envId) ?? 0;
    if (arrivalMs > prev) {
      watermarks.set(envId, arrivalMs);
    }
  }
  return watermarks;
}

function writeOpenItemsLastSeenMap(nextMap: OpenItemsLastSeenMap): OpenItemsLastSeenMap {
  const frozen = Object.freeze({ ...nextMap });
  memoryWatermarks = frozen;
  cachedSnapshot = frozen;
  const serialized = JSON.stringify(frozen);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(OPEN_ITEMS_LAST_SEEN_STORAGE_KEY, serialized);
      storageBlocked = false;
      cachedRaw = serialized;
    } catch {
      storageBlocked = true;
      cachedRaw = undefined;
    }
  }
  emitChange();
  return frozen;
}

/** Advances an environment's seen watermark monotonically and notifies listeners. */
export function markOpenItemsSeen(environmentId: EnvironmentId | null, atMs: number): number {
  const safeMs = Number.isFinite(atMs) && atMs >= 0 ? Math.floor(atMs) : 0;
  const key = environmentStorageKey(environmentId);
  const currentMap = readOpenItemsLastSeenMap();
  const current = currentMap[key];
  const next = current !== undefined ? Math.max(current, safeMs) : safeMs;
  if (current === next) return next;
  writeOpenItemsLastSeenMap({ ...currentMap, [key]: next });
  return next;
}

/** Advances seen watermarks for multiple environments in a single storage write. */
function markOpenItemsSeenBatch(watermarks: ReadonlyMap<EnvironmentId | null, number>): void {
  if (watermarks.size === 0) return;
  const currentMap = readOpenItemsLastSeenMap();
  let changed = false;
  const nextMap: Record<string, number> = { ...currentMap };
  for (const [envId, atMs] of watermarks) {
    const safeMs = Number.isFinite(atMs) && atMs >= 0 ? Math.floor(atMs) : 0;
    const key = environmentStorageKey(envId);
    const current = nextMap[key];
    const next = current !== undefined ? Math.max(current, safeMs) : safeMs;
    if (current !== next) {
      nextMap[key] = next;
      changed = true;
    }
  }
  if (changed) {
    writeOpenItemsLastSeenMap(nextMap);
  }
}

/** Seeds an environment's seen watermark once on first load so pre-existing items are not flagged as new. */
export function seedOpenItemsLastSeenIfUnset(
  environmentId: EnvironmentId | null,
  atMs: number,
): number {
  const key = environmentStorageKey(environmentId);
  const currentMap = readOpenItemsLastSeenMap();
  const existing = currentMap[key];
  if (existing !== undefined) return existing;
  const safeMs = Number.isFinite(atMs) && atMs >= 0 ? Math.floor(atMs) : 0;
  writeOpenItemsLastSeenMap({ ...currentMap, [key]: safeMs });
  return safeMs;
}

/** Seeds unset environment watermarks in a single storage write. */
export function seedOpenItemsLastSeenBatchIfUnset(
  watermarks: ReadonlyMap<EnvironmentId | null, number>,
): void {
  if (watermarks.size === 0) return;
  const currentMap = readOpenItemsLastSeenMap();
  let changed = false;
  const nextMap: Record<string, number> = { ...currentMap };
  for (const [envId, atMs] of watermarks) {
    const key = environmentStorageKey(envId);
    if (nextMap[key] !== undefined) continue;
    nextMap[key] = Number.isFinite(atMs) && atMs >= 0 ? Math.floor(atMs) : 0;
    changed = true;
  }
  if (changed) {
    writeOpenItemsLastSeenMap(nextMap);
  }
}

export function subscribeOpenItemsLastSeen(listener: Listener): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useOpenItemsLastSeenMap(): OpenItemsLastSeenMap {
  return useSyncExternalStore(
    subscribeOpenItemsLastSeen,
    readOpenItemsLastSeenMap,
    () => EMPTY_MAP,
  );
}

/** Test-only helper to reset module-level memory fallback between isolated browser tests. */
export function resetOpenItemsLastSeenForTest(): void {
  storageBlocked = false;
  memoryWatermarks = EMPTY_MAP;
  cachedRaw = undefined;
  cachedSnapshot = EMPTY_MAP;
}

export function openItemChangeLookup(
  { synced, localReviews: reviews }: Pick<InboxPreferences, "synced" | "localReviews">,
  baseline: OpenItemsLastSeenMap,
  resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null,
  now: Date,
) {
  return (item: OpenItem): "new" | "changed" | null => {
    const id = resolveEnvironmentId(item);
    if (id === null) return null;
    const shared = synced.get(id);
    if (shared)
      return shared.data ? openItemReviewState(item, now, shared.reviewed.get(item.id)) : null;
    const previous = reviews[id];
    if (!previous) return isOpenItemUnseen(item, baseline[id] ?? null, now) ? "new" : null;
    return openItemReviewState(item, now, previous[item.id]);
  };
}

export function openItemLastSeenLookup(
  { synced }: Pick<InboxPreferences, "synced">,
  watermarks: OpenItemsLastSeenMap,
  resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null,
) {
  return (item: OpenItem): number | null => {
    const id = resolveEnvironmentId(item);
    const shared = id === null ? undefined : synced.get(id);
    if (shared?.data && shared.reviewed.get(item.id) === openItemReviewRevision(item)) return null;
    return lookupOpenItemsLastSeenAt(watermarks, id);
  };
}

export function useOpenItemReviews(
  items: readonly OpenItem[],
  loadedEnvironmentIds: readonly EnvironmentId[],
  resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null,
  now: Date,
  preferences: InboxPreferences,
) {
  const [baseline] = useState(readOpenItemsLastSeenMap);
  const { synced, localReviews: reviews, setLocalReviews: setReviews } = preferences;
  const ownerOnFocus = useStableCallback(resolveEnvironmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize local review history and badge watermarks only while this window is visible
  useEffect(() => {
    if (loadedEnvironmentIds.length === 0) return;
    const markIfVisible = () => {
      if (document.visibilityState === "hidden" || !document.hasFocus()) return;
      const unseeded = loadedEnvironmentIds.filter(
        (id) => !synced.has(id) && reviews[id] === undefined,
      );
      if (unseeded.length) {
        setReviews((current) => {
          const next = { ...current };
          for (const id of unseeded) {
            if (current[id] !== undefined) continue;
            const initial: Record<string, string> = {};
            for (const item of items) {
              if (ownerOnFocus(item) === id && !isOpenItemUnseen(item, baseline[id] ?? null, now)) {
                initial[item.id] = openItemReviewRevision(item);
              }
            }
            next[id] = initial;
          }
          return next;
        });
      }
      markOpenItemsSeenBatch(buildOpenItemsWatermarks(items, loadedEnvironmentIds, ownerOnFocus));
    };
    markIfVisible();
    window.addEventListener("focus", markIfVisible);
    document.addEventListener("visibilitychange", markIfVisible);
    return () => {
      window.removeEventListener("focus", markIfVisible);
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [items, loadedEnvironmentIds, ownerOnFocus, baseline, now, reviews, setReviews, synced]);

  const changeOf = openItemChangeLookup(preferences, baseline, resolveEnvironmentId, now);
  const lastSeen = openItemLastSeenLookup(preferences, baseline, resolveEnvironmentId);
  const markReviewed = (entries: readonly OpenItem[]) => {
    for (const [id, state] of synced) {
      if (!state.writable) continue;
      const reviewed = entries
        .filter((item) => resolveEnvironmentId(item) === id)
        .map((item) => ({ id: item.id, revision: openItemReviewRevision(item) }));
      if (reviewed.length) void preferences.save(id, { kind: "review", reviewed });
    }
    if (
      entries.every((item) => {
        const id = resolveEnvironmentId(item);
        return id === null || synced.has(id);
      })
    )
      return;
    setReviews((current) => {
      const next = { ...current };
      const updated = new Map<EnvironmentId, Record<string, string>>();
      for (const item of entries) {
        const id = resolveEnvironmentId(item);
        if (id === null || synced.has(id)) continue;
        let digest = updated.get(id);
        if (!digest) {
          digest = {};
          for (const row of items) {
            const revision = current[id]?.[row.id];
            if (revision !== undefined && resolveEnvironmentId(row) === id)
              digest[row.id] = revision;
          }
          updated.set(id, digest);
          next[id] = digest;
        }
        digest[item.id] = openItemReviewRevision(item);
      }
      return next;
    });
  };
  return { baseline, lastSeen, changeOf, markReviewed };
}
