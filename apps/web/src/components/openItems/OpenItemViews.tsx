import {
  OPEN_ITEM_VIEW_LIMIT,
  type EnvironmentId,
  type OpenItemSavedView,
} from "@t3tools/contracts";
import { savedViewsKey, SavedViews, type InboxPreferences } from "../../state/openItemsPreferences";
import { Schema } from "effect";
import { useGT } from "gt-react";
import { SlidersHorizontalIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useEnvironmentIdentities } from "../../state/environments";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { notificationHoursKey, OpenItemNotificationHours } from "./openItemNotificationHours";
import type { OpenItemsSourceFilter } from "./openItemsBoard.logic";
import type { OpenItemsTab } from "./OpenItemsWorkbench";

export type InboxFilters = Pick<OpenItemSavedView, "deadline" | "changes"> & {
  readonly environmentId: EnvironmentId | null;
};
export const DEFAULT_INBOX_FILTERS: InboxFilters = {
  environmentId: null,
  deadline: "all",
  changes: "all",
};

const validHours = Schema.is(OpenItemNotificationHours);

function NotificationHours({ owner }: { readonly owner: EnvironmentId }) {
  const gt = useGT();
  const [saved, save] = useLocalStorage(
    notificationHoursKey(owner),
    null,
    OpenItemNotificationHours,
  );
  const [draft, setDraft] = useState<typeof OpenItemNotificationHours.Type>(null);
  const valid = draft && validHours(draft);
  return (
    <div className="flex flex-col gap-2 border-t pt-3">
      <div className="flex items-center justify-between gap-1">
        <span className="font-medium text-xs">{gt`Notification hours`}</span>
        <Button
          size="compact"
          variant="outline"
          aria-expanded={draft !== null}
          onClick={() => setDraft(draft ? null : (saved ?? { start: "08:00", end: "18:00" }))}
        >
          {saved ? `${saved.start} – ${saved.end}` : gt`Any time`}
        </Button>
      </div>
      {draft ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) {
              save(draft);
              setDraft(null);
            }
          }}
        >
          <p className="text-muted-foreground text-xs">{gt`Use this device’s local time. Items marked Now can alert outside these hours.`}</p>
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-xs">
              {gt({ context: "notification hours start time" })`Start`}
              <Input
                size="sm"
                type="time"
                required
                value={draft.start}
                onChange={(event) => setDraft({ ...draft, start: event.target.value })}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              {gt({ context: "notification hours end time" })`End`}
              <Input
                size="sm"
                type="time"
                required
                value={draft.end}
                onChange={(event) => setDraft({ ...draft, end: event.target.value })}
              />
            </label>
          </div>
          {draft.start === draft.end ? (
            <p className="text-destructive text-xs">{gt`Choose different start and end times.`}</p>
          ) : null}
          <div className="flex justify-end gap-1">
            <Button
              variant="ghost-muted"
              size="compact"
              type="button"
              onClick={() => {
                if (saved) save(null);
                setDraft(null);
              }}
            >
              {saved ? gt`Any time` : gt`Cancel`}
            </Button>
            <Button size="compact" type="submit" disabled={!valid}>{gt`Save hours`}</Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

