import * as Schema from "effect/Schema";

import {
  CommandId,
  ForwardCompatibleArray,
  IsoDateTime,
  OpenItemId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "./orchestrationV2.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import type { ScheduledTask } from "./scheduledTask.ts";
import type { ServerProvider } from "./server.ts";

export const OPEN_ITEM_TITLE_MAX_LENGTH = 500;
export const OPEN_ITEM_COUNTERPARTY_MAX_LENGTH = 120;
export const OPEN_ITEM_SEARCH_MAX_LENGTH = 256;
export const OPEN_ITEM_SEARCH_PAGE_SIZE = 50;
export const OPEN_ITEM_REPORT_MAX_PROPOSALS = 50;
export const OPEN_ITEM_REVIEW_LIMIT = 50;
export const OPEN_ITEM_RECHECK_LIMIT_PER_SOURCE = 20;
export const OPEN_ITEM_WATCH_MAX_LENGTH = 240;
export const OPEN_ITEM_CHECKLIST_MAX_STEPS = 24;
export const OPEN_ITEM_STEP_MAX_LENGTH = 160;
export const OPEN_ITEM_NOTES_MAX_LENGTH = 2000;
export const OPEN_ITEM_CHECKLIST_TEMPLATE_LIMIT = 50;
// Older clients show archived items under Later and can still wake them.
export const OPEN_ITEM_ARCHIVE_UNTIL = "9999-12-31T23:59:59.999Z";

const OpenItemTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(OPEN_ITEM_TITLE_MAX_LENGTH));
// IsoDateTime is any string, and engines disagree on non-ISO formats, so a stored date that
// one client parses can still break date formatting on another.
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
// Date.parse rolls impossible days such as Feb 30 into the next month instead of failing.
const isRealCalendarDay = (value: string) => {
  const [year = 0, month = 0, day = 0] = value.slice(0, 10).split("-").map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return daysInMonth !== undefined && day >= 1 && day <= daysInMonth;
};
const OpenItemDate = IsoDateTime.check(
  Schema.makeFilter(
    (value: string) =>
      ISO_DATE_TIME.test(value) && !Number.isNaN(Date.parse(value)) && isRealCalendarDay(value),
    { expected: "an ISO 8601 date-time with a time zone" },
  ),
);

export const OpenItemsSourceKind = Schema.Literals([
  "slack",
  "jira",
  "outlook",
  "github",
  "gitlab",
]);
export type OpenItemsSourceKind = typeof OpenItemsSourceKind.Type;
/** Tasks created before GitHub/GitLab opt-in stored NULL for sources and stay on these three. */
export const LEGACY_OPEN_ITEMS_SOURCES: ReadonlyArray<OpenItemsSourceKind> = [
  "slack",
  "jira",
  "outlook",
];
export const OPEN_ITEM_SOURCE_LABELS: Record<OpenItemsSourceKind, string> = {
  slack: "Slack",
  jira: "Jira",
  outlook: "Outlook",
  github: "GitHub",
  gitlab: "GitLab",
};
export const OPEN_ITEM_CONVERSATION_KEY_MAX_LENGTH = 400;

export const OpenItemDirection = Schema.Literals(["needs_me", "waiting_on_other", "maybe"]);
export type OpenItemDirection = typeof OpenItemDirection.Type;
export const OpenItemStatus = Schema.Literals(["open", "done"]);
export type OpenItemStatus = typeof OpenItemStatus.Type;

/** An item lives on one server, so its thread link resolves against that same environment. */
const sourceText = (maxLength: number) =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(maxLength));

export const OPEN_ITEMS_CUSTOM_SOURCE_LIMIT = 10;
const CustomId = Schema.String.check(Schema.isUUID());
const customText = (max: number) =>
  Schema.String.check(
    Schema.isMaxLength(max),
    Schema.isPattern(/^[^\p{Cc}]+$/u),
    Schema.isTrimmed(),
  );

function customUrl(value: string) {
  if (!/^https:\/\/[^/\\@?#\s]+(?:[/?#]|$)/u.test(value) || /[\s\\\p{Cc}]/u.test(value))
    return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

const CustomAccount = customText(200);
const CustomOrigin = customText(2048).check(
  Schema.makeFilter(
    (value) => {
      const url = customUrl(value);
      return url !== null && (value === url.origin || value === url.origin + "/");
    },
    { expected: "an HTTPS origin without a path or credentials" },
  ),
);

export const OPEN_ITEM_SOURCE_ACTION_LIMIT = 4;
const ActionId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,39}$/));
const actionFields = { id: ActionId, label: customText(60) };
const OpenItemStepTitle = customText(OPEN_ITEM_STEP_MAX_LENGTH);
const ChecklistSteps = Schema.Array(OpenItemStepTitle).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(OPEN_ITEM_CHECKLIST_MAX_STEPS),
);

const isRecordUrlPrefix = (prefix: string) => {
  const url = customUrl(prefix);
  return (
    url !== null &&
    prefix.startsWith(url.origin + "/") &&
    !/[%\\\s]|\/\.{1,2}(?:\/|[?#]|$)/u.test(prefix) &&
    /(?:\/|\?id=|#[a-zA-Z0-9_-]*)$/u.test(prefix)
  );
};

export const OpenItemReceiptPublicKey = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u),
);
export const OpenItemPdfReceipt = Schema.Struct({
  received: OpenItemDate.check(Schema.isMaxLength(40)),
  part: Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^\d+(?:\.\d+)*$/u)),
  signature: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{86}$/u)),
});
export type OpenItemPdfReceipt = typeof OpenItemPdfReceipt.Type;
// Only a verified source returned by the server carries a verification key.
const VerifiedPdfReceipt = Schema.Struct({
  ...OpenItemPdfReceipt.fields,
  verifiedBy: OpenItemReceiptPublicKey,
});

