import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ServerProvider,
  type OpenItemSourceAction,
  OpenItemReceiptPublicKey,
  OpenItemSourceActions,
  OPEN_ITEM_SOURCE_ACTION_LIMIT,
  OPEN_ITEM_CHECKLIST_MAX_STEPS,
  OPEN_ITEM_STEP_MAX_LENGTH,
  type OpenItemsPreviewInput,
  type OpenItemsPreviewResult,
  OpenItemsCustomSourceDraft,
  openItemsPreviewTool,
  OPEN_ITEMS_CUSTOM_SOURCE_LIMIT,
  type OpenItemsSlackSocketStatus,
  OpenItemsSourceKind,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ChevronRightIcon, PlusIcon, Trash2Icon } from "lucide-react";
import {
  type Dispatch,
  type MouseEvent,
  type SetStateAction,
  useId,
  useEffect,
  useRef,
  useState,
} from "react";

import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import type { DraftState } from "../settings/scheduledTasksSettings.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { OPEN_ITEM_SOURCE_NAMES } from "./openItemsBoard.logic";
import { OpenItemSourceIcon } from "./OpenItemsShared";

export type SourceDetail = OpenItemsSourceKind | "add" | number | null;

type PreviewTarget = {
  environmentId: EnvironmentId;
  host: string;
  supportsPreview: boolean;
  access: string;
  settings: Omit<OpenItemsPreviewInput, "source" | "confirmed">;
};

function focusTitle(title: HTMLElement | null) {
  title?.focus();
}

function SlackConnectionBadge({ state }: { state: OpenItemsSlackSocketStatus["state"] }) {
  const gt = useGT();
  switch (state) {
    case "connected":
      return <Badge size="sm" variant="success">{gt`Live`}</Badge>;
    case "connecting":
      return <Badge size="sm" variant="warning">{gt`Connecting`}</Badge>;
    case "auth_failed":
      return <Badge size="sm" variant="error">{gt`Auth failed`}</Badge>;
    case "error":
      return <Badge size="sm" variant="error">{gt`Error`}</Badge>;
    case "disabled":
      return <Badge size="sm" variant="outline">{gt`Not connected`}</Badge>;
  }
}

