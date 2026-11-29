/**
 * Date bounds — checking a description's date start and end
 *
 * This module deals with the two checks a description's `date_start`
 * and `date_end` must pass beyond their shape, shared by the command
 * line's descriptions planner and the ruling of a cataloguing query
 * about a date, so a ruling cannot carry a bound the change file that
 * cites it would be refused for.
 *
 * A bound is a year (`YYYY`), a month (`YYYY-MM`) or a day
 * (`YYYY-MM-DD`).
 *
 *   `isCalendarDate`  whether a bound names a month or a day of the
 *                     calendar: a month from 1 to 12, a day within its
 *                     month, 29 February only in a leap year. Documents
 *                     dated before the Gregorian reform are dated in the
 *                     Julian calendar, so before 1583 every year
 *                     divisible by 4 is a leap year; from 1583 the
 *                     Gregorian rule holds (divisible by 4, and not by
 *                     100 unless by 400). Anything not of the three
 *                     shapes is not a date.
 *   `startAfterEnd`   whether a start bound is after an end bound: the
 *                     first day the start can name is after the last day
 *                     the end can name, so `1578` to `1578-06` passes and
 *                     `1579` to `1578` does not.
 *
 * Pure: no D1, no clock.
 *
 * @version v0.10.0
 */

/** The first and last day a date bound can name, as text that sorts as the days do. */
const earliest = (v: string) => (v.length === 4 ? `${v}-01-01` : v.length === 7 ? `${v}-01` : v);
const latest = (v: string) => (v.length === 4 ? `${v}-12-31` : v.length === 7 ? `${v}-31` : v);

/** Whether a start bound is after an end bound: the start's first day after the end's last. */
export const startAfterEnd = (start: string, end: string) => earliest(start) > latest(end);

/** Whether a date bound of the schema's shape names a month or a day of the calendar. */
export function isCalendarDate(v: string): boolean {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(v);
  if (!m) return false;
  const year = Number(m[1]);
  if (m[2] === undefined) return true;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return false;
  if (m[3] === undefined) return true;
  const day = Number(m[3]);
  const leap = year < 1583 ? year % 4 === 0 : (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day >= 1 && day <= days;
}

// @version v0.10.0
