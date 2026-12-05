import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { ConversationLens } from "@t3tools/client-runtime/state/conversation-organization";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { memo, useMemo, useRef, useState } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SHELF_DOT_CLASS_NAME, SHELF_DOT_LABEL } from "./thread-list-v2-items";
import * as Dialog from "../../components/ui/Dialog";
import { ProviderIcon } from "../../components/ProviderIcon";
import { cn } from "../../lib/cn";
import { resolveHermesHomeModel } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentCatalog } from "../../connection/catalog";
import { projectEnvironment } from "../../state/projects";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { createNewTaskDraft, waitForComposerDraftsLoaded } from "../../state/use-composer-drafts";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  resolveThreadListV2HermesHomes,
  type ThreadListV2HermesHomeListItem,
  type ThreadListV2Layout,
} from "./threadListV2";

const HERMES_UNREAD_DOT_LABEL = msg("{countLabel}, unread");

const selectionAtom = Atom.make({
  lens: "all" as ConversationLens,
  collapsedHomeKeys: new Set<string>() as ReadonlySet<string>,
}).pipe(Atom.keepAlive);
const noConversationEnvironmentsAtom = Atom.make(null);
const conversationEnvironmentsAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  const environmentIds = Array.from(
    enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom)),
  );
  const liveEnvironmentIds = new Set<EnvironmentId>();
  for (const id of environmentIds) {
    if (get(environmentShell.statusAtom(id)) === "live") liveEnvironmentIds.add(id);
  }
  const homes = resolveThreadListV2HermesHomes({
    configs,
    providersByEnvironmentId: get(threadListEnvironmentsAtom)?.providersByEnvironmentId,
    environmentIds,
  });
  return { homes, liveEnvironmentIds };
});

