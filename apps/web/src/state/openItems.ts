import { useAtomValue } from "@effect/atom-react";
import { nextOpenItemsBoundary, nextThreadWake } from "@t3tools/client-runtime/state/open-items";
import type { ThreadSnoozeShell } from "@t3tools/client-runtime/state/thread-settled";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OpenItemAddInput,
  OpenItemId,
  OpenItemUpdateInput,
  OpenItem,
  OpenItemSourceHealth,
  OpenItemTransition,
  OpenItemsSlackSocketStatus,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import {
  nextPriorityOverrideExpiryMs,
  nextSourceHealthWake,
  type OpenItemPriorityOverrides,
} from "../components/openItems/openItemsBoard.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { usePrimarySettings } from "../hooks/useSettings";
import { useServerConfigs } from "./entities";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "./environments";
import { formatEnvironmentQueryError } from "./query";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

const NO_OPEN_ITEMS: ReadonlyArray<OpenItem> = [];
const NO_OPEN_ITEM_TRANSITIONS: ReadonlyArray<OpenItemTransition> = [];
const NO_OPEN_ITEM_SOURCE_HEALTH: ReadonlyArray<OpenItemSourceHealth> = [];
const EMPTY_ITEM_ENVIRONMENTS: ReadonlyMap<OpenItemId, EnvironmentId> = new Map();
const EMPTY_SOURCE_HEALTH_BY_ENVIRONMENT: ReadonlyMap<
  EnvironmentId,
  ReadonlyArray<OpenItemSourceHealth>
> = new Map();
const EMPTY_SLACK_SOCKET_BY_ENVIRONMENT: ReadonlyMap<EnvironmentId, OpenItemsSlackSocketStatus> =
  new Map();

const openItemsLiveListAtom = environmentAtomList("web-open-items-live", (environmentId) =>
  serverEnvironment.openItemsLive({ environmentId, input: {} }),
);
const openItemWritePermissionsAtom = environmentAtomList(
  "web-open-item-write-permissions",
  serverEnvironment.updateOpenItem.permissionAtom,
);

const openItemFailureMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function useOpenItemsEnvironmentScope() {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnabled = usePrimarySettings((settings) => settings.openItemsEnabled);
  const connectedIds = useConnectedEnvironmentIds();
  const configs = useServerConfigs();
  const environmentIds: ReadonlyArray<EnvironmentId> = connectedIds.filter(
    (id) => configs.get(id)?.settings.openItemsEnabled === true,
  );
  const environmentId =
    primaryEnvironmentId !== null && environmentIds.includes(primaryEnvironmentId)
      ? primaryEnvironmentId
      : (environmentIds[0] ?? primaryEnvironmentId);
  const enabled = primaryEnabled || environmentIds.length > 0;
  return { environmentId, environmentIds, enabled };
}

