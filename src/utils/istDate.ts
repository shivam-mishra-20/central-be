/**
 * Calendar dates and clock times in India Standard Time.
 *
 * Every date and time in the schedule means IST (Asia/Kolkata), whatever the
 * server's or the device's timezone. The server must never decide "which day
 * is it?" with `Date#getDate()`, `setHours()` or `toISOString()`:
 *
 *   - `getDate()` / `setHours()` answer in the PROCESS timezone, which is UTC
 *     on a typical host and IST on a developer laptop. The same code then
 *     disagrees with itself between the two.
 *   - `toISOString()` answers in UTC, which is the PREVIOUS calendar day for
 *     every instant between 00:00 and 05:29 IST.
 *
 * This module reads IST through `Intl` and never reads or changes `process.env.TZ`.
 *
 * ── Date keys ───────────────────────────────────────────────────────────────
 * A "date key" is a calendar date written "YYYY-MM-DD". It names a day, not an
 * instant: "2026-12-16" is the day the institute calls the 16th of December.
 * Date keys compare correctly as plain strings ("2026-12-09" < "2026-12-16").
 *
 * ── Slots ───────────────────────────────────────────────────────────────────
 * Schedule times are "HH:MM" strings on the 24-hour clock ("09:30", "14:00"),
 * read as IST wall-clock times on the row's own date.
 */

export const IST_TIME_ZONE = 'Asia/Kolkata';

/**
 * IST is UTC+05:30 with no daylight saving: India has used this offset
 * without change since 1945. Used only to turn a date key into the instants
 * that bound that day; every reading of "what day/time is it in IST" goes
 * through `Intl`, and the tests check the two agree.
 */
export const IST_OFFSET_MINUTES = 330;

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const IST_OFFSET_MS = IST_OFFSET_MINUTES * MINUTE_MS;

const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SLOT_PATTERN = /^(\d{1,2}):(\d{2})$/;

const istFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: IST_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export interface IstParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

