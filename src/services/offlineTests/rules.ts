/**
 * Offline tests: the rules every reader shares. Pure, no database.
 *
 * ── Results status (one rule, used everywhere) ──────────────────────────────
 * Offline tests have no separate "declare" step: saving marks releases them to
 * students and notifies them (offlineResultsController.updateTestResults). So
 * a test's results are DECLARED once any marks are saved, which is also the
 * rule the teacher's results page has always used ("With results").
 *
 *   declared  any marks saved, whatever the date
 *   upcoming  no marks, and the test date is after today (IST)
 *   pending   no marks, and the test date is today or earlier (IST)
 *
 * ── Absent ──────────────────────────────────────────────────────────────────
 * No entry means absent. When marks are saved, a student whose mark was left
 * blank is saved as Absent; a typed 0 is a real 0.
 *
 * ── Checking ────────────────────────────────────────────────────────────────
 * Assigned → Checking → Checked → Marks uploaded. Overdue: the deadline has
 * passed and the status is not Marks uploaded.
 */

import {
  addDays,
  istEndOfDay,
  istParts,
  istStartOfDay,
  todayKey,
  toDateKey,
  weekdayOf,
} from '../../utils/istDate';
import type {
  CheckingStatus,
  ICheckingHistoryEntry,
  IQuestionPaper,
  ITestChecking,
  ITestNote,
} from '../../models/TestResult';

/** A test as read with .lean(): the fields these modules use. */
export interface LeanTest {
  _id: unknown;
  testName: string;
  testDate: string;
  class: string;
  batch?: string;
  subject: string;
  maxMarks: number;
  studentResults?: unknown[];
  note?: ITestNote | null;
  checking?: ITestChecking | null;
  checkingHistory?: ICheckingHistoryEntry[];
  questionPaper?: IQuestionPaper | null;
  resultsDeclaredAt?: Date | null;
  createdBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export const NOTE_MAX_LENGTH = 500;

export const CHECKING_STATUSES: CheckingStatus[] = [
  'assigned',
  'checking',
  'checked',
  'marks_uploaded',
];
export const OPEN_CHECKING_STATUSES: CheckingStatus[] = [
  'assigned',
  'checking',
  'checked',
];

export const CHECKING_LABELS: Record<CheckingStatus, string> = {
  assigned: 'Assigned',
  checking: 'Checking',
  checked: 'Checked',
  marks_uploaded: 'Marks uploaded',
};

export type ResultsStatus = 'upcoming' | 'pending' | 'declared';
export const RESULTS_STATUSES: ResultsStatus[] = [
  'pending',
  'upcoming',
  'declared',
];

export const RESULTS_LABELS: Record<ResultsStatus, string> = {
  upcoming: 'Upcoming',
  pending: 'Results pending',
  declared: 'Results declared',
};

export function isCheckingStatus(value: unknown): value is CheckingStatus {
  return (
    typeof value === 'string' && (CHECKING_STATUSES as string[]).includes(value)
  );
}

export function isResultsStatus(value: unknown): value is ResultsStatus {
  return (
    typeof value === 'string' && (RESULTS_STATUSES as string[]).includes(value)
  );
}

export function hasResults(test: { studentResults?: unknown }): boolean {
  return Array.isArray(test?.studentResults) && test.studentResults.length > 0;
}

/** Nothing was typed. A typed 0 is not blank. */
export function isBlankMark(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === 'string' && value.trim() === '')
  );
}

/**
 * The rows as they are saved: one with no mark becomes Absent, and an absent
 * one never carries marks, whatever the client sent with it.
 */
export function withBlanksAbsent<T>(rows: T[]): T[] {
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return row;
    const { isAbsent, marksObtained } = row as {
      isAbsent?: unknown;
      marksObtained?: unknown;
    };
    if (isAbsent !== true && !isBlankMark(marksObtained)) return row;
    return {
      ...row,
      marksObtained: 0,
      percentage: 0,
      grade: 'AB',
      isAbsent: true,
    };
  });
}

