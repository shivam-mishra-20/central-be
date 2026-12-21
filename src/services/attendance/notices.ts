/**
 * What the daily attendance notifications say. Pure: a row in, a text out.
 *
 * A teacher is told about their own day and nobody else's. The office (the
 * people named in the policy) gets one line about everyone.
 */

import { formatDateKey, nowMinutesIST, toDateKey } from '../../utils/istDate';
import type { PolicyFields } from './policy';
import type { DayCounts, DayRow } from './teacherDays';

export interface Notice {
  title: string;
  body: string;
  /** 'high' is shown in red: late, over, or something the office must look at. */
  priority: 'medium' | 'high';
}

/** "13:05" → "1:05". The half of the day is plain from the context. */
export function shortTime(slot: string): string {
  const [hour, minute] = slot.split(':').map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')}`;
}

/** An instant as "4:00 PM" in IST. */
export function timeOfDay(at: Date): string {
  const minutes = nowMinutesIST(at);
  const hour = Math.floor(minutes / 60);
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** An instant as "Sat, 19 Dec, 9:02 PM" in IST. */
export function dayAndTime(at: Date): string {
  const day = formatDateKey(toDateKey(at), 'en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
  return `${day}, ${timeOfDay(at)}`;
}

export const TEACHER_NOTICE_TITLE = 'Attendance today';

/**
 * A teacher's own day, or null when there is nothing to send: no punch yet, or
 * a day with no problem where the policy says not to mention those.
 */
export function teacherNotice(
  row: DayRow,
  policy: Pick<PolicyFields, 'notifyOnTimeTeachers'>,
): Notice | null {
  if (!row.in) return null;
  const problems: string[] = [];

  if (row.lateMinutes > 0)
    problems.push(
      `Late by ${row.lateMinutes} min (in ${shortTime(row.in)}, scheduled ${shortTime(row.scheduledStart as string)}).`,
    );

  if (row.overrunMinutes > 0) {
    if (row.lunchOpen && !row.extraBreaks.length)
      problems.push(
        `Lunch started ${shortTime(row.lunchStart as string)}, not punched back in (${row.breakMinutes} min${row.asOf ? ` as of ${timeOfDay(new Date(row.asOf))}` : ''}).`,
      );
    else if (row.extraBreaks.length)
      problems.push(
        `Breaks over by ${row.overrunMinutes} min (lunch ${shortTime(row.lunchStart as string)}–${shortTime(row.lunchEnd as string)} and ${row.extraBreaks.length} more ${row.extraBreaks.length === 1 ? 'break' : 'breaks'}).`,
      );
    else
      problems.push(
        `Lunch over by ${row.overrunMinutes} min (${shortTime(row.lunchStart as string)}–${shortTime(row.lunchEnd as string)}).`,
      );
  }

  if (row.needsReview)
    problems.push('One punch missing. Please contact the office.');

  if (problems.length)
    return {
      title: TEACHER_NOTICE_TITLE,
      body: problems.join(' '),
      priority: 'high',
    };
  if (!policy.notifyOnTimeTeachers) return null;

  const parts = [
    // With no shift and no class there is nothing to be on time for.
    row.scheduledStart
      ? `On time (in ${shortTime(row.in)}).`
      : `In at ${shortTime(row.in)}.`,
  ];
  if (row.lunchOpen)
    parts.push(`Lunch since ${shortTime(row.lunchStart as string)}.`);
  else if (row.lunchMinutes !== null)
    parts.push(`Lunch ${row.lunchMinutes} min.`);
  return {
    title: TEACHER_NOTICE_TITLE,
    body: parts.join(' '),
    priority: 'medium',
  };
}

/** Everyone's day, for the office. */
export function officeNotice(counts: DayCounts, asOf: Date): Notice {
  const problems =
    counts.late +
    counts.lunchOverrun +
    counts.notPunchedIn +
    counts.needsReview;
  return {
    title: `Attendance as of ${timeOfDay(asOf)}`,
    body: problems
      ? [
          `${counts.late} late`,
          `${counts.lunchOverrun} lunch overrun`,
          `${counts.notPunchedIn} not punched in`,
          `${counts.needsReview} needs review`,
        ].join(', ') + '.'
      : `No problems. ${counts.punchedIn} punched in${counts.onLeave ? `, ${counts.onLeave} on leave` : ''}.`,
    priority: problems ? 'high' : 'medium',
  };
}

/** The fetch failed: the office is told, and nobody is told anything else. */
export function failureNotice(due: string, lastSync: Date | null): Notice {
  const [hour, minute] = due.split(':').map(Number);
  const dueText = `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
  return {
    title: 'Attendance not fetched',
    body:
      `Attendance could not be fetched from the server at ${dueText}. ` +
      'No teacher notifications were sent. ' +
      `Last successful sync: ${lastSync ? dayAndTime(lastSync) : 'none on record'}.`,
    priority: 'high',
  };
}
