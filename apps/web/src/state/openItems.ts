import { useAtomValue } from "@effect/atom-react";
import {
  nextOpenItemsBoundary,
  nextThreadWake,
  openItemsEnvironmentIds,
} from "@t3tools/client-runtime/state/open-items";
import type { ThreadSnoozeShell } from "@t3tools/client-runtime/state/thread-settled";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OpenItemAddInput,
  OpenItemChecklistTemplate,
  OpenItemId,
  OpenItemUpdateInput,
  OpenItem,
  OpenItemSourceHealth,
  OpenItemTransition,
  OpenItemsSlackSocketStatus,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  nextPriorityOverrideExpiryMs,
  nextSourceHealthWake,
  type OpenItemPriorityOverrides,
} from "../components/openItems/openItemsBoard.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useDeadlinePassed } from "../hooks/useDeadline";
import {
  useClientSettings,
  useClientSettingsHydrationStatus,
  usePrimarySettings,
} from "../hooks/useSettings";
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
const openItemAddPermissionsAtom = environmentAtomList(
  "web-open-item-add-permissions",
  serverEnvironment.addOpenItem.permissionAtom,
);

const openItemFailureMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function useOpenItemsEnvironmentScope() {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnabled = usePrimarySettings((settings) => settings.openItemsEnabled);
  const connectedIds = useConnectedEnvironmentIds();
  const configs = useServerConfigs();
  const pin = useClientSettings((settings) =>
    settings.openItemsSetup === "ready" ? settings.openItemsEnvironmentId : undefined,
  );
  const hydration = useClientSettingsHydrationStatus();
  const selection = hydration === "ready" ? pin : undefined;
  const environmentIds: ReadonlyArray<EnvironmentId> = openItemsEnvironmentIds(
    connectedIds,
    configs,
    selection,
  );
  const canLinkPrimaryThread =
    primaryEnvironmentId !== null && environmentIds.includes(primaryEnvironmentId);
  const environmentId = canLinkPrimaryThread ? primaryEnvironmentId : (environmentIds[0] ?? null);
  const enabled = environmentId !== null || (selection === null && primaryEnabled);
  const unavailable =
    hydration === "failed" ||
    (hydration === "ready" &&
      selection === undefined &&
      connectedIds.some((id) => configs.get(id)?.settings.openItemsEnabled)) ||
    (selection != null && environmentId === null);
  return { environmentId, environmentIds, enabled, unavailable, canLinkPrimaryThread, hydration };
}

