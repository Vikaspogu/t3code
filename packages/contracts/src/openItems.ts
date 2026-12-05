import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  OpenItemId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const OPEN_ITEM_TITLE_MAX_LENGTH = 500;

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

export const OpenItemsSourceKind = Schema.Literals(["slack", "jira", "outlook"]);
export type OpenItemsSourceKind = typeof OpenItemsSourceKind.Type;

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
  kind: Schema.Literals(["jira", "outlook"]),
  scheduledTaskId: ScheduledTaskId,
  /** Jira issue key or Outlook conversation ID. */
  conversationKey: sourceText(200),
  /** Jira comment ID or Outlook immutable internet message ID. */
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
});
export type OpenItemTransition = typeof OpenItemTransition.Type;

export const OpenItemListResult = Schema.Struct({
  /** Every open item, plus items closed within the server's recent window. */
  items: ForwardCompatibleArray(OpenItem),
  /** Close, reopen, and dismiss events in the same recent window. */
  transitions: Schema.optionalKey(ForwardCompatibleArray(OpenItemTransition)),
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
});
export type OpenItemUpdateInput = typeof OpenItemUpdateInput.Type;

export const OpenItemDeleteInput = Schema.Struct({ id: OpenItemId });
export type OpenItemDeleteInput = typeof OpenItemDeleteInput.Type;

export const OpenItemMutationResult = Schema.Struct({ item: OpenItem });
export type OpenItemMutationResult = typeof OpenItemMutationResult.Type;

export const OpenItemDeleteResult = Schema.Struct({ id: OpenItemId });
export type OpenItemDeleteResult = typeof OpenItemDeleteResult.Type;

export const OpenItemReportProposal = Schema.Struct({
  title: OpenItemTitle,
  direction: OpenItemDirection,
  source: OpenItemsSourceKind,
  conversationKey: sourceText(200),
  messageId: sourceText(320),
  url: sourceText(2048),
  excerpt: sourceText(280),
});
export type OpenItemReportProposal = typeof OpenItemReportProposal.Type;

/** Task identity comes from the authenticated scheduled task; each link is checked against its source. */
export const OpenItemReportInput = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  proposals: Schema.Array(OpenItemReportProposal).check(Schema.isMaxLength(50)),
});
export type OpenItemReportInput = typeof OpenItemReportInput.Type;

export const OpenItemReportResult = Schema.Struct({
  accepted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  duplicates: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rejected: Schema.Array(Schema.Struct({ messageId: Schema.String, message: Schema.String })),
});
export type OpenItemReportResult = typeof OpenItemReportResult.Type;

export class OpenItemError extends Schema.TaggedError<OpenItemError>()("OpenItemError", {
  message: Schema.String,
  itemId: Schema.optional(OpenItemId),
  cause: Schema.optional(Schema.Defect()),
}) {}