export function useThreadConversationFilters(
  enabled: boolean,
  environmentId: EnvironmentId | null,
) {
  const environments = useAtomValue(
    enabled ? conversationEnvironmentsAtom : noConversationEnvironmentsAtom,
  );
  const selection = useAtomValue(selectionAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  return useMemo(() => {
    if (!environments) return null;
    const homes = environments.homes.filter(
      (home) => environmentId === null || home.environmentId === environmentId,
    );
    const persistedCollapsedHomeKeys =
      AsyncResult.isSuccess(preferencesResult) &&
      preferencesResult.value.threadListCollapsedHomeKeys !== undefined
        ? new Set(preferencesResult.value.threadListCollapsedHomeKeys)
        : null;
    const collapsedHomeKeys = persistedCollapsedHomeKeys ?? selection.collapsedHomeKeys;
    return {
      filter: {
        homes: environments.homes,
        liveEnvironmentIds: environments.liveEnvironmentIds,
        lens: selection.lens,
        collapsedHomeKeys,
      },
      homes,
      setLens: (lens: ConversationLens) =>
        appAtomRegistry.update(selectionAtom, (current) => ({ ...current, lens })),
      toggleHomeCollapsed: (homeKey: string) => {
        const next = new Set(collapsedHomeKeys);
        if (next.has(homeKey)) next.delete(homeKey);
        else next.add(homeKey);
        appAtomRegistry.update(selectionAtom, (current) => ({
          ...current,
          collapsedHomeKeys: next,
        }));
        void savePreferences({
          transform: (current) => {
            const existing = current.threadListCollapsedHomeKeys ?? [...collapsedHomeKeys];
            return {
              threadListCollapsedHomeKeys: existing.includes(homeKey)
                ? existing.filter((key) => key !== homeKey)
                : [...existing, homeKey],
            };
          },
        });
      },
    };
  }, [environments, environmentId, preferencesResult, savePreferences, selection]);
}

export function ThreadConversationFilters(props: {
  readonly controller: NonNullable<ReturnType<typeof useThreadConversationFilters>>;
  readonly counts: NonNullable<ThreadListV2Layout["conversationCounts"]>;
  readonly environments?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly pane?: "screen" | "sidebar";
  readonly width?: number;
}) {
  const gt = useGT();
  const { width: windowWidth } = useWindowDimensions();
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const { controller, counts } = props;
  const { lens } = controller.filter;
  const sidebarPane = props.pane === "sidebar";
  const containerWidth = measuredWidth ?? props.width ?? (sidebarPane ? 280 : windowWidth);
  const availableWidth = containerWidth - (sidebarPane ? 34 : 50);
  const twoRows = availableWidth < 328;
  const lenses = [
    {
      id: "all" as const,
      label: gt("All", { $context: "conversation activity filter" }),
      count: counts.all,
      icon: "bubble.left.and.bubble.right" as const,
      activeButtonClassName: "border-primary-text/40 bg-primary-text/4 shadow-xs",
      activeIconClassName: "accent-primary-text",
      activeLabelClassName: "text-primary-text",
      badgeClassName: "border-transparent bg-secondary",
      activeBadgeClassName: "border-primary-text/35 bg-primary-text/2",
      badgeTextClassName: "text-foreground-secondary",
      activeBadgeTextClassName: "text-primary-text",
    },
    {
      id: "needs-you" as const,
      label: gt("Needs input"),
      count: counts["needs-you"],
      icon: "bell.badge" as const,
      activeButtonClassName: "border-warning-foreground/40 bg-warning shadow-xs",
      activeIconClassName: "accent-warning-foreground",
      activeLabelClassName: "text-warning-foreground",
      badgeClassName: "border-warning-border bg-warning",
      activeBadgeClassName: "border-warning-foreground/40 bg-warning",
      badgeTextClassName: "text-warning-foreground",
      activeBadgeTextClassName: "text-warning-foreground",
    },
    {
      id: "completed" as const,
      label: gt("Completed"),
      count: counts.completed,
      icon: "checkmark.circle" as const,
      activeButtonClassName:
        "border-adaptive-emerald-600-400/45 bg-adaptive-emerald-600-400/6 shadow-xs",
      activeIconClassName: "accent-adaptive-emerald-800-300",
      activeLabelClassName: "text-adaptive-emerald-800-300",
      badgeClassName: "border-adaptive-emerald-600-400/25 bg-adaptive-emerald-600-400/4",
      activeBadgeClassName: "border-adaptive-emerald-600-400/45 bg-adaptive-emerald-600-400/4",
      badgeTextClassName: "text-adaptive-emerald-800-300",
      activeBadgeTextClassName: "text-adaptive-emerald-800-300",
    },
    {
      id: "running" as const,
      label: gt("Running"),
      count: counts.running,
      icon: "circle.dashed" as const,
      activeButtonClassName: "border-adaptive-sky-600-400/45 bg-adaptive-sky-500-a12-a16 shadow-xs",
      activeIconClassName: "accent-adaptive-sky-800-300",
      activeLabelClassName: "text-adaptive-sky-800-300",
      badgeClassName: "border-adaptive-sky-500-a25-400-a25 bg-adaptive-sky-600-400/4",
      activeBadgeClassName: "border-adaptive-sky-600-400/45 bg-adaptive-sky-600-400/4",
      badgeTextClassName: "text-adaptive-sky-800-300",
      activeBadgeTextClassName: "text-adaptive-sky-800-300",
    },
  ];
  return (
    <View
      className={cn("pb-1.5 pt-1", sidebarPane ? "px-3" : "px-5")}
      onLayout={(event) => {
        const nextWidth = event.nativeEvent.layout.width;
        if (Number.isFinite(nextWidth) && nextWidth > 0 && nextWidth !== measuredWidth) {
          setMeasuredWidth(nextWidth);
        }
      }}
    >
      <View
        className={cn(
          "flex-row flex-wrap items-stretch gap-1 rounded-lg border p-1",
          sidebarPane ? "border-drawer-border bg-drawer" : "border-border-subtle bg-subtle/40",
        )}
      >
        {lenses.map((item) => {
          const selected = lens === item.id;
          const highlighted = item.id === "all" ? selected : selected || item.count > 0;
          return (
            <Pressable
              key={item.id}
              accessibilityLabel={`${item.label}, ${item.count}`}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              className={cn(
                "min-w-0 flex-1 rounded-md border px-2 py-1.5",
                selected ? item.activeButtonClassName : "border-transparent bg-transparent",
              )}
              onPress={() => controller.setLens(selected && item.id !== "all" ? "all" : item.id)}
              style={({ pressed }) => ({
                flexBasis: twoRows ? "48%" : 0,
                minWidth: 79,
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <View className="flex-row items-center justify-between gap-1">
                <SymbolView
                  name={item.icon}
                  size={13}
                  tintColorClassName={
                    highlighted
                      ? item.activeIconClassName
                      : sidebarPane
                        ? "accent-drawer-foreground-muted"
                        : "accent-foreground-muted"
                  }
                  type="monochrome"
                />
                <View
                  className={cn(
                    "rounded-full border px-1.5 py-0.5",
                    selected
                      ? item.activeBadgeClassName
                      : highlighted
                        ? item.badgeClassName
                        : "border-transparent bg-secondary",
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs font-t3-medium",
                      selected
                        ? item.activeBadgeTextClassName
                        : highlighted
                          ? item.badgeTextClassName
                          : "text-foreground-secondary",
                    )}
                    style={{ fontSize: 10 }}
                  >
                    {item.count > 99 ? "99+" : item.count}
                  </Text>
                </View>
              </View>
              <Text
                className={cn(
                  "mt-1 text-xs",
                  selected ? "font-t3-bold" : "font-t3-medium",
                  selected
                    ? item.activeLabelClassName
                    : sidebarPane
                      ? "text-drawer-foreground-muted"
                      : "text-foreground-secondary",
                )}
                style={{ fontSize: 11 }}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {counts.unknown > 0 ? (
        <Text className="mt-1 text-xs text-foreground-muted" style={{ fontSize: 11 }}>
          {gt("Not checked ({count})", { count: counts.unknown })}
        </Text>
      ) : null}
    </View>
  );
}

export const ThreadListV2HermesHomeHeader = memo(function ThreadListV2HermesHomeHeader(props: {
  readonly item: ThreadListV2HermesHomeListItem;
  readonly pane?: "screen" | "sidebar";
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly liveEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly onToggle: (homeKey: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const selectDetail = useSelectWorkspaceDetail();
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const starting = useRef(false);
  const [isStarting, setIsStarting] = useState(false);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const { item } = props;
  const { home } = item;
  const sidebarPane = props.pane === "sidebar";
  const environment = props.environments.find(
    (entry) => entry.environmentId === home.environmentId,
  );
  const label =
    environment && props.environments.length > 1
      ? gt("{name} on {environment}", { name: home.displayName, environment: environment.label })
      : home.displayName;
  const isLive = props.liveEnvironmentIds?.has(home.environmentId) === true;
  const canOperate = useEnvironmentScope(home.environmentId, AuthOrchestrationOperateScope);
  const modelReady =
    resolveHermesHomeModel(configs.get(home.environmentId), home.instanceId, null, isLive) !== null;
  const canStart = home.enabled && canOperate && modelReady;
  const statusLabel = !home.enabled
    ? gt("Disabled")
    : !isLive
      ? gt("Offline")
      : !modelReady
        ? gt("Unavailable")
        : null;

  async function startConversation() {
    if (!canStart || starting.current) return;
    const { environmentId, instanceId } = home;
    starting.current = true;
    setIsStarting(true);
    const isLiveAndAllowed = () =>
      appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live" &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
    const readConfig = () => appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
    await (async () => {
      await waitForComposerDraftsLoaded();
      if (!resolveHermesHomeModel(readConfig(), instanceId, null, isLiveAndAllowed())) {
        Dialog.alert(gt("Provider unavailable"));
        return;
      }
      const result = await openScratch({ environmentId, input: {} });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) Dialog.alert(gt("Could not open draft"));
        return;
      }
      const project = result.value;
      const selection = resolveHermesHomeModel(
        readConfig(),
        instanceId,
        project.id,
        isLiveAndAllowed(),
      );
      if (project.environmentId !== environmentId || !selection) {
        Dialog.alert(gt("Provider unavailable"));
        return;
      }
      const draftId = createNewTaskDraft({ environmentId, projectId: project.id }, selection);
      selectDetail({
        name: "Thread",
        params: { draft: { draftId, title: home.displayName } },
      });
    })()
      .catch(() => {
        Dialog.alert(gt("Could not open draft"));
      })
      .finally(() => {
        starting.current = false;
        setIsStarting(false);
      });
  }

  const attentionBadgeLabel =
    item.attentionCount > 0
      ? gt("{count, plural, one {# needs input} other {# needs input}}", {
          count: item.attentionCount,
        })
      : null;
  const unknownBadgeLabel =
    item.unknownCount > 0
      ? gt("{count, plural, one {# unchecked} other {# unchecked}}", {
          count: item.unknownCount,
        })
      : null;
  const countLabel = [
    label,
    statusLabel,
    String(item.loadedCount),
    attentionBadgeLabel,
    unknownBadgeLabel,
  ]
    .filter((entry): entry is string => entry !== null && entry.length > 0)
    .join(", ");
  const visibleDot =
    item.dot && !(item.dot === "attention" && attentionBadgeLabel) ? item.dot : null;
  const disclosureAccessibilityLabel = visibleDot
    ? m(visibleDot === "unread" ? HERMES_UNREAD_DOT_LABEL : SHELF_DOT_LABEL[visibleDot], {
        countLabel,
      })
    : countLabel;
  return (
    <View className={cn("mb-1.5 mt-3 flex-row items-center gap-2", sidebarPane ? "px-3" : "px-5")}>
      <Pressable
        accessibilityLabel={disclosureAccessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: item.disabled, expanded: !item.collapsed }}
        className="min-w-0 flex-1 flex-row items-center gap-2 py-0.5"
        disabled={item.disabled}
        onPress={() => props.onToggle(item.homeKey)}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <SymbolView
          name="chevron.down"
          size={10}
          style={{ transform: [{ rotate: item.collapsed ? "-90deg" : "0deg" }] }}
          tintColorClassName={
            sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
          }
          type="monochrome"
        />
        <ProviderIcon provider="hermes" size={14} />
        <Text
          className={cn(
            "shrink text-xs font-t3-medium",
            sidebarPane ? "text-drawer-foreground" : "text-foreground-secondary",
          )}
          numberOfLines={1}
        >
          {label}
        </Text>
        {visibleDot ? (
          <View
            aria-hidden
            className={`size-1.5 shrink-0 rounded-full ${SHELF_DOT_CLASS_NAME[visibleDot]}`}
          />
        ) : null}
        {attentionBadgeLabel ? (
          <View className="flex-row items-center gap-1 rounded border border-warning-border bg-warning px-1.5 py-0.5">
            <View
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", SHELF_DOT_CLASS_NAME.attention)}
            />
            <Text
              className="text-xs font-t3-medium text-warning-foreground"
              style={{ fontSize: 10 }}
            >
              {attentionBadgeLabel}
            </Text>
          </View>
        ) : null}
        {statusLabel ? (
          <View className="rounded bg-surface-elevated px-1.5 py-0.5">
            <Text className="text-xs text-foreground-muted" style={{ fontSize: 10 }}>
              {statusLabel}
            </Text>
          </View>
        ) : null}
        {unknownBadgeLabel ? (
          <Text className="text-xs text-foreground-muted" style={{ fontSize: 10 }}>
            {unknownBadgeLabel}
          </Text>
        ) : null}
        <Text className="text-xs text-foreground-muted" style={{ fontSize: 11 }}>
          {item.loadedCount}
        </Text>
      </Pressable>
      <Pressable
        accessibilityLabel={gt("New conversation in {name}", {
          name: home.displayName,
        })}
        accessibilityRole="button"
        className="size-7 items-center justify-center rounded-md disabled:opacity-40"
        disabled={!canStart || isStarting}
        onPress={() => void startConversation()}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <SymbolView
          name="plus"
          size={12}
          tintColorClassName={
            sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
          }
          type="monochrome"
        />
      </Pressable>
    </View>
  );
});