export function OpenItemViews({
  preferences,
  environmentIds,
  filters,
  source,
  origins,
  tab,
  onChange,
  onReview,
}: {
  readonly preferences: InboxPreferences;
  readonly environmentIds: readonly EnvironmentId[];
  readonly filters: InboxFilters;
  readonly source: OpenItemsSourceFilter;
  readonly origins: readonly OpenItemsSourceFilter[];
  readonly tab: OpenItemsTab;
  readonly onChange: (
    filters: InboxFilters,
    source: OpenItemsSourceFilter,
    tab: OpenItemSavedView["tab"] | OpenItemsTab,
  ) => void;
  readonly onReview: (() => void) | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const owner =
    filters.environmentId ?? (environmentIds.length === 1 ? environmentIds[0] : undefined);
  const [local, setViews] = useLocalStorage<typeof SavedViews.Type, typeof SavedViews.Type>(
    savedViewsKey(owner ?? ""),
    [],
    SavedViews,
  );
  const shared = owner ? preferences.synced.get(owner) : undefined;
  const views = shared ? (shared.data?.views ?? []) : local;
  const writable = shared?.writable ?? true;
  const identities = useEnvironmentIdentities().map((entry) => ({ ...entry, displayUrl: null }));
  const hostLabel = (id: EnvironmentId) => {
    const entry = identities.find((host) => host.environmentId === id);
    return entry ? settingsScopeEnvironmentLabel(entry, identities) : id;
  };
  const deadlines = [
    ["all", gt`Any date`],
    ["now", gt`Overdue`],
    ["today", gt`Today`],
    ["upcoming", gt`Upcoming`],
    ["undated", gt`Undated`],
  ] as const;
  const changes = [
    ["all", gt`All`],
    ["new", gt`New`],
    ["changed", gt`Changed`],
  ] as const;
  const active =
    filters.deadline !== "all" || filters.changes !== "all" || filters.environmentId !== null;
  const filterLabel = [
    filters.environmentId === null ? null : hostLabel(filters.environmentId),
    filters.deadline === "all" ? null : deadlines.find(([key]) => key === filters.deadline)?.[1],
    filters.changes === "all" ? null : changes.find(([key]) => key === filters.changes)?.[1],
  ]
    .filter(Boolean)
    .join(", ");
  const canSave =
    writable &&
    views.length < OPEN_ITEM_VIEW_LIMIT &&
    owner !== undefined &&
    name.trim() !== "" &&
    !views.some((view) => view.name === name.trim());
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            size={active ? "compact" : "icon-xs"}
            variant={active ? "outline" : "ghost-muted"}
          />
        }
        title={filterLabel || gt`Views`}
        aria-label={gt`Views`}
        aria-pressed={active}
      >
        <SlidersHorizontalIcon aria-hidden />
        {active ? (
          <span className="hidden max-w-44 truncate @min-[64rem]/open-items:inline">
            {filterLabel}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-72">
        <div className="flex max-h-[min(28rem,70dvh)] flex-col gap-3 overflow-y-auto">
          <div className="flex items-center justify-between">
            <span className="font-medium text-sm">{gt`Views`}</span>
            <Button
              size="compact"
              variant="ghost-muted"
              onClick={() => {
                setName("");
                onChange(DEFAULT_INBOX_FILTERS, "all", tab);
              }}
            >{gt`Reset filters`}</Button>
          </div>
          {environmentIds.length > 1 ? (
            <Select
              value={filters.environmentId ?? ""}
              onValueChange={(value) => {
                setName("");
                onChange(
                  { ...filters, environmentId: environmentIds.find((id) => id === value) ?? null },
                  "all",
                  tab,
                );
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Machine`} className="w-full">
                <SelectValue>
                  {filters.environmentId === null
                    ? gt`All machines`
                    : hostLabel(filters.environmentId)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="start">
                <SelectItem value="">{gt`All machines`}</SelectItem>
                {environmentIds.map((id) => (
                  <SelectItem key={id} value={id}>
                    {hostLabel(id)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <div role="group" aria-label={gt`Due date`} className="flex flex-wrap gap-1">
            {deadlines.map(([deadline, label]) => (
              <Button
                key={deadline}
                size="compact"
                variant={filters.deadline === deadline ? "outline" : "ghost-muted"}
                aria-pressed={filters.deadline === deadline}
                onClick={() => onChange({ ...filters, deadline }, source, tab)}
              >
                {label}
              </Button>
            ))}
          </div>
          <div role="group" aria-label={gt`Since review`} className="flex gap-1">
            {changes.map(([value, label]) => (
              <Button
                key={value}
                size="compact"
                variant={filters.changes === value ? "outline" : "ghost-muted"}
                aria-pressed={filters.changes === value}
                onClick={() => onChange({ ...filters, changes: value }, source, tab)}
              >
                {label}
              </Button>
            ))}
          </div>
          {onReview ? (
            <Button
              variant="outline"
              size="compact"
              onClick={() => {
                onReview();
                setOpen(false);
              }}
            >{gt`Mark page reviewed`}</Button>
          ) : null}
          <div className="flex flex-col gap-1.5 border-t pt-3">
            <span className="font-medium text-xs">{gt`Saved views`}</span>
            {owner === undefined ? (
              <p className="text-muted-foreground text-xs">{gt`Choose a machine to save or open a view.`}</p>
            ) : (
              <>
                {views.map((view) => {
                  const origin =
                    view.source === "all" ? "all" : origins.find((entry) => entry === view.source);
                  return (
                    <div key={view.name} className="flex items-center gap-1">
                      <Button
                        size="compact"
                        variant="ghost"
                        className="min-w-0 flex-1 justify-start"
                        disabled={origin === undefined}
                        onClick={() => {
                          if (origin === undefined) return;
                          onChange(
                            {
                              environmentId: filters.environmentId,
                              deadline: view.deadline,
                              changes: view.changes,
                            },
                            origin,
                            view.tab,
                          );
                          setOpen(false);
                        }}
                      >
                        <span className="truncate">{view.name}</span>
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        disabled={!writable}
                        aria-label={gt`Delete view ${{ name: view.name }}`}
                        onClick={() =>
                          shared
                            ? void preferences.save(owner, { kind: "deleteView", view })
                            : setViews((current) =>
                                current.filter((entry) => entry.name !== view.name),
                              )
                        }
                      >
                        <Trash2Icon aria-hidden />
                      </Button>
                    </div>
                  );
                })}
                {tab !== "snoozed" && tab !== "all-open" ? (
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!canSave) return;
                      const view = {
                        name: name.trim(),
                        source,
                        tab,
                        deadline: filters.deadline,
                        changes: filters.changes,
                      };
                      if (shared) {
                        void preferences.save(owner, { kind: "saveView", view }).then((ok) => {
                          if (ok) setName("");
                        });
                        return;
                      }
                      setViews((current) =>
                        current.some((entry) => entry.name === view.name)
                          ? current
                          : [...current, view],
                      );
                      setName("");
                    }}
                  >
                    <Input
                      size="sm"
                      value={name}
                      disabled={!writable}
                      maxLength={64}
                      placeholder={gt`View name`}
                      aria-label={gt`View name`}
                      onChange={(event) => setName(event.target.value)}
                    />
                    <Button
                      type="submit"
                      size="compact"
                      variant="outline"
                      disabled={!canSave}
                    >{gt`Save view`}</Button>
                  </form>
                ) : null}
              </>
            )}
          </div>
          {owner ? <NotificationHours key={owner} owner={owner} /> : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