export const OpenItemSourceAction = Schema.Union([
  Schema.Struct({
    ...actionFields,
    kind: Schema.Literal("checklist"),
    steps: ChecklistSteps,
    titleContains: Schema.optionalKey(customText(80).check(Schema.isMinLength(2))),
  }),
  Schema.Struct({
    ...actionFields,
    kind: Schema.Literal("link"),
    recordUrlPrefix: Schema.optionalKey(
      customText(1700).check(
        Schema.makeFilter(isRecordUrlPrefix, { expected: "a safe HTTPS record URL prefix" }),
      ),
    ),
  }),
  Schema.Struct({
    ...actionFields,
    kind: Schema.Literal("work"),
    instruction: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
    providerInstanceId: Schema.optionalKey(ProviderInstanceId),
    recordGuard: Schema.optionalKey(Schema.Literal("gmail-pdf")),
    receiptPublicKey: Schema.optionalKey(OpenItemReceiptPublicKey),
  }).check(
    Schema.makeFilter(
      (action) =>
        action.recordGuard
          ? action.providerInstanceId !== undefined && action.receiptPublicKey !== undefined
          : action.receiptPublicKey === undefined,
      {
        expected: "a specific provider and receipt verification key for guarded work",
      },
    ),
  ),
]);
export type OpenItemSourceAction = typeof OpenItemSourceAction.Type;
export type OpenItemChecklistAction = Extract<OpenItemSourceAction, { kind: "checklist" }>;

export const OpenItemSourceActions = Schema.Array(OpenItemSourceAction).check(
  Schema.isMaxLength(OPEN_ITEM_SOURCE_ACTION_LIMIT),
  Schema.makeFilter((actions) => new Set(actions.map(({ id }) => id)).size === actions.length, {
    expected: "distinct action IDs",
  }),
);
export type OpenItemSourceActions = typeof OpenItemSourceActions.Type;
export const OpenItemsSourceActions = Schema.Array(
  Schema.Struct({ source: OpenItemsSourceKind, actions: OpenItemSourceActions }),
).check(
  Schema.isMaxLength(OpenItemsSourceKind.literals.length),
  Schema.makeFilter(
    (groups) => new Set(groups.map(({ source }) => source)).size === groups.length,
    { expected: "one set of actions per source" },
  ),
);
export type OpenItemsSourceActions = typeof OpenItemsSourceActions.Type;
const ActionIds = Schema.Array(ActionId).check(
  Schema.isMaxLength(OPEN_ITEM_SOURCE_ACTION_LIMIT),
  Schema.makeFilter((ids) => new Set(ids).size === ids.length, { expected: "distinct action IDs" }),
);

const customReaderFields = {
  label: customText(80),
  tool: customText(128).check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/)),
  account: Schema.optionalKey(CustomAccount),
  origin: Schema.optionalKey(CustomOrigin),
  instructions: customText(2000),
};
// Agent-facing schedule schemas contain read criteria only, never work instructions.
export const OpenItemsCustomReaderDraft = Schema.Struct({
  ...customReaderFields,
  id: Schema.optionalKey(CustomId),
});
const customSourceFields = {
  ...customReaderFields,
  actions: Schema.optionalKey(OpenItemSourceActions),
};
export const OpenItemsCustomSourceDraft = Schema.Struct({
  ...customSourceFields,
  id: Schema.optionalKey(CustomId),
});
export type OpenItemsCustomSourceDraft = typeof OpenItemsCustomSourceDraft.Type;
export const OpenItemsCustomSource = Schema.Struct({ ...customSourceFields, id: CustomId });
export type OpenItemsCustomSource = typeof OpenItemsCustomSource.Type;
export const OpenItemsCustomSources = Schema.Array(OpenItemsCustomSource).check(
  Schema.isMaxLength(OPEN_ITEMS_CUSTOM_SOURCE_LIMIT),
);
export const OpenItemsCustomDrafts = Schema.Array(OpenItemsCustomSourceDraft).check(
  Schema.isMaxLength(OPEN_ITEMS_CUSTOM_SOURCE_LIMIT),
);
export const OpenItemsCustomRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const customOpenItemKey = (id: string) => `custom:${id}` as const;

export type OpenItemSourceRef =
  | { readonly source: OpenItemsSourceKind }
  | { readonly source: "custom"; readonly sourceId: string };

export function openItemSourceRefKey(ref: OpenItemSourceRef) {
  return ref.source === "custom" ? customOpenItemKey(ref.sourceId) : ref.source;
}

