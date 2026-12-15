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
import { RuntimeMode } from "./providerPolicy.ts";

export const OPEN_ITEM_TITLE_MAX_LENGTH = 500;
export const OPEN_ITEM_REPORT_MAX_PROPOSALS = 50;
export const OPEN_ITEM_RECHECK_LIMIT_PER_SOURCE = 20;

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
const OPEN_ITEM_CONVERSATION_KEY_MAX_LENGTH = 400;

export const OpenItemDirection = Schema.Literals(["needs_me", "waiting_on_other", "maybe"]);
export type OpenItemDirection = typeof OpenItemDirection.Type;
export const OpenItemStatus = Schema.Literals(["open", "done"]);
export type OpenItemStatus = typeof OpenItemStatus.Type;

/** An item lives on one server, so its thread link resolves against that same environment. */
const sourceText = (maxLength: number) =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(maxLength));

export const OpenItemSlackSource = Schema.Struct({
  kind: Schema.Literal("slack"),
  scheduledTaskId: ScheduledTaskId,
  conversationKey: sourceText(200),
  messageId: sourceText(320),
  url: sourceText(2048),
  /** A short plain-text quote from the reported message, never the full conversation. */
  excerpt: sourceText(280),
});
export type OpenItemSlackSource = typeof OpenItemSlackSource.Type;

export const OpenItemExternalSource = Schema.Struct({
  kind: Schema.Literals(["jira", "outlook", "github", "gitlab"]),
  scheduledTaskId: ScheduledTaskId,
  /** Jira issue key, Outlook conversation ID, or GitHub/GitLab <repo>#<number>. */
  conversationKey: sourceText(OPEN_ITEM_CONVERSATION_KEY_MAX_LENGTH),
  /** Jira comment ID (or "issue" when comment-less), Outlook immutable internet message ID, or "issue" for GitHub/GitLab. */
  messageId: sourceText(320),
  url: sourceText(2048),
  excerpt: sourceText(280),
});
export type OpenItemExternalSource = typeof OpenItemExternalSource.Type;

export const OpenItemSource = Schema.Union([OpenItemSlackSource, OpenItemExternalSource]);

export const OpenItem = Schema.Struct({
  id: OpenItemId,
  title: OpenItemTitle,
  direction: OpenItemDirection,
  status: OpenItemStatus,
  dueAt: Schema.NullOr(IsoDateTime),
  snoozedUntil: Schema.NullOr(IsoDateTime),
  threadId: Schema.NullOr(ThreadId),
  workRevision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  inProgressAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  workThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  source: Schema.optionalKey(Schema.NullOr(OpenItemSource)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
});
export type OpenItem = typeof OpenItem.Type;

export const OpenItemListInput = Schema.Struct({});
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

export const OpenItemSourceHealth = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  source: OpenItemsSourceKind,
  lastSuccessAt: Schema.NullOr(IsoDateTime),
  consecutiveFailures: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  nextAllowedAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
});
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

export const OpenItemListResult = Schema.Struct({
  /** Every open item, plus items closed within the server's recent window. */
  items: ForwardCompatibleArray(OpenItem),
  /** Close, reopen, and dismiss events in the same recent window. */
  transitions: Schema.optionalKey(ForwardCompatibleArray(OpenItemTransition)),
  sourceHealth: Schema.optionalKey(ForwardCompatibleArray(OpenItemSourceHealth)),
  slackSocket: Schema.optionalKey(OpenItemsSlackSocketStatus),
});
export type OpenItemListResult = typeof OpenItemListResult.Type;

export const OpenItemAddInput = Schema.Struct({
  title: OpenItemTitle,
  direction: OpenItemDirection,
  dueAt: Schema.optionalKey(Schema.NullOr(OpenItemDate)),
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
});
export type OpenItemAddInput = typeof OpenItemAddInput.Type;

