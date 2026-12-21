/**
 * One teacher's day, worked out from all of its punches.
 *
 * Pure: no database, no clock. It is always given every punch of the date and
 * answers from scratch, so a punch that reaches the server late, or is added or
 * ignored by an administrator, only has to be followed by the same call again.
 *
 * ── What each punch is ──────────────────────────────────────────────────────
 *   1st in · 2nd lunch start · 3rd lunch end · 4th out
 * Lunch can be at any time in the shift. With fewer or more punches the day is
 * read as below, and whatever cannot be read for certain is FLAGGED for the
 * office rather than guessed at; a suggestion is shown and never applied.
 *
 * `isFinal` is false while the day is still running: a second punch is then
 * lunch starting, not the way home.
 */

import { istStartOfDay, toDateKey } from '../../utils/istDate';
import type { PolicyFields } from './policy';

export interface DayPunch {
  id?: string;
  at: Date;
  source?: 'device' | 'manual';
}

/** What an administrator changed about a day. Machine punches are never edited. */
export interface DayCorrections {
  added?: DayPunch[];
  ignoredIds?: string[];
}

export type DayStatus =
  | 'COMPLETE'
  | 'LATE'
  | 'LUNCH_OVERRUN'
  | 'LATE_AND_OVERRUN'
  | 'NEEDS_REVIEW'
  | 'ABSENT';

export type DayFlag =
  | 'NOT_PUNCHED_IN'
  | 'MISSING_OUT'
  | 'NO_LUNCH_PUNCHES'
  | 'LEFT_EARLY_OR_LUNCH_NOT_ENDED'
  | 'ONE_PUNCH_MISSING'
  | 'UNPAIRED_PUNCH'
  | 'EXTRA_PUNCHES'
  | 'ON_LEAVE'
  | 'DAY_OFF';

/** The flags an administrator has to look at. */
export const REVIEW_FLAGS: ReadonlySet<DayFlag> = new Set<DayFlag>([
  'MISSING_OUT',
  'LEFT_EARLY_OR_LUNCH_NOT_ENDED',
  'ONE_PUNCH_MISSING',
  'UNPAIRED_PUNCH',
]);

export type PunchUse =
  | 'in'
  | 'lunch_start'
  | 'lunch_end'
  | 'out'
  | 'break_start'
  | 'break_end'
  | 'unpaired'
  | 'duplicate'
  | 'ignored'
  | 'other';

export interface ReadPunch extends DayPunch {
  use: PunchUse;
}

export interface ComputedDay {
  mode: PolicyFields['mode'];
  punchIn: Date | null;
  lunchStart: Date | null;
  lunchEnd: Date | null;
  punchOut: Date | null;
  extraBreaks: Array<{ start: Date; end: Date }>;
  /** Null when a break started and its end is not known. */
  breakMinutes: number | null;
  lunchOpen: boolean;
  lateMinutes: number;
  overrunMinutes: number;
  grossMinutes: number | null;
  netMinutes: number | null;
  status: DayStatus;
  needsReview: boolean;
  flags: DayFlag[];
  suggestion: string | null;
  /** How many punches the day was read from, double punches and ignored ones left out. */
  punchCount: number;
  /** Every punch of the date, in order, and what it was read as. */
  punches: ReadPunch[];
}

/** What else decides a day, besides its punches and the shift. */
export interface DayContext {
  /** The IST date. Defaults to the one `asOf` falls on. */
  dateKey?: string;
  corrections?: DayCorrections;
  /** False: breaks are shown but never count as over. */
  lunchRule?: boolean;
  onLeave?: boolean;
  /** A holiday, or a Sunday nobody was asked to work. */
  dayOff?: boolean;
}

export const SUGGEST_OUT_MISSING = 'Punch-out probably missing';
export const SUGGEST_LUNCH_END_MISSING = 'Lunch-end punch probably missing';
/** A last punch this long before the end of the shift is not the way home. */
const FAR_FROM_END_MS = 2 * 60 * 60 * 1000;

const MINUTE = 60 * 1000;

/** Minutes for display: any part of a minute counts as one. */
export function minutesUp(ms: number): number {
  return ms > 0 ? Math.ceil(ms / MINUTE) : 0;
}

/**
 * The minute an instant is in. The machine's punches are whole minutes, so "as
 * of" is one too: fetched two seconds past four, a lunch since three is 60
 * minutes, not 61 and over.
 */