const customItemFields = {
  recordId: customText(256),
  excerpt: customText(280),
  actionIds: Schema.optionalKey(ActionIds),
  url: Schema.optionalKey(
    customText(2048).check(
      Schema.makeFilter((value) => customUrl(value) !== null, {
        expected: "an HTTPS link without credentials",
      }),
    ),
  ),
};
export const OpenItemsCustomRecord = Schema.Struct({
  ...customItemFields,
  pdfReceipt: Schema.optionalKey(OpenItemPdfReceipt),
  dueAt: Schema.optionalKey(OpenItemDate),
  title: customText(OPEN_ITEM_TITLE_MAX_LENGTH),
  direction: OpenItemDirection,
  account: Schema.optionalKey(CustomAccount),
});
export type OpenItemsCustomRecord = typeof OpenItemsCustomRecord.Type;

const isCustomRecord = Schema.is(OpenItemsCustomRecord);

export function isOpenItemsCustomRecordValid(
  source: OpenItemsCustomSourceDraft,
  record: OpenItemsCustomRecord,
): boolean {
  return (
    isCustomRecord(record) &&
    source.account === record.account &&
    (record.actionIds === undefined ||
      record.actionIds.every((id) => source.actions?.some((action) => action.id === id))) &&
    (record.url === undefined ||
      (source.origin !== undefined &&
        customUrl(record.url)?.origin === source.origin.replace(/\/$/, "")))
  );
}

export function openItemsPreviewTool(toolName: string) {
  const [prefix, server, tool, ...extra] = toolName.split("__");
  if (prefix !== "mcp" || !server || !tool || extra.length || /^t3(?:[-_]|$)/iu.test(server)) {
    return null;
  }
  return { server, tool };
}
export const OpenItemsPreviewInput = Schema.Struct({
  history: Schema.optionalKey(Schema.Never),
  source: OpenItemsCustomSourceDraft,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  confirmed: Schema.Literal(true),
});
export type OpenItemsPreviewInput = typeof OpenItemsPreviewInput.Type;
export const OpenItemsPreviewResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ok"), sample: Schema.NullOr(OpenItemsCustomRecord) }),
  Schema.Struct({
    status: Schema.Literals([
      "unsupported",
      "failed",
      "auth_failed",
      "tool_missing",
      "timeout",
      "invalid",
      "blocked",
    ]),
  }),
]);
export type OpenItemsPreviewResult = typeof OpenItemsPreviewResult.Type;

export const OPEN_ITEM_PREVIEW_PROMPT_LIMIT = 16_000;
export const OpenItemsPromptPreviewInput = Schema.Struct({
  source: Schema.optionalKey(Schema.Never),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  confirmed: Schema.Literal(true),
  history: Schema.Struct({
    prompt: sourceText(OPEN_ITEM_PREVIEW_PROMPT_LIMIT),
    examples: Schema.Array(
      Schema.Struct({
        title: OpenItemTitle,
        direction: OpenItemDirection,
        excerpt: Schema.optionalKey(sourceText(280)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(OPEN_ITEM_REVIEW_LIMIT)),
  }),
});
export type OpenItemsPromptPreviewInput = typeof OpenItemsPromptPreviewInput.Type;
export const OpenItemsPromptPreviewResult = Schema.Struct({
  status: Schema.Literal("compared"),
  decisions: Schema.Array(Schema.Literals([...OpenItemDirection.literals, "exclude"])).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(OPEN_ITEM_REVIEW_LIMIT),
  ),
});
export type OpenItemsPromptPreviewResult = typeof OpenItemsPromptPreviewResult.Type;
export const OpenItemsPreviewRequest = Schema.Union([
  OpenItemsPromptPreviewInput,
  OpenItemsPreviewInput,
]);
export type OpenItemsPreviewRequest = typeof OpenItemsPreviewRequest.Type;
export const OpenItemsPreviewResponse = Schema.Union([
  OpenItemsPromptPreviewResult,
  OpenItemsPreviewResult,
]);
export type OpenItemsPreviewResponse = typeof OpenItemsPreviewResponse.Type;

const OpenItemCustomSource = Schema.Struct({
  kind: Schema.Literal("custom"),
  scheduledTaskId: ScheduledTaskId,
  sourceId: CustomId,
  label: customText(80),
  ...customItemFields,
  titleEdited: Schema.optionalKey(Schema.Boolean),
  pdfReceipt: Schema.optionalKey(VerifiedPdfReceipt),
});
export const OpenItemSlackSource = Schema.Struct({
  kind: Schema.Literal("slack"),
  actionIds: Schema.optionalKey(ActionIds),
  scheduledTaskId: ScheduledTaskId,
  conversationKey: sourceText(200),
  messageId: sourceText(320),
  /** Item revision from the last applied Slack check, distinct from a later user edit. */
  syncedAt: Schema.optionalKey(IsoDateTime),
  titleEdited: Schema.optionalKey(Schema.Boolean),
  url: sourceText(2048),
  /** A short plain-text summary of the thread, not just its most recent reply. */
  excerpt: sourceText(280),
});
export type OpenItemSlackSource = typeof OpenItemSlackSource.Type;

export const OpenItemExternalSource = Schema.Struct({
  kind: Schema.Literals(["jira", "outlook", "github", "gitlab"]),
  actionIds: Schema.optionalKey(ActionIds),
  scheduledTaskId: ScheduledTaskId,
  titleEdited: Schema.optionalKey(Schema.Boolean),
  /** Jira issue key, Outlook conversation ID, or GitHub/GitLab <repo>#<number>. */
  conversationKey: sourceText(OPEN_ITEM_CONVERSATION_KEY_MAX_LENGTH),
  /** Jira comment ID (or "issue" when comment-less), Outlook immutable internet message ID, or "issue" for GitHub/GitLab. */
  messageId: sourceText(320),
  url: sourceText(2048),
  excerpt: sourceText(280),
});
export type OpenItemExternalSource = typeof OpenItemExternalSource.Type;

export const OpenItemSource = Schema.Union([
  OpenItemSlackSource,
  OpenItemExternalSource,
  OpenItemCustomSource,
]);

export const OpenItemRepeat = Schema.Struct({
  frequency: Schema.Literals(["daily", "weekly", "monthly", "yearly"]),
  timeZone: customText(128).check(Schema.isPattern(/^[A-Za-z]/u)),
});
export type OpenItemRepeat = typeof OpenItemRepeat.Type;

const commitmentFields = {
  counterparty: Schema.optionalKey(Schema.NullOr(customText(OPEN_ITEM_COUNTERPARTY_MAX_LENGTH))),
  repeat: Schema.optionalKey(Schema.NullOr(OpenItemRepeat)),
};

const isWatchKind = Schema.is(OpenItemsSourceKind);
const isWatchId = Schema.is(CustomId);
export const OpenItemWatch = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  sourceKey: customText(80).check(
    Schema.makeFilter(
      (key) => isWatchKind(key) || (key.startsWith("custom:") && isWatchId(key.slice(7))),
    ),
  ),
  condition: customText(OPEN_ITEM_WATCH_MAX_LENGTH),
});
export type OpenItemWatch = typeof OpenItemWatch.Type;

