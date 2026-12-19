import { openItemRuleKey as identity, type EnvironmentId, type OpenItem } from "@t3tools/contracts";
import { Schema } from "effect";
import { useGT } from "gt-react";
import { ListFilterIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  OPEN_ITEM_SOURCE_NAMES,
  OpenItemPriorityRules,
  openItemPrioritySuggestions,
  openItemRuleScope,
  previewOpenItemRule,
  type OpenItemPriority,
  type OpenItemPriorityOverrides,
  type OpenItemPriorityRule,
} from "./openItemsBoard.logic";

type Rules = readonly OpenItemPriorityRule[];
const valid = Schema.is(OpenItemPriorityRules);

export function OpenItemRules({
  environmentId,
  items,
  now,
  overrides,
  rules,
  canEdit,
  synced,
  saveRules,
}: {
  readonly environmentId: EnvironmentId;
  readonly items: readonly OpenItem[];
  readonly now: Date;
  readonly overrides: OpenItemPriorityOverrides;
  readonly rules: Rules;
  readonly canEdit: boolean;
  readonly synced: boolean;
  readonly saveRules: (next: Rules) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<{
    original?: OpenItemPriorityRule;
    value: OpenItemPriorityRule;
  } | null>(null);
  const [undo, setUndo] = useState<{ before: Rules; after: string } | null>(null);
  const local = rules.filter((r) => r.environmentId === environmentId);
  const scopes = new Map<string, string>();
  for (const item of items) {
    const source = item.source;
    const name = source
      ? source.kind === "custom"
        ? source.label
        : OPEN_ITEM_SOURCE_NAMES[source.kind]
      : gt`T3 agent`;
    scopes.set(openItemRuleScope(item), name);
  }
  const label = (scope: string) => {
    const name = scopes.get(scope);
    if (!name) return gt`Source unavailable`;
    if ([...scopes.values()].filter((n) => n === name).length === 1) return name;
    const task = items.find((i) => openItemRuleScope(i) === scope)?.source?.scheduledTaskId;
    return task ? name + " / " + task.slice(-8) : name;
  };
  const bands = {
    now: gt({ context: "priority band, urgent" })`Now`,
    today: gt({ context: "priority band, normal" })`Today`,
    low: gt({ context: "priority band, low" })`Can wait`,
    upcoming: gt`Upcoming`,
    undated: gt`Undated`,
  };
  const priorities: readonly OpenItemPriority[] = ["now", "today", "low"];
  const defaultScope = scopes.keys().next().value;
  const suggestions = openItemPrioritySuggestions(items, environmentId, now, overrides).filter(
    (s) => !local.some((r) => identity(r) === identity(s)),
  );
  const original = draft?.original;
  const replacing = original && local.find((r) => identity(r) === identity(original));
  const candidate = draft && { ...draft.value, phrase: draft.value.phrase.trim(), enabled: true };
  const duplicate =
    candidate && local.some((r) => r !== replacing && identity(r) === identity(candidate));
  const stale = original && JSON.stringify(replacing) !== JSON.stringify(original);
  const preview =
    candidate && !duplicate && !stale && scopes.has(candidate.scope) && valid([candidate])
      ? previewOpenItemRule(items, now, overrides, rules, candidate, replacing)
      : null;
  const apply = (next: Rules, revert = false) => {
    if (!canEdit || !valid(next)) return;
    saveRules(next);
    setUndo(revert ? null : { before: rules, after: JSON.stringify(next) });
    setDraft(null);
  };
  const description = synced
    ? gt`Rules apply on all devices connected to this environment. The newest match wins. Manual priorities and deadlines due today or earlier take precedence. Alerts stay unchanged.`
    : gt`Rules group matching titles on this device. The newest match wins. Manual priorities and deadlines due today or earlier take precedence. Alerts stay unchanged.`;
  const newRule =
    canEdit && !draft && defaultScope ? (
      <Button
        size="compact"
        variant="outline"
        onClick={() =>
          setDraft({
            value: {
              environmentId,
              scope: defaultScope,
              phrase: "",
              priority: "today",
              enabled: true,
            },
          })
        }
      >
        <PlusIcon aria-hidden />
        {gt`New rule`}
      </Button>
    ) : null;
  if (!local.length && !suggestions.length && !draft && !undo) {
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <ListFilterIcon aria-hidden />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>{gt`Priority rules`}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
        {newRule}
      </Empty>
    );
  }
  return (
    <section className="grid min-w-0 gap-3 text-sm" aria-label={gt`Priority rules`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{gt`Priority rules`}</h3>
        {canEdit && undo && JSON.stringify(rules) === undo.after ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => apply(undo.before, true)}
          >{gt`Undo`}</Button>
        ) : null}
        {newRule}
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
      {canEdit && draft ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap gap-2">
            <Select
              value={draft.value.scope}
              onValueChange={(scope) => {
                if (scope && scopes.has(scope))
                  setDraft({ ...draft, value: { ...draft.value, scope } });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Source`}>
                <SelectValue>{label(draft.value.scope)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {[...scopes.keys()].map((scope) => (
                  <SelectItem key={scope} value={scope}>
                    {label(scope)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Select
              value={draft.value.priority}
              onValueChange={(value) => {
                const priority = priorities.find((p) => p === value);
                if (priority) setDraft({ ...draft, value: { ...draft.value, priority } });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Priority`}>
                <SelectValue>{bands[draft.value.priority]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {priorities.map((p) => (
                  <SelectItem key={p} value={p}>
                    {bands[p]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <Input
            autoFocus
            aria-label={gt`Title contains`}
            placeholder={gt`Title contains`}
            maxLength={80}
            value={draft.value.phrase}
            onChange={(e) =>
              setDraft({ ...draft, value: { ...draft.value, phrase: e.target.value } })
            }
          />
          <p role="status" className="text-xs text-muted-foreground">
            {stale
              ? gt`This rule changed. Reopen it to review the latest version.`
              : duplicate
                ? gt`A rule already uses this phrase for this source.`
                : !preview
                  ? gt`Choose a source and enter at least two characters.`
                  : !valid(preview.next)
                    ? gt`Remove a rule before adding another.`
                    : gt`Preview on recent items, including completed ones. Showing ${{ shown: preview.examples.length }} of ${{ total: preview.total }} priority changes.`}
          </p>
          {preview?.examples.length ? (
            <ul className="max-h-44 divide-y overflow-y-auto text-xs">
              {preview.examples.map(({ item, before, after }) => (
                <li className="flex items-baseline justify-between gap-3 py-2" key={item.id}>
                  <span className="min-w-0 wrap-anywhere">{item.title}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {bands[before]} → {bands[after]}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setDraft(null)}>{gt`Cancel`}</Button>
            <Button
              size="sm"
              disabled={!preview || !valid(preview.next)}
              onClick={() => {
                if (preview) apply(preview.next);
              }}
            >{gt`Apply rule`}</Button>
          </div>
        </div>
      ) : (
        <>
          {!defaultScope ? <p>{gt`Rules become available when this machine has items.`}</p> : null}
          {canEdit && suggestions.length ? (
            <div className="grid gap-1">
              <h4 className="text-xs text-muted-foreground">{gt`Suggested from repeated priority choices`}</h4>
              {suggestions.map((s) => (
                <div key={identity(s)} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 wrap-anywhere">
                    {label(s.scope)} / “{s.phrase}” → {bands[s.priority]}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => setDraft({ value: s })}
                  >{gt`Preview`}</Button>
                </div>
              ))}
            </div>
          ) : null}
          <ul className="divide-y">
            {local.map((r) => (
              <li key={identity(r)} className="flex flex-wrap items-center gap-2 py-2">
                <span className="min-w-0 flex-1 wrap-anywhere">
                  {label(r.scope)} / “{r.phrase}” → {bands[r.priority]}
                  {r.enabled ? null : " (" + gt`Disabled` + ")"}
                </span>
                {canEdit ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => setDraft({ original: r, value: r })}
                    >
                      {r.enabled ? gt`Edit` : gt`Review and enable`}
                    </Button>
                    {r.enabled ? (
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        onClick={() =>
                          apply(rules.map((v) => (v === r ? { ...r, enabled: false } : v)))
                        }
                      >{gt`Disable`}</Button>
                    ) : null}
                    <Button
                      size="xs"
                      variant="ghost-destructive"
                      onClick={() => apply(rules.filter((v) => v !== r))}
                    >{gt`Remove`}</Button>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