/** Edit, Done, Reopen, Snooze and Unsnooze are all partial updates; absent keys stay unchanged. */
export const OpenItemUpdateInput = Schema.Struct({
  id: OpenItemId,
  title: Schema.optionalKey(OpenItemTitle),
  direction: Schema.optionalKey(OpenItemDirection),
  status: Schema.optionalKey(OpenItemStatus),
  dueAt: Schema.optionalKey(Schema.NullOr(OpenItemDate)),
  snoozedUntil: Schema.optionalKey(Schema.NullOr(OpenItemDate)),
  inProgress: Schema.optionalKey(Schema.Boolean),
});
export type OpenItemUpdateInput = typeof OpenItemUpdateInput.Type;

export const OpenItemDeleteInput = Schema.Struct({ id: OpenItemId });
export type OpenItemDeleteInput = typeof OpenItemDeleteInput.Type;

export const OpenItemMutationResult = Schema.Struct({ item: OpenItem });
export type OpenItemMutationResult = typeof OpenItemMutationResult.Type;

export const OpenItemDeleteResult = Schema.Struct({ id: OpenItemId });
export type OpenItemDeleteResult = typeof OpenItemDeleteResult.Type;

export const OpenItemWorkDraft = Schema.Struct({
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

export const OpenItemStartWorkInput = Schema.Union([
  Schema.Struct({ ...OpenItemWorkInput.fields, draft: OpenItemWorkDraft }),
  Schema.Struct({ ...OpenItemWorkInput.fields, retry: OpenItemWorkRetry }),
]);
export type OpenItemStartWorkInput = typeof OpenItemStartWorkInput.Type;

export const OpenItemWorkState = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("available"),
    selectableRuntimeModes: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({
    status: Schema.Literal("recovery_needed"),
    retry: Schema.optionalKey(OpenItemWorkRetry),
  }),
  Schema.Struct({ status: Schema.Literal("open_thread"), threadId: ThreadId }),
]);
export type OpenItemWorkState = typeof OpenItemWorkState.Type;

export const OpenItemReportProposal = Schema.Struct({
  title: OpenItemTitle,
  direction: OpenItemDirection,
  source: OpenItemsSourceKind,
  conversationKey: sourceText(OPEN_ITEM_CONVERSATION_KEY_MAX_LENGTH),
  messageId: sourceText(320),
  url: sourceText(2048),
  excerpt: sourceText(280),
});
export type OpenItemReportProposal = typeof OpenItemReportProposal.Type;

export const OpenItemReportSourceStatus = Schema.Struct({
  source: OpenItemsSourceKind,
  status: OpenItemSourceRunStatus,
  /** The server caps the backoff at 24 hours. */
  retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  error: Schema.optionalKey(sourceText(500)),
});
export type OpenItemReportSourceStatus = typeof OpenItemReportSourceStatus.Type;

export const OpenItemReportCheck = Schema.Struct({
  itemId: OpenItemId,
  result: Schema.Literals(["resolved", "still_open"]),
  /** A quote or link from the source that shows the item is resolved. */
  evidence: Schema.optionalKey(sourceText(500)),
});
export type OpenItemReportCheck = typeof OpenItemReportCheck.Type;

export const OPEN_ITEM_REPORT_MAX_CHECKS =
  OpenItemsSourceKind.literals.length * OPEN_ITEM_RECHECK_LIMIT_PER_SOURCE;

/** Task identity comes from the authenticated scheduled task; each link is checked against its source. */
export const OpenItemReportInput = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  proposals: Schema.Array(OpenItemReportProposal).check(
    Schema.isMaxLength(OPEN_ITEM_REPORT_MAX_PROPOSALS),
  ),
  /** One status per source this run read; sending it finishes the run's check. */
  sources: Schema.optionalKey(
    Schema.Array(OpenItemReportSourceStatus).check(
      Schema.isMaxLength(OpenItemsSourceKind.literals.length),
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

export const OpenItemRetrySourceInput = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  source: OpenItemsSourceKind,
});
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