const monitoringFields = {
  checkBackAt: Schema.optionalKey(Schema.NullOr(OpenItemDate)),
  watch: Schema.optionalKey(Schema.NullOr(OpenItemWatch)),
};

export const OpenItemChecklist = Schema.Struct({
  steps: Schema.Array(Schema.Struct({ title: OpenItemStepTitle, done: Schema.Boolean })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(OPEN_ITEM_CHECKLIST_MAX_STEPS),
  ),
  notes: Schema.optionalKey(
    sourceText(OPEN_ITEM_NOTES_MAX_LENGTH).check(Schema.isPattern(/^(?:[^\p{Cc}]|[\r\n\t])+$/u)),
  ),
  reusable: Schema.optionalKey(Schema.Boolean),
});
export type OpenItemChecklist = typeof OpenItemChecklist.Type;

export const OpenItemChecklistTemplate = Schema.Struct({
  id: OpenItemId,
  title: OpenItemTitle,
  steps: ChecklistSteps,
});
export type OpenItemChecklistTemplate = typeof OpenItemChecklistTemplate.Type;

export const OpenItem = Schema.Struct({
  ...commitmentFields,
  ...monitoringFields,
  checklist: Schema.optionalKey(Schema.NullOr(OpenItemChecklist)),
  archivedAt: Schema.optionalKey(Schema.NullOr(OpenItemDate)),
  attentionAt: Schema.optionalKey(Schema.NullOr(OpenItemDate)),
  attentionEvidence: Schema.optionalKey(Schema.NullOr(sourceText(500))),
  id: OpenItemId,
  relatedItemIds: Schema.optionalKey(Schema.Array(OpenItemId)),
  excludedItemIds: Schema.optionalKey(Schema.Array(OpenItemId)),
  title: OpenItemTitle,
  direction: OpenItemDirection,
  status: OpenItemStatus,
  dueAt: Schema.NullOr(IsoDateTime),
  snoozedUntil: Schema.NullOr(IsoDateTime),
  threadId: Schema.NullOr(ThreadId),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  workRevision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  inProgressAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  workThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  issueUrl: Schema.optionalKey(sourceText(2048)),
  source: Schema.optionalKey(Schema.NullOr(OpenItemSource)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
});
export type OpenItem = typeof OpenItem.Type;

export function openItemActionUrl(item: OpenItem, action: OpenItemSourceAction): string | null {
  const source = item.source;
  if (!source || action.kind !== "link") return null;
  const prefix = action.recordUrlPrefix;
  if (prefix === undefined) {
    return source.url && customUrl(source.url) ? source.url : null;
  }
  if (
    source.kind !== "custom" ||
    !isRecordUrlPrefix(prefix) ||
    !/^[a-zA-Z0-9_-]{1,256}$/u.test(source.recordId)
  )
    return null;
  const target = prefix + encodeURIComponent(source.recordId);
  return customUrl(target)?.origin === customUrl(prefix)?.origin ? target : null;
}

const isVerifiedReceipt = Schema.is(VerifiedPdfReceipt);

export function openItemPdfReceipt(source: typeof OpenItemSource.Type) {
  if (
    source.kind !== "custom" ||
    source.url !== undefined ||
    !/^pdf-[a-f0-9]{32}$/u.test(source.recordId) ||
    !isVerifiedReceipt(source.pdfReceipt)
  )
    return null;
  const { received, part } = source.pdfReceipt;
  return { received, part };
}

export function openItemSourceActions(
  item: OpenItem,
  task:
    | Pick<
        ScheduledTask,
        | "id"
        | "createdAt"
        | "enabled"
        | "openItemsEnabled"
        | "openItemsSources"
        | "openItemsCustomSources"
        | "openItemsSourceActions"
      >
    | undefined,
): readonly OpenItemSourceAction[] {
  const source = item.source;
  if (
    !source ||
    !task?.enabled ||
    !task.openItemsEnabled ||
    task.id !== source.scheduledTaskId ||
    !(Date.parse(task.createdAt) <= Date.parse(item.createdAt)) ||
    item.status !== "open"
  )
    return [];
  let actions: readonly OpenItemSourceAction[] | undefined;
  if (source.kind === "custom") {
    const reader = task.openItemsCustomSources?.find(({ id }) => id === source.sourceId);
    if (
      !reader ||
      (source.url !== undefined &&
        (!reader.origin || customUrl(source.url)?.origin !== reader.origin.replace(/\/$/, "")))
    )
      return [];
    actions = reader.actions;
  } else {
    if (!(task.openItemsSources ?? LEGACY_OPEN_ITEMS_SOURCES).includes(source.kind)) return [];
    actions = task.openItemsSourceActions?.find(
      ({ source: kind }) => kind === source.kind,
    )?.actions;
  }
  return (actions ?? []).filter((action) => {
    if (source.actionIds !== undefined && !source.actionIds.includes(action.id)) return false;
    if (action.kind === "checklist") {
      // Legacy scans didn't select actions. Only show a matching title rule on those items.
      return action.titleContains
        ? item.title.toLowerCase().includes(action.titleContains.toLowerCase())
        : source.actionIds !== undefined;
    }
    if (action.kind === "link") return openItemActionUrl(item, action) !== null;
    return (
      item.workThreadId == null &&
      item.inProgressAt == null &&
      (action.recordGuard === undefined ||
        (item.direction === "needs_me" &&
          source.kind === "custom" &&
          source.pdfReceipt?.verifiedBy === action.receiptPublicKey &&
          openItemPdfReceipt(source) !== null))
    );
  });
}

export function isOpenItemSupervisedProviderReady(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  model?: string,
): boolean {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return (
    !!provider?.enabled &&
    provider.installed &&
    provider.status === "ready" &&
    provider.availability !== "unavailable" &&
    provider.auth.status !== "unauthenticated" &&
    (model === undefined || provider.models.some(({ slug }) => slug === model)) &&
    (provider.supportedRuntimeModes?.includes("approval-required") ?? true)
  );
}

export function isOpenItemActionProviderReady(
  action: OpenItemSourceAction,
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  model?: string,
): boolean {
  if (
    action.kind !== "work" ||
    (action.providerInstanceId && action.providerInstanceId !== instanceId)
  )
    return false;
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return (
    isOpenItemSupervisedProviderReady(instanceId, providers, model) &&
    (action.recordGuard === undefined ||
      (action.providerInstanceId === instanceId &&
        provider?.driver === "hermes" &&
        provider.auth.status === "authenticated" &&
        providers.filter((entry) => entry.enabled && entry.driver === "hermes").length === 1))
  );
}

export const OpenItemSearchInput = Schema.Struct({
  query: customText(OPEN_ITEM_SEARCH_MAX_LENGTH),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export const OPEN_ITEM_LOOKUP_LIMIT = 100;
export const OpenItemsLookupInput = Schema.Struct({
  query: customText(OPEN_ITEM_SEARCH_MAX_LENGTH),
  confirmed: Schema.Literal(true),
});
export type OpenItemsLookupInput = typeof OpenItemsLookupInput.Type;

const LookupRecord = Schema.Struct({
  id: customText(128),
  source: customText(80),
  title: customText(OPEN_ITEM_TITLE_MAX_LENGTH),
  occurredAt: Schema.optionalKey(OpenItemDate),
  excerpt: Schema.optionalKey(customText(280)),
  cancelled: Schema.optionalKey(Schema.Boolean),
});
export const OpenItemsLookupResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    records: Schema.Array(LookupRecord).check(
      Schema.isMaxLength(OPEN_ITEM_LOOKUP_LIMIT),
      Schema.makeFilter((records) => new Set(records.map(({ id }) => id)).size === records.length, {
        expected: "distinct lookup record IDs",
      }),
    ),
    partial: Schema.Boolean,
    unavailableSources: Schema.optionalKey(
      Schema.Array(customText(80)).check(Schema.isMaxLength(10)),
    ),
  }),
  Schema.Struct({
    status: Schema.Literals(["unsupported", "failed", "invalid", "timeout", "blocked"]),
  }),
]);
export type OpenItemsLookupResult = typeof OpenItemsLookupResult.Type;

