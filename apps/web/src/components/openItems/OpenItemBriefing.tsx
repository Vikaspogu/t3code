import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  openItemDailyBriefing,
  type OpenItemWorkStatus,
} from "@t3tools/client-runtime/state/open-items";
import {
  type EnvironmentId,
  type OpenItem,
  type OpenItemSourceHealth,
  type OpenItemScanSample,
  openItemSourceRefKey,
  OPEN_ITEM_REVIEW_LIMIT,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { BellIcon, CalendarDaysIcon, ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useEnvironmentIdentities } from "../../state/environments";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  type OpenItemActions,
  OpenItemDueBadge,
  OpenItemSourceIcon,
  OpenItemsSectionHeader,
  OpenItemWorkStatusBadge,
} from "./OpenItemsShared";
import { BriefingTime, briefingTimeKey } from "./openItemNotificationHours";
import { OPEN_ITEM_SOURCE_NAMES } from "./openItemsBoard.logic";

interface BriefingProps {
  readonly environmentIds: readonly EnvironmentId[];
  readonly briefing?: string | undefined;
  readonly items: readonly OpenItem[];
  readonly resolveEnvironmentId: (item: OpenItem) => EnvironmentId | null;
  readonly sourceHealthByEnvironment: ReadonlyMap<EnvironmentId, readonly OpenItemSourceHealth[]>;
  readonly now: Date;
  readonly actions: OpenItemActions;
  readonly workStatusOf: (item: OpenItem) => OpenItemWorkStatus | null;
  readonly changeOf: (item: OpenItem) => "new" | "changed" | null;
  readonly priorityOf: (item: OpenItem) => string | null;
  readonly waitingAgents: readonly EnvironmentThreadShell[];
  readonly onOpenAgent: (thread: EnvironmentThreadShell) => void;
  readonly onOpenItem: (item: OpenItem) => void;
  readonly renderRules: (id: EnvironmentId, items: readonly OpenItem[]) => ReactNode;
}

