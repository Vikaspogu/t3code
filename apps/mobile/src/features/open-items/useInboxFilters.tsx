import { useAtomValue } from "@effect/atom-react";
import {
  isOpenItemSnoozed,
  openItemReviewRevision,
  openItemSourceKey,
} from "@t3tools/client-runtime/state/open-items";
import type { EnvironmentId, OpenItem } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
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

export function useInboxFilters(
  ids: readonly EnvironmentId[],
  items: readonly OpenItem[],
  environments: ReadonlyMap<OpenItem, EnvironmentId>,
  now: Date,
) {
  const gt = useGT();
  const identities = useAtomValue(environmentIdentitiesAtom);
  const preferences = useAtomValue(mobilePreferencesAtom, (result) =>
    result._tag === "Success" ? result.value.openItemsInbox : undefined,
  );
  const save = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const [selected, setSelected] = useState<EnvironmentId | null>(ids.length === 1 ? ids[0]! : null);
  const [filter, setFilter] = useState<Filter>("all");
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
  const views = preferences?.find((entry) => entry.environmentId === selected)?.views ?? [];
  const revisions = new Map(
    preferences?.map((entry) => [
      entry.environmentId,
      new Map(entry.reviewed.map(({ id, revision }) => [id, revision])),
    ]),
  );
  const review = (item: OpenItem): "new" | "changed" | null => {
    if (item.status !== "open" || isOpenItemSnoozed(item, now)) return null;
    const previous = revisions.get(environments.get(item)!)?.get(item.id);
    if (previous === undefined) return "new";
    return previous === openItemReviewRevision(item) ? null : "changed";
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
  const markReviewed = (item: OpenItem) => {
    const id = environments.get(item);
    if (id === undefined || !review(item)) return;
    void update(id, (inbox) => ({
      ...inbox,
      reviewed: [
        { id: item.id, revision: openItemReviewRevision(item) },
        ...inbox.reviewed.filter((entry) => entry.id !== item.id),
      ].slice(0, 512),
    }));
  };
  const reset = () => {
    setSource("all");
    setFilter("all");
  };
  const activeView = views.find((view) => view.source === source && view.filter === filter);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const scoped =
    selected === null ? items : items.filter((item) => environments.get(item) === selected);
  const filtered = scoped.filter((item) => {
    if (source !== "all" && source !== openItemSourceKey(item)) return false;
    if (filter === "all") return true;
    if (item.status !== "open") return false;
    if (filter === "new" || filter === "changed") return review(item) === filter;
    if (item.dueAt === null) return filter === "undated";
    const due = Date.parse(item.dueAt);
    if (filter === "overdue") return due <= now.getTime();
    if (filter === "today") return due > now.getTime() && due < tomorrow;
    return filter === "upcoming" && due >= tomorrow;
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
      selected: filter === key,
      onPress: () => setFilter(key),
    })),
  });
  if (selected !== null) {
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
            setFilter(view.filter);
          },
        })),
      });
    }
    if (activeView) {
      menu.push({
        id: "forget",
        title: gt`Delete view`,
        destructive: true,
        onPress: () =>
          void update(selected, (inbox) => ({
            ...inbox,
            views: inbox.views.filter((view) => view.name !== activeView.name),
          })),
      });
    } else if (source !== "all" || filter !== "all") {
      menu.push({
        id: "save",
        title: gt`Save view`,
        disabled: views.length >= 12,
        onPress: () => setName(""),
      });
    }
  }
  const saveSheet =
    name !== null && selected !== null ? (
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
              void update(selected, (inbox) => ({
                ...inbox,
                views:
                  inbox.views.length >= 12 || inbox.views.some((view) => view.name === name.trim())
                    ? inbox.views
                    : [...inbox.views, { name: name.trim(), filter, source }],
              })).then((ok) => {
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
    markReviewed,
    menu,
    saveSheet,
    reset,
    filterLabel: filter === "all" ? null : labels[filter],
    viewName: activeView?.name,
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