export const OpenItemListInput = Schema.Struct({
  slackStatusOnly: Schema.optionalKey(Schema.Boolean),
  search: Schema.optionalKey(OpenItemSearchInput),
});
export type OpenItemListInput = typeof OpenItemListInput.Type;

export const OpenItemTransition = Schema.Struct({
  id: TrimmedNonEmptyString,
  itemId: OpenItemId,
  title: OpenItemTitle,
  kind: Schema.Literals(["closed", "reopened", "dismissed"]),
  createdAt: IsoDateTime,
  /** Set when a source task's re-check closed the item instead of the user. */
  closedBy: Schema.optionalKey(Schema.Literals(["agent"])),
  evidence: Schema.optionalKey(Schema.String),
});
export type OpenItemTransition = typeof OpenItemTransition.Type;

export const OpenItemSourceRunStatus = Schema.Literals([
  "ok",
  "rate_limited",
  "auth_failed",
  "failed",
]);
export type OpenItemSourceRunStatus = typeof OpenItemSourceRunStatus.Type;

const scanCount = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000_000 }));
export const OpenItemScanSample = Schema.Struct({
  title: customText(160).check(
    Schema.makeFilter((text) => !/@|:\/\/|www\./iu.test(text), {
      expected: "a short summary without links or contact details",
    }),
  ),
  reason: Schema.Literals(["informational", "duplicate", "irrelevant", "uncertain", "other"]),
});
export type OpenItemScanSample = typeof OpenItemScanSample.Type;

