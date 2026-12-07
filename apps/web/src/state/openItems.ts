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
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { nextSourceHealthWake } from "../components/openItems/openItemsBoard.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { usePrimarySettings } from "../hooks/useSettings";
import { useEnvironment, usePrimaryEnvironmentId } from "./environments";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

const NO_OPEN_ITEMS: ReadonlyArray<OpenItem> = [];
const NO_OPEN_ITEM_TRANSITIONS: ReadonlyArray<OpenItemTransition> = [];
const NO_OPEN_ITEM_SOURCE_HEALTH: ReadonlyArray<OpenItemSourceHealth> = [];

const openItemFailureMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Open items live on the primary server; the stream sends the full list on every change. */
export function useOpenItems() {
  const messages = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const environment = useEnvironment(environmentId);
  const enabled = usePrimarySettings((settings) => settings.openItemsEnabled);
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const query = useEnvironmentQuery(
    enabled && connected && environmentId !== null
      ? serverEnvironment.openItemsLive({ environmentId, input: {} })
      : null,
    messages,
  );
  return {
    environmentId,
    enabled,
    items: query.data?.items ?? NO_OPEN_ITEMS,
    transitions: query.data?.transitions ?? NO_OPEN_ITEM_TRANSITIONS,
    sourceHealth: query.data?.sourceHealth ?? NO_OPEN_ITEM_SOURCE_HEALTH,
    error: query.error,
    // The live subscription keeps waiting for updates after its first snapshot; disconnected stays null.
    isPending: query.data === null && query.error === null,
  };
}

/** Open items is on and this client may add items on the primary server. */
export function useCanAddOpenItem(): boolean {
  const environmentId = usePrimaryEnvironmentId();
  const enabled = usePrimarySettings((settings) => settings.openItemsEnabled);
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
): Date {
  const [clockMs, setClockMs] = useState(() => Date.now());
  const now = new Date(clockMs);
  const boundaryMs = nextOpenItemsBoundary(items, now).getTime();
  const wakeMs = nextThreadWake(threads, now);
  const boundaryPassed = useDeadlinePassed(boundaryMs < wakeMs ? boundaryMs : wakeMs);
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

export function useOpenItemActions(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const canWrite = useAtomValue(serverEnvironment.addOpenItem.permissionAtom(environmentId));
  const addCommand = useAtomCommand(serverEnvironment.addOpenItem, { reportFailure: false });
  const updateCommand = useAtomCommand(serverEnvironment.updateOpenItem, {
    reportFailure: false,
  });
  const deleteCommand = useAtomCommand(serverEnvironment.deleteOpenItem, {
    reportFailure: false,
  });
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
    canWrite: canWrite && environmentId !== null,
    add: (input: OpenItemAddInput) =>
      environmentId === null
        ? Promise.resolve(false)
        : settle(addCommand({ environmentId, input }), gt("Could not add open item")),
    update: (input: OpenItemUpdateInput) =>
      environmentId === null
        ? Promise.resolve(false)
        : settle(updateCommand({ environmentId, input }), gt("Could not update open item")),
    remove: (id: OpenItemId) =>
      environmentId === null
        ? Promise.resolve(false)
        : settle(deleteCommand({ environmentId, input: { id } }), gt("Could not delete open item")),
  };
}
