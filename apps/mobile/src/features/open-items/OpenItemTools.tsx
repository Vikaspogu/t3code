import { useAtomValue } from "@effect/atom-react";
import {
  getOpenItemRelationships,
  openItemDueAtFromLocalDate,
  openItemReminder,
  parseOpenItemCapture,
} from "@t3tools/client-runtime/state/open-items";
import { localSnoozeDate } from "@t3tools/client-runtime/state/thread-settled";
import {
  OPEN_ITEM_COUNTERPARTY_MAX_LENGTH,
  OPEN_ITEM_SEARCH_MAX_LENGTH,
  OPEN_ITEM_SEARCH_PAGE_SIZE,
  OPEN_ITEM_SOURCE_LABELS,
  OPEN_ITEM_TITLE_MAX_LENGTH,
  type EnvironmentId,
  type OpenItem,
  type OpenItemAddInput,
  type OpenItemRepeat,
  type OpenItemsLookupResult,
  type OpenItemUpdateInput,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

interface ToolProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly onClose: () => void;
  readonly isCurrent: () => boolean;
}

function useFrequencyLabels() {
  const gt = useGT();
  return { daily: gt`Daily`, weekly: gt`Weekly`, monthly: gt`Monthly`, yearly: gt`Yearly` };
}

function ItemForm({
  item,
  initialTitle,
  onSubmit,
  busy,
}: {
  readonly item?: OpenItem;
  readonly initialTitle?: string | undefined;
  readonly onSubmit: (input: OpenItemAddInput) => void;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const labels = useFrequencyLabels();
  const [title, setTitle] = useState(item?.title ?? initialTitle ?? "");
  const [direction, setDirection] = useState<OpenItem["direction"]>(item?.direction ?? "needs_me");
  const [person, setPerson] = useState(item?.counterparty ?? "");
  const originalDate = item?.dueAt ? localSnoozeDate(new Date(item.dueAt)) : "";
  const [date, setDate] = useState(originalDate);
  const [frequency, setFrequency] = useState<OpenItemRepeat["frequency"] | null>(
    item?.repeat?.frequency ?? null,
  );
  const [openedAt] = useState(() => new Date());
  const parsed = item ? null : parseOpenItemCapture(title, openedAt);
  const dueAt = item && date === originalDate ? item.dueAt : openItemDueAtFromLocalDate(date);
  const error =
    date && !dueAt
      ? gt`Enter a date as YYYY-MM-DD.`
      : frequency && !dueAt
        ? gt`Choose the first due date.`
        : null;
  return (
    <View className="gap-4">
      <TextInput
        autoFocus
        value={title}
        onChangeText={setTitle}
        editable={!busy}
        maxLength={OPEN_ITEM_TITLE_MAX_LENGTH}
        accessibilityLabel={gt`Title`}
        placeholder={gt`Title`}
        className="min-h-12 rounded-xl bg-input px-3 text-base text-foreground"
        placeholderTextColorClassName="accent-placeholder"
      />
      {parsed ? (
        <Button
          label={gt`Use suggested details`}
          size="compact"
          disabled={busy}
          onPress={() => {
            setTitle(parsed.title);
            if (parsed.dueDate) setDate(parsed.dueDate);
            if (parsed.counterparty) setPerson(parsed.counterparty);
            if (parsed.frequency) setFrequency(parsed.frequency);
            if (parsed.direction) setDirection(parsed.direction);
          }}
        />
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Chip
          label={gt`Needs you`}
          selected={direction === "needs_me"}
          disabled={busy}
          onPress={() => setDirection("needs_me")}
        />
        <Chip
          label={gt`Waiting on others`}
          selected={direction === "waiting_on_other"}
          disabled={busy}
          onPress={() => setDirection("waiting_on_other")}
        />
      </View>
      <TextInput
        value={person}
        onChangeText={setPerson}
        editable={!busy}
        maxLength={OPEN_ITEM_COUNTERPARTY_MAX_LENGTH}
        accessibilityLabel={gt`Person (optional)`}
        placeholder={gt`Person (optional)`}
        className="min-h-12 rounded-xl bg-input px-3 text-base text-foreground"
        placeholderTextColorClassName="accent-placeholder"
      />
      <TextInput
        value={date}
        onChangeText={setDate}
        editable={!busy}
        maxLength={10}
        accessibilityLabel={gt`Due date (YYYY-MM-DD)`}
        placeholder={gt`Due date (YYYY-MM-DD)`}
        className="min-h-12 rounded-xl bg-input px-3 text-base text-foreground"
        placeholderTextColorClassName="accent-placeholder"
      />
      <View className="flex-row flex-wrap gap-2">
        <Chip
          label={gt`Does not repeat`}
          selected={!frequency}
          disabled={busy}
          onPress={() => setFrequency(null)}
        />
        {(Object.keys(labels) as OpenItemRepeat["frequency"][]).map((value) => (
          <Chip
            key={value}
            label={labels[value]}
            selected={frequency === value}
            disabled={busy}
            onPress={() => setFrequency(value)}
          />
        ))}
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <Button
        label={item ? gt`Save` : gt`Add item`}
        fullWidth
        tone="primary"
        loading={busy}
        disabled={!title.trim() || !!error}
        onPress={() =>
          onSubmit({
            title: title.trim(),
            direction,
            dueAt,
            counterparty: person.trim() || null,
            repeat: frequency
              ? {
                  frequency,
                  timeZone:
                    item?.repeat && date === originalDate
                      ? item.repeat.timeZone
                      : Intl.DateTimeFormat().resolvedOptions().timeZone,
                }
              : null,
          })
        }
      />
    </View>
  );
}

export function OpenItemCapture({
  environmentId,
  environmentLabel,
  initialTitle,
  isCurrent,
  onClose,
}: ToolProps & { readonly initialTitle?: string | undefined }) {
  const gt = useGT();
  const add = useAtomCommand(serverEnvironment.addOpenItem, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const submit = async (input: OpenItemAddInput) => {
    if (!isCurrent() || pending.current) return;
    pending.current = true;
    setBusy(true);
    const result = await add({ environmentId, input });
    if (!isCurrent()) return;
    if (result._tag === "Success") {
      onClose();
      return;
    }
    pending.current = false;
    setBusy(false);
    Dialog.alert(gt`Could not add item`);
  };
  return (
    <Sheet title={gt`Add item`} onClose={onClose} dismissDisabled={busy}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-4"
      >
        <Text className="text-foreground-muted">{environmentLabel}</Text>
        <ItemForm
          initialTitle={initialTitle}
          busy={busy}
          onSubmit={(input) => void submit(input)}
        />
      </SheetScrollView>
    </Sheet>
  );
}

export function OpenItemRelated({
  item,
  items,
  busy,
  onUpdate,
}: {
  readonly item: OpenItem;
  readonly items: readonly OpenItem[];
  readonly busy: boolean;
  readonly onUpdate: ((patch: Omit<OpenItemUpdateInput, "id">) => void) | null;
}) {
  const gt = useGT();
  const labels = useFrequencyLabels();
  const [editing, setEditing] = useState<OpenItem | null>(null);
  const [search, setSearch] = useState<string | null>(null);
  const related = getOpenItemRelationships(item, items);
  const query = search?.trim().toLowerCase();
  const relatedIds = new Set(related.map((entry) => entry.item.id));
  const candidates = query
    ? items
        .filter(
          (other) =>
            other.id !== item.id &&
            !relatedIds.has(other.id) &&
            other.title.toLowerCase().includes(query),
        )
        .slice(0, 10)
    : [];
  const link = (other: OpenItem, related: boolean) =>
    onUpdate?.({ expectedUpdatedAt: item.updatedAt, link: { id: other.id, related } });
  const canEdit = onUpdate && !item.source && item.status === "open";
  return (
    <>
      {item.counterparty || item.repeat ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {[item.counterparty, item.repeat && labels[item.repeat.frequency]]
            .filter(Boolean)
            .join(" / ")}
        </Text>
      ) : null}
      {canEdit ? (
        <Button
          label={editing ? gt`Cancel` : gt`Edit`}
          size="compact"
          disabled={busy}
          onPress={() => setEditing(editing ? null : item)}
        />
      ) : null}
      {canEdit && editing ? (
        <ItemForm
          item={editing}
          busy={busy}
          onSubmit={({ direction, ...input }) => {
            onUpdate({
              ...input,
              expectedUpdatedAt: editing.updatedAt,
              ...(direction !== editing.direction ? { direction } : {}),
            });
            setEditing(null);
          }}
        />
      ) : null}
      {related.length > 0 || onUpdate ? (
        <ListSection title={gt`Related items`}>
          {related.map(({ item: other, suggested }) => (
            <View key={other.id} className="gap-2 px-4 py-3">
              <Text selectable>{other.title}</Text>
              {suggested ? (
                <Text textRole="footnote" className="text-foreground-muted">{gt`Suggested`}</Text>
              ) : null}
              {onUpdate ? (
                <View className="flex-row flex-wrap gap-2">
                  {suggested ? (
                    <Button
                      size="compact"
                      label={gt`Link`}
                      disabled={busy}
                      onPress={() => link(other, true)}
                    />
                  ) : null}
                  <Button
                    size="compact"
                    label={suggested ? gt`Not related` : gt`Unlink`}
                    disabled={busy}
                    onPress={() => link(other, false)}
                  />
                </View>
              ) : null}
            </View>
          ))}
          {onUpdate ? (
            <View className={search === null ? "" : "gap-2 px-4 py-3"}>
              <ListActionRow
                icon={search === null ? "link" : "xmark"}
                label={search === null ? gt`Link another item` : gt`Cancel`}
                onPress={() => setSearch(search === null ? "" : null)}
              />
              {search === null ? null : (
                <TextInput
                  value={search}
                  onChangeText={setSearch}
                  maxLength={OPEN_ITEM_SEARCH_MAX_LENGTH}
                  accessibilityLabel={gt`Search by title`}
                  placeholder={gt`Search by title`}
                  className="min-h-12 rounded-xl bg-input px-3 text-base text-foreground"
                  placeholderTextColorClassName="accent-placeholder"
                />
              )}
              {candidates.map((other) => (
                <View key={other.id} className="gap-2">
                  <Text>{other.title}</Text>
                  <Button
                    size="compact"
                    label={gt`Link`}
                    disabled={busy}
                    onPress={() => link(other, true)}
                  />
                </View>
              ))}
              {query && candidates.length === 0 ? <Text>{gt`No results`}</Text> : null}
            </View>
          ) : null}
        </ListSection>
      ) : null}
    </>
  );
}

export function OpenItemSearch({
  environmentId,
  environmentLabel,
  isCurrent,
  onClose,
  canLookup,
  onReopen,
  isPending,
}: ToolProps & {
  readonly canLookup: boolean;
  readonly onReopen: (item: OpenItem) => void;
  readonly isPending: (item: OpenItem) => boolean;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [text, setText] = useState("");
  const [local, setLocal] = useState(false);
  const [remote, setRemote] = useState<OpenItemsLookupResult | null>(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const query = text.trim();
  const canUpdate = useAtomValue(serverEnvironment.updateOpenItem.permissionAtom(environmentId));
  const lookup = useAtomCommand(serverEnvironment.lookupOpenItems, { reportFailure: false });
  const history = useEnvironmentQuery(
    local
      ? serverEnvironment.openItemsLive({ environmentId, input: { search: { query, offset } } })
      : null,
  );
  const snapshot =
    local && history.successResult?.value?.inboxFeatures ? history.successResult.value : null;
  const records = canLookup && remote?.status === "ok" ? remote.records : null;
  const next = records ? records.length > offset + OPEN_ITEM_SEARCH_PAGE_SIZE : snapshot?.hasMore;
  const reset = () => {
    setOffset(0);
    setRemote(null);
    setLocal(false);
  };
  const connected = async () => {
    if (!isCurrent() || !query || !canLookup || pending.current) return;
    pending.current = true;
    reset();
    setBusy(true);
    const result = await lookup({ environmentId, input: { query, confirmed: true } });
    if (!isCurrent()) return;
    pending.current = false;
    setBusy(false);
    setRemote(result._tag === "Success" ? result.value : { status: "failed" });
  };
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <Sheet title={gt`Search`} onClose={onClose}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-4"
      >
        <Text className="text-foreground-muted">{environmentLabel}</Text>
        <TextInput
          autoFocus
          value={text}
          editable={!busy}
          onChangeText={(value) => {
            reset();
            setText(value);
          }}
          maxLength={OPEN_ITEM_SEARCH_MAX_LENGTH}
          accessibilityLabel={gt`Search`}
          placeholder={gt`Search`}
          className="min-h-12 rounded-xl bg-input px-3 text-base text-foreground"
          placeholderTextColorClassName="accent-placeholder"
        />
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            tone="primary"
            label={gt`Search item history`}
            disabled={!query || busy}
            onPress={() => {
              reset();
              setLocal(true);
            }}
          />
          {canLookup ? (
            <Button
              size="compact"
              label={gt`Search connected sources`}
              loading={busy}
              disabled={!query}
              onPress={() => void connected()}
            />
          ) : null}
        </View>
        {local && history.isPending ? <Text>{gt`Loading open items…`}</Text> : null}
        {(local && (history.error || (history.successResult && !snapshot))) ||
        (canLookup && remote && remote.status !== "ok") ? (
          <Text accessibilityRole="alert" className="text-danger-foreground">
            {remote?.status === "unsupported"
              ? gt`No connected search is configured.`
              : gt`Search failed`}
          </Text>
        ) : null}
        {canLookup && remote?.status === "ok" && remote.partial ? (
          <Text accessibilityRole="alert" className="text-warning-foreground">
            {gt`Some results are missing.`} {remote.unavailableSources?.join(", ")}
          </Text>
        ) : null}
        {snapshot?.items.length === 0 || records?.length === 0 ? (
          <Text>{gt`No results`}</Text>
        ) : null}
        {snapshot?.items.slice(0, OPEN_ITEM_SEARCH_PAGE_SIZE).map((item) => {
          const label =
            item.source?.kind === "custom"
              ? item.source.label
              : item.source
                ? OPEN_ITEM_SOURCE_LABELS[item.source.kind]
                : "T3";
          const reminder = openItemReminder(item.source);
          return (
            <View className="gap-1" key={item.id}>
              <Text selectable className="font-t3-medium">
                {item.title}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {label} / {item.status === "done" ? gt`Done` : gt`Open`} /{" "}
                {format.format(Date.parse(item.updatedAt))}
              </Text>
              {reminder.text ? (
                <Text selectable textRole="footnote">
                  {reminder.text}
                </Text>
              ) : null}
              {reminder.deadline ? (
                <Text textRole="caption">{gt`Source deadline ${{ date: reminder.deadline }}`}</Text>
              ) : null}
              {canUpdate && item.status === "done" ? (
                <Button
                  size="compact"
                  label={gt`Reopen`}
                  disabled={isPending(item)}
                  onPress={() => onReopen(item)}
                />
              ) : null}
            </View>
          );
        })}
        {records?.slice(offset, offset + OPEN_ITEM_SEARCH_PAGE_SIZE).map((record) => (
          <View className="gap-1" key={record.id}>
            <Text selectable className="font-t3-medium">
              {record.title}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {[
                record.source,
                record.occurredAt && format.format(Date.parse(record.occurredAt)),
                record.cancelled && gt`Cancelled`,
              ]
                .filter(Boolean)
                .join(" / ")}
            </Text>
            {record.excerpt ? (
              <Text selectable textRole="footnote">
                {record.excerpt}
              </Text>
            ) : null}
          </View>
        ))}
        {next || offset > 0 ? (
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt`Previous`}
              disabled={offset === 0}
              onPress={() => setOffset(offset - OPEN_ITEM_SEARCH_PAGE_SIZE)}
            />
            <Button
              label={gt`Next`}
              disabled={!next}
              onPress={() => setOffset(offset + OPEN_ITEM_SEARCH_PAGE_SIZE)}
            />
          </View>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