export const OpenItemScanSummary = Schema.Struct({
  examined: scanCount,
  excluded: scanCount,
  uncertain: scanCount,
  partial: Schema.Boolean,
  samples: Schema.optionalKey(
    Schema.Array(OpenItemScanSample).check(Schema.isMaxLength(OPEN_ITEM_REVIEW_LIMIT)),
  ),
}).check(
  Schema.makeFilter(
    (s) =>
      s.excluded <= s.examined &&
      s.uncertain <= s.examined &&
      (s.samples?.length ?? 0) <= s.excluded,
    { expected: "scan counts consistent with the records examined" },
  ),
);
export type OpenItemScanSummary = typeof OpenItemScanSummary.Type;

const sourceHealthFields = {
  scheduledTaskId: ScheduledTaskId,
  scan: Schema.optionalKey(OpenItemScanSummary),
  lastAttemptAt: Schema.optionalKey(OpenItemDate),
  lastSuccessAt: Schema.NullOr(IsoDateTime),
  consecutiveFailures: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  nextAllowedAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
};
const customInstance = { source: Schema.Literal("custom"), sourceId: CustomId };
export const OpenItemSourceHealth = Schema.Union([
  Schema.Struct({ ...sourceHealthFields, source: OpenItemsSourceKind }),
  Schema.Struct({ ...sourceHealthFields, ...customInstance, label: customText(80) }),
]);
export type OpenItemSourceHealth = typeof OpenItemSourceHealth.Type;

export const OpenItemsSlackSocketState = Schema.Literals([
  "disabled",
  "connecting",
  "connected",
  "auth_failed",
  "error",
]);
export type OpenItemsSlackSocketState = typeof OpenItemsSlackSocketState.Type;

export const OpenItemsSlackSocketStatus = Schema.Struct({
  configured: Schema.Boolean,
  state: OpenItemsSlackSocketState,
  workspaceUrl: Schema.NullOr(Schema.String),
  selfUserId: Schema.NullOr(Schema.String),
  selfUserName: Schema.NullOr(Schema.String),
  lastConnectedAt: Schema.NullOr(IsoDateTime),
  lastEventAt: Schema.NullOr(IsoDateTime),
  pendingEventsCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lastError: Schema.NullOr(Schema.String),
});
export type OpenItemsSlackSocketStatus = typeof OpenItemsSlackSocketStatus.Type;

export const OPEN_ITEMS_REVIEW_HISTORY_LIMIT = 512;
export const OPEN_ITEM_PRIORITY_LIMIT = 200;
export const OPEN_ITEM_PRIORITY_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const OPEN_ITEM_VIEW_LIMIT = 64;

const PreferenceItemId = Schema.NonEmptyString.check(Schema.isMaxLength(256));
const Priority = Schema.Literals(["now", "today", "low"]);
const Reviews = Schema.Array(
  Schema.Struct({
    id: PreferenceItemId,
    revision: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  }),
).check(Schema.isMaxLength(OPEN_ITEMS_REVIEW_HISTORY_LIMIT));
export const OpenItemPriorityRule = Schema.Struct({
  scope: Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  phrase: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(2), Schema.isMaxLength(80)),
  priority: Priority,
  enabled: Schema.Boolean,
});
export const openItemRuleKey = (rule: typeof OpenItemPriorityRule.Type) =>
  JSON.stringify([rule.scope, rule.phrase.toLowerCase()]);
const Rules = Schema.Array(OpenItemPriorityRule).check(
  Schema.isMaxLength(100),
  Schema.makeFilter((rules) => new Set(rules.map(openItemRuleKey)).size === rules.length, {
    expected: "distinct priority rules",
  }),
);
export const OpenItemSavedView = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  source: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  tab: Schema.Literals(["all", "needs-you", "in-progress", "waiting", "done"]),
  deadline: Schema.Literals(["all", "now", "today", "upcoming", "undated"]),
  changes: Schema.Literals(["all", "new", "changed"]),
});
export type OpenItemSavedView = typeof OpenItemSavedView.Type;

// The authenticated environment owns the entire snapshot. Never take a host ID from a rule.
export const OpenItemsPreferences = Schema.Struct({
  reviewed: Reviews,
  priorities: Schema.Array(
    Schema.Struct({
      id: PreferenceItemId,
      priority: Priority,
      updatedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ).check(Schema.isMaxLength(OPEN_ITEM_PRIORITY_LIMIT)),
  rules: Rules,
  views: Schema.Array(OpenItemSavedView).check(Schema.isMaxLength(OPEN_ITEM_VIEW_LIMIT)),
});
export type OpenItemsPreferences = typeof OpenItemsPreferences.Type;

export const OpenItemsPreferenceChange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("import"), preferences: OpenItemsPreferences }),
  Schema.Struct({ kind: Schema.Literal("review"), reviewed: Reviews }),
  Schema.Struct({
    kind: Schema.Literal("priority"),
    id: PreferenceItemId,
    priority: Schema.NullOr(Priority),
  }),
  Schema.Struct({ kind: Schema.Literal("rules"), previous: Rules, rules: Rules }),
  Schema.Struct({ kind: Schema.Literal("saveView"), view: OpenItemSavedView }),
  Schema.Struct({ kind: Schema.Literal("deleteView"), view: OpenItemSavedView }),
]);
export type OpenItemsPreferenceChange = typeof OpenItemsPreferenceChange.Type;