/** One live snapshot per selected, connected Open items server. */
export function useOpenItems() {
  const messages = useMessages();
  const { hydration, ...scope } = useOpenItemsEnvironmentScope();
  const { environmentId, environmentIds } = scope;
  const results = useAtomValue(openItemsLiveListAtom(environmentIdsKey(environmentIds)));
  const checklistTemplatesByEnvironment = new Map<
    EnvironmentId,
    readonly OpenItemChecklistTemplate[]
  >();

  if (environmentIds.length === 0) {
    return {
      ...scope,
      loadedEnvironmentIds: [] as ReadonlyArray<EnvironmentId>,
      preferenceEnvironmentIds: [] as ReadonlyArray<EnvironmentId>,
      inboxFeatureEnvironmentIds: [] as ReadonlyArray<EnvironmentId>,
      monitoringFeatureEnvironmentIds: [] as ReadonlyArray<EnvironmentId>,
      checklistTemplatesByEnvironment,
      itemEnvironmentByObject: new Map<OpenItem, EnvironmentId>(),
      transitionEnvironmentByObject: new Map<OpenItemTransition, EnvironmentId>(),
      items: NO_OPEN_ITEMS,
      itemEnvironmentById: EMPTY_ITEM_ENVIRONMENTS,
      transitions: NO_OPEN_ITEM_TRANSITIONS,
      sourceHealth: NO_OPEN_ITEM_SOURCE_HEALTH,
      sourceHealthByEnvironment: EMPTY_SOURCE_HEALTH_BY_ENVIRONMENT,
      slackSocket: undefined as OpenItemsSlackSocketStatus | undefined,
      slackSocketByEnvironment: EMPTY_SLACK_SOCKET_BY_ENVIRONMENT,
      error: null as string | null,
      isPending: hydration === "pending" || hydration === "retrying" || scope.enabled,
    };
  }

  const items: OpenItem[] = [];
  const loadedEnvironmentIds: EnvironmentId[] = [];
  const preferenceEnvironmentIds: EnvironmentId[] = [];
  const inboxFeatureEnvironmentIds: EnvironmentId[] = [];
  const monitoringFeatureEnvironmentIds: EnvironmentId[] = [];
  const itemEnvironmentByObject = new Map<OpenItem, EnvironmentId>();
  const transitionEnvironmentByObject = new Map<OpenItemTransition, EnvironmentId>();
  const ambiguousIds = new Set<OpenItemId>();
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
    if (result.value.preferenceSync) preferenceEnvironmentIds.push(envId);
    if (result.value.inboxFeatures) inboxFeatureEnvironmentIds.push(envId);
    if (result.value.monitoringFeatures) monitoringFeatureEnvironmentIds.push(envId);
    if (result.value.checklistTemplates !== undefined) {
      checklistTemplatesByEnvironment.set(envId, result.value.checklistTemplates);
    }
    hasSettled = true;
    for (const item of result.value.items) {
      items.push(item);
      itemEnvironmentByObject.set(item, envId);
      if (itemEnvironmentById.has(item.id)) ambiguousIds.add(item.id);
      itemEnvironmentById.set(item.id, envId);
    }
    for (const transition of result.value.transitions ?? []) {
      transitions.push(transition);
      transitionEnvironmentByObject.set(transition, envId);
    }
    const envHealth = result.value.sourceHealth ?? NO_OPEN_ITEM_SOURCE_HEALTH;
    sourceHealth.push(...envHealth);
    sourceHealthByEnvironment.set(envId, envHealth);
    if (result.value.slackSocket !== undefined) {
      slackSocketByEnvironment.set(envId, result.value.slackSocket);
    }
  }

  // An ID alone cannot safely route a mutation when two connected servers share a snapshot.
  for (const id of ambiguousIds) itemEnvironmentById.delete(id);
  return {
    ...scope,
    loadedEnvironmentIds,
    preferenceEnvironmentIds: preferenceEnvironmentIds.sort(),
    inboxFeatureEnvironmentIds,
    monitoringFeatureEnvironmentIds,
    checklistTemplatesByEnvironment,
    itemEnvironmentByObject,
    transitionEnvironmentByObject,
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
    // The live subscription keeps waiting for updates after its first snapshot.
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

/** A previous board's requests may settle after the user switches servers. */
export function useOpenItemsTargetGuard(targetKey: string) {
  const current = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate command callbacks when their target changes or unmounts
  useLayoutEffect(() => {
    current.current = targetKey;
    return () => {
      current.current = null;
    };
  }, [targetKey]);
  return () => current.current === targetKey;
}

export function useOpenItemActions(
  environmentId: EnvironmentId | null,
  itemEnvironmentById: ReadonlyMap<OpenItemId, EnvironmentId>,
  environmentIds: ReadonlyArray<EnvironmentId>,
) {
  const gt = useGT();
  const targetKey = environmentIdsKey(environmentIds);
  const isCurrent = useOpenItemsTargetGuard(targetKey);
  const addPermissions = useAtomValue(openItemAddPermissionsAtom(targetKey));
  const canAddByEnvironment = new Map(
    environmentIds.map((id, index) => [id, addPermissions[index] === true]),
  );
  const addEnvironmentIds = environmentIds.filter((id) => canAddByEnvironment.get(id) === true);
  const canWrite = addEnvironmentIds.length > 0;
  const writePermissions = useAtomValue(openItemWritePermissionsAtom(targetKey));
  const canWriteByEnvironment = new Map(
    environmentIds.map((id, index) => [id, writePermissions[index] === true]),
  );
  const addCommand = useAtomCommand(serverEnvironment.addOpenItem, { reportFailure: false });
  const updateCommand = useAtomCommand(serverEnvironment.updateOpenItem, {
    reportFailure: false,
  });
  const deleteCommand = useAtomCommand(serverEnvironment.deleteOpenItem, {
    reportFailure: false,
  });
  const resolveItemEnvironmentId = (id: OpenItemId) => {
    const target = itemEnvironmentById.get(id);
    return target !== undefined && canWriteByEnvironment.get(target) ? target : null;
  };
  const settle = async <A, E>(pending: Promise<AtomCommandResult<A, E>>, title: string) => {
    const result = await pending;
    if (!isCurrent()) return false;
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
    canWrite,
    addEnvironmentIds,
    canWriteItem: (id: OpenItemId) => resolveItemEnvironmentId(id) !== null,
    add: async (
      input: OpenItemAddInput,
      targetEnvironmentId?: EnvironmentId,
      onSuccess?: (item: OpenItem) => void,
    ) => {
      const target = targetEnvironmentId ?? environmentId;
      if (target === null || !canAddByEnvironment.get(target) || !isCurrent()) return false;
      const result = await addCommand({ environmentId: target, input });
      if (!isCurrent()) return false;
      if (result._tag === "Success") {
        if (input.projectId != null && (result.value.item.projectId ?? null) !== input.projectId) {
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: gt`Project was not saved`,
              description: gt`Update this server to attach a project to open items.`,
            }),
          );
        }
        onSuccess?.(result.value.item);
        return true;
      }
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not add open item`,
            description: openItemFailureMessage(squashAtomCommandFailure(result)),
          }),
        );
      }
      return false;
    },
    update: async (input: OpenItemUpdateInput, onSuccess?: (item: OpenItem) => void) => {
      const target = resolveItemEnvironmentId(input.id);
      if (target === null || !isCurrent()) return false;
      if (input.link && resolveItemEnvironmentId(input.link.id) !== target) return false;
      const result = await updateCommand({ environmentId: target, input });
      if (!isCurrent()) return false;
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
        if (
          input.projectId !== undefined &&
          (result.value.item.projectId ?? null) !== input.projectId
        ) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not update project`,
              description: gt`Update this server to attach a project to open items.`,
            }),
          );
          return false;
        }
        onSuccess?.(result.value.item);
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
      return target === null || !isCurrent()
        ? Promise.resolve(false)
        : settle(
            deleteCommand({ environmentId: target, input: { id } }),
            gt`Could not delete open item`,
          );
    },
  };
}
