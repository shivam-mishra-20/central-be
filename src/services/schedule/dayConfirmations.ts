/**
 * What an admin is asked to confirm before a date is published, or a class is
 * saved. Nothing here is an error: each is right sometimes, and each is also
 * what a slip looks like (last week's date typed on the sheet, one wrong cell).
 *
 *   datePast              the date is over
 *   dateFarAhead          the date is more than a week away
 *   combinedAcrossClasses batches of different classes with one teacher in one room
 *
 * Pure. The server asks (`confirmations` in a preview) and refuses until each
 * is named back in `confirmed`, so that no client can skip the question.
 */

import { addDays, todayKey } from '../../utils/istDate';
import { audienceLabel, clockTime, dayName } from './dayMessages';
import { audiencesOf, teachersOf, type DayRow } from './dayRows';
import {
  isCombinedBatchSession,
  sameClass,
  timeRangesOverlap,
} from './scheduleValidator';

export type ConfirmationRule =
  | 'datePast'
  | 'dateFarAhead'
  | 'combinedAcrossClasses';

export interface Confirmation {
  rule: ConfirmationRule;
  message: string;
}

/** A date further ahead than this is asked about. */
const DAYS_AHEAD = 7;

/** "Class 9 ICSE + Class 10 ICSE, 4:30 PM with Govind Patel", one for each such class. */
export function combinedAcrossClasses(rows: DayRow[]): string[] {
  const together = (a: DayRow, b: DayRow) =>
    timeRangesOverlap(
      a.startTimeSlot,
      a.endTimeSlot,
      b.startTimeSlot,
      b.endTimeSlot,
    ) && isCombinedBatchSession(a, b);
  const groups: DayRow[][] = [];
  for (const row of rows) {
    const group = groups.find((others) => others.some((o) => together(o, row)));
    if (group) group.push(row);
    else groups.push([row]);
  }
  return groups
    .filter((group) => group.some((row) => !sameClass(row, group[0])))
    .map((group) => {
      const who = group.flatMap((row) => audiencesOf(row).map(audienceLabel));
      const names = group.flatMap((row) => teachersOf(row).map((t) => t.name));
      const teachers = [...new Set(names.filter(Boolean))].join(' & ');
      return `${[...new Set(who)].sort().join(' + ')}, ${clockTime(group[0].startTimeSlot)}${teachers ? ` with ${teachers}` : ''}`;
    });
}

/**
 * What to ask before `after` is published in place of `before`. A combined
 * class that is already published as it is was confirmed then.
 */
export function confirmationsFor(
  dateKey: string,
  before: DayRow[],
  after: DayRow[],
  today = todayKey(),
): Confirmation[] {
  const known = new Set(combinedAcrossClasses(before));
  const combined = combinedAcrossClasses(after).filter(
    (label) => !known.has(label),
  );
  const day = dayName(dateKey);
  return [
    ...(dateKey < today
      ? [
          {
            rule: 'datePast' as const,
            message: `${day} is already over. People are still notified of what changes.`,
          },
        ]
      : []),
    ...(dateKey > addDays(today, DAYS_AHEAD)
      ? [
          {
            rule: 'dateFarAhead' as const,
            message: `${day} is more than ${DAYS_AHEAD} days ahead.`,
          },
        ]
      : []),
    ...(combined.length
      ? [
          {
            rule: 'combinedAcrossClasses' as const,
            message: `Combined across classes: ${combined.join('; ')}. They sit together.`,
          },
        ]
      : []),
  ];
}

/** Those not named in a request's `confirmed`. */
export function unconfirmed(
  needed: Confirmation[],
  confirmed: unknown,
): Confirmation[] {
  const said = new Set(Array.isArray(confirmed) ? confirmed : []);
  return needed.filter(({ rule }) => !said.has(rule));
}
