import type { EnvironmentId, OpenItem, OpenItemUpdateInput } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ListChecksIcon, Undo2Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { type OpenItemActions, OpenItemSnoozeMenu } from "./OpenItemsShared";

export interface OpenItemSelection {
  readonly canSelect: (item: OpenItem) => boolean;
  readonly checked: (item: OpenItem) => boolean;
  readonly toggle: (item: OpenItem) => void;
  readonly busy: boolean;
}

export function useOpenItemSelection(
  owner: EnvironmentId | undefined,
  items: readonly OpenItem[],
  itemEnvironmentById: ReadonlyMap<OpenItem["id"], EnvironmentId>,
  actions: OpenItemActions,
) {
  const gt = useGT();
  const [selection, setSelection] = useState<ReadonlyMap<OpenItem["id"], string> | null>(null);
  const [undo, setUndo] = useState<{
    readonly owner: EnvironmentId;
    readonly inputs: readonly OpenItemUpdateInput[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const writable = (id: OpenItem["id"]) =>
    owner !== undefined && itemEnvironmentById.get(id) === owner && actions.canWriteItem(id);
  const eligible = items.filter(
    (item) =>
      item.status === "open" &&
      item.repeat == null &&
      item.checkBackAt == null &&
      item.watch == null &&
      item.archivedAt == null &&
      item.attentionAt == null &&
      item.inProgressAt == null &&
      item.workThreadId == null &&
      item.workRevision == null &&
      writable(item.id),
  );
  const canSelect = (item: OpenItem) => eligible.includes(item);
  const checked = (item: OpenItem) => selection?.get(item.id) === item.updatedAt;
  const picked = eligible.filter(checked);
  const cancel = () => {
    setSelection(null);
    setSnoozeOpen(false);
  };
  const toggle = (item: OpenItem) => {
    if (busy || !canSelect(item)) return;
    const next = new Map(picked.map((row) => [row.id, row.updatedAt]));
    if (checked(item)) next.delete(item.id);
    else next.set(item.id, item.updatedAt);
    setSelection(next);
  };
  const apply = async (snoozedUntil?: string) => {
    if (busy || owner === undefined || !picked.length) return;
    setBusy(true);
    setSnoozeOpen(false);
    const inputs: OpenItemUpdateInput[] = [];
    const update = async () => {
      for (const item of picked) {
        await actions.update(
          {
            id: item.id,
            expectedUpdatedAt: item.updatedAt,
            ...(snoozedUntil === undefined ? { status: "done" } : { snoozedUntil }),
          },
          (result) => {
            inputs.push({
              id: item.id,
              expectedUpdatedAt: result.updatedAt,
              ...(snoozedUntil === undefined
                ? { status: "open" }
                : { snoozedUntil: item.snoozedUntil }),
            });
          },
        );
      }
    };
    await update().finally(() => {
      if (inputs.length) setUndo({ owner, inputs });
      cancel();
      setBusy(false);
    });
  };
  const restore = async () => {
    if (busy || !undo || undo.owner !== owner) return;
    setBusy(true);
    const update = async () => {
      for (const input of undo.inputs) {
        if (writable(input.id)) await actions.update(input);
      }
    };
    await update().finally(() => {
      setUndo(null);
      setBusy(false);
    });
  };

  const active = selection !== null;
  const rowSelection: OpenItemSelection | null = active
    ? { canSelect, checked, toggle, busy }
    : null;
  const trigger =
    eligible.length || active ? (
      <Button
        size="icon-xs"
        variant={active ? "outline" : "ghost-muted"}
        aria-label={gt`Select items`}
        aria-pressed={active}
        title={gt`Select items`}
        disabled={busy}
        onClick={() => {
          if (active) cancel();
          else setSelection(new Map());
        }}
      >
        <ListChecksIcon aria-hidden />
      </Button>
    ) : null;
  const toolbar = active ? (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-5 py-1.5 text-xs">
      <Checkbox
        disabled={busy || !eligible.length}
        aria-label={gt`Select page`}
        checked={eligible.length > 0 && picked.length === eligible.length}
        indeterminate={picked.length > 0 && picked.length < eligible.length}
        onCheckedChange={(value) =>
          setSelection(new Map(value ? eligible.map((item) => [item.id, item.updatedAt]) : []))
        }
      />
      <span
        className="me-auto tabular-nums"
        role="status"
      >{gt`${{ count: picked.length }} selected`}</span>
      <Button
        size="compact"
        variant="outline"
        disabled={busy || !picked.length}
        onClick={() => void apply()}
      >{gt`Mark done`}</Button>
      {picked.length > 0 && !busy ? (
        <OpenItemSnoozeMenu
          environmentId={owner ?? null}
          open={snoozeOpen}
          onOpenChange={setSnoozeOpen}
          onSnooze={(until) => void apply(until)}
        />
      ) : null}
      <Button
        size="compact"
        variant="ghost-muted"
        disabled={busy}
        onClick={cancel}
      >{gt`Cancel`}</Button>
    </div>
  ) : undo && undo.owner === owner ? (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b px-5 py-1.5 text-xs">
      <span role="status">{gt`${{ count: undo.inputs.length }} updated`}</span>
      <Button size="compact" variant="ghost" disabled={busy} onClick={() => void restore()}>
        <Undo2Icon aria-hidden />
        {gt`Undo`}
      </Button>
      <Button
        size="compact"
        variant="ghost-muted"
        disabled={busy}
        onClick={() => setUndo(null)}
      >{gt`Close`}</Button>
    </div>
  ) : null;

  const handleKey = (key: string, item: OpenItem) => {
    if (key === "x" && canSelect(item)) toggle(item);
    else if (active && key === "e") void apply();
    else if (active && key === "s") setSnoozeOpen(!busy && picked.length > 0);
    else return false;
    return true;
  };
  return { rowSelection, trigger, toolbar, cancel, handleKey };
}
