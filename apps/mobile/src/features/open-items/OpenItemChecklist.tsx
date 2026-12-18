import {
  openItemSuggestedChecklists,
  openItemChecklistFromSteps,
} from "@t3tools/client-runtime/state/open-items";
import {
  OPEN_ITEM_CHECKLIST_MAX_STEPS,
  OPEN_ITEM_NOTES_MAX_LENGTH,
  OPEN_ITEM_STEP_MAX_LENGTH,
  OpenItemChecklist,
  type OpenItem,
  type OpenItemChecklistAction,
  type OpenItemChecklistTemplate,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { TextInput, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { RowPressable } from "../../components/ui/RowPressable";

const isChecklist = Schema.is(OpenItemChecklist);

function editableSteps(steps: OpenItemChecklist["steps"]) {
  return steps.map((step, id) => ({ ...step, id }));
}

function Checkbox({
  label,
  checked,
  disabled,
  onPress,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <RowPressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={onPress}
      className="min-h-[44px] flex-row items-center gap-3 py-2 android:min-h-[48px]"
    >
      <SymbolView
        name={checked ? "checkmark.circle" : "circle"}
        size={22}
        tintColorClassName={checked ? "accent-adaptive-emerald-800-300" : "accent-icon-muted"}
      />
      <Text className="flex-1">{label}</Text>
    </RowPressable>
  );
}

export function ItemChecklist({
  checklist,
  suggestions,
  busy,
  onChange,
  onEdit,
}: {
  readonly checklist: OpenItem["checklist"];
  readonly suggestions: readonly OpenItemChecklistAction[];
  readonly busy: boolean;
  readonly onChange?: (checklist: OpenItemChecklist) => void;
  readonly onEdit?: (steps: readonly string[]) => void;
}) {
  const gt = useGT();
  if (!checklist) {
    return onEdit ? (
      <ListSection>
        {suggestions.map((action) => (
          <ListActionRow
            key={action.id}
            icon="list.number"
            label={action.label}
            disabled={busy}
            onPress={() => onEdit(action.steps)}
          />
        ))}
        <ListActionRow
          icon="list.number"
          label={gt`Add checklist`}
          disabled={busy}
          onPress={() => onEdit([])}
        />
      </ListSection>
    ) : null;
  }
  return (
    <ListSection title={gt`Checklist`}>
      <View className="gap-1 px-4 py-2">
        {checklist.steps.map((step, index) => (
          <Checkbox
            key={JSON.stringify([step.title, index])}
            label={step.title}
            checked={step.done}
            disabled={busy || !onChange}
            onPress={() =>
              onChange?.({
                ...checklist,
                steps: checklist.steps.map((entry, i) =>
                  i === index ? { ...entry, done: !entry.done } : entry,
                ),
              })
            }
          />
        ))}
        {checklist.notes ? (
          <Text selectable textRole="footnote" className="py-2 text-foreground-secondary">
            {checklist.notes}
          </Text>
        ) : null}
        {onEdit ? (
          <Button
            size="compact"
            label={gt`Edit checklist`}
            disabled={busy}
            onPress={() => onEdit([])}
          />
        ) : null}
      </View>
    </ListSection>
  );
}

export function ChecklistEditor({
  original,
  initialSteps,
  templates,
  stale,
  busy,
  onSave,
  onCancel,
}: {
  readonly original: OpenItem;
  readonly initialSteps: readonly string[];
  readonly templates: readonly OpenItemChecklistTemplate[];
  readonly stale: boolean;
  readonly busy: boolean;
  readonly onSave: (checklist: OpenItemChecklist | null) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [steps, setSteps] = useState(() =>
    editableSteps(
      (original.checklist ?? openItemChecklistFromSteps(initialSteps.length ? initialSteps : [""]))
        .steps,
    ),
  );
  const nextId = useRef(OPEN_ITEM_CHECKLIST_MAX_STEPS);
  const [notes, setNotes] = useState(original.checklist?.notes ?? "");
  const [reusable, setReusable] = useState(original.checklist?.reusable === true);
  const [clearing, setClearing] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const draft = {
    steps: steps.map(({ title, done }) => ({ title: title.trim(), done })),
    ...(notes.trim() ? { notes: notes.trim() } : {}),
    ...(reusable ? { reusable: true } : {}),
  };
  const existing = steps.length === 1 && !steps[0]?.title ? [] : steps;
  const locked = busy || stale || clearing;
  const available = showTemplates
    ? [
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
        ...templates
          .filter((entry) => entry.id !== original.id)
          .map((entry) => ({ ...entry, id: "saved:" + entry.id })),
      ]
    : [];
  return (
    <ListSection title={gt`Checklist`}>
      <View className="gap-3 px-4 py-3">
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            label={showTemplates ? gt`Cancel` : gt`Use template`}
            disabled={
              locked || (!showTemplates && existing.length >= OPEN_ITEM_CHECKLIST_MAX_STEPS)
            }
            onPress={() => setShowTemplates(!showTemplates)}
          />
          {available.map((template) => (
            <Button
              key={template.id}
              size="compact"
              label={template.title}
              disabled={
                locked || existing.length + template.steps.length > OPEN_ITEM_CHECKLIST_MAX_STEPS
              }
              onPress={() => {
                const fresh = openItemChecklistFromSteps(template.steps);
                setSteps([
                  ...existing,
                  ...fresh.steps.map((step) => ({ ...step, id: nextId.current++ })),
                ]);
                setShowTemplates(false);
              }}
            />
          ))}
        </View>
        {steps.map((step, index) => {
          const label = gt`Step ${{ number: index + 1 }}`;
          return (
            <View key={step.id} className="flex-row items-center gap-2">
              <TextInput
                accessibilityLabel={label}
                placeholder={label}
                placeholderTextColorClassName="accent-placeholder"
                value={step.title}
                editable={!locked}
                onChangeText={(title) =>
                  setSteps((current) =>
                    current.map((entry) => (entry.id === step.id ? { ...entry, title } : entry)),
                  )
                }
                maxLength={OPEN_ITEM_STEP_MAX_LENGTH}
                className="min-h-[44px] min-w-0 flex-1 rounded-xl bg-input px-3 text-base text-foreground android:min-h-[48px]"
              />
              {steps.length > 1 ? (
                <RowPressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Remove step ${{ number: index + 1 }}`}
                  disabled={locked}
                  onPress={() => setSteps(steps.filter((_, position) => position !== index))}
                  className="size-[44px] items-center justify-center rounded-full android:size-[48px]"
                >
                  <SymbolView name="xmark" size={16} tintColorClassName="accent-icon-muted" />
                </RowPressable>
              ) : null}
            </View>
          );
        })}
        {steps.length < OPEN_ITEM_CHECKLIST_MAX_STEPS ? (
          <Button
            size="compact"
            label={gt`Add step`}
            disabled={locked || steps.some((step) => !step.title.trim())}
            onPress={() => setSteps([...steps, { id: nextId.current++, title: "", done: false }])}
          />
        ) : null}
        <TextInput
          multiline
          accessibilityLabel={gt`Notes`}
          placeholder={gt`Save a shortlist or evidence`}
          placeholderTextColorClassName="accent-placeholder"
          value={notes}
          onChangeText={setNotes}
          editable={!locked}
          maxLength={OPEN_ITEM_NOTES_MAX_LENGTH}
          className="min-h-24 rounded-xl bg-input px-3 py-2 text-base text-foreground"
        />
        <View>
          <Checkbox
            label={gt`Use as template`}
            checked={reusable}
            disabled={locked}
            onPress={() => setReusable(!reusable)}
          />
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`Save the item title and steps on this machine. Notes and progress stay with this item.`}
          </Text>
        </View>
        {stale ? (
          <Text accessibilityRole="alert" className="text-warning-foreground">
            {gt`This item changed. Copy your edits before reloading.`}
          </Text>
        ) : null}
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            tone="primary"
            label={gt`Save checklist`}
            disabled={locked || !isChecklist(draft)}
            onPress={() => onSave(draft)}
          />
          <Button
            size="compact"
            label={clearing ? gt`Cancel` : gt`Discard edits`}
            disabled={busy}
            onPress={() => (clearing ? setClearing(false) : onCancel())}
          />
          {original.checklist ? (
            <Button
              size="compact"
              tone={clearing ? "danger" : "text"}
              label={clearing ? gt`Confirm clear` : gt`Clear checklist`}
              disabled={busy || stale}
              onPress={() => (clearing ? onSave(null) : setClearing(true))}
            />
          ) : null}
        </View>
      </View>
    </ListSection>
  );
}