export function wholeMinute(at: Date): Date {
  return new Date(Math.floor(at.getTime() / MINUTE) * MINUTE);
}

/** Today's rule, unchanged: the first punch in, the last one out. */
function twoPunchDay(punches: DayPunch[]): ComputedDay {
  const first = punches[0] ?? null;
  const last = punches.length > 1 ? punches[punches.length - 1] : null;
  return {
    mode: 'two_punch',
    punchIn: first?.at ?? null,
    lunchStart: null,
    lunchEnd: null,
    punchOut: last?.at ?? null,
    extraBreaks: [],
    breakMinutes: null,
    lunchOpen: false,
    lateMinutes: 0,
    overrunMinutes: 0,
    grossMinutes:
      first && last ? minutesUp(last.at.getTime() - first.at.getTime()) : null,
    netMinutes: null,
    status: first ? 'COMPLETE' : 'ABSENT',
    needsReview: false,
    flags: [],
    suggestion: null,
    punchCount: punches.length,
    punches: punches.map((punch) => ({
      ...punch,
      use: punch === first ? 'in' : punch === last ? 'out' : 'other',
    })),
  };
}

export function computeDay(
  punches: DayPunch[],
  policy: PolicyFields,
  scheduledStart: Date | null,
  scheduledEnd: Date | null,
  asOf: Date,
  isFinal: boolean,
  context: DayContext = {},
): ComputedDay {
  const dateKey = context.dateKey ?? toDateKey(asOf);
  const dayStart = istStartOfDay(dateKey).getTime();
  const dayEnd = dayStart + 24 * 60 * MINUTE;
  const onDate = (punch: DayPunch) => {
    const at = punch.at.getTime();
    return at >= dayStart && at < dayEnd;
  };
  const inOrder = (a: DayPunch, b: DayPunch) => a.at.getTime() - b.at.getTime();

  // ── A date before four punches ────────────────────────────────────────────
  if (policy.mode !== 'four_punch' || dateKey < policy.effectiveFrom)
    return twoPunchDay(punches.filter(onDate).sort(inOrder));

  // ── 1. The date's punches, as corrected ───────────────────────────────────
  const ignored = new Set(context.corrections?.ignoredIds ?? []);
  const all: ReadPunch[] = [
    ...punches,
    ...(context.corrections?.added ?? []).map((punch) => ({
      ...punch,
      source: 'manual' as const,
    })),
  ]
    .filter(onDate)
    .sort(inOrder)
    .map((punch) => ({ ...punch, use: 'other' }));

  // ── 2. Double taps ────────────────────────────────────────────────────────
  const windowMs = policy.duplicateWindowMinutes * MINUTE;
  const kept: ReadPunch[] = [];
  for (const punch of all) {
    if (punch.id && ignored.has(punch.id)) {
      punch.use = 'ignored';
      continue;
    }
    const previous = kept[kept.length - 1];
    if (previous && punch.at.getTime() - previous.at.getTime() <= windowMs) {
      punch.use = 'duplicate';
      continue;
    }
    kept.push(punch);
  }

  // ── 3. What each punch is ─────────────────────────────────────────────────
  const n = kept.length;
  const flags: DayFlag[] = [];
  const extraBreaks: Array<{ start: Date; end: Date }> = [];
  let lunchStart: Date | null = null;
  let lunchEnd: Date | null = null;
  let punchOut: Date | null = null;
  let lunchOpen = false;
  let suggestion: string | null = null;

  const punchIn = n ? kept[0].at : null;
  if (n) kept[0].use = 'in';
  const startLunch = (punch: ReadPunch) => {
    lunchStart = punch.at;
    punch.use = 'lunch_start';
  };
  const endLunch = (punch: ReadPunch) => {
    lunchEnd = punch.at;
    punch.use = 'lunch_end';
  };
  const leave = (punch: ReadPunch) => {
    punchOut = punch.at;
    punch.use = 'out';
  };
  /** Time from a punch to the end of the shift; negative once it is over. */
  const beforeEnd = (punch: ReadPunch): number | null =>
    scheduledEnd ? scheduledEnd.getTime() - punch.at.getTime() : null;
  const outWindowMs = policy.outDetectionMinutes * MINUTE;

  if (n === 1 && isFinal) flags.push('MISSING_OUT');

  if (n === 2) {
    const left = beforeEnd(kept[1]);
    if (left !== null && left <= outWindowMs) {
      leave(kept[1]);
      flags.push('NO_LUNCH_PUNCHES');
    } else if (!isFinal) {
      startLunch(kept[1]);
      lunchOpen = true;
    } else {
      leave(kept[1]);
      flags.push('NO_LUNCH_PUNCHES');
      if (left !== null) flags.push('LEFT_EARLY_OR_LUNCH_NOT_ENDED');
    }
  }

  if (n === 3) {
    startLunch(kept[1]);
    if (isFinal) {
      leave(kept[2]);
      flags.push('ONE_PUNCH_MISSING');
      const left = beforeEnd(kept[2]);
      if (left !== null)
        suggestion =
          left > FAR_FROM_END_MS
            ? SUGGEST_OUT_MISSING
            : SUGGEST_LUNCH_END_MISSING;
    } else {
      endLunch(kept[2]);
    }
  }

  if (n >= 4) {
    startLunch(kept[1]);
    endLunch(kept[2]);
    leave(kept[n - 1]);
    const middle = kept.slice(3, n - 1);
    for (let i = 0; i + 1 < middle.length; i += 2) {
      middle[i].use = 'break_start';
      middle[i + 1].use = 'break_end';
      extraBreaks.push({ start: middle[i].at, end: middle[i + 1].at });
    }
    if (middle.length % 2) {
      middle[middle.length - 1].use = 'unpaired';
      flags.push('UNPAIRED_PUNCH');
    }
    if (n > 4) flags.push('EXTRA_PUNCHES');
  }

  // ── 4. Breaks ─────────────────────────────────────────────────────────────
  // The assignments above happen inside helpers, which the compiler's
  // narrowing does not follow.
  const start = lunchStart as Date | null;
  const end = lunchEnd as Date | null;
  const out = punchOut as Date | null;
  const lunchMs = !start
    ? 0
    : end
      ? end.getTime() - start.getTime()
      : lunchOpen
        ? Math.max(0, asOf.getTime() - start.getTime())
        : null;
  const breakMs =
    lunchMs === null
      ? null
      : extraBreaks.reduce(
          (sum, gap) => sum + gap.end.getTime() - gap.start.getTime(),
          lunchMs,
        );
  const breakMinutes = !n || breakMs === null ? null : minutesUp(breakMs);
  const overrunMinutes =
    context.lunchRule === false || breakMs === null
      ? 0
      : minutesUp(
          breakMs -
            (policy.lunchAllowedMinutes + policy.lunchGraceMinutes) * MINUTE,
        );

  // ── 5. Late ───────────────────────────────────────────────────────────────
  const expected = !context.onLeave && !context.dayOff;
  const lateMinutes =
    punchIn && scheduledStart && expected
      ? minutesUp(
          punchIn.getTime() -
            scheduledStart.getTime() -
            policy.lateGraceMinutes * MINUTE,
        )
      : 0;

  // ── 6. Hours ──────────────────────────────────────────────────────────────
  const grossMinutes =
    punchIn && out ? minutesUp(out.getTime() - punchIn.getTime()) : null;
  const netMinutes =
    grossMinutes !== null && breakMinutes !== null
      ? Math.max(0, grossMinutes - breakMinutes)
      : null;

  // ── 7. The day in one word ────────────────────────────────────────────────
  if (context.onLeave) flags.push('ON_LEAVE');
  if (context.dayOff) flags.push('DAY_OFF');
  if (!n && expected) flags.push('NOT_PUNCHED_IN');
  const needsReview = flags.some((flag) => REVIEW_FLAGS.has(flag));
  const late = lateMinutes > 0;
  const over = overrunMinutes > 0;
  const status: DayStatus = !n
    ? 'ABSENT'
    : late && over
      ? 'LATE_AND_OVERRUN'
      : late
        ? 'LATE'
        : over
          ? 'LUNCH_OVERRUN'
          : needsReview
            ? 'NEEDS_REVIEW'
            : 'COMPLETE';

  return {
    mode: 'four_punch',
    punchIn,
    lunchStart: start,
    lunchEnd: end,
    punchOut: out,
    extraBreaks,
    breakMinutes,
    lunchOpen,
    lateMinutes,
    overrunMinutes,
    grossMinutes,
    netMinutes,
    status,
    needsReview,
    flags,
    suggestion,
    punchCount: n,
    punches: all,
  };
}