/** Open items merged across connected servers with Open items enabled; each stream sends full snapshots. */
export function useOpenItems() {
  const messages = useMessages();
  const { environmentId, environmentIds, enabled } = useOpenItemsEnvironmentScope();
  const results = useAtomValue(openItemsLiveListAtom(environmentIdsKey(environmentIds)));

  if (environmentIds.length === 0) {
    return {
      environmentId,
      environmentIds,
      loadedEnvironmentIds: [] as ReadonlyArray<EnvironmentId>,
      enabled,
      items: NO_OPEN_ITEMS,
      itemEnvironmentById: EMPTY_ITEM_ENVIRONMENTS,
      transitions: NO_OPEN_ITEM_TRANSITIONS,
      sourceHealth: NO_OPEN_ITEM_SOURCE_HEALTH,
      sourceHealthByEnvironment: EMPTY_SOURCE_HEALTH_BY_ENVIRONMENT,
      slackSocket: undefined as OpenItemsSlackSocketStatus | undefined,
      slackSocketByEnvironment: EMPTY_SLACK_SOCKET_BY_ENVIRONMENT,
      error: null as string | null,
      isPending: true,
    };
  }

  const items: OpenItem[] = [];
  const loadedEnvironmentIds: EnvironmentId[] = [];
  const itemEnvironmentById = new Map<OpenItemId, EnvironmentId>();
  const transitions: OpenItemTransition[] = [];
  const sourceHealth: OpenItemSourceHealth[] = [];
  const sourceHealthByEnvironment = new Map<EnvironmentId, ReadonlyArray<OpenItemSourceHealth>>();
  const slackSocketByEnvironment = new Map<EnvironmentId, OpenItemsSlackSocketStatus>();
  let error: string | null = null;
  let hasSettled = false;

  for (let index = 0; index < environmentIds.length; index += 1) {
    const envId = environmentIds[index]!;
    const result = results[index];
    if (result === undefined) continue;
    if (AsyncResult.isFailure(result)) {
      if (error === null) error = formatEnvironmentQueryError(result.cause, messages);
      hasSettled = true;
      continue;
    }
    if (!AsyncResult.isSuccess(result)) continue;
    loadedEnvironmentIds.push(envId);
    hasSettled = true;
    for (const item of result.value.items) {
      items.push(item);
      itemEnvironmentById.set(item.id, envId);
    }
    if (result.value.transitions !== undefined) transitions.push(...result.value.transitions);
    const envHealth = result.value.sourceHealth ?? NO_OPEN_ITEM_SOURCE_HEALTH;
    sourceHealth.push(...envHealth);
    sourceHealthByEnvironment.set(envId, envHealth);
    if (result.value.slackSocket !== undefined) {
      slackSocketByEnvironment.set(envId, result.value.slackSocket);
    }
  }

  return {
    environmentId,
    environmentIds,
    loadedEnvironmentIds,
    enabled,
    items: items.length > 0 ? items : NO_OPEN_ITEMS,
    itemEnvironmentById:
      itemEnvironmentById.size > 0 ? itemEnvironmentById : EMPTY_ITEM_ENVIRONMENTS,
    transitions: transitions.length > 0 ? transitions : NO_OPEN_ITEM_TRANSITIONS,
    sourceHealth: sourceHealth.length > 0 ? sourceHealth : NO_OPEN_ITEM_SOURCE_HEALTH,
    sourceHealthByEnvironment:
      sourceHealthByEnvironment.size > 0
        ? sourceHealthByEnvironment
        : EMPTY_SOURCE_HEALTH_BY_ENVIRONMENT,
    slackSocket: environmentId !== null ? slackSocketByEnvironment.get(environmentId) : undefined,
    slackSocketByEnvironment:
      slackSocketByEnvironment.size > 0
        ? slackSocketByEnvironment
        : EMPTY_SLACK_SOCKET_BY_ENVIRONMENT,
    error,
    // The live subscription keeps waiting for updates after its first snapshot; disconnected stays pending.
    isPending: !hasSettled,
  };
}

/** Open items is on and this client may add items on its default Open items server. */
export function useCanAddOpenItem(): boolean {
  const { environmentId, enabled } = useOpenItemsEnvironmentScope();
  const canWrite = useAtomValue(serverEnvironment.addOpenItem.permissionAtom(environmentId));
  return enabled && canWrite && environmentId !== null;
}
const sourceHealthKey = (
  sourceHealth: ReadonlyArray<
    Pick<
      OpenItemSourceHealth,
      | "scheduledTaskId"
      | "source"
      | "lastSuccessAt"
      | "consecutiveFailures"
      | "nextAllowedAt"
      | "lastError"
    >
  >,
) =>
  sourceHealth
    .map(
      (entry) =>
        `${entry.scheduledTaskId}:${entry.source}:${entry.lastSuccessAt ?? ""}:${entry.consecutiveFailures}:${entry.nextAllowedAt ?? ""}:${entry.lastError ?? ""}`,
    )
    .join("|");