function assertValidDate(date: Date, caller: string): void {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new RangeError(
      `${caller}: expected a valid Date, got ${String(date)}`,
    );
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

/** The IST wall-clock reading of an instant. */
export function istParts(date: Date): IstParts {
  assertValidDate(date, 'istParts');
  const parts: Record<string, number> = {};
  for (const part of istFormatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    // Some ICU builds print midnight as "24" even with h23.
    hour: parts.hour === 24 ? 0 : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

/** Splits a date key into numbers, or returns null if it is not a real date. */
function parseKey(
  value: unknown,
): { year: number; month: number; day: number } | null {
  if (typeof value !== 'string') return null;
  const match = DATE_KEY_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null; // "2026-02-30", "2026-13-01" …
  }
  return { year, month, day };
}

function requireKey(
  value: string,
  caller: string,
): { year: number; month: number; day: number } {
  const parsed = parseKey(value);
  if (!parsed) {
    throw new RangeError(
      `${caller}: expected a "YYYY-MM-DD" date, got ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

/** True for a real calendar date written exactly "YYYY-MM-DD". */
export function isDateKey(value: unknown): value is string {
  return parseKey(value) !== null;
}

/** The IST calendar date of an instant, as "YYYY-MM-DD". */
export function toDateKey(date: Date): string {
  const { year, month, day } = istParts(date);
  return formatKey(year, month, day);
}

/** Today's date in IST, as "YYYY-MM-DD". */
export function todayKey(now: Date = new Date()): string {
  return toDateKey(now);
}

/** The weekday of an IST calendar date: 0 = Sunday … 6 = Saturday. */
export function weekdayOf(dateKey: string): number {
  const { year, month, day } = requireKey(dateKey, 'weekdayOf');
  // The weekday of a calendar date does not depend on any timezone; UTC is
  // used only because it is the one calendar `Date` reads without TZ rules.
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** The date key `days` days after (or before, if negative) `dateKey`. */
export function addDays(dateKey: string, days: number): string {
  const { year, month, day } = requireKey(dateKey, 'addDays');
  const shifted = new Date(
    Date.UTC(year, month - 1, day) + Math.trunc(days) * DAY_MS,
  );
  return formatKey(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
  );
}

/** Every date key from `fromKey` to `toKey`, both included. Empty if reversed. */
export function eachDateKey(
  fromKey: string,
  toKey: string,
  maxDays = 400,
): string[] {
  requireKey(fromKey, 'eachDateKey');
  requireKey(toKey, 'eachDateKey');
  const out: string[] = [];
  for (let key = fromKey; key <= toKey; key = addDays(key, 1)) {
    out.push(key);
    if (out.length > maxDays) {
      throw new RangeError(
        `eachDateKey: range ${fromKey}..${toKey} exceeds ${maxDays} days`,
      );
    }
  }
  return out;
}

/** The first instant of an IST day (00:00:00.000 IST). */
export function istStartOfDay(dateKey: string): Date {
  const { year, month, day } = requireKey(dateKey, 'istStartOfDay');
  return new Date(Date.UTC(year, month - 1, day) - IST_OFFSET_MS);
}

/** The last instant of an IST day (23:59:59.999 IST). */
export function istEndOfDay(dateKey: string): Date {
  return new Date(istStartOfDay(dateKey).getTime() + DAY_MS - 1);
}

/**
 * UTC midnight of a date key: what `new Date("YYYY-MM-DD")` has always stored
 * in a custom schedule's `date` field. New rows keep writing it this way so
 * older readers of `date` see the same values as before.
 */
export function dateKeyToUtcMidnight(dateKey: string): Date {
  const { year, month, day } = requireKey(dateKey, 'dateKeyToUtcMidnight');
  return new Date(Date.UTC(year, month - 1, day));
}

/**
 * A date key for people, e.g. "16/12/2026" (en-IN). Always the day named by
 * the key: it is formatted in IST, never in the server's timezone.
 */
export function formatDateKey(
  dateKey: string,
  locale = 'en-IN',
  options: Intl.DateTimeFormatOptions = {},
): string {
  return new Intl.DateTimeFormat(locale, {
    ...options,
    timeZone: IST_TIME_ZONE,
  }).format(istStartOfDay(dateKey));
}

/** The UTC calendar date of an instant, as "YYYY-MM-DD". */
export function utcDateKey(date: Date): string {
  assertValidDate(date, 'utcDateKey');
  return date.toISOString().slice(0, 10);
}

/** True when an instant is exactly 00:00:00.000 UTC. */
export function isUtcMidnight(date: Date): boolean {
  assertValidDate(date, 'isUtcMidnight');
  return date.getTime() % DAY_MS === 0;
}

/**
 * The day a stored `date` (a custom schedule's legacy field) stands for.
 *
 * Rows written from a "YYYY-MM-DD" string hold UTC midnight, whose IST date is
 * the same day (05:30 IST). Rows written from a device's local midnight in
 * India hold 18:30 UTC of the previous day, whose IST date is again the day
 * meant. Reading the IST date is right for both. Anything else is ambiguous,
 * which is why the backfill script lists those rows rather than trusting this.
 */
export function legacyDateKey(date: Date): string {
  return toDateKey(date);
}

/**
 * Reads a date sent by a client into a date key, or null if it is not one.
 *
 *   "2026-12-16"                  → "2026-12-16" (taken as written)
 *   "2026-12-15T18:30:00.000Z"    → "2026-12-16" (an instant: its IST date)
 *   "2026-12-16T09:00:00+05:30"   → "2026-12-16"
 *   "2026-12-16T09:00:00"         → "2026-12-16" (no zone: the date as written,
 *                                    never the server's local reading of it)
 *   a valid Date                  → its IST date
 *
 * Older clients send `toISOString()` instants, so an instant is read by the
 * IST day it falls on.
 */
export function parseDateInput(raw: unknown): string | null {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : toDateKey(raw);
  }
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  if (DATE_KEY_PATTERN.test(value)) return isDateKey(value) ? value : null;

  const stamp =
    /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(
      value,
    );
  if (!stamp) return null;
  if (!stamp[2]) return isDateKey(stamp[1]) ? stamp[1] : null;
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? null : toDateKey(instant);
}

// ─── Clock times ("HH:MM") ──────────────────────────────────────────────────

/** "HH:MM" (24-hour) → minutes since midnight, or null if malformed. */
export function slotToMinutes(slot: unknown): number | null {
  if (typeof slot !== 'string') return null;
  const match = SLOT_PATTERN.exec(slot.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/** Minutes since midnight → "HH:MM". */
export function minutesToSlot(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, Math.floor(totalMinutes)));
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
}

/** Minutes since IST midnight for an instant (default: now). */
export function nowMinutesIST(now: Date = new Date()): number {
  const { hour, minute } = istParts(now);
  return hour * 60 + minute;
}

/**
 * Compares a slot with the current IST time: -1 if the slot is earlier than
 * now, 0 if it is this minute, 1 if it is later. Null for a malformed slot.
 */
export function compareSlotToNow(
  slot: string,
  now: Date = new Date(),
): -1 | 0 | 1 | null {
  const minutes = slotToMinutes(slot);
  if (minutes === null) return null;
  const current = nowMinutesIST(now);
  if (minutes < current) return -1;
  if (minutes > current) return 1;
  return 0;
}

/** True once the IST clock has reached `slot` (at or after it). */
export function hasSlotStarted(slot: string, now: Date = new Date()): boolean {
  const minutes = slotToMinutes(slot);
  return minutes !== null && nowMinutesIST(now) >= minutes;
}

/** True once the IST clock has reached the end slot (a class ending 10:30 is over at 10:30). */
export function hasSlotEnded(endSlot: string, now: Date = new Date()): boolean {
  return hasSlotStarted(endSlot, now);
}

export type SlotPhase = 'upcoming' | 'ongoing' | 'completed';

/**
 * Where a start–end slot stands against the IST clock today.
 * Start inclusive, end exclusive: 09:00–10:00 is ongoing at 09:00 and
 * completed at 10:00. An end at or before the start is read as one hour long.
 */
export function slotPhase(
  startSlot: string,
  endSlot: string,
  now: Date = new Date(),
): SlotPhase | null {
  const start = slotToMinutes(startSlot);
  if (start === null) return null;
  let end = slotToMinutes(endSlot);
  if (end === null || end <= start) end = Math.min(start + 60, 24 * 60);
  const current = nowMinutesIST(now);
  if (current < start) return 'upcoming';
  if (current < end) return 'ongoing';
  return 'completed';
}

/**
 * Where a class on a given IST date stands against now: every class on an
 * earlier date is completed, every class on a later date is upcoming, and a
 * class today is placed by the IST clock.
 */
export function sessionPhase(
  dateKey: string,
  startSlot: string,
  endSlot: string,
  now: Date = new Date(),
): SlotPhase | null {
  const today = todayKey(now);
  if (dateKey < today) return 'completed';
  if (dateKey > today) return 'upcoming';
  return slotPhase(startSlot, endSlot, now);
}