/** The parts of a saved entry that say whose it is. */
interface OwnedRow {
  studentId?: unknown;
  isAbsent?: unknown;
}

/**
 * What a marks save stores: the rows sent, plus every saved row the request
 * leaves out.
 *
 * A client sends the students on its screen, and that list can be short: a
 * student who changed class or batch is no longer on it, and an app that asked
 * for one page of a big class never had them all. Leaving a student out is not
 * an instruction to delete their marks, and no client has one.
 *
 * The one row that goes: an Absent saved for somebody a test for named
 * students does not name. It is left over from when the test was for the whole
 * class, and it would list them in a test that was never theirs.
 */
export function keepUnsentRows<T extends OwnedRow>(
  saved: readonly T[] | null | undefined,
  sent: readonly T[],
  test: { assignmentType?: unknown; assignedStudents?: readonly unknown[] | null },
): T[] {
  const idOf = (row: T) => String(row?.studentId ?? '');
  const sentIds = new Set(sent.map(idOf));
  const named =
    test.assignmentType === 'students' && test.assignedStudents?.length
      ? new Set(test.assignedStudents.map(String))
      : null;
  const unsent = (saved ?? []).filter(
    (row) =>
      !sentIds.has(idOf(row)) &&
      !(named && row.isAbsent === true && !named.has(idOf(row))),
  );
  return [...sent, ...unsent];
}

/** How many students have a saved entry, and how many of those were absent. */
export function countStudents(test: { studentResults?: unknown }): {
  studentCount: number;
  absentCount: number;
} {
  const rows = Array.isArray(test?.studentResults) ? test.studentResults : [];
  return {
    studentCount: rows.length,
    absentCount: rows.filter(
      (r) => (r as { isAbsent?: unknown } | null)?.isAbsent === true,
    ).length,
  };
}

export function resultsStatusOf(
  test: { testDate?: unknown; studentResults?: unknown },
  today: string = todayKey(),
): ResultsStatus {
  if (hasResults(test)) return 'declared';
  if (typeof test.testDate === 'string' && test.testDate > today)
    return 'upcoming';
  return 'pending';
}

/** The same rule as a MongoDB filter (`testDate` is "YYYY-MM-DD", so strings compare as dates). */
export function resultsStatusFilter(
  status: ResultsStatus,
  today: string,
): Record<string, unknown> {
  if (status === 'declared') return { 'studentResults.0': { $exists: true } };
  const noMarks = { 'studentResults.0': { $exists: false } };
  return status === 'upcoming'
    ? { ...noMarks, testDate: { $gt: today } }
    : { ...noMarks, testDate: { $lte: today } };
}

export function isOverdue(
  checking: Pick<ITestChecking, 'status' | 'deadline'> | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!checking || checking.status === 'marks_uploaded') return false;
  const deadline = new Date(checking.deadline).getTime();
  return Number.isFinite(deadline) && deadline <= now.getTime();
}

export function overdueFilter(now: Date): Record<string, unknown> {
  return {
    'checking.status': { $in: OPEN_CHECKING_STATUSES },
    'checking.deadline': { $lte: now },
  };
}

/** Monday 00:00 to Sunday 23:59:59.999 IST of the week holding `now`. */
export function istWeek(now: Date = new Date()): { from: Date; to: Date } {
  const today = todayKey(now);
  const monday = addDays(today, -((weekdayOf(today) + 6) % 7));
  return { from: istStartOfDay(monday), to: istEndOfDay(addDays(monday, 6)) };
}

// ── Reminders ───────────────────────────────────────────────────────────────

export const HOUR_MS = 60 * 60 * 1000;
export const REMINDER_24H_MS = 24 * HOUR_MS;
export const REMINDER_3H_MS = 3 * HOUR_MS;
export const REMINDER_1H_MS = HOUR_MS;