export function OpenItemBriefing(props: BriefingProps) {
  const gt = useGT();
  const navigate = useNavigate({ from: "/open-items" });
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const { environmentIds, briefing } = props;
  const target = environmentIds.find((id) => id === (selected ?? briefing));
  const close = () => {
    setSelected(null);
    if (briefing)
      void navigate({
        to: "/open-items",
        replace: true,
        search: ({ briefing: _previous, ...other }) => other,
      });
  };
  if (!environmentIds.length) return null;
  return (
    <Dialog
      open={target !== undefined}
      onOpenChange={(open) => (open ? setSelected(environmentIds[0]!) : close())}
    >
      <DialogTrigger
        render={
          <Button
            size="compact"
            variant="ghost-muted"
            aria-label={gt`Daily briefing`}
            title={gt`Daily briefing`}
          />
        }
      >
        <CalendarDaysIcon aria-hidden />
        <span className="hidden @min-[52rem]/header:inline">{gt`Daily briefing`}</span>
      </DialogTrigger>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt`Daily briefing`}</DialogTitle>
        </DialogHeader>
        {target ? (
          <DialogPanel>
            <BriefingContent
              {...props}
              target={target}
              setTarget={setSelected}
              close={() => setSelected(null)}
            />
          </DialogPanel>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function BriefingContent(
  props: BriefingProps & {
    readonly target: EnvironmentId;
    readonly setTarget: (id: EnvironmentId) => void;
    readonly close: () => void;
  },
) {
  const gt = useGT();
  const { target, environmentIds, setTarget, actions, now } = props;
  const [tab, setTab] = useState("today");
  const hosts = useEnvironmentIdentities().map((host) => ({ ...host, displayUrl: null }));
  const label = (id: EnvironmentId) => {
    const host = hosts.find((entry) => entry.environmentId === id);
    return host ? settingsScopeEnvironmentLabel(host, hosts) : id;
  };
  const items = props.items.filter((item) => props.resolveEnvironmentId(item) === target);
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 overflow-x-auto">
          <ToggleGroup
            value={[tab]}
            onValueChange={([next]) => {
              if (next) setTab(next);
            }}
            aria-label={gt`Daily briefing`}
          >
            <Toggle value="today">{gt`Today`}</Toggle>
            <Toggle value="health">{gt`Inbox health`}</Toggle>
            <Toggle value="rules">{gt`Rules`}</Toggle>
          </ToggleGroup>
        </div>
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span>{gt`Machine`}</span>
          {environmentIds.length > 1 ? (
            <Select
              value={target}
              onValueChange={(value) => {
                const id = environmentIds.find((entry) => entry === value);
                if (id) setTarget(id);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Machine`} className="w-fit max-w-full">
                <SelectValue>{label(target)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {environmentIds.map((id) => (
                  <SelectItem key={id} value={id}>
                    {label(id)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <span className="truncate text-xs text-muted-foreground">{label(target)}</span>
          )}
        </div>
      </div>
      <div key={target} className="min-w-0">
        {tab === "rules" ? (
          props.renderRules(target, items)
        ) : tab === "health" ? (
          <InboxHealth
            owner={target}
            health={props.sourceHealthByEnvironment.get(target) ?? []}
            actions={actions}
            items={items}
            now={now}
          />
        ) : (
          <BriefingToday {...props} items={items} />
        )}
      </div>
    </div>
  );
}

function BriefingToday(
  props: BriefingProps & { readonly target: EnvironmentId; readonly close: () => void },
) {
  const gt = useGT();
  const { items, now, workStatusOf, target, close } = props;
  const brief = openItemDailyBriefing(items, now, props);
  const linked = new Set([...brief.priorities, ...brief.agents].map((item) => item.workThreadId));
  const others = props.waitingAgents.filter(
    (thread) => thread.environmentId === target && !linked.has(thread.id),
  );
  const groups = [
    ["priorities", gt`Today's priorities`],
    ["agents", gt`Agent decisions`],
    ["commitments", gt`Upcoming and overdue`],
    ["waiting", gt`Waiting on others`],
    ["changed", gt`Recent changes`],
    ["completed", gt`Completed yesterday`],
  ] as const;
  const sections = groups
    .map(([key, title]) => ({
      key,
      title,
      rows: brief[key],
      threads: key === "agents" ? others : [],
    }))
    .filter(({ rows, threads }) => rows.length || threads.length);
  return (
    <div className="grid gap-4">
      {sections.length === 0 ? (
        <p className="text-muted-foreground">{gt`Nothing needs your attention today.`}</p>
      ) : null}
      {sections.map(({ key, title, rows, threads }) => (
        <BriefingSection
          key={key}
          title={title}
          count={rows.length + threads.length}
          history={key === "changed" || key === "completed"}
          active={key === "priorities"}
        >
          {rows.map((item) => (
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start"
              key={item.id}
              title={item.title}
              onClick={() => {
                close();
                props.onOpenItem(item);
              }}
            >
              <OpenItemSourceIcon source={item.source?.kind ?? null} />
              <span className="min-w-0 truncate">{item.title}</span>
              {item.counterparty ? (
                <span className="max-w-1/3 truncate text-xs text-muted-foreground">
                  {item.counterparty}
                </span>
              ) : null}
              <OpenItemWorkStatusBadge status={workStatusOf(item)} />
              <span className="ms-auto text-xs text-muted-foreground tabular-nums">
                {key === "changed" ? (
                  formatRelativeTimeLabel(item.updatedAt, now.getTime())
                ) : item.dueAt && key !== "completed" && Number.isFinite(Date.parse(item.dueAt)) ? (
                  <OpenItemDueBadge item={item} now={now} />
                ) : null}
              </span>
            </Button>
          ))}
          {threads.map((thread) => (
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start"
              key={thread.id}
              title={thread.title}
              onClick={() => {
                close();
                props.onOpenAgent(thread);
              }}
            >
              <span className="min-w-0 truncate">{thread.title}</span>
              <OpenItemWorkStatusBadge
                status={
                  thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval"
                    ? "needs_approval"
                    : "needs_input"
                }
              />
            </Button>
          ))}
        </BriefingSection>
      ))}
      <BriefingReminder owner={target} />
    </div>
  );
}

function BriefingSection({
  title,
  count,
  history,
  active,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly history: boolean;
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  const header = (
    <OpenItemsSectionHeader
      heading="h3"
      title={title}
      count={count}
      tone={active ? "active" : "neutral"}
      icon={history ? <ChevronRightIcon className="group-open:rotate-90" aria-hidden /> : undefined}
    />
  );
  return history ? (
    <details className="group min-w-0 space-y-1">
      <summary className="cursor-pointer list-none py-1">{header}</summary>
      {children}
    </details>
  ) : (
    <section className="min-w-0 space-y-1">
      {header}
      {children}
    </section>
  );
}

function BriefingReminder({ owner }: { readonly owner: EnvironmentId }) {
  const gt = useGT();
  const [saved, save] = useLocalStorage(briefingTimeKey(owner), null, BriefingTime);
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="space-y-2 border-t pt-3">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <BellIcon aria-hidden className="size-3.5" />
          {gt`Daily reminder`}
        </span>
        <Button
          size="compact"
          variant="outline"
          aria-expanded={draft !== null}
          onClick={() => setDraft(draft === null ? (saved ?? "09:00") : null)}
        >
          {saved ?? gt`Set time`}
        </Button>
      </div>
      {draft !== null ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!draft) return;
            save(draft);
            setDraft(null);
          }}
        >
          <p className="text-xs text-muted-foreground">{gt`Uses this device’s local time and notification hours while the app is running.`}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              size="sm"
              type="time"
              aria-label={gt`Reminder time`}
              required
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button
              variant="ghost-muted"
              size="compact"
              onClick={() => {
                if (saved) save(null);
                setDraft(null);
              }}
            >
              {saved ? gt`Turn off` : gt`Cancel`}
            </Button>
            <Button size="compact" type="submit" disabled={!draft}>{gt`Save reminder`}</Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

function InboxHealth({
  owner,
  health,
  actions,
  items,
  now,
}: {
  readonly owner: EnvironmentId;
  readonly health: readonly OpenItemSourceHealth[];
  readonly actions: OpenItemActions;
  readonly items: readonly OpenItem[];
  readonly now: Date;
}) {
  const gt = useGT();
  const [reviewing, setReviewing] = useState<string | null>(null);
  const canAdd = actions.addEnvironmentIds.includes(owner);
  const labels = {
    informational: gt`For information only`,
    duplicate: gt`Duplicate`,
    irrelevant: gt`Not relevant`,
    uncertain: gt`Uncertain`,
    other: gt`Other`,
  };
  const time = (value: string | null | undefined) =>
    value ? formatRelativeTimeLabel(value, now.getTime()) : gt`Unknown`;
  if (!health.length)
    return <p className="text-muted-foreground">{gt`No source checks available.`}</p>;
  return (
    <div className="divide-y">
      {health.map((entry) => {
        const ref = openItemSourceRefKey(entry);
        const key = JSON.stringify([entry.scheduledTaskId, ref, entry.lastAttemptAt]);
        const { scan } = entry;
        const samples = scan?.samples?.slice(0, OPEN_ITEM_REVIEW_LIMIT) ?? [];
        const open = reviewing === key;
        return (
          <section key={key} className="space-y-2 py-3 first:pt-0">
            <div className="flex flex-wrap items-center gap-2">
              <OpenItemSourceIcon source={ref} className="size-4" />
              <h3 className="min-w-0 wrap-anywhere font-medium">
                {entry.source === "custom" ? entry.label : OPEN_ITEM_SOURCE_NAMES[entry.source]}
              </h3>
              {entry.consecutiveFailures > 0 ? (
                <Badge variant="error" size="sm">{gt`Check failed`}</Badge>
              ) : null}
              {scan?.partial ? <Badge variant="warning" size="sm">{gt`Partial scan`}</Badge> : null}
            </div>
            <p className="text-xs text-muted-foreground">
              {gt`Last check ${{ time: time(entry.lastAttemptAt) }}`}
              {" / "}
              {gt`Last success ${{ time: time(entry.lastSuccessAt) }}`}
            </p>
            {scan ? (
              <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums">
                <span>{gt`Examined ${{ count: scan.examined }}`}</span>
                <span>{gt`Excluded ${{ count: scan.excluded }}`}</span>
                <span>{gt`Uncertain ${{ count: scan.uncertain }}`}</span>
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">{gt`Scan counts unavailable`}</p>
            )}
            {samples.length ? (
              <InlineButton
                aria-expanded={open}
                onClick={() => setReviewing(open ? null : key)}
              >{gt`Review excluded items`}</InlineButton>
            ) : null}
            {scan && scan.excluded > samples.length ? (
              <p className="text-xs text-muted-foreground">{gt`Available for review: ${{ count: samples.length }} of ${{ total: scan.excluded }}`}</p>
            ) : null}
            {open
              ? samples.map((sample, index) => (
                  <ExcludedItem
                    key={JSON.stringify([index, sample])}
                    sample={sample}
                    reason={labels[sample.reason]}
                    added={items.some(
                      (item) =>
                        item.status === "open" && !item.source && item.title === sample.title,
                    )}
                    add={
                      canAdd
                        ? () =>
                            actions.add(
                              {
                                title: sample.title,
                                direction: "needs_me",
                                threadId: null,
                                dueAt: null,
                              },
                              owner,
                            )
                        : undefined
                    }
                  />
                ))
              : null}
          </section>
        );
      })}
    </div>
  );
}

function ExcludedItem({
  sample,
  reason,
  added,
  add,
}: {
  readonly sample: OpenItemScanSample;
  readonly reason: string;
  readonly added: boolean;
  readonly add: (() => Promise<boolean>) | undefined;
}) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  return (
    <div className="flex items-center justify-between gap-3 border-t py-1">
      <div className="min-w-0 wrap-anywhere">
        <span>{sample.title}</span>
        <p className="text-xs text-muted-foreground">{reason}</p>
      </div>
      {added || saved ? (
        <span className="text-xs text-muted-foreground">{gt`Added`}</span>
      ) : add ? (
        <Button
          variant="outline"
          size="compact"
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            setSaved(await add());
            setSaving(false);
          }}
        >{gt`Add item`}</Button>
      ) : null}
    </div>
  );
}
