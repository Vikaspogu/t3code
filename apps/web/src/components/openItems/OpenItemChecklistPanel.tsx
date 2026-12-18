import {
  openItemSuggestedChecklists,
  openItemChecklistFromSteps,
  openItemChecklistProgress,
} from "@t3tools/client-runtime/state/open-items";
import {
  OPEN_ITEM_CHECKLIST_MAX_STEPS,
  OPEN_ITEM_NOTES_MAX_LENGTH,
  OPEN_ITEM_STEP_MAX_LENGTH,
  type OpenItem,
  OpenItemChecklist,
  type OpenItemChecklistAction,
  type OpenItemChecklistTemplate,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ListChecksIcon, PencilIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Textarea } from "../ui/textarea";
import type { OpenItemActions } from "./OpenItemsShared";

const validChecklist = Schema.is(OpenItemChecklist);

export function OpenItemChecklistProgress({
  checklist,
}: {
  readonly checklist: OpenItemChecklist;
}) {
  const gt = useGT();
  const { completed, total } = openItemChecklistProgress(checklist);
  return (
    <span className="inline-flex items-center gap-1 text-muted-foreground tabular-nums">
      <ListChecksIcon aria-hidden className="size-3.5" />
      <span aria-hidden>
        {completed}/{total}
      </span>
      <span className="sr-only">{gt`${{ completed }} of ${{ total }} steps complete`}</span>
    </span>
  );
}

export function OpenItemChecklistPanel({
  item,
  suggestions,
  templates,
  canEdit,
  onSave,
}: {
  readonly item: OpenItem;
  readonly suggestions: readonly OpenItemChecklistAction[];
  readonly templates: readonly OpenItemChecklistTemplate[];
  readonly canEdit: boolean;
  readonly onSave: OpenItemActions["update"];
}) {
  const gt = useGT();
  const [editing, setEditing] = useState<readonly string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const checklist = item.checklist;
  const save = async (next: OpenItemChecklist | null, expectedUpdatedAt: string) => {
    if (!canEdit || saving || item.updatedAt !== expectedUpdatedAt) return;
    setSaving(true);
    const ok = await onSave({ id: item.id, expectedUpdatedAt, checklist: next });
    if (ok) setEditing(null);
    setSaving(false);
  };
  if (canEdit && editing) {
    return (
      <ChecklistEditor
        item={item}
        initialSteps={editing}
        saving={saving}
        templates={templates}
        onCancel={() => setEditing(null)}
        onSave={save}
      />
    );
  }
  if (!checklist) {
    return canEdit ? (
      <>
        {suggestions.map((action) => (
          <Button
            key={action.id}
            size="compact"
            variant="outline"
            disabled={saving}
            onClick={() => setEditing(action.steps)}
          >
            <ListChecksIcon aria-hidden />
            {action.label}
          </Button>
        ))}
        <Button size="compact" variant="outline" disabled={saving} onClick={() => setEditing([])}>
          <ListChecksIcon aria-hidden />
          {gt`Add checklist`}
        </Button>
      </>
    ) : null;
  }

  return (
    <section className="order-last grid min-w-0 basis-full gap-1 pt-2 text-xs">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{gt`Checklist`}</h3>
        <OpenItemChecklistProgress checklist={checklist} />
        {checklist.reusable ? <span className="text-muted-foreground">{gt`Template`}</span> : null}
        {canEdit ? (
          <Button
            className="ms-auto"
            variant="ghost-muted"
            size="xs"
            disabled={saving}
            onClick={() => setEditing([])}
          >
            <PencilIcon aria-hidden />
            {gt`Edit checklist`}
          </Button>
        ) : null}
      </div>
      {checklist.steps.map((step, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- Step titles can repeat. Only the editor can reorder steps and it has its own row keys.
        <label key={`${index}:${step.title}`} className="flex min-w-0 items-start gap-2 py-0.5">
          <Checkbox
            disabled={!canEdit || saving}
            checked={step.done}
            onCheckedChange={(done) => {
              const steps = checklist.steps.map((entry, i) =>
                i === index ? { ...entry, done } : entry,
              );
              void save({ ...checklist, steps }, item.updatedAt);
            }}
          />
          <span
            className={
              step.done ? "wrap-anywhere text-muted-foreground line-through" : "wrap-anywhere"
            }
          >
            {step.title}
          </span>
        </label>
      ))}
      {checklist.notes ? (
        <p className="mt-1 wrap-anywhere whitespace-pre-wrap leading-relaxed text-muted-foreground">
          {checklist.notes}
        </p>
      ) : null}
    </section>
  );
}

