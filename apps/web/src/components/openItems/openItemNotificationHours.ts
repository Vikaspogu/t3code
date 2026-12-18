import type { EnvironmentId } from "@t3tools/contracts";
import { Schema } from "effect";

const Time = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));
export const OpenItemNotificationHours = Schema.NullOr(
  Schema.Struct({ start: Time, end: Time }).check(
    Schema.makeFilter(({ start, end }) => start !== end),
  ),
);
export const notificationHoursKey = (id: EnvironmentId) => `t3code:open-items:hours:v1:${id}`;
export const briefingTimeKey = (id: EnvironmentId) => `t3code:open-items:briefing:v1:${id}`;
export const BriefingTime = Schema.NullOr(Time);
export const delayedKey = (id: EnvironmentId) => `t3code:open-items:deferred:v1:${id}`;
export const DelayedIds = Schema.NullOr(Schema.Array(Schema.Tuple([Schema.String, Schema.Number])));

const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

export function nextOpenItemDelivery(hours: typeof OpenItemNotificationHours.Type, now: Date) {
  if (!hours) return now.getTime();
  const start = minutes(hours.start);
  const end = minutes(hours.end);
  const minuteOfDay = (at: Date) => at.getHours() * 60 + at.getMinutes();
  const open = (minute: number) =>
    start < end ? minute >= start && minute < end : minute >= start || minute < end;
  const minute = minuteOfDay(now);
  if (open(minute)) return now.getTime();
  const next = new Date(now);
  if (minute >= start) next.setDate(next.getDate() + 1);
  next.setHours(Math.floor(start / 60), start % 60, 0, 0);
  if (next > now && next.getTimezoneOffset() === now.getTimezoneOffset()) return next.getTime();

  // Only across an offset change, step through real minutes. An entire window
  // can disappear in spring, or open twice in the repeated hour in autumn.
  next.setTime(now.getTime() - (now.getTime() % 60_000));
  for (let elapsed = 0; elapsed < 48 * 60; elapsed++) {
    next.setTime(next.getTime() + 60_000);
    if (open(minuteOfDay(next))) break;
  }
  return next.getTime();
}