export type ReminderKey = 'before24h' | 'before3h' | 'before1h' | 'overdue';
export type ReminderState = ITestChecking['reminders'];

const REMINDER_FIELD: Record<ReminderKey, keyof ReminderState> = {
  before24h: 'before24hAt',
  before3h: 'before3hAt',
  before1h: 'before1hAt',
  overdue: 'overdueAt',
};

export function reminderField(key: ReminderKey): keyof ReminderState {
  return REMINDER_FIELD[key];
}

/**
 * The reminders for a new deadline. A reminder whose time has already come
 * when the deadline is set is marked as passed (`now`), not sent: a teacher
 * given checking 10 hours before the deadline has just been told the deadline,
 * and a "due in 24 hours" message would be wrong.
 */
export function freshReminders(
  deadline: Date,
  now: Date = new Date(),
): ReminderState {
  const left = deadline.getTime() - now.getTime();
  return {
    before24hAt: left <= REMINDER_24H_MS ? now : null,
    before3hAt: left <= REMINDER_3H_MS ? now : null,
    before1hAt: left <= REMINDER_1H_MS ? now : null,
    overdueAt: null,
  };
}

/**
 * The one notice due now, if any. Only the latest one whose time has come is
 * sent; earlier ones still open are closed with it, so a server that was down
 * across the 24-hour mark does not send "24 hours left" three hours before
 * the deadline.
 */
export function dueReminder(
  checking:
    | Pick<ITestChecking, 'status' | 'deadline' | 'reminders'>
    | null
    | undefined,
  now: Date = new Date(),
): { send: ReminderKey; close: ReminderKey[] } | null {
  if (!checking || checking.status === 'marks_uploaded') return null;
  const deadline = new Date(checking.deadline).getTime();
  if (!Number.isFinite(deadline)) return null;
  const sentAt = (key: ReminderKey) =>
    checking.reminders?.[REMINDER_FIELD[key]] ?? null;
  const t = now.getTime();
  const pick = (send: ReminderKey, earlier: ReminderKey[]) =>
    sentAt(send) ? null : { send, close: earlier.filter((k) => !sentAt(k)) };
  if (t >= deadline)
    return pick('overdue', ['before24h', 'before3h', 'before1h']);
  if (t >= deadline - REMINDER_1H_MS)
    return pick('before1h', ['before24h', 'before3h']);
  if (t >= deadline - REMINDER_3H_MS) return pick('before3h', ['before24h']);
  if (t >= deadline - REMINDER_24H_MS) return pick('before24h', []);
  return null;
}

// ── Formatting (IST) ────────────────────────────────────────────────────────

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** "Fri 19 Dec, 5:00 PM", in IST whatever the server's timezone. */
export function formatDeadline(value: Date | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const { month, day, hour, minute } = istParts(date);
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${WEEKDAYS[weekdayOf(toDateKey(date))]} ${day} ${MONTHS[month - 1]}, ${h12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** "Fri 19 Dec" for a "YYYY-MM-DD" test date. */
export function formatTestDay(dateKey: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey)))
    return String(dateKey || '');
  const [, m, d] = dateKey.split('-').map(Number);
  return `${WEEKDAYS[weekdayOf(dateKey)]} ${d} ${MONTHS[m - 1]}`;
}

/** "Class 11" whether the test stored "11" or "Class 11". */
export function classLabel(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return /^class\b/i.test(raw)
    ? raw.replace(/^class\s*/i, 'Class ')
    : `Class ${raw}`;
}

/** "Class 11 · JEE · Physics": who the test is for. */
export function testContext(test: {
  class?: unknown;
  batch?: unknown;
  subject?: unknown;
}): string {
  return [
    classLabel(test.class),
    String(test.batch ?? '').trim(),
    String(test.subject ?? '').trim(),
  ]
    .filter(Boolean)
    .join(' · ');
}
