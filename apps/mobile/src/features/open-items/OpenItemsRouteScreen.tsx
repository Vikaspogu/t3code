import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  agentsWaiting,
  groupOpenItems,
  nextOpenItemsBoundary,
  nextThreadWake,
  openItemDueState,
} from "@t3tools/client-runtime/state/open-items";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { resolveSnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId, OpenItem, OpenItemUpdateInput } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AppState, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useDeadlinePassed } from "../../lib/clock";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useVisibleThreadShells } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import {
  openItemsAtom,
  openItemsEnabledAtom,
  openItemsEnvironmentIdsAtom,
} from "./open-items-state";

function useOpenItemsClock(
  items: ReadonlyArray<OpenItem>,
  threads: ReturnType<typeof useVisibleThreadShells>,
) {
  const [clockMs, setClockMs] = useState(() => Date.now());
  const now = new Date(clockMs);
  const boundaryMs = nextOpenItemsBoundary(items, now).getTime();
  const wakeMs = nextThreadWake(threads, now);
  const passed = useDeadlinePassed(boundaryMs < wakeMs ? boundaryMs : wakeMs);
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

function OpenItemRow({
  item,
  environmentId,
  overdue,
  dueLabel,
  snoozedUntilLabel,
  busy,
  onSubmit,
  onOpenThread,
}: {
  readonly item: OpenItem;
  readonly environmentId: EnvironmentId;
  readonly overdue: boolean;
  readonly dueLabel: string | null;
  readonly snoozedUntilLabel: string | null;
  readonly busy: boolean;
  readonly onSubmit: (patch: Omit<OpenItemUpdateInput, "id">) => void;
  readonly onOpenThread: (() => void) | null;
}) {
  const gt = useGT();
  const canUpdate = useAtomValue(serverEnvironment.updateOpenItem.permissionAtom(environmentId));
  const done = item.status === "done";
  const snooze = () => {
    const preset = resolveSnoozePreset({ kind: "at", day: "tomorrow", time: "09:00" }, new Date());
    if (preset !== null) onSubmit({ snoozedUntil: preset.snoozedUntil });
  };

  return (
    <View>
      {onOpenThread === null ? (
        <ListRowLayout label={item.title} />
      ) : (
        <ListRow label={item.title} onPress={onOpenThread} />
      )}
      {dueLabel !== null || snoozedUntilLabel !== null ? (
        <View className="flex-row flex-wrap items-center gap-2 px-4 pb-3">
          {dueLabel !== null ? (
            <Text
              textRole="footnote"
              className={
                overdue
                  ? "rounded-full bg-danger/15 px-2.5 py-1 text-danger-foreground"
                  : "text-foreground-muted"
              }
            >
              {dueLabel}
            </Text>
          ) : null}
          {snoozedUntilLabel !== null ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {snoozedUntilLabel}
            </Text>
          ) : null}
        </View>
      ) : null}
      {canUpdate ? (
        <View className="flex-row flex-wrap gap-2 px-4 pb-3">
          <Button
            size="compact"
            label={
              done ? gt("Reopen") : gt("Done", { $context: "button, mark an open item as done" })
            }
            disabled={busy}
            onPress={() => onSubmit({ status: done ? "open" : "done" })}
          />
          {done ? null : (
            <Button size="compact" label={gt("Snooze")} disabled={busy} onPress={snooze} />
          )}
          {snoozedUntilLabel !== null ? (
            <Button
              size="compact"
              tone="text"
              label={gt("Wake", { $context: "button, end an open item's snooze" })}
              disabled={busy}
              onPress={() => onSubmit({ snoozedUntil: null })}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function OpenItemsRouteScreen() {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const openThread = useOpenLinkedThread();
  const locale = useFormattingLocale();
  const formatTime = useMessageTimeFormatter();
  const insets = useSafeAreaInsets();
  const enabled = useAtomValue(openItemsEnabledAtom);
  const { items, environmentIdByItem, isPending, failure } = useAtomValue(openItemsAtom);
  const environmentIds = useAtomValue(openItemsEnvironmentIdsAtom);
  const threads = useVisibleThreadShells().filter((thread) =>
    environmentIds.includes(thread.environmentId),
  );
  const now = useOpenItemsClock(items, threads);
  const groups = groupOpenItems(items, now);
  const waiting = agentsWaiting(threads, now);
  const sections = [
    { key: "needs-me", title: gt("Needs you"), items: groups.needsMe },
    { key: "waiting", title: gt("Waiting on others"), items: groups.waitingOnOther },
    { key: "snoozed", title: gt("Snoozed"), items: groups.snoozed },
    { key: "done-today", title: gt("Done today"), items: groups.doneToday },
  ];
  const formatCount = (count: number) => count.toLocaleString(locale);
  const formatDate = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });

  const update = useAtomCommand(serverEnvironment.updateOpenItem, { reportFailure: false });
  // Keyed by environment + item, so a row moving to another section keeps its in-flight state.
  const updatingKeys = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const submit = async (
    key: string,
    environmentId: EnvironmentId,
    itemId: OpenItem["id"],
    patch: Omit<OpenItemUpdateInput, "id">,
  ) => {
    if (updatingKeys.current.has(key)) return;
    updatingKeys.current.add(key);
    setBusyKeys(new Set(updatingKeys.current));
    const result = await update({ environmentId, input: { id: itemId, ...patch } });
    updatingKeys.current.delete(key);
    setBusyKeys(new Set(updatingKeys.current));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(gt("Could not update open item"), String(squashAtomCommandFailure(result)));
    }
  };
  return (
    <View className="flex-1 bg-screen">
      <AppBar title={gt("Open items")} onBack={() => navigation.goBack()} />
      <ScreenContent surface="screen">
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 px-4 pt-3"
          contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        >
          {!enabled ? (
            <EmptyState
              variant="plain"
              title={gt("Open items unavailable")}
              detail={gt("Connect to an environment with Open items enabled.")}
            />
          ) : (
            <>
              {waiting.length > 0 ? (
                <ListSection
                  title={gt("Agents waiting")}
                  trailing={
                    <Text className="px-4 text-foreground-muted">
                      {formatCount(waiting.length)}
                    </Text>
                  }
                >
                  {waiting.map(({ thread, reason }) => (
                    <ListRow
                      key={scopedThreadKey(thread.environmentId, thread.id)}
                      label={thread.title}
                      description={
                        reason === "approval" ? gt("Needs approval") : gt("Needs an answer")
                      }
                      onPress={() =>
                        openThread({ environmentId: thread.environmentId, threadId: thread.id })
                      }
                    />
                  ))}
                </ListSection>
              ) : null}
              {sections.map((section) =>
                section.items.length === 0 ? null : (
                  <ListSection
                    key={section.key}
                    title={section.title}
                    trailing={
                      <Text className="px-4 text-foreground-muted">
                        {formatCount(section.items.length)}
                      </Text>
                    }
                  >
                    {section.items.map((item, index) => {
                      const environmentId = environmentIdByItem.get(item)!;
                      const threadId = item.threadId;
                      const overdue = openItemDueState(item, now) === "overdue";
                      const date =
                        item.status === "done" || item.dueAt === null
                          ? null
                          : formatDate.format(Date.parse(item.dueAt));
                      const snoozedUntil = section.key === "snoozed" ? item.snoozedUntil : null;
                      const itemKey = `${environmentId}:${item.id}`;
                      return (
                        <View
                          key={itemKey}
                          className={index > 0 ? "border-t border-border" : undefined}
                        >
                          <OpenItemRow
                            item={item}
                            environmentId={environmentId}
                            busy={busyKeys.has(itemKey)}
                            onSubmit={(patch) =>
                              void submit(itemKey, environmentId, item.id, patch)
                            }
                            overdue={overdue}
                            dueLabel={
                              date === null
                                ? null
                                : overdue
                                  ? gt("Overdue {date}", { date })
                                  : gt("Due {date}", { date })
                            }
                            snoozedUntilLabel={
                              snoozedUntil === null
                                ? null
                                : gt("Until {time}", {
                                    time: formatTime(snoozedUntil, now.getTime()),
                                  })
                            }
                            onOpenThread={
                              threadId === null
                                ? null
                                : () => openThread({ environmentId, threadId })
                            }
                          />
                        </View>
                      );
                    })}
                  </ListSection>
                ),
              )}
              {failure !== null ? (
                <Text accessibilityRole="alert" className="px-4 text-danger-foreground">
                  {formatEnvironmentQueryError(failure, resolve)}
                </Text>
              ) : null}
              {isPending ? (
                <Text className="px-4 text-foreground-muted">{gt("Loading open items…")}</Text>
              ) : failure === null &&
                waiting.length === 0 &&
                sections.every((section) => section.items.length === 0) ? (
                <EmptyState
                  variant="plain"
                  title={gt("Nothing open")}
                  detail={gt("Items that need follow-up appear here.")}
                />
              ) : null}
            </>
          )}
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}
