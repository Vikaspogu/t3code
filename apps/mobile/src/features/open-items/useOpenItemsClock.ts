import { nextOpenItemsBoundary } from "@t3tools/client-runtime/state/open-items";
import type { OpenItem } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

import { useDeadlinePassed } from "../../lib/clock";

/** Re-renders when a snooze, due date, or day boundary (or `extraWakeMs(now)`) passes. */
export function useOpenItemsClock(
  items: ReadonlyArray<OpenItem>,
  extraWakeMs: (now: Date) => number = () => Infinity,
) {
  const [clockMs, setClockMs] = useState(() => Date.now());
  const now = new Date(clockMs);
  const passed = useDeadlinePassed(nextWakeMs(items, now, extraWakeMs));
  if (passed) setClockMs(() => Date.now());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the wall clock when the app returns from the background.
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") setClockMs(Date.now());
    });
    return () => listener.remove();
  }, []);
  return now;
}

function nextWakeMs(
  items: ReadonlyArray<OpenItem>,
  now: Date,
  extraWakeMs: (now: Date) => number,
): number {
  return Math.min(nextOpenItemsBoundary(items, now).getTime(), extraWakeMs(now));
}