/** A clock that advances only when a group, badge, or due state can change, or on focus. */
export function useOpenItemsClock(
  items: ReadonlyArray<OpenItem>,
  threads: ReadonlyArray<Pick<ThreadSnoozeShell, "snoozedUntil">> = [],
  priorityOverrides?: OpenItemPriorityOverrides,
): Date {
  const [clockMs, setClockMs] = useState(() => Date.now());
  const now = new Date(clockMs);
  const boundaryMs = nextOpenItemsBoundary(items, now).getTime();
  const wakeMs = nextThreadWake(threads, now);
  const overrideExpiryMs = priorityOverrides
    ? nextPriorityOverrideExpiryMs(priorityOverrides, clockMs)
    : Number.POSITIVE_INFINITY;
  const boundaryPassed = useDeadlinePassed(Math.min(boundaryMs, wakeMs, overrideExpiryMs));
  if (boundaryPassed) setClockMs(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a sleeping laptop delays timers; focus re-reads the wall clock
  useEffect(() => {
    const onFocus = () => setClockMs(Date.now());
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  return new Date(clockMs);
}

/** Wall-clock reader for the open popover's source-health relative ages and retry countdowns. */
export function useOpenItemsSourceHealthClock(
  sourceHealth: ReadonlyArray<
    Pick<
      OpenItemSourceHealth,
      | "scheduledTaskId"
      | "source"
      | "lastSuccessAt"
      | "consecutiveFailures"
      | "nextAllowedAt"
      | "lastError"
    >
  >,
): Date {
  const healthKey = sourceHealthKey(sourceHealth);
  const [clockMs, setClockMs] = useState(() => Date.now());
  const [lastKey, setLastKey] = useState(healthKey);
  if (lastKey !== healthKey) {
    setLastKey(healthKey);
    setClockMs(() => Date.now());
  }
  const minuteMs = clockMs + 60_000;
  const sourceWakeMs = nextSourceHealthWake(sourceHealth, clockMs);
  const boundaryPassed = useDeadlinePassed(minuteMs < sourceWakeMs ? minuteMs : sourceWakeMs);
  if (boundaryPassed) setClockMs(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a sleeping laptop delays timers; focus re-reads the wall clock
  useEffect(() => {
    const onFocus = () => setClockMs(Date.now());
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  return new Date(clockMs);
}

export function useOpenItemActions(
  environmentId: EnvironmentId | null,
  itemEnvironmentById?: ReadonlyMap<OpenItemId, EnvironmentId>,
  environmentIds?: ReadonlyArray<EnvironmentId>,
) {
  const gt = useGT();
  const targetEnvironmentIds = environmentIds ?? (environmentId === null ? [] : [environmentId]);
  const canAdd = useAtomValue(serverEnvironment.addOpenItem.permissionAtom(environmentId));
  const writePermissions = useAtomValue(
    openItemWritePermissionsAtom(environmentIdsKey(targetEnvironmentIds)),
  );
  const canWriteByEnvironment = new Map(
    targetEnvironmentIds.map((id, index) => [id, writePermissions[index] === true]),
  );
  const addCommand = useAtomCommand(serverEnvironment.addOpenItem, { reportFailure: false });
  const updateCommand = useAtomCommand(serverEnvironment.updateOpenItem, {
    reportFailure: false,
  });
  const deleteCommand = useAtomCommand(serverEnvironment.deleteOpenItem, {
    reportFailure: false,
  });
  const resolveItemEnvironmentId = (id: OpenItemId) =>
    itemEnvironmentById?.get(id) ?? environmentId;
  const settle = async <A, E>(pending: Promise<AtomCommandResult<A, E>>, title: string) => {
    const result = await pending;
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description: openItemFailureMessage(squashAtomCommandFailure(result)),
        }),
      );
    }
    return false;
  };
  return {
    canWrite: canAdd && environmentId !== null,
    canWriteItem: (id: OpenItemId) => {
      const target = resolveItemEnvironmentId(id);
      if (target === null) return false;
      return canWriteByEnvironment.get(target) ?? canAdd;
    },
    add: (input: OpenItemAddInput) =>
      environmentId === null
        ? Promise.resolve(false)
        : settle(addCommand({ environmentId, input }), gt`Could not add open item`),
    update: async (input: OpenItemUpdateInput) => {
      const target = resolveItemEnvironmentId(input.id);
      if (target === null) return false;
      const result = await updateCommand({ environmentId: target, input });
      if (result._tag === "Success") {
        const expectsInProgress =
          input.inProgress === true &&
          input.status !== "done" &&
          (input.snoozedUntil === undefined || input.snoozedUntil === null);
        if (expectsInProgress && result.value.item.inProgressAt == null) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not move to In progress`,
              description: gt`Update this server to use In progress.`,
            }),
          );
          return false;
        }
        return true;
      }
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not update open item`,
            description: openItemFailureMessage(squashAtomCommandFailure(result)),
          }),
        );
      }
      return false;
    },
    remove: (id: OpenItemId) => {
      const target = resolveItemEnvironmentId(id);
      return target === null
        ? Promise.resolve(false)
        : settle(
            deleteCommand({ environmentId: target, input: { id } }),
            gt`Could not delete open item`,
          );
    },
  };
}
