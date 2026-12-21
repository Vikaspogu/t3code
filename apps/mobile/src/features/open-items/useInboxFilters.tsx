import { useAtomValue } from "@effect/atom-react";
import {
  classifyOpenItemPriority,
  isOpenItemSnoozed,
  resolveOpenItemPriority,
  openItemReviewState,
  openItemReviewRevision,
  openItemSourceKey,
} from "@t3tools/client-runtime/state/open-items";
import {
  OPEN_ITEMS_REVIEW_HISTORY_LIMIT,
  OPEN_ITEM_VIEW_LIMIT,
  type EnvironmentId,
  type OpenItem,
  type OpenItemSavedView,
  type OpenItemsPreferenceChange,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { serverEnvironment } from "../../state/server";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { TextInput } from "react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import type { OpenItemsInbox } from "../../persistence/mobile-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";

type SavedFilter = OpenItemsInbox["views"][number];
type Filter = SavedFilter["filter"];

function expandFilter({ filter, source, name }: SavedFilter): OpenItemSavedView {
  return {
    name,
    source,
    tab: "all",
    deadline:
      filter === "overdue" ? "now" : filter === "new" || filter === "changed" ? "all" : filter,
    changes: filter === "new" || filter === "changed" ? filter : "all",
  };
}

export function useInboxFilters(
  ids: readonly EnvironmentId[],
  items: readonly OpenItem[],
  environments: ReadonlyMap<OpenItem, EnvironmentId>,
  now: Date,
  synced: Atom.Type<ReturnType<typeof serverEnvironment.openItemsPreferencesAcross>>,
) {
  const gt = useGT();
  const identities = useAtomValue(environmentIdentitiesAtom);
  const preferences = useAtomValue(mobilePreferencesAtom, (result) =>
    result._tag === "Success" ? result.value.openItemsInbox : undefined,
  );
  const save = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const [selected, setSelected] = useState<EnvironmentId | null>(ids.length === 1 ? ids[0]! : null);
  const [filter, setFilter] = useState<Filter>("all");
  const [saved, setSaved] = useState<OpenItemSavedView | null>(null);
  const [source, setSource] = useState("all");
  const [name, setName] = useState<string | null>(null);
  const hostName = (id: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === id)?.label ?? id;
  const labels = {
    all: gt`All`,
    new: gt`New`,
    changed: gt`Changed`,
    overdue: gt`Overdue`,
    today: gt`Today`,
    upcoming: gt`Upcoming`,
    undated: gt`No deadline`,
  };
  const tabLabels = {
    "needs-you": gt`Needs you`,
    "in-progress": gt`In progress`,
    waiting: gt`Waiting on others`,
    done: gt`Done`,
  };
  const remote = selected !== null ? synced.get(selected) : undefined;
  const writable = remote?.writable ?? true;
  const viewLimit = remote ? OPEN_ITEM_VIEW_LIMIT : 12;
  const views = remote
    ? (remote.data?.views ?? [])
    : (preferences?.find((entry) => entry.environmentId === selected)?.views ?? []).map(
        expandFilter,
      );
  const send = useAtomCommand(serverEnvironment.updateOpenItemsPreferences, {
    reportFailure: false,
  });
  const change = async (environmentId: EnvironmentId, input: OpenItemsPreferenceChange) => {
    if (!synced.get(environmentId)?.writable) return false;
    const result = await send({ environmentId, input });
    if (result._tag === "Failure") Dialog.alert(gt`Could not save inbox preferences`);
    return result._tag === "Success";
  };
  const revisions = new Map(
    preferences?.map((entry) => [
      entry.environmentId,
      new Map(entry.reviewed.map(({ id, revision }) => [id, revision])),
    ]),
  );
  const review = (item: OpenItem): "new" | "changed" | null => {
    const environmentId = environments.get(item);
    if (environmentId === undefined) return null;
    const host = synced.get(environmentId);
    if (host && !host.data) return null;
    return openItemReviewState(
      item,
      now,
      (host ? host.reviewed : revisions.get(environmentId))?.get(item.id),
    );
  };
  const update = async (
    environmentId: EnvironmentId,
    change: (inbox: OpenItemsInbox) => OpenItemsInbox,
  ) => {
    const result = await save({
      transform: ({ openItemsInbox = [] }) => {
        const current = openItemsInbox.find((entry) => entry.environmentId === environmentId);
        return {
          openItemsInbox: [
            ...openItemsInbox.filter((entry) => entry.environmentId !== environmentId),
            change(current ?? { environmentId, views: [], reviewed: [] }),
          ],
        };
      },
    });
    if (result._tag === "Failure") Dialog.alert(gt`Could not save inbox preferences`);
    return result._tag === "Success";
  };
  const attempted = useRef(new Set<EnvironmentId>());
  const importPreferences = useEffectEvent((inbox: OpenItemsInbox) => {
    const id = inbox.environmentId;
    void change(id, {
      kind: "import",
      preferences: {
        reviewed: inbox.reviewed,
        views: inbox.views.map(expandFilter),
        priorities: [],
        rules: [],
      },
    }).then((ok) => {
      if (ok) void update(id, (current) => ({ ...current, imported: true }));
      else attempted.current.delete(id);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Migrate this phone's views and reviews only to the authenticated environment that owns them.
  useEffect(() => {
    for (const inbox of preferences ?? []) {
      const id = inbox.environmentId;
      if (inbox.imported || !synced.get(id)?.writable || attempted.current.has(id)) continue;
      attempted.current.add(id);
      importPreferences(inbox);
    }
  }, [preferences, synced]);
  const markReviewed = (environmentId: EnvironmentId, rows: readonly OpenItem[]) => {
    const reviewed = rows.map((item) => ({ id: item.id, revision: openItemReviewRevision(item) }));
    if (synced.has(environmentId)) {
      void change(environmentId, { kind: "review", reviewed });
      return;
    }
    const ids = new Set<string>(rows.map((item) => item.id));
    void update(environmentId, (inbox) => ({
      ...inbox,
      reviewed: [...reviewed, ...inbox.reviewed.filter((entry) => !ids.has(entry.id))].slice(
        0,
        OPEN_ITEMS_REVIEW_HISTORY_LIMIT,
      ),
    }));
  };
  const reset = () => {
    setSource("all");
    setFilter("all");
    setSaved(null);
  };
  const criteria = saved ?? expandFilter({ source, filter, name: "" });
  const { tab, deadline, changes } = criteria;
  const activeView = views.find(
    (view) =>
      (!saved || view.name === saved.name) &&
      view.source === source &&
      view.tab === tab &&
      view.deadline === deadline &&
      view.changes === changes,
  );
  const priorityFor = (item: OpenItem) => {
    const owner = environments.get(item);
    const state = owner ? synced.get(owner) : undefined;
    const result = resolveOpenItemPriority(
      item,
      now,
      state?.priorities.get(item.id),
      state?.data?.rules,
    );
    return {
      ...result,
      showLabel: result.isManual || result.priority !== classifyOpenItemPriority(item, now),
    };
  };
  const scoped =
    selected === null ? items : items.filter((item) => environments.get(item) === selected);
  const filtered = scoped.filter((item) => {
    if (source !== "all" && source !== openItemSourceKey(item)) return false;
    if (tab === "done" && item.status !== "done") return false;
    if (tab !== "all" && tab !== "done") {
      if (item.status !== "open" || isOpenItemSnoozed(item, now)) return false;
      if (
        tab === "in-progress"
          ? !item.inProgressAt
          : item.inProgressAt != null ||
            (item.direction === "waiting_on_other") !== (tab === "waiting")
      )
        return false;
    }
    if (changes !== "all" && review(item) !== changes) return false;
    if (deadline === "all") return true;
    return (
      (item.status === "open" || tab === "done") && classifyOpenItemPriority(item, now) === deadline
    );
  });
  const menu: AppBarMenuItem[] = [];
  if (ids.length > 1) {
    menu.push({
      id: "environment",
      title: gt`Environment`,
      items: [null, ...ids].map((id) => ({
        id: "environment:" + JSON.stringify(id),
        title: id === null ? gt`All` : hostName(id),
        selected: id === selected,
        onPress: () => {
          reset();
          setSelected(id);
        },
      })),
    });
  }
  menu.push({
    id: "review",
    title: gt`Review`,
    items: (Object.keys(labels) as Filter[]).map((key) => ({
      id: "review:" + key,
      title: labels[key],
      selected: !saved && filter === key,
      onPress: () => {
        setSaved(null);
        setFilter(key);
      },
    })),
  });
  if (selected !== null) {
    if (
      writable &&
      changes !== "all" &&
      filtered.length > 0 &&
      filtered.length <= OPEN_ITEMS_REVIEW_HISTORY_LIMIT
    ) {
      menu.push({
        id: "review-filtered",
        title: gt`Mark filtered items reviewed`,
        onPress: () => markReviewed(selected, filtered),
      });
    }
    if (views.length > 0) {
      menu.push({
        id: "saved",
        title: gt`Saved views`,
        items: views.map((view) => ({
          id: "view:" + view.name,
          title: view.name,
          selected: view === activeView,
          onPress: () => {
            setSource(view.source);
            setSaved(view);
            setFilter(
              view.changes !== "all"
                ? view.changes
                : view.deadline === "now"
                  ? "overdue"
                  : view.deadline,
            );
          },
        })),
      });
    }
    if (writable && activeView) {
      menu.push({
        id: "forget",
        title: gt`Delete view`,
        destructive: true,
        onPress: () =>
          remote
            ? void change(selected, { kind: "deleteView", view: activeView })
            : void update(selected, (inbox) => ({
                ...inbox,
                views: inbox.views.filter((view) => view.name !== activeView.name),
              })),
      });
    } else if (writable && (source !== "all" || filter !== "all" || tab !== "all")) {
      menu.push({
        id: "save",
        title: gt`Save view`,
        disabled: views.length >= viewLimit,
        onPress: () => setName(""),
      });
    }
  }
  const saveSheet =
    name !== null && selected !== null && writable ? (
      <Sheet title={gt`Save view`} onClose={() => setName(null)}>
        <SheetScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="gap-4 px-5 pt-4"
        >
          <TextInput
            autoFocus
            accessibilityLabel={gt`View name`}
            placeholder={gt`View name`}
            className="min-h-12 rounded-xl bg-input px-3 text-base text-foreground"
            placeholderTextColorClassName="accent-placeholder"
            maxLength={40}
            value={name}
            onChangeText={setName}
          />
          <Button
            label={gt`Save`}
            tone="primary"
            disabled={!name.trim() || views.some((view) => view.name === name.trim())}
            onPress={() =>
              void (
                remote
                  ? change(selected, {
                      kind: "saveView",
                      view: { ...criteria, name: name.trim(), source },
                    })
                  : update(selected, (inbox) => ({
                      ...inbox,
                      views:
                        inbox.views.length >= 12 ||
                        inbox.views.some((view) => view.name === name.trim())
                          ? inbox.views
                          : [...inbox.views, { name: name.trim(), filter, source }],
                    }))
              ).then((ok) => {
                if (ok) setName(null);
              })
            }
          />
        </SheetScrollView>
      </Sheet>
    ) : null;
  return {
    selected,
    source,
    setSource,
    scoped,
    filtered,
    review,
    tab,
    priorityFor,
    change,
    markReviewed: (item: OpenItem) => {
      const id = environments.get(item);
      if (id !== undefined && review(item)) markReviewed(id, [item]);
    },
    menu,
    saveSheet,
    reset,
    filterLabel: [
      tab === "all" ? null : tabLabels[tab],
      changes === "all" ? null : labels[changes],
      deadline === "all" ? null : labels[deadline === "now" ? "overdue" : deadline],
    ]
      .filter(Boolean)
      .join(" / "),
    viewName: activeView?.name,
    hostName,
    hostLabel: selected === null ? null : hostName(selected),
    clearHost: () => {
      reset();
      setSelected(null);
    },
    reviewLabel: (item: OpenItem) => {
      const state = review(item);
      return state ? labels[state] : null;
    },
  };
}