export function OpenItemsScheduleSources({
  draft,
  setDraft,
  slackSocket,
  detail,
  onDetailChange,
  supportsCustom,
  supportsChecklistActions,
  actionProviders,
  preview,
}: {
  draft: DraftState;
  setDraft: Dispatch<SetStateAction<DraftState>>;
  slackSocket: OpenItemsSlackSocketStatus | undefined;
  detail: SourceDetail;
  onDetailChange: (detail: SourceDetail) => void;
  supportsCustom: boolean;
  supportsChecklistActions: boolean;
  actionProviders: readonly ServerProvider[] | null;
  preview: PreviewTarget | null;
}) {
  const gt = useGT();
  const id = useId();
  const remaining = OpenItemsSourceKind.literals.filter(
    (kind) => !draft.openItemsSources.includes(kind),
  );

  function returnToList(event: MouseEvent<HTMLButtonElement>, target: NonNullable<SourceDetail>) {
    // The schedule form and its buttons remount when the detail view closes.
    const dialog = event.currentTarget.closest('[role="dialog"]');
    onDetailChange(null);
    requestAnimationFrame(() => {
      dialog?.querySelector<HTMLButtonElement>(`[data-open-items-source="${target}"]`)?.focus();
    });
  }

  const custom = draft.openItemsCustomSources;
  const canAddCustom = supportsCustom && custom.length < OPEN_ITEMS_CUSTOM_SOURCE_LIMIT;
  if (typeof detail === "number") {
    return (
      <CustomSourceEditor
        initial={custom[detail]}
        supportsChecklistActions={supportsChecklistActions}
        actionProviders={actionProviders}
        preview={preview}
        onBack={(event) => returnToList(event, custom[detail] ? detail : "add")}
        onSave={(event, source) => {
          setDraft((current) => {
            const sources = [...current.openItemsCustomSources];
            if (source) sources[detail] = source;
            else sources.splice(detail, 1);
            return { ...current, openItemsCustomSources: sources };
          });
          returnToList(event, source ? detail : "add");
        }}
      />
    );
  }
  const adding = detail === "add";
  const actions = draft.openItemsSourceActions.find((row) => row.source === detail)?.actions ?? [];
  const rows = (
    <ul className="divide-y divide-border/60 rounded-lg border border-border/70">
      {(adding ? remaining : draft.openItemsSources).map((kind) => {
        const source = OPEN_ITEM_SOURCE_NAMES[kind];
        return (
          <li key={kind} className="p-1">
            <Button
              variant="ghost"
              size="sm-touch"
              className="w-full"
              aria-label={adding ? gt`Add ${{ source }}` : gt`Edit ${{ source }}`}
              data-open-items-source={kind}
              onClick={(event) => {
                if (!adding) {
                  onDetailChange(kind);
                  return;
                }
                setDraft((current) => ({
                  ...current,
                  openItemsSources: OpenItemsSourceKind.literals.filter(
                    (entry) => entry === kind || current.openItemsSources.includes(entry),
                  ),
                }));
                returnToList(event, kind);
              }}
            >
              <OpenItemSourceIcon source={kind} className="text-muted-foreground" />
              <span className="flex-1 text-start">{source}</span>
              {adding ? <PlusIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
            </Button>
          </li>
        );
      })}
      {adding ? (
        canAddCustom ? (
          <li className="p-1">
            <Button
              variant="ghost"
              size="sm-touch"
              className="w-full"
              onClick={() => onDetailChange(custom.length)}
            >
              <OpenItemSourceIcon source="custom" className="text-muted-foreground" />
              <span className="flex-1 text-start">
                <T>Custom tool</T>
              </span>
              <ChevronRightIcon aria-hidden />
            </Button>
          </li>
        ) : null
      ) : (
        custom.map((source, index) => (
          <li key={source.id ?? index} className="p-1">
            <Button
              variant="ghost"
              size="sm-touch"
              className="w-full"
              data-open-items-source={index}
              aria-label={gt`Edit ${{ source: source.label }}`}
              onClick={() => onDetailChange(index)}
            >
              <OpenItemSourceIcon source="custom" className="text-muted-foreground" />
              <span className="flex-1 truncate text-start">{source.label}</span>
              <span className="max-w-1/2 truncate text-xs text-muted-foreground">
                {source.account ?? source.tool}
              </span>
              <ChevronRightIcon aria-hidden />
            </Button>
          </li>
        ))
      )}
    </ul>
  );

  if (detail === null) {
    return (
      <div role="group" aria-labelledby={id} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={id} className="font-medium text-sm">
            <T>Sources</T>
          </h3>
          <Button
            variant="ghost"
            size="sm"
            data-open-items-source="add"
            disabled={remaining.length === 0 && !canAddCustom}
            onClick={() => onDetailChange("add")}
          >
            <PlusIcon aria-hidden />
            <T>Add source</T>
          </Button>
        </div>
        {draft.openItemsSources.length + custom.length === 0 ? (
          <p className="rounded-lg border border-dashed px-3 py-2.5 text-sm text-muted-foreground">
            <T>Choose at least one source for this schedule.</T>
          </p>
        ) : (
          rows
        )}
      </div>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle tabIndex={-1} ref={focusTitle}>
          {adding ? gt`Add source` : gt`Edit ${{ source: OPEN_ITEM_SOURCE_NAMES[detail] }}`}
        </DialogTitle>
        <DialogDescription>
          {adding ? (
            <T>Choose a source your agent can access on this server.</T>
          ) : (
            <T>Use the schedule’s instructions to tell the agent what to include or skip.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {adding ? (
          rows
        ) : detail === "slack" ? (
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor={id}>
                  <T>Use Slack live events</T>
                </Label>
                {slackSocket ? <SlackConnectionBadge state={slackSocket.state} /> : null}
              </div>
              <p id={`${id}-description`} className="text-sm text-muted-foreground">
                <T>
                  When connected, use incoming DMs and mentions instead of polling Slack. Connect or
                  disconnect in Open items.
                </T>
              </p>
            </div>
            <Switch
              id={id}
              aria-describedby={`${id}-description`}
              checked={draft.openItemsSlackSocketEnabled}
              onCheckedChange={(checked) =>
                setDraft((current) => ({ ...current, openItemsSlackSocketEnabled: checked }))
              }
            />
          </div>
        ) : (
          <p className="text-sm">
            <T>
              The agent needs access to this source through a CLI or MCP server on the machine
              running the schedule.
            </T>
          </p>
        )}
        {!adding && actionProviders && (
          <SourceActionsEditor
            supportsChecklistActions={supportsChecklistActions}
            providers={actionProviders}
            actions={actions}
            custom={false}
            onChange={(next) =>
              setDraft((current) => ({
                ...current,
                openItemsSourceActions: [
                  ...current.openItemsSourceActions.filter((entry) => entry.source !== detail),
                  ...(next.length ? [{ source: detail, actions: next }] : []),
                ],
              }))
            }
          />
        )}
      </DialogPanel>
      <DialogFooter>
        {!adding ? (
          <Button
            variant="ghost-destructive"
            className="sm:me-auto"
            onClick={(event) => {
              setDraft((current) => ({
                ...current,
                openItemsSources: current.openItemsSources.filter((kind) => kind !== detail),
                openItemsSourceActions: current.openItemsSourceActions.filter(
                  (entry) => entry.source !== detail,
                ),
              }));
              returnToList(event, "add");
            }}
          >
            <Trash2Icon aria-hidden />
            <T>Remove source</T>
          </Button>
        ) : null}
        <Button
          variant="outline"
          disabled={!validActions(actions)}
          onClick={(event) => returnToList(event, detail)}
        >
          <ArrowLeftIcon aria-hidden />
          <T>Back</T>
        </Button>
      </DialogFooter>
    </>
  );
}

const validCustomSource = Schema.is(OpenItemsCustomSourceDraft);
const validActions: (value: unknown) => boolean = Schema.is(OpenItemSourceActions);
const validReceiptPublicKey = Schema.is(OpenItemReceiptPublicKey);

function SourceActionsEditor({
  supportsChecklistActions,
  actions,
  providers,
  custom,
  onChange,
}: {
  supportsChecklistActions: boolean;
  actions: readonly OpenItemSourceAction[];
  providers: readonly ServerProvider[];
  custom: boolean;
  onChange: (next: readonly OpenItemSourceAction[]) => void;
}) {
  const gt = useGT();
  const prefix = useId();
  const available = providers.filter((provider) => provider.enabled);
  return (
    <div className="mt-4 space-y-3 border-t border-border/60 pt-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium text-sm">
          <T>Item actions</T>
        </h3>
        <Button
          variant="ghost"
          size="sm"
          disabled={actions.length >= OPEN_ITEM_SOURCE_ACTION_LIMIT}
          onClick={() =>
            onChange([
              ...actions,
              {
                id: "action-" + randomUUID().slice(0, 12),
                label: "",
                kind: "work",
                instruction: "",
              },
            ])
          }
        >
          <PlusIcon aria-hidden />
          <T>Add action</T>
        </Button>
      </div>
      {actions.length > 0 && (
        <p className="text-sm text-muted-foreground">
          <T>
            Choose buttons the scan can suggest. Agent work starts only when you click and requires
            approval.
          </T>
        </p>
      )}
      {actions.map((action) => {
        const field = prefix + action.id;
        const selected = action.kind === "work" ? action.providerInstanceId : undefined;
        const provider = available.find((entry) => entry.instanceId === selected);
        const change = (next: OpenItemSourceAction) =>
          onChange(actions.map((entry) => (entry.id === action.id ? next : entry)));
        return (
          <div key={action.id} className="space-y-2.5 rounded-lg border border-border/70 p-3">
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1 space-y-1.5">
                <Label htmlFor={field}>
                  <T>Button label</T>
                </Label>
                <Input
                  id={field}
                  maxLength={60}
                  value={action.label}
                  onChange={(event) => change({ ...action, label: event.target.value })}
                />
              </div>
              <Button
                variant="ghost-destructive"
                size="icon-sm"
                aria-label={gt`Remove action`}
                onClick={() => onChange(actions.filter((entry) => entry.id !== action.id))}
              >
                <Trash2Icon aria-hidden />
              </Button>
            </div>
            <div className="flex flex-wrap gap-2">
              <Select
                value={action.kind}
                onValueChange={(kind) => {
                  if (!kind || kind === action.kind) return;
                  const base = { id: action.id, label: action.label };
                  change(
                    kind === "link"
                      ? { ...base, kind }
                      : kind === "checklist"
                        ? { ...base, kind, steps: [""] }
                        : { ...base, kind: "work", instruction: "" },
                  );
                }}
              >
                <SelectTrigger aria-label={gt`Action type`}>
                  <SelectValue>
                    {action.kind === "link"
                      ? gt`Open link`
                      : action.kind === "checklist"
                        ? gt`Checklist`
                        : gt`Ask agent`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="work">{gt`Ask agent`}</SelectItem>
                  <SelectItem value="link">{gt`Open link`}</SelectItem>
                  {supportsChecklistActions && (
                    <SelectItem value="checklist">{gt`Checklist`}</SelectItem>
                  )}
                </SelectPopup>
              </Select>
              {action.kind === "work" && (
                <Select
                  value={selected ?? ""}
                  disabled={action.recordGuard !== undefined}
                  onValueChange={(value) => {
                    if (action.recordGuard) return;
                    const entry = available.find((p) => p.instanceId === value);
                    if (!entry && value !== "") return;
                    change({
                      id: action.id,
                      kind: "work",
                      label: action.label,
                      instruction: action.instruction,
                      ...(entry ? { providerInstanceId: entry.instanceId } : {}),
                    });
                  }}
                >
                  <SelectTrigger aria-label={gt`Agent provider`}>
                    <SelectValue>
                      {provider?.displayName ?? selected ?? gt`Default provider`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="">{gt`Default provider`}</SelectItem>
                    {available.map((entry) => (
                      <SelectItem key={entry.instanceId} value={entry.instanceId}>
                        {entry.displayName ?? entry.instanceId}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
            </div>
            {action.kind === "checklist" ? (
              <div className="space-y-2">
                <Label htmlFor={field + "-steps"}>{gt`Checklist steps, one per line`}</Label>
                <Textarea
                  id={field + "-steps"}
                  rows={4}
                  maxLength={OPEN_ITEM_CHECKLIST_MAX_STEPS * (OPEN_ITEM_STEP_MAX_LENGTH + 1)}
                  value={action.steps.join("\n")}
                  onChange={(event) => change({ ...action, steps: event.target.value.split("\n") })}
                  onBlur={() =>
                    change({
                      ...action,
                      steps: action.steps.map((step) => step.trim()).filter(Boolean),
                    })
                  }
                />
                <Label htmlFor={field + "-match"}>{gt`Title contains (optional)`}</Label>
                <Input
                  id={field + "-match"}
                  maxLength={80}
                  value={action.titleContains ?? ""}
                  onChange={(event) => {
                    const { titleContains: _, ...base } = action;
                    change(
                      event.target.value ? { ...base, titleContains: event.target.value } : base,
                    );
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  {gt`Leave blank to show this checklist only when the scan suggests it. Enter a phrase to limit it to matching titles and include older items. You can edit the steps before saving.`}
                </p>
              </div>
            ) : action.kind === "work" ? (
              <div className="space-y-1.5">
                <Label htmlFor={field + "-task"}>
                  <T>Agent instructions</T>
                </Label>
                <Textarea
                  id={field + "-task"}
                  rows={3}
                  maxLength={2000}
                  value={action.instruction}
                  onChange={(event) => change({ ...action, instruction: event.target.value })}
                />
                {custom && (provider?.driver === "hermes" || action.recordGuard) && (
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor={field + "-guard"}>
                      <T>Require a verified Gmail PDF</T>
                    </Label>
                    <Switch
                      id={field + "-guard"}
                      checked={action.recordGuard === "gmail-pdf"}
                      onCheckedChange={(checked) => {
                        const { recordGuard: _guard, receiptPublicKey: _key, ...rest } = action;
                        change(
                          checked
                            ? { ...rest, recordGuard: "gmail-pdf", receiptPublicKey: "" }
                            : rest,
                        );
                      }}
                    />
                  </div>
                )}
                {action.recordGuard === "gmail-pdf" && (
                  <div className="space-y-1.5">
                    <Label htmlFor={field + "-key"}>
                      <T>Receipt public key</T>
                    </Label>
                    <Input
                      id={field + "-key"}
                      aria-describedby={field + "-key-help"}
                      aria-invalid={!validReceiptPublicKey(action.receiptPublicKey)}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={action.receiptPublicKey ?? ""}
                      onChange={(event) =>
                        change({ ...action, receiptPublicKey: event.target.value.trim() })
                      }
                    />
                    <p id={field + "-key-help"} className="text-xs text-muted-foreground">
                      <T>
                        Paste the 43-character Ed25519 public key from your receipt signer. Never
                        paste a private key.
                      </T>
                    </p>
                  </div>
                )}
              </div>
            ) : custom ? (
              <div className="space-y-1.5">
                <Label htmlFor={field + "-url"}>
                  <T>Record URL prefix (optional)</T>
                </Label>
                <Input
                  id={field + "-url"}
                  maxLength={1700}
                  value={action.recordUrlPrefix ?? ""}
                  placeholder="https://example.org/items/"
                  onChange={(event) => {
                    const recordUrlPrefix = event.target.value;
                    change({
                      id: action.id,
                      kind: "link",
                      label: action.label,
                      ...(recordUrlPrefix ? { recordUrlPrefix } : {}),
                    });
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  <T>
                    Leave blank to open the source link. Otherwise the record ID is appended to your
                    HTTPS address.
                  </T>
                </p>
              </div>
            ) : null}
          </div>
        );
      })}
      {!validActions(actions) && (
        <p role="alert" className="text-sm text-destructive">
          {actions.some((action) => action.kind === "checklist" && !validActions([action]))
            ? gt`Give the checklist a label and 1–24 steps of up to 160 characters each. A title filter needs at least two characters.`
            : gt`Check action labels, agent instructions, HTTPS addresses and receipt keys.`}
        </p>
      )}
    </div>
  );
}

function CustomSourceEditor({
  initial,
  supportsChecklistActions,
  actionProviders,
  preview,
  onBack,
  onSave,
}: {
  initial: OpenItemsCustomSourceDraft | undefined;
  supportsChecklistActions: boolean;
  actionProviders: readonly ServerProvider[] | null;
  preview: PreviewTarget | null;
  onBack: (event: MouseEvent<HTMLButtonElement>) => void;
  onSave: (event: MouseEvent<HTMLButtonElement>, source?: OpenItemsCustomSourceDraft) => void;
}) {
  const gt = useGT();
  const id = useId();
  const [fields, setFields] = useState({
    label: initial?.label ?? "",
    tool: initial?.tool ?? "",
    account: initial?.account ?? "",
    origin: initial?.origin ?? "",
    instructions: initial?.instructions ?? "",
  });
  const [confirmChange, setConfirmChange] = useState(false);
  const [actions, setActions] = useState(initial?.actions);
  const tool = fields.tool.trim();
  const account = fields.account.trim();
  const origin = fields.origin.trim();
  const replace =
    initial?.id !== undefined &&
    (initial.tool !== tool ||
      (initial.account ?? "") !== account ||
      (initial.origin ?? "") !== origin);
  const source: OpenItemsCustomSourceDraft = {
    ...(!replace && initial?.id ? { id: initial.id } : {}),
    label: fields.label.trim(),
    tool,
    ...(account ? { account } : {}),
    ...(origin ? { origin } : {}),
    instructions: fields.instructions.trim().replace(/[\r\n]+/g, " "),
    ...(!replace && actions !== undefined ? { actions } : {}),
  };
  const valid = validCustomSource(source);
  function update(key: keyof typeof fields, value: string) {
    setConfirmChange(false);
    setFields({ ...fields, [key]: value });
  }
  const inputs = [
    ["label", gt`Source name`, "To-dos", 80],
    ["tool", gt`CLI or MCP tool`, "my-tasks", 128],
    ["account", gt`Account or list (optional)`, "", 200],
    ["origin", gt`Link origin (optional)`, "https://git.example.org", 2048],
  ] as const;
  return (
    <>
      <DialogHeader>
        <DialogTitle tabIndex={-1} ref={focusTitle}>
          {initial ? gt`Edit ${{ source: initial.label }}` : gt`Custom tool`}
        </DialogTitle>
        <DialogDescription>
          <T>
            Use a tool already signed in on this server. Enter its name, not a command or password.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {inputs.map(([key, label, placeholder, maxLength]) => (
              <div key={key} className="min-w-0 space-y-1.5">
                <Label htmlFor={id + key}>{label}</Label>
                <Input
                  id={id + key}
                  value={fields[key]}
                  placeholder={placeholder}
                  maxLength={maxLength}
                  onChange={(event) => update(key, event.target.value)}
                />
              </div>
            ))}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={id}>
              <T>What to look for</T>
            </Label>
            <Textarea
              id={id}
              value={fields.instructions}
              maxLength={2000}
              rows={3}
              placeholder={gt`Find unfinished tasks due today or overdue.`}
              onChange={(event) => update("instructions", event.target.value)}
            />
          </div>
          {!valid &&
          validActions(actions ?? []) &&
          tool &&
          fields.label.trim() &&
          fields.instructions.trim() ? (
            <p role="alert" className="text-sm text-destructive">
              <T>Use a plain tool name and an HTTPS origin without a path for links.</T>
            </p>
          ) : null}
          {replace ? (
            <p className="text-sm text-muted-foreground">
              <T>
                Changing the tool, account or origin starts a new source. Existing items stay on the
                board.
              </T>
            </p>
          ) : null}
          {replace && actions?.length ? (
            <p className="text-sm text-muted-foreground">
              <T>Actions stay with the original source.</T>
            </p>
          ) : null}
          {!replace && actionProviders && (
            <SourceActionsEditor
              supportsChecklistActions={supportsChecklistActions}
              providers={actionProviders}
              actions={actions ?? []}
              custom
              onChange={setActions}
            />
          )}
          {tool && !openItemsPreviewTool(tool) ? (
            <p className="text-sm text-muted-foreground">
              <T>
                CLI tools run on schedule. Preview requires a read-only MCP tool named
                mcp__server__tool.
              </T>
            </p>
          ) : preview && !preview.supportsPreview ? (
            <p className="text-sm text-muted-foreground">
              <T>Choose a Codex model to preview a read-only MCP tool.</T>
            </p>
          ) : preview ? (
            <SourcePreview
              key={JSON.stringify([fields, preview])}
              source={source}
              valid={valid}
              target={preview}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              <T>Connect and choose an available model and access level to check this source.</T>
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        {initial ? (
          <Button
            variant="ghost-destructive"
            className="sm:me-auto"
            onClick={(event) => onSave(event)}
          >
            <Trash2Icon aria-hidden />
            <T>Remove source</T>
          </Button>
        ) : null}
        <Button variant="outline" onClick={onBack}>
          <T>Back</T>
        </Button>
        <Button
          disabled={!valid}
          onClick={(event) => {
            if (replace && !confirmChange) setConfirmChange(true);
            else onSave(event, source);
          }}
        >
          {confirmChange ? gt`Confirm new source` : initial ? gt`Apply changes` : gt`Add source`}
        </Button>
      </DialogFooter>
    </>
  );
}

function SourcePreview({
  source,
  valid,
  target,
}: {
  source: OpenItemsCustomSourceDraft;
  valid: boolean;
  target: PreviewTarget;
}) {
  const gt = useGT();
  const permitted = useAtomValue(
    serverEnvironment.previewOpenItems.permissionAtom(target.environmentId),
  );
  const preview = useAtomCommand(serverEnvironment.previewOpenItems, {
    label: "open items preview",
  });
  const current = useRef<AbortController | null>(null);
  const [state, setState] = useState<"idle" | "confirm" | "running" | OpenItemsPreviewResult>(
    "idle",
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the server turn on close or a change to its inputs.
  useEffect(() => () => current.current?.abort(), []);
  if (!permitted)
    return (
      <p className="text-sm text-muted-foreground">
        <T>You don’t have permission to check this source.</T>
      </p>
    );
  const run = async () => {
    if (!valid || current.current || state !== "confirm") return;
    const controller = new AbortController();
    current.current = controller;
    setState("running");
    const result = await preview(
      {
        environmentId: target.environmentId,
        input: { ...target.settings, source, confirmed: true },
      },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    current.current = null;
    setState(
      result._tag === "Success" && result.value.status !== "compared"
        ? result.value
        : { status: "failed" },
    );
  };
  const failure = {
    unsupported: gt`This tool can’t be isolated for a preview. You can still save the schedule.`,
    auth_failed: gt`Sign in to this tool on the server and try again.`,
    blocked: gt`This check is blocked by the server’s access policy.`,
    tool_missing: gt`The agent couldn’t find this tool on the server.`,
    invalid: gt`The result didn’t match the source or was missing a stable ID.`,
    timeout: gt`The check timed out. Try a narrower request.`,
    failed: gt`The check failed. Check the tool and try again.`,
  };
  return (
    <div className="space-y-2 border-t pt-3 text-sm">
      {typeof state === "object" ? (
        <div role="status" className="wrap-anywhere">
          {state.status !== "ok" ? (
            failure[state.status]
          ) : state.sample ? (
            <>
              <p className="font-medium">{state.sample.title}</p>
              <p className="text-muted-foreground">{state.sample.excerpt}</p>
            </>
          ) : (
            gt`Connected. No matching items.`
          )}
        </div>
      ) : null}
      {state === "confirm" || state === "running" ? (
        <>
          <p>{gt`Check on ${{ host: target.host }} with ${{ access: target.access }} using ${{ model: target.settings.modelSelection.model }}? This can use model credits and the tool may make changes. T3 won’t add items or update the schedule.`}</p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                current.current?.abort();
                current.current = null;
                setState("idle");
              }}
            >
              <T>Cancel</T>
            </Button>
            <Button size="sm" disabled={state === "running"} onClick={() => void run()}>
              {state === "running" ? gt`Checking…` : gt`Run check`}
            </Button>
          </div>
        </>
      ) : (
        <Button size="sm" variant="outline" disabled={!valid} onClick={() => setState("confirm")}>
          <T>Check source</T>
        </Button>
      )}
    </div>
  );
}
