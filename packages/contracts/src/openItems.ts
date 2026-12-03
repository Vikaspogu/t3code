import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  OpenItemId,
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

export const OpenItemDirection = Schema.Literals(["needs_me", "waiting_on_other"]);
export type OpenItemDirection = typeof OpenItemDirection.Type;

export const OpenItemStatus = Schema.Literals(["open", "done"]);
export type OpenItemStatus = typeof OpenItemStatus.Type;

/** An item lives on one server, so its thread link resolves against that same environment. */
export const OpenItem = Schema.Struct({
  id: OpenItemId,
  title: OpenItemTitle,
  direction: OpenItemDirection,
  status: OpenItemStatus,
  dueAt: Schema.NullOr(IsoDateTime),
  snoozedUntil: Schema.NullOr(IsoDateTime),
  threadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
});
export type OpenItem = typeof OpenItem.Type;

export const OpenItemListInput = Schema.Struct({});
export type OpenItemListInput = typeof OpenItemListInput.Type;

export const OpenItemListResult = Schema.Struct({
  /** Every open item, plus items closed within the server's recent window. */
  items: ForwardCompatibleArray(OpenItem),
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

export class OpenItemError extends Schema.TaggedError<OpenItemError>()("OpenItemError", {
  message: Schema.String,
  itemId: Schema.optional(OpenItemId),
  cause: Schema.optional(Schema.Defect()),
}) {}