export const OpenItemListResult = Schema.Struct({
  preferenceSync: Schema.optionalKey(Schema.Literal(true)),
  /** All open and recently closed items, or a page of matches across the full history. */
  items: ForwardCompatibleArray(OpenItem),
  inboxFeatures: Schema.optionalKey(Schema.Literal(true)),
  monitoringFeatures: Schema.optionalKey(Schema.Literal(true)),
  promptPreview: Schema.optionalKey(Schema.Literal(true)),
  checklistTemplates: Schema.optionalKey(
    Schema.Array(OpenItemChecklistTemplate).check(
      Schema.isMaxLength(OPEN_ITEM_CHECKLIST_TEMPLATE_LIMIT),
    ),
  ),
  hasMore: Schema.optionalKey(Schema.Boolean),
  /** Close, reopen, and dismiss events in the same recent window. */
  transitions: Schema.optionalKey(ForwardCompatibleArray(OpenItemTransition)),
  sourceHealth: Schema.optionalKey(ForwardCompatibleArray(OpenItemSourceHealth)),
  slackSocket: Schema.optionalKey(OpenItemsSlackSocketStatus),
});
export type OpenItemListResult = typeof OpenItemListResult.Type;

export const OpenItemAddInput = Schema.Struct({
  ...commitmentFields,
  issueUrl: OpenItem.fields.issueUrl,
  title: OpenItemTitle,
  direction: OpenItemDirection,
  dueAt: Schema.optionalKey(Schema.NullOr(OpenItemDate)),
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
});
export type OpenItemAddInput = typeof OpenItemAddInput.Type;

/** Edit, Done, Reopen, Snooze and Unsnooze are all partial updates; absent keys stay unchanged. */
export const OpenItemUpdateInput = Schema.Struct({
  ...commitmentFields,
  ...monitoringFields,
  checklist: Schema.optionalKey(Schema.NullOr(OpenItemChecklist)),
  archived: Schema.optionalKey(Schema.Boolean),
  id: OpenItemId,
  expectedUpdatedAt: Schema.optionalKey(OpenItemDate),
  link: Schema.optionalKey(Schema.Struct({ id: OpenItemId, related: Schema.Boolean })),
  title: Schema.optionalKey(OpenItemTitle),
  direction: Schema.optionalKey(OpenItemDirection),
  status: Schema.optionalKey(OpenItemStatus),
  dueAt: Schema.optionalKey(Schema.NullOr(OpenItemDate)),
  snoozedUntil: Schema.optionalKey(Schema.NullOr(OpenItemDate)),
  inProgress: Schema.optionalKey(Schema.Boolean),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
});
export type OpenItemUpdateInput = typeof OpenItemUpdateInput.Type;

export const OpenItemDeleteInput = Schema.Struct({ id: OpenItemId });
export type OpenItemDeleteInput = typeof OpenItemDeleteInput.Type;

export const OpenItemMutationResult = Schema.Struct({ item: OpenItem });
export type OpenItemMutationResult = typeof OpenItemMutationResult.Type;

export const OpenItemDeleteResult = Schema.Struct({ id: OpenItemId });
export type OpenItemDeleteResult = typeof OpenItemDeleteResult.Type;

export const OpenItemWorkDraft = Schema.Struct({
  checklistUpdatedAt: Schema.optionalKey(OpenItemDate),
  projectId: Schema.NullOr(ProjectId),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: Schema.Literal("default"),
  instruction: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
});
export type OpenItemWorkDraft = typeof OpenItemWorkDraft.Type;

export const OpenItemWorkInput = Schema.Struct({ id: OpenItemId });
export type OpenItemWorkInput = typeof OpenItemWorkInput.Type;

const OpenItemWorkRetry = Schema.Struct({ commandId: CommandId, worktree: Schema.Boolean });

export const OpenItemActionRequest = Schema.Struct({
  id: ActionId,
  sourceRevision: OpenItemsCustomRevision,
  itemUpdatedAt: OpenItemDate,
  modelSelection: ModelSelection,
});
export type OpenItemActionRequest = typeof OpenItemActionRequest.Type;

export const OpenItemStartWorkInput = Schema.Union([
  Schema.Struct({ ...OpenItemWorkInput.fields, action: OpenItemActionRequest }),
  Schema.Struct({ ...OpenItemWorkInput.fields, draft: OpenItemWorkDraft }),
  Schema.Struct({ ...OpenItemWorkInput.fields, retry: OpenItemWorkRetry }),
]);
export type OpenItemStartWorkInput = typeof OpenItemStartWorkInput.Type;

export const OpenItemWorkState = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("available"),
    selectableRuntimeModes: Schema.optionalKey(Schema.Literal(true)),
    sourceActions: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({
    status: Schema.Literal("recovery_needed"),
    retry: Schema.optionalKey(OpenItemWorkRetry),
  }),
  Schema.Struct({ status: Schema.Literal("open_thread"), threadId: ThreadId }),
]);
export type OpenItemWorkState = typeof OpenItemWorkState.Type;