function ChecklistEditor({
  item,
  initialSteps,
  templates,
  saving,
  onCancel,
  onSave,
}: {
  readonly item: OpenItem;
  readonly initialSteps: readonly string[];
  readonly templates: readonly OpenItemChecklistTemplate[];
  readonly saving: boolean;
  readonly onCancel: () => void;
  readonly onSave: (next: OpenItemChecklist | null, expectedUpdatedAt: string) => Promise<void>;
}) {
  const gt = useGT();
  const [original] = useState(item);
  const messages = useMessages();
  const [steps, setSteps] = useState(() =>
    (
      original.checklist ?? openItemChecklistFromSteps(initialSteps.length ? initialSteps : [""])
    ).steps.map((step, index) => ({
      ...step,
      key: String(index),
    })),
  );
  const [notes, setNotes] = useState(original.checklist?.notes ?? "");
  const [reusable, setReusable] = useState(original.checklist?.reusable ?? false);
  const [clearing, setClearing] = useState(false);
  const stale = original.updatedAt !== item.updatedAt;
  const locked = saving || stale || clearing;
  const next = {
    steps: steps.map(({ title, done }) => ({ title: title.trim(), done })),
    ...(notes.trim() ? { notes: notes.trim() } : {}),
    ...(reusable ? { reusable } : {}),
  };
  const starters = [
    ...openItemSuggestedChecklists(original.title, messages),
    {
      id: "trip",
      title: gt`Trip plan`,
      steps: [
        gt`Set dates, budget and preferences`,
        gt`Compare routes and places to stay`,
        gt`Save a shortlist and decide`,
        gt`Link confirmations and verify the itinerary`,
      ],
    },
    {
      id: "rollout",
      title: gt`Rollout`,
      steps: [
        gt`Define scope and a rollback plan`,
        gt`Review the change and CI results`,
        gt`Confirm approval to proceed`,
        gt`Verify the rollout and record evidence`,
      ],
    },
  ];
  const existing = steps.length === 1 && steps[0]?.title === "" ? [] : steps;
  const canAdd = !locked && steps.length < OPEN_ITEM_CHECKLIST_MAX_STEPS;
  const add = () => setSteps([...steps, { title: "", done: false, key: randomUUID() }]);
  return (
    <div
      className="order-last grid min-w-0 basis-full gap-2.5 pt-2 text-xs"
      data-open-item-checklist-editor=""
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{gt`Checklist`}</h3>
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="outline" disabled={!canAdd} />}>
            {gt`Use template`}
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {[...starters, ...templates.filter((entry) => entry.id !== item.id)].map((template) => (
              <MenuItem
                key={template.id}
                disabled={existing.length + template.steps.length > OPEN_ITEM_CHECKLIST_MAX_STEPS}
                onClick={() => {
                  const fresh = openItemChecklistFromSteps(template.steps);
                  setSteps([
                    ...existing,
                    ...fresh.steps.map((step) => ({ ...step, key: randomUUID() })),
                  ]);
                }}
              >
                <span className="max-w-64 truncate">{template.title}</span>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </div>
      <div className="grid gap-1.5">
        {steps.map((step, index) => (
          <div key={step.key} className="flex min-w-0 items-center gap-1.5">
            <Input
              autoFocus={index === 0 || step.title === ""}
              size="compact"
              aria-label={gt`Step ${{ number: index + 1 }}`}
              value={step.title}
              readOnly={locked}
              maxLength={OPEN_ITEM_STEP_MAX_LENGTH}
              onChange={(event) => {
                const title = event.currentTarget.value;
                setSteps(steps.map((entry) => (entry === step ? { ...entry, title } : entry)));
              }}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  canAdd &&
                  !event.nativeEvent.isComposing &&
                  index === steps.length - 1 &&
                  step.title.trim()
                ) {
                  event.preventDefault();
                  add();
                }
              }}
            />
            <Button
              size="icon-xs"
              variant="ghost-destructive"
              aria-label={gt`Remove step ${{ number: index + 1 }}`}
              disabled={locked}
              onClick={() => setSteps(steps.filter((entry) => entry !== step))}
            >
              <XIcon aria-hidden />
            </Button>
          </div>
        ))}
        <Button
          className="justify-self-start"
          size="xs"
          variant="ghost-muted"
          disabled={!canAdd}
          onClick={add}
        >
          <PlusIcon aria-hidden />
          {gt`Add step`}
        </Button>
      </div>
      <label className="grid min-w-0 gap-1">
        {gt`Notes`}
        <Textarea
          size="sm"
          rows={2}
          aria-label={gt`Notes`}
          readOnly={locked}
          maxLength={OPEN_ITEM_NOTES_MAX_LENGTH}
          value={notes}
          placeholder={gt`Save a shortlist or evidence`}
          onChange={(event) => setNotes(event.currentTarget.value)}
        />
      </label>
      <label className="flex items-center gap-2">
        <Checkbox checked={reusable} onCheckedChange={setReusable} disabled={locked} />
        {gt`Use as template`}
      </label>
      {reusable ? (
        <p className="text-muted-foreground">{gt`Save the item title and steps on this machine. Notes and progress stay with this item.`}</p>
      ) : null}
      {stale && !saving ? (
        <p role="alert">{gt`This item changed. Copy your edits before canceling, then reopen the checklist.`}</p>
      ) : null}
      {clearing ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="me-auto">
            {original.checklist?.reusable
              ? gt`Remove all steps, notes and the saved template?`
              : gt`Remove all steps and notes?`}
          </span>
          <Button
            autoFocus
            size="compact"
            variant="ghost-muted"
            disabled={saving}
            onClick={() => setClearing(false)}
          >
            {gt`Cancel`}
          </Button>
          <Button
            size="compact"
            variant="destructive"
            disabled={saving || stale}
            onClick={() => void onSave(null, original.updatedAt)}
          >
            {gt`Confirm clear`}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap justify-end gap-2">
          {original.checklist ? (
            <Button
              className="me-auto"
              size="compact"
              variant="ghost-destructive"
              disabled={locked}
              onClick={() => setClearing(true)}
            >
              {gt`Clear checklist`}
            </Button>
          ) : null}
          <Button size="compact" variant="ghost-muted" disabled={saving} onClick={onCancel}>
            {gt`Cancel`}
          </Button>
          <Button
            size="compact"
            aria-busy={saving}
            disabled={locked || !validChecklist(next)}
            onClick={() => void onSave(next, original.updatedAt)}
          >
            {gt`Save checklist`}
          </Button>
        </div>
      )}
    </div>
  );
}
