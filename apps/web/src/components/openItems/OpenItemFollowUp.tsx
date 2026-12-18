import { useAtomValue } from "@effect/atom-react";
import { openItemWatchSources } from "@t3tools/client-runtime/state/open-items";
import { resolveCustomSnooze } from "@t3tools/client-runtime/state/thread-settled";
import {
  type EnvironmentId,
  OPEN_ITEM_WATCH_MAX_LENGTH,
  type OpenItem,
  type OpenItemSourceHealth,
  type OpenItemUpdateInput,
  OpenItemWatch,
  openItemSourceRefKey,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { BellPlusIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { scheduledTasksListAtom } from "../../state/scheduledTasks";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { toDateTimeLocalValue } from "../settings/scheduledTasksSettings.logic";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

type WatchSources = ReturnType<typeof openItemWatchSources>;
const watchKey = (source: Pick<OpenItemWatch, "scheduledTaskId" | "sourceKey">) =>
  JSON.stringify([source.scheduledTaskId, source.sourceKey]);
const isWatch = Schema.is(OpenItemWatch);

export function OpenItemFollowUp({
  item,
  environmentId,
  health,
  now,
  canWrite,
  onSave,
}: {
  readonly item: OpenItem;
  readonly environmentId: EnvironmentId;
  readonly health: readonly OpenItemSourceHealth[];
  readonly now: Date;
  readonly canWrite: boolean;
  readonly onSave: (input: OpenItemUpdateInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const watch = item.watch;
  const [tasks] = useAtomValue(
    scheduledTasksListAtom(environmentIdsKey(open || watch ? [environmentId] : [])),
  );
  const sources =
    tasks && AsyncResult.isSuccess(tasks) ? openItemWatchSources(item, tasks.value.tasks) : [];
  const loading = !tasks || AsyncResult.isInitial(tasks);
  const source = watch && sources.find((entry) => watchKey(entry) === watchKey(watch));
  const failed =
    watch &&
    health.some(
      (entry) =>
        entry.scheduledTaskId === watch.scheduledTaskId &&
        openItemSourceRefKey(entry) === watch.sourceKey &&
        entry.consecutiveFailures > 0,
    );
  const save = async (input: OpenItemUpdateInput) => {
    if (saving) return;
    setSaving(true);
    const ok = await onSave(input);
    if (ok) setOpen(false);
    setSaving(false);
  };
  return (
    <>
      {canWrite ? (
        <Popover
          open={open}
          onOpenChange={(next) => {
            if (!saving) setOpen(next);
          }}
        >
          <PopoverTrigger render={<Button size="compact" variant="outline" />}>
            <BellPlusIcon aria-hidden />
            {gt({ context: "verb, schedule a reminder or watch for a change" })`Follow up`}
          </PopoverTrigger>
          <PopoverPopup width="md" align="start" aria-label={gt`Follow-up settings`}>
            {open ? (
              <FollowUpEditor
                item={item}
                now={now}
                sources={sources}
                loading={loading}
                saving={saving}
                onSave={save}
              />
            ) : null}
          </PopoverPopup>
        </Popover>
      ) : null}
      {item.checkBackAt || watch ? (
        <div className="order-last grid min-w-0 basis-full gap-1 wrap-anywhere text-xs text-muted-foreground">
          {item.checkBackAt ? (
            <time dateTime={item.checkBackAt}>
              {gt`Check back ${{ time: formatDateTimeTimestamp(item.checkBackAt, timestampFormat) }}`}
            </time>
          ) : null}
          {watch ? (
            <span>
              {source
                ? gt`Watching ${{ source: source.label }} for ${{ condition: watch.condition }}`
                : gt`Watching for ${{ condition: watch.condition }}`}
            </span>
          ) : null}
          {watch && !loading && (!source || failed) ? (
            <span className="text-warning-foreground">
              {!source
                ? gt`Watch source unavailable. Check the schedule.`
                : gt`The last check failed. This watch is still active.`}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function FollowUpEditor({
  item,
  now,
  sources,
  loading,
  saving,
  onSave,
}: {
  readonly item: OpenItem;
  readonly now: Date;
  readonly sources: WatchSources;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly onSave: (input: OpenItemUpdateInput) => Promise<void>;
}) {
  const gt = useGT();
  const [original] = useState(item);
  const initialTime = original.checkBackAt
    ? toDateTimeLocalValue(new Date(original.checkBackAt))
    : "";
  const initialSource = original.watch ? watchKey(original.watch) : "";
  const [time, setTime] = useState(initialTime);
  const [incomplete, setIncomplete] = useState(false);
  const [selected, setSelected] = useState(initialSource);
  const [condition, setCondition] = useState(original.watch?.condition ?? "");
  const [archive, setArchive] = useState(original.archivedAt != null);
  const changedTime = time !== initialTime;
  const checkBackAt = resolveCustomSnooze(
    { mode: "date", date: time.slice(0, 10), time: time.slice(11) },
    now,
  );
  const invalidTime =
    incomplete || (changedTime && time !== "" && (!checkBackAt || checkBackAt.startsWith("+")));
  const source = original.source
    ? sources[0]
    : sources.find((entry) => watchKey(entry) === selected);
  const trimmed = condition.trim();
  const changedWatch = selected !== initialSource || trimmed !== (original.watch?.condition ?? "");
  const watch =
    trimmed && source
      ? { scheduledTaskId: source.scheduledTaskId, sourceKey: source.sourceKey, condition: trimmed }
      : null;
  const invalidWatch = changedWatch && (trimmed !== "" || selected !== "") && !isWatch(watch);
  const canArchive = Boolean(
    (source || original.archivedAt) &&
    ((original.source && original.source.kind !== "custom") ||
      (changedWatch ? watch : original.watch)),
  );
  const archived = canArchive && archive;
  const changedArchive = archived !== (original.archivedAt != null);
  const stale = original.updatedAt !== item.updatedAt;
  const disabled =
    saving ||
    stale ||
    invalidTime ||
    invalidWatch ||
    !(changedTime || changedWatch || changedArchive);
  const save = () => {
    if (disabled) return;
    void onSave({
      id: original.id,
      expectedUpdatedAt: original.updatedAt,
      ...(changedTime ? { checkBackAt } : {}),
      ...(changedWatch ? { watch } : {}),
      ...(changedArchive ? { archived } : {}),
    });
  };
  return (
    <div className="grid min-w-0 gap-3 text-xs">
      <div className="grid gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <span className="font-medium">{gt`Check back (local time)`}</span>
          {time || incomplete ? (
            <InlineButton
              tone="muted"
              disabled={saving}
              onClick={() => {
                setTime("");
                setIncomplete(false);
              }}
            >
              {gt`Clear check-back`}
            </InlineButton>
          ) : null}
        </div>
        <Input
          size="sm"
          type="datetime-local"
          aria-label={gt`Check back (local time)`}
          min={toDateTimeLocalValue(now)}
          aria-invalid={invalidTime}
          value={time}
          readOnly={saving}
          onInput={(event) => setIncomplete(event.currentTarget.validity.badInput)}
          onChange={(event) => setTime(event.currentTarget.value)}
        />
        {invalidTime ? (
          <span role="alert" className="text-destructive">{gt`Choose a valid future time.`}</span>
        ) : null}
      </div>
      {sources.length || original.watch || selected || condition ? (
        <div className="grid min-w-0 gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="font-medium">{gt`Watch for`}</span>
            {condition || selected ? (
              <InlineButton
                tone="muted"
                disabled={saving}
                onClick={() => {
                  setCondition("");
                  setSelected("");
                  setArchive(false);
                }}
              >
                {gt`Stop watching`}
              </InlineButton>
            ) : null}
          </div>
          {original.source ? (
            <span className="wrap-anywhere text-muted-foreground">
              {source?.label ?? gt`Watch source unavailable`}
            </span>
          ) : (
            <Select
              value={selected}
              disabled={saving || sources.length === 0}
              onValueChange={(value) => setSelected(value ?? "")}
            >
              <SelectTrigger size="sm" aria-label={gt`Watch source`}>
                <SelectValue>
                  {source?.label ?? (selected ? gt`Watch source unavailable` : gt`Choose a source`)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="start">
                {sources.map((entry) => (
                  <SelectItem key={watchKey(entry)} value={watchKey(entry)}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )}
          {source || condition ? (
            <>
              <Input
                size="sm"
                aria-label={gt`Watch for`}
                placeholder={gt`Refund confirmed or CI passes`}
                value={condition}
                readOnly={saving || !source}
                maxLength={OPEN_ITEM_WATCH_MAX_LENGTH}
                aria-invalid={invalidWatch && condition !== ""}
                onChange={(event) => setCondition(event.currentTarget.value)}
              />
              {invalidWatch && condition !== "" ? (
                <p className="text-destructive">{gt`Choose an available source and enter what to watch for.`}</p>
              ) : (
                <p className="text-muted-foreground">{gt`Scheduled checks are read-only and stop after the first match.`}</p>
              )}
            </>
          ) : null}
        </div>
      ) : (
        <p className="text-muted-foreground">
          {loading ? gt`Loading watch sources…` : gt`No scheduled source is available to watch.`}
        </p>
      )}
      {canArchive ? (
        <label className="flex items-center gap-2">
          <Checkbox checked={archived} onCheckedChange={setArchive} disabled={saving} />
          {watch ? gt`Archive until a match` : gt`Archive until new activity`}
        </label>
      ) : original.archivedAt ? (
        <span>{gt`Stopping this watch will restore the item.`}</span>
      ) : null}
      {archived && time ? (
        <span className="text-muted-foreground">
          {gt`The item returns at check-back time if nothing changes first.`}
        </span>
      ) : !original.archivedAt &&
        original.snoozedUntil &&
        checkBackAt &&
        Date.parse(original.snoozedUntil) > Date.parse(checkBackAt) ? (
        <span className="text-muted-foreground">{gt`This check-back will wait until the snooze ends.`}</span>
      ) : null}
      {stale ? (
        <span role="alert">{gt`This item changed. Reopen the follow-up to use the latest version.`}</span>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <PopoverClose render={<Button size="compact" variant="ghost-muted" disabled={saving} />}>
          {gt`Cancel`}
        </PopoverClose>
        <Button size="compact" disabled={disabled} aria-busy={saving} onClick={save}>
          {gt`Save follow-up`}
        </Button>
      </div>
    </div>
  );
}