const OpenItemBuiltinProposal = Schema.Struct({
  title: OpenItemTitle,
  dueAt: Schema.optionalKey(OpenItemDate),
  actionIds: Schema.optionalKey(ActionIds),
  direction: OpenItemDirection,
  source: OpenItemsSourceKind,
  conversationKey: sourceText(OPEN_ITEM_CONVERSATION_KEY_MAX_LENGTH),
  messageId: sourceText(320),
  url: sourceText(2048),
  excerpt: sourceText(280),
});
export const OpenItemReportProposal = Schema.Union([
  OpenItemBuiltinProposal,
  Schema.Struct({
    ...customInstance,
    ...OpenItemsCustomRecord.fields,
    // Only refresh a previously reported record when the reader has better context.
    refreshText: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type OpenItemReportProposal = typeof OpenItemReportProposal.Type;

const reportStatusFields = {
  status: OpenItemSourceRunStatus,
  scan: Schema.optionalKey(OpenItemScanSummary),
  /** The server caps the backoff at 24 hours. */
  retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  error: Schema.optionalKey(sourceText(500)),
};
export const OpenItemReportSourceStatus = Schema.Union([
  Schema.Struct({ ...reportStatusFields, source: OpenItemsSourceKind }),
  Schema.Struct({ ...reportStatusFields, ...customInstance }),
]);
export type OpenItemReportSourceStatus = typeof OpenItemReportSourceStatus.Type;

export const OpenItemReportCheck = Schema.Struct({
  itemId: OpenItemId,
  result: Schema.Literals([
    "activity",
    "resolved",
    "still_open",
    "needs_me",
    "waiting_on_other",
    "in_progress",
  ]),
  observedAt: Schema.optionalKey(OpenItemDate),
  /** For Slack text repairs use the listed permalink; state changes need a newer reply. */
  slackReplyUrl: Schema.optionalKey(sourceText(2048)),
  /** A short quote from the reply, or evidence of resolution for other sources. */
  evidence: Schema.optionalKey(sourceText(500)),
  /** Slack or Outlook: repair a vague title or summary separately from the evidence. */
  title: Schema.optionalKey(OpenItemTitle),
  excerpt: Schema.optionalKey(sourceText(280)),
});
export type OpenItemReportCheck = typeof OpenItemReportCheck.Type;

export const OPEN_ITEM_REPORT_MAX_CHECKS =
  (OpenItemsSourceKind.literals.length + OPEN_ITEMS_CUSTOM_SOURCE_LIMIT) *
  OPEN_ITEM_RECHECK_LIMIT_PER_SOURCE;

/** Task identity comes from the authenticated scheduled task; each link is checked against its source. */
export const OpenItemReportInput = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  proposals: Schema.Array(OpenItemReportProposal).check(
    Schema.isMaxLength(OPEN_ITEM_REPORT_MAX_PROPOSALS),
  ),
  /** One status per source this run read; sending it finishes the run's check. */
  sources: Schema.optionalKey(
    Schema.Array(OpenItemReportSourceStatus).check(
      Schema.isMaxLength(OpenItemsSourceKind.literals.length + OPEN_ITEMS_CUSTOM_SOURCE_LIMIT),
    ),
  ),
  checks: Schema.optionalKey(
    Schema.Array(OpenItemReportCheck).check(Schema.isMaxLength(OPEN_ITEM_REPORT_MAX_CHECKS)),
  ),
});
export type OpenItemReportInput = typeof OpenItemReportInput.Type;

export const OpenItemReportResult = Schema.Struct({
  accepted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  duplicates: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rejected: Schema.Array(Schema.Struct({ messageId: Schema.String, message: Schema.String })),
  closed: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  sources: Schema.Array(OpenItemSourceHealth),
  checks: Schema.Array(OpenItemReportCheck),
});
export type OpenItemReportResult = typeof OpenItemReportResult.Type;

export const OpenItemRetrySourceInput = Schema.Union([
  Schema.Struct({ scheduledTaskId: ScheduledTaskId, source: OpenItemsSourceKind }),
  Schema.Struct({ scheduledTaskId: ScheduledTaskId, ...customInstance }),
]);
export type OpenItemRetrySourceInput = typeof OpenItemRetrySourceInput.Type;

const SlackAppToken = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) => value.startsWith("xapp-") && value.length <= 512, {
    expected: "a Slack app-level token starting with xapp-",
  }),
);
const SlackUserToken = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) => value.startsWith("xoxp-") && value.length <= 512, {
    expected: "a Slack user OAuth token starting with xoxp-",
  }),
);

export const OpenItemsSlackConfigureInput = Schema.Struct({
  appToken: SlackAppToken,
  userToken: SlackUserToken,
});
export type OpenItemsSlackConfigureInput = typeof OpenItemsSlackConfigureInput.Type;

export const OpenItemsSlackDisconnectInput = Schema.Struct({});
export type OpenItemsSlackDisconnectInput = typeof OpenItemsSlackDisconnectInput.Type;

export class OpenItemError extends Schema.TaggedError<OpenItemError>()("OpenItemError", {
  message: Schema.String,
  itemId: Schema.optional(OpenItemId),
  cause: Schema.optional(Schema.Defect()),
}) {}
