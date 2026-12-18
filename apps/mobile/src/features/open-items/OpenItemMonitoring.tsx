import type { openItemWatchSources } from "@t3tools/client-runtime/state/open-items";
import {
  localSnoozeDate,
  localSnoozeTime,
  resolveCustomSnooze,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  OPEN_ITEM_WATCH_MAX_LENGTH,
  OpenItemWatch,
  type OpenItem,
  type OpenItemUpdateInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";

type Sources = ReturnType<typeof openItemWatchSources>;
type Update = (patch: Omit<OpenItemUpdateInput, "id">) => void;
const isWatch = Schema.is(OpenItemWatch);

interface EditorProps {
  readonly item: OpenItem;
  readonly busy: boolean;
  readonly onSave: Update;
  readonly onCancel: () => void;
}

function CheckBackEditor({ item, busy, onSave, onCancel }: EditorProps) {
  const gt = useGT();
  const [now, setNow] = useState(() => new Date());
  const initial = item.checkBackAt
    ? new Date(item.checkBackAt)
    : new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9);
  const [date, setDate] = useState(() => localSnoozeDate(initial));
  const [time, setTime] = useState(() => localSnoozeTime(initial));
  const checkBackAt = resolveCustomSnooze({ mode: "date", date, time }, now);
  const dateLabel = gt`Local date (YYYY-MM-DD)`;
  const timeLabel = gt`Local time (HH:mm)`;
  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap gap-2">
        {[
          { label: dateLabel, value: date, change: setDate, length: 10 },
          { label: timeLabel, value: time, change: setTime, length: 5 },
        ].map(({ label, value, change, length }) => (
          <View key={label} className="grow gap-1">
            <Text textRole="footnote" className="text-foreground-muted">
              {label}
            </Text>
            <TextInput
              accessibilityLabel={label}
              value={value}
              onChangeText={change}
              editable={!busy}
              maxLength={length}
              className="min-h-12 rounded-xl bg-input px-3 text-base text-foreground"
            />
          </View>
        ))}
      </View>
      {!checkBackAt ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {gt`Choose a date and time in the future.`}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          label={gt`Save check-back`}
          size="compact"
          tone="primary"
          disabled={busy || !checkBackAt}
          onPress={() => {
            const current = new Date();
            if (checkBackAt && Date.parse(checkBackAt) > current.getTime()) onSave({ checkBackAt });
            else setNow(current);
          }}
        />
        {item.checkBackAt ? (
          <Button
            label={gt`Cancel check-back`}
            size="compact"
            disabled={busy}
            onPress={() => onSave({ checkBackAt: null })}
          />
        ) : null}
        <Button
          label={item.checkBackAt ? gt`Discard edits` : gt`Cancel`}
          size="compact"
          tone="text"
          disabled={busy}
          onPress={onCancel}
        />
      </View>
    </View>
  );
}

function WatchEditor({
  item,
  sources,
  busy,
  onSave,
  onCancel,
}: EditorProps & { readonly sources: Sources }) {
  const gt = useGT();
  const [selection, setSelection] = useState(
    () => item.watch ?? (sources.length === 1 ? sources[0] : null),
  );
  const [condition, setCondition] = useState(item.watch?.condition ?? "");
  const selected = sources.find(
    (entry) =>
      entry.scheduledTaskId === selection?.scheduledTaskId &&
      entry.sourceKey === selection.sourceKey,
  );
  const watch = selected && {
    scheduledTaskId: selected.scheduledTaskId,
    sourceKey: selected.sourceKey,
    condition: condition.trim(),
  };
  const valid = isWatch(watch);
  return (
    <View className="gap-2">
      <Text textRole="footnote" className="text-foreground-muted">
        {gt`Watching stops after the first match.`}
      </Text>
      {sources.length > 0 ? (
        <ListSection title={gt`Sources`}>
          {sources.map((entry, index) => (
            <ListChoiceRow
              key={JSON.stringify([entry.scheduledTaskId, entry.sourceKey])}
              label={entry.label}
              selected={selected === entry}
              separated={index > 0}
              disabled={busy}
              onPress={() => setSelection(entry)}
            />
          ))}
        </ListSection>
      ) : null}
      {sources.length === 0 || (selection && !selected) ? (
        <Text accessibilityRole="alert" className="text-warning-foreground">
          {gt`Watch source unavailable. Check the schedule.`}
        </Text>
      ) : null}
      <TextInput
        accessibilityLabel={gt`Watch condition`}
        placeholder={gt`Watch condition`}
        placeholderTextColorClassName="accent-placeholder"
        value={condition}
        onChangeText={setCondition}
        editable={!busy && sources.length > 0}
        maxLength={OPEN_ITEM_WATCH_MAX_LENGTH}
        className="min-h-12 rounded-xl bg-input px-3 text-base text-foreground"
      />
      <View className="flex-row flex-wrap gap-2">
        <Button
          label={gt`Save watch`}
          size="compact"
          tone="primary"
          disabled={busy || !valid}
          onPress={() => valid && onSave({ watch })}
        />
        {!item.archivedAt ? (
          <Button
            label={gt`Watch and archive`}
            size="compact"
            disabled={busy || !valid}
            onPress={() => valid && onSave({ watch, archived: true })}
          />
        ) : null}
        <Button label={gt`Cancel`} size="compact" tone="text" disabled={busy} onPress={onCancel} />
      </View>
    </View>
  );
}

export function OpenItemMonitoring({
  item,
  sources,
  busy,
  onUpdate,
}: {
  readonly item: OpenItem;
  readonly sources: Sources;
  readonly busy: boolean;
  readonly onUpdate: Update;
}) {
  const gt = useGT();
  const [editor, setEditor] = useState<{ field: "check" | "watch"; item: OpenItem } | null>(null);
  const watch = item.watch;
  const save: Update = (patch) => {
    if (busy) return;
    onUpdate({ ...patch, expectedUpdatedAt: (editor?.item ?? item).updatedAt });
    setEditor(null);
  };
  const cancel = () => setEditor(null);
  return (
    <View className="gap-2">
      {editor?.field === "check" ? (
        <CheckBackEditor item={editor.item} busy={busy} onSave={save} onCancel={cancel} />
      ) : editor?.field === "watch" ? (
        <WatchEditor
          item={editor.item}
          sources={sources}
          busy={busy}
          onSave={save}
          onCancel={cancel}
        />
      ) : (
        <ListSection>
          <ListActionRow
            label={item.checkBackAt ? gt`Edit check-back` : gt`Set check-back`}
            icon="calendar.badge.clock"
            disabled={busy}
            onPress={() => setEditor({ field: "check", item })}
          />
          {watch || sources.length > 0 ? (
            <ListActionRow
              label={watch ? gt`Edit watch` : gt`Add watch`}
              icon="eye"
              disabled={busy}
              onPress={() => setEditor({ field: "watch", item })}
            />
          ) : null}
          {watch ? (
            <ListActionRow
              label={gt`Stop watching`}
              icon="eye.slash"
              disabled={busy}
              onPress={() => save({ watch: null, ...(item.archivedAt ? { archived: false } : {}) })}
            />
          ) : null}
        </ListSection>
      )}
    </View>
  );
}
