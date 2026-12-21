/**
 * Daily Working Hours — the computation behind the report.
 *
 * A reporting layer over three systems that already exist. It stores nothing
 * and decides nothing; it joins what is already recorded and does the arithmetic
 * in one place so the API, the teacher view and the admin view cannot disagree.
 *
 *   Working hours  — `Attendance.clockIn` → `clockOut`, exactly as the biometric
 *                    sync (EtimeService) recorded it.
 *   Class hours    — the teacher's `Schedule` rows for that date, overlapped
 *                    with the punch window.
 *   Non-class      — working hours minus class hours.
 *   EOD status     — the existing `EOD.status` state machine, untouched.
 *
 * ── Two rules that are easy to get wrong ────────────────────────────────────
 * 1. Class hours are a UNION, never a sum. One combined session serving several
 *    batches is stored as several Schedule rows at the same time in the same
 *    room (that is valid per the schedule policy engine), so adding their
 *    durations would report two hours of teaching for one hour of class.
 * 2. Non-class time is not idle time. It is simply presence that no scheduled
 *    class covers — preparation, marking, doubt-solving and meetings all live
 *    there. The report names it neutrally and draws no conclusion from it.
 *
 * ── Lunch ───────────────────────────────────────────────────────────────────
 * A teacher on four punches a day also has a lunch (`lunchStart`, `lunchEnd`,
 * `breakMinutes`). It is reported beside the hours and changes none of them:
 * working hours stay from in to out. The punch-out is a real one; a lunch punch
 * is never read as leaving (services/attendance/computeDay.ts).
 *
 * ── Co-teachers ─────────────────────────────────────────────────────────────
 * A class taught by two teachers is the whole class for each of them: the main
 * teacher and every co-teacher are credited its full time. The part of a day's
 * class hours taught together with someone else is also given on its own
 * (`coTaughtMinutes`), and each class names the others (`taughtWith`).
 */

import mongoose from 'mongoose';
import { istEndOfDay, minutesToSlot, nowMinutesIST, todayKey as istTodayKey } from '../utils/istDate';
import { getClassesForDateRange, weeklyRowWindow, windowCovers } from './schedule/classesForDate';

// ─── Interval primitives ─────────────────────────────────────────────────────

/** A half-open minute range within a single day: [start, end). */
export type Interval = [number, number];

/** Merge overlapping/adjacent ranges so totals never double-count. */
export function mergeIntervals(input: Interval[]): Interval[] {
  const clean = input
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .map(([s, e]) => [s, e] as Interval)
    .sort((a, b) => a[0] - b[0]);
  const out: Interval[] = [];
  for (const [s, e] of clean) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export function intersectIntervals(a: Interval[], b: Interval[]): Interval[] {
  const left = mergeIntervals(a);
  const right = mergeIntervals(b);
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const start = Math.max(left[i][0], right[j][0]);
    const end = Math.min(left[i][1], right[j][1]);
    if (end > start) out.push([start, end]);
    if (left[i][1] < right[j][1]) i += 1;
    else j += 1;
  }
  return out;
}

export function totalMinutes(list: Interval[]): number {
  return mergeIntervals(list).reduce((sum, [s, e]) => sum + (e - s), 0);
}

/** "HH:MM" → minutes since midnight, or null when missing/malformed. */
export function timeToMinutes(value?: string | null): number | null {
  if (!value || typeof value !== 'string' || value === '--:--') return null;
  const trimmed = value.trim();
  if (!/^\d{1,2}:\d{2}$/.test(trimmed)) return null;
  const [h, m] = trimmed.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

/**
 * Build an interval from a start/end pair.
 *
 * An end at or before the start becomes a one-hour block rather than a
 * zero-length one — the same choice `resolveEndTimeSlot` makes in
 * scheduleRoutes, for the same reason: a zero-length row overlaps nothing and
 * silently disappears from the figure it should have moved.
 */
export function toInterval(start?: string | null, end?: string | null): Interval | null {
  const s = timeToMinutes(start);
  if (s === null) return null;
  const e = timeToMinutes(end);
  if (e === null || e <= s) return [s, Math.min(s + 60, 24 * 60)];
  return [s, e];
}

// ─── Date helpers ────────────────────────────────────────────────────────────

/**
 * Local-time YYYY-MM-DD.
 *
 * Local, not UTC, because every write path in this codebase that stores a "day"
 * does `setHours(0,0,0,0)` in server-local time (EOD, custom Schedule). Reading
 * them back the same way is the only interpretation that round trips, and it is
 * what `absentCalculationService` and `AttendanceController` already do.
 */
export function toYMD(value: Date | string): string {
  const d = new Date(value);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** An instant's "HH:MM" in IST. */
function istClock(value?: Date | string | null): string | null {
  return value ? minutesToSlot(nowMinutesIST(new Date(value))) : null;
}

export function parseDateOnly(value: string, endOfDay: boolean): Date | null {
  const normalized = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return null;
  const [y, m, d] = normalized.split('-').map(Number);
  const parsed = endOfDay
    ? new Date(y, m - 1, d, 23, 59, 59, 999)
    : new Date(y, m - 1, d, 0, 0, 0, 0);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getFullYear() !== y ||
    parsed.getMonth() + 1 !== m ||
    parsed.getDate() !== d
  ) {
    return null;
  }
  return parsed;
}

export function eachDate(from: Date, to: Date): Date[] {
  const out: Date[] = [];
  const cursor = new Date(from);
  cursor.setHours(0, 0, 0, 0);
  const end = new Date(to);
  end.setHours(23, 59, 59, 999);
  while (cursor <= end) {
    out.push(new Date(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

// ─── Teacher identity ────────────────────────────────────────────────────────

/**
 * Resolves the several identifiers this platform uses for one teacher.
 *
 * `Attendance.studentId` is a Mongo ObjectId, `EOD.teacherId` is
 * `firebaseUid || _id`, and `Schedule.teacherId` may be an ObjectId, a Firebase
 * UID, or — for rows created before the picker existed — the teacher's NAME.
 * Joining on any single one of them silently drops classes from the report.
 *
 * A name shared by two teachers is recorded as ambiguous and deliberately not
 * resolved: crediting the wrong person's hours is worse than crediting nobody.
 */
export class TeacherIdentityIndex {
  private byAlias = new Map<string, string>();
  private ambiguous = new Set<string>();
  /** The reverse of `byAlias`, for callers that must build a query instead of
   *  resolving a row they already hold — see `aliasesFor`. */
  private byUser = new Map<string, Set<string>>();
  /** Alias key → the raw text it was derived from, since name keys are
   *  lower-cased and prefixed and a database query needs the original. */
  private rawOf = new Map<string, string>();

  constructor(users: Array<{ _id: any; name?: string; firebaseUid?: string }>) {
    for (const user of users) {
      const id = String(user._id);
      this.add(id, id, id);
      if (user.firebaseUid) this.add(String(user.firebaseUid), id, String(user.firebaseUid));
      if (user.name) {
        const name = String(user.name).trim();
        this.add(`name:${name.toLowerCase()}`, id, name);
      }
    }
  }

  private add(alias: string, userId: string, raw: string): void {
    if (!alias) return;
    if (!this.rawOf.has(alias)) this.rawOf.set(alias, raw);

    const owned = this.byUser.get(userId) || new Set<string>();
    owned.add(alias);
    this.byUser.set(userId, owned);

    const existing = this.byAlias.get(alias);
    if (existing && existing !== userId) {
      this.ambiguous.add(alias);
      return;
    }
    this.byAlias.set(alias, userId);
  }

  /**
   * Every identifier that unambiguously means this teacher.
   *
   * The inverse of `resolve`: `resolve` is for a row you already have, this is
   * for building the query that fetches them. Ambiguous aliases are left out by
   * the same rule `resolve` applies — a name two teachers share identifies
   * neither, and a query that used it would return a colleague's rows.
   *
   * Ids and names are returned separately because they are stored in different
   * fields, and a name has to be matched against the raw text rather than the
   * lower-cased key this index sorts by.
   */
  public aliasesFor(userId: string): { ids: string[]; names: string[] } {
    const owned = this.byUser.get(String(userId));
    const ids: string[] = [];
    const names: string[] = [];
    if (!owned) return { ids, names };

    for (const alias of owned) {
      if (this.ambiguous.has(alias)) continue;
      const raw = this.rawOf.get(alias);
      if (!raw) continue;
      if (alias.startsWith('name:')) names.push(raw);
      else ids.push(raw);
    }
    return { ids, names };
  }

  resolve(rawId?: string | null, rawName?: string | null): string | null {
    const id = rawId ? String(rawId).trim() : '';
    if (id && !this.ambiguous.has(id)) {
      const direct = this.byAlias.get(id);
      if (direct) return direct;
      const asName = `name:${id.toLowerCase()}`;
      if (!this.ambiguous.has(asName) && this.byAlias.has(asName)) {
        return this.byAlias.get(asName) as string;
      }
    }
    const name = rawName ? `name:${String(rawName).trim().toLowerCase()}` : '';
    if (name && !this.ambiguous.has(name) && this.byAlias.has(name)) {
      return this.byAlias.get(name) as string;
    }
    return null;
  }
}

// ─── Schedule validity ───────────────────────────────────────────────────────

/**
 * The IST dates a stored weekly slot actually applied to.
 *
 * `from` falls back to `createdAt` when no `effectiveFrom` is set: a slot cannot
 * have applied before the row existed, and projecting today's timetable back
 * over past months would invent class hours that were never scheduled.
 *
 * The 'history' window of the shared schedule rule (classesForDate.ts), kept
 * here under its old name for existing callers.
 */
export function scheduleWindow(doc: {
  effectiveFrom?: Date | string | null;
  effectiveTo?: Date | string | null;
  createdAt?: Date | string | null;
}): { from: string | null; to: string | null } {
  return weeklyRowWindow(doc, 'history');
}

/** Whether a weekly slot's validity window covers a given IST YYYY-MM-DD. */
export function scheduleAppliesOn(
  window: { from: string | null; to: string | null },
  dateKey: string
): boolean {
  return windowCovers(window, dateKey);
}

// ─── Who taught a class ──────────────────────────────────────────────────────

/** Names that mean "nobody yet". */
const NO_TEACHER = new Set(['', 'tba', 'tbd', 'n/a', 'na', 'none']);

export interface ClassTeacher {
  userId: string;
  isCoTeacher: boolean;
  /** Everyone else teaching the class, by name. */
  taughtWith: string[];
}

/**
 * Everyone a stored class credits: its main teacher and each co-teacher, once
 * each. A co-teacher the roster cannot place is not credited, but still makes
 * the class a co-taught one for the others.
 */
export function teachersOfClass(
  doc: {
    teacherId?: unknown;
    teacherName?: unknown;
    coTeachers?: unknown;
  },
  identity: Pick<TeacherIdentityIndex, 'resolve'>
): ClassTeacher[] {
  const listed = [
    { teacherId: doc.teacherId, teacherName: doc.teacherName, co: false },
    ...(Array.isArray(doc.coTeachers) ? doc.coTeachers : []).map((teacher: any) => ({
      teacherId: teacher?.teacherId,
      teacherName: teacher?.teacherName,
      co: true,
    })),
  ];
  const people = new Map<string, { userId: string | null; name: string; co: boolean }>();
  for (const { teacherId, teacherName, co } of listed) {
    const id = teacherId ? String(teacherId).trim() : '';
    const name = teacherName ? String(teacherName).trim() : '';
    const userId = identity.resolve(id || null, name || null);
    if (!userId && NO_TEACHER.has(name.toLowerCase()) && !id) continue;
    const key = userId ?? (name ? `name:${name.toLowerCase()}` : `id:${id}`);
    // The main teacher is listed first and stays the main teacher.
    if (!people.has(key)) people.set(key, { userId, name, co });
  }
  const everyone = [...people.entries()];
  return everyone.flatMap(([key, person]) =>
    person.userId
      ? [
          {
            userId: person.userId,
            isCoTeacher: person.co,
            taughtWith: everyone
              .filter(([other]) => other !== key)
              .map(([, other]) => other.name || 'another teacher'),
          },
        ]
      : []
  );
}

// ─── Report shapes ───────────────────────────────────────────────────────────

/** Mirrors the existing `EOD.status` enum, plus the absence of a document. */
export type EodStatus = 'NOT_SUBMITTED' | 'PENDING' | 'APPROVED' | 'REJECTED';

export interface ReportClass {
  scheduleId: string;
  subject: string;
  classLevel: string;
  batch: string;
  roomNumber: number | null;
  startTime: string;
  endTime: string;
  scheduleType: 'regular' | 'custom';
  /** This teacher is one of the class's co-teachers, not its main teacher. */
  isCoTeacher: boolean;
  /** The others teaching it, by name; empty when this teacher taught it alone. */
  taughtWith: string[];
  /** Scheduled length of this class, before any overlap with the punch window. */
  scheduledMinutes: number;
  /** How much of it falls inside the punch window — what it contributes. */
  countedMinutes: number;
}

export interface DailyHoursRow {
  userId: string;
  teacherName: string;
  empCode: string | null;
  date: string;
  weekday: number;
  isWorkingDay: boolean;
  holidayName: string | null;
  inTime: string | null;
  outTime: string | null;
  punchCount: number;
  /** A day of four punches: the lunch, and every break together. Null otherwise. */
  lunchStart: string | null;
  lunchEnd: string | null;
  breakMinutes: number | null;
  /** True when a punch-in exists but no usable punch-out. */
  missingPunchOut: boolean;
  /** True when a punch-out exists but no punch-in. */
  missingPunchIn: boolean;
  /**
   * Attendance was recorded but the working window cannot be measured from it —
   * a punch is missing, or the pair does not form a forward interval. Working
   * hours are reported as zero and the row is shown as incomplete; nothing is
   * ever estimated to fill the gap.
   */
  incomplete: boolean;
  workingMinutes: number;
  classMinutes: number;
  /** The part of `classMinutes` taught together with another teacher. */
  coTaughtMinutes: number;
  nonClassMinutes: number;
  /** Union of every scheduled class, whether or not the teacher was punched in. */
  scheduledMinutes: number;
  /** Scheduled time that fell outside the punch window, so it is not class hours. */
  scheduledOutsideWindowMinutes: number;
  /** True when classes overlap, so per-class minutes sum to more than the union. */
  hasOverlappingClasses: boolean;
  classes: ReportClass[];
  eodStatus: EodStatus;
  eodSubmittedAt: string | null;
}

export interface BuildRowInput {
  user: { _id: any; name?: string; empCode?: string };
  date: Date;
  isWorkingDay: boolean;
  holidayName: string | null;
  attendance: {
    clockIn: string | null;
    clockOut: string | null;
    punchCount: number;
    lunchStart?: string | null;
    lunchEnd?: string | null;
    breakMinutes?: number | null;
  } | null;
  schedule: Array<{
    scheduleId: string;
    subject: string;
    classLevel: string;
    batch: string;
    roomNumber: number | null;
    startTime: string;
    endTime: string;
    scheduleType: 'regular' | 'custom';
    isCoTeacher?: boolean;
    taughtWith?: string[];
  }>;
  eodDoc: { status?: string; submittedAt?: Date | string } | null;
}

/** One teacher, one day: the arithmetic behind a single report row. */
export function buildDailyHoursRow(input: BuildRowInput): DailyHoursRow {
  const { user, date, isWorkingDay, holidayName, attendance, schedule, eodDoc } = input;

  const clockIn = attendance ? attendance.clockIn : null;
  const clockOut = attendance ? attendance.clockOut : null;
  const inMinutes = timeToMinutes(clockIn);
  const outMinutes = timeToMinutes(clockOut);

  // Working hours need BOTH punches, forming a forward interval. Anything less
  // is reported as incomplete: the row shows zero and says so, rather than
  // guessing a missing end time or silently reading as a zero-hour day.
  const usablePair = inMinutes !== null && outMinutes !== null && outMinutes > inMinutes;
  const missingPunchOut = inMinutes !== null && !usablePair;
  const missingPunchIn = outMinutes !== null && inMinutes === null;
  const hasAttendance = inMinutes !== null || outMinutes !== null;
  const incomplete = hasAttendance && !usablePair;

  const presence: Interval[] = usablePair ? [[inMinutes as number, outMinutes as number]] : [];
  const workingMinutes = totalMinutes(presence);

  const classIntervals: Interval[] = [];
  const coTaughtIntervals: Interval[] = [];
  let perClassSum = 0;
  const classes: ReportClass[] = schedule.map((item) => {
    const interval = toInterval(item.startTime, item.endTime);
    const scheduledMinutes = interval ? interval[1] - interval[0] : 0;
    const countedMinutes = interval ? totalMinutes(intersectIntervals([interval], presence)) : 0;
    const taughtWith = item.taughtWith ?? [];
    if (interval) classIntervals.push(interval);
    if (interval && taughtWith.length) coTaughtIntervals.push(interval);
    perClassSum += scheduledMinutes;
    return {
      ...item,
      isCoTeacher: Boolean(item.isCoTeacher),
      taughtWith,
      scheduledMinutes,
      countedMinutes,
    };
  });

  const scheduledUnion = mergeIntervals(classIntervals);
  const scheduledMinutes = totalMinutes(scheduledUnion);
  // Class hours are the part of the roster the teacher was actually present for,
  // which keeps non-class hours at or above zero by construction.
  const classMinutes = totalMinutes(intersectIntervals(scheduledUnion, presence));
  const coTaughtMinutes = totalMinutes(
    intersectIntervals(mergeIntervals(coTaughtIntervals), presence)
  );

  const eodStatus: EodStatus = !eodDoc
    ? 'NOT_SUBMITTED'
    : eodDoc.status === 'approved'
      ? 'APPROVED'
      : eodDoc.status === 'rejected'
        ? 'REJECTED'
        : 'PENDING';

  return {
    userId: String(user._id),
    teacherName: user.name || 'Unknown',
    empCode: user.empCode || null,
    date: toYMD(date),
    weekday: date.getDay(),
    isWorkingDay,
    holidayName,
    inTime: clockIn,
    outTime: clockOut,
    punchCount: attendance ? attendance.punchCount || 0 : 0,
    lunchStart: attendance?.lunchStart ?? null,
    lunchEnd: attendance?.lunchEnd ?? null,
    breakMinutes: attendance?.breakMinutes ?? null,
    missingPunchOut,
    missingPunchIn,
    incomplete,
    workingMinutes,
    classMinutes,
    coTaughtMinutes,
    nonClassMinutes: Math.max(0, workingMinutes - classMinutes),
    scheduledMinutes,
    scheduledOutsideWindowMinutes: Math.max(0, scheduledMinutes - classMinutes),
    hasOverlappingClasses: perClassSum > scheduledMinutes,
    classes: classes.sort((a, b) => a.startTime.localeCompare(b.startTime)),
    eodStatus,
    eodSubmittedAt:
      eodDoc && eodDoc.submittedAt ? new Date(eodDoc.submittedAt).toISOString() : null,
  };
}

// ─── Loading ─────────────────────────────────────────────────────────────────

export interface DailyHoursOptions {
  from: Date;
  to: Date;
  /** Restrict to one teacher. Always set for a teacher viewing their own report. */
  userId?: string;
}

/**
 * Build the whole report in five queries, regardless of range or headcount.
 *
 * Per-teacher-per-day lookups are what make a month-long report unusable, so
 * everything is fetched once and joined in memory.
 */
export async function buildDailyHoursReport(options: DailyHoursOptions): Promise<{
  teachers: Array<{ userId: string; name: string; empCode: string | null }>;
  rows: DailyHoursRow[];
}> {
  const User = require('../models/User').default;
  const Holiday = require('../models/Holiday').default;
  const Attendance = require('../models/Attendance').default;
  const EOD = require('../models/EOD').default;
  // ── Query scope ───────────────────────────────────────────────────────────
  // Every query below spreads `...scope`. It is a TENANT BOUNDARY, not a
  // filter: without it this report reads every organization's teachers,
  // attendance, schedules and EODs into one table.
  //
  // Before the platform work landed, this file carried a documented
  // placeholder — `const scope: Record<string, never> = {}` — because the
  // single-institute branch had no `src/core/tenancy` to call. That branch's
  // own comment named this substitution as the change to make once the layer
  // existed. It does now.
  const { tenantScope } = require('../core/tenancy');

  const { from, to, userId } = options;
  const scope = tenantScope();

  const userQuery: any = { role: 'teacher', ...scope };
  if (userId) {
    // Fail CLOSED. Dropping an unusable id would silently widen a teacher's
    // own report to every teacher on the roll — the one direction this scope
    // must never fail in.
    if (!mongoose.Types.ObjectId.isValid(userId)) return { teachers: [], rows: [] };
    userQuery._id = new mongoose.Types.ObjectId(userId);
  }
  const teachers = await User.find(userQuery)
    .select('name empCode firebaseUid')
    .sort({ name: 1 })
    .lean();

  if (teachers.length === 0) return { teachers: [], rows: [] };

  const identity = new TeacherIdentityIndex(teachers);
  const objectIds = teachers.map((t: any) => t._id);

  // Absent days are never "future absences", so attendance stops at the end
  // of today in IST.
  const todayEnd = istEndOfDay(istTodayKey());
  const effectiveTo = to > todayEnd ? todayEnd : to;

  const [holidays, attRows, scheduleDays, eods] = await Promise.all([
    Holiday.find({ ...scope, date: { $gte: from, $lte: to } }).lean(),
    // Same grouping the attendance admin views use: first punch of the day is
    // the clock-in, last is the clock-out.
    Attendance.aggregate([
      { $match: { studentId: { $in: objectIds }, date: { $gte: from, $lte: effectiveTo } } },
      { $sort: { date: 1, clockIn: 1 } },
      {
        $group: {
          _id: {
            studentId: '$studentId',
            day: { $dateToString: { format: '%Y-%m-%d', date: '$date' } },
          },
          studentId: { $first: '$studentId' },
          date: { $first: '$date' },
          clockIn: { $first: '$clockIn' },
          lastPunchClockIn: { $last: '$clockIn' },
          actualClockOut: { $last: '$clockOut' },
          day: { $first: '$day' },
          punchCount: { $sum: 1 },
        },
      },
    ]),
    // Each date's classes by the shared rule: the date's daily (custom)
    // schedule if it has one, else the weekly timetable. 'history' mode:
    // retired weekly slots count for the dates they ran (`effectiveTo` bounds
    // them), and `createdAt` stands in for a missing `effectiveFrom`.
    getClassesForDateRange({
      fromKey: toYMD(from),
      toKey: toYMD(to),
      mode: 'history',
      select:
        'subject classLevel batch batches roomNumber startTimeSlot endTimeSlot dayOfWeek date dateKey teacherId teacherName coTeachers scheduleType effectiveFrom effectiveTo createdAt',
    }),
    EOD.find({ ...scope, date: { $gte: from, $lte: to } })
      .select('teacherId teacherName date status submittedAt')
      .lean(),
  ]);

  // ── Calendar: Mon–Sat working, Sunday off, Holiday overrides either way ────
  const holidayType = new Map<string, string>();
  const holidayName = new Map<string, string>();
  holidays.forEach((h: any) => {
    holidayType.set(toYMD(h.date), h.type);
    if (h.type === 'holiday') holidayName.set(toYMD(h.date), h.name || 'Holiday');
  });

  const dates = eachDate(from, to);
  const workingDates = new Set<string>();
  for (const date of dates) {
    const key = toYMD(date);
    const type = holidayType.get(key);
    const isHoliday = type === 'holiday' ? true : type === 'working' ? false : date.getDay() === 0;
    if (!isHoliday) workingDates.add(key);
    else if (!holidayName.has(key)) holidayName.set(key, 'Weekly off');
  }

  // ── Attendance by user + day ──────────────────────────────────────────────
  const attendanceByKey = new Map<
    string,
    NonNullable<BuildRowInput['attendance']>
  >();
  attRows.forEach((r: any) => {
    const clockIn = r.clockIn && r.clockIn !== '--:--' ? r.clockIn : null;
    // When a day has several punch rows and no explicit clock-out, the last
    // punch stands in for one — but ONLY when it is actually later than the
    // first. Duplicate punches at the same minute are a device artefact, and
    // accepting one reports a clock-out that never happened and, worse, hides
    // the day from the missing-punch-out flag. Zero-padded HH:MM compares
    // correctly as a string.
    const standInOut =
      r.punchCount > 1 &&
      r.lastPunchClockIn &&
      r.lastPunchClockIn !== '--:--' &&
      clockIn &&
      String(r.lastPunchClockIn) > String(clockIn)
        ? r.lastPunchClockIn
        : null;
    const clockOut =
      r.actualClockOut && r.actualClockOut !== '--:--' ? r.actualClockOut : standInOut;
    attendanceByKey.set(`${String(r.studentId)}|${toYMD(r.date)}`, {
      clockIn,
      clockOut,
      punchCount: r.day?.punchCount ?? (r.punchCount || 1),
      lunchStart: istClock(r.day?.lunchStart),
      lunchEnd: istClock(r.day?.lunchEnd),
      breakMinutes: r.day?.breakMinutes ?? null,
    });
  });

  // ── Roster expanded onto real dates ───────────────────────────────────────
  const scheduleByKey = new Map<string, BuildRowInput['schedule']>();
  const push = (teacherKey: string, dateKey: string, doc: any, teacher: ClassTeacher) => {
    const key = `${teacherKey}|${dateKey}`;
    const list = scheduleByKey.get(key) || [];
    list.push({
      scheduleId: String(doc._id),
      subject: String(doc.subject || ''),
      classLevel: String(doc.classLevel || ''),
      batch: String(doc.batch || (Array.isArray(doc.batches) ? doc.batches.join(', ') : '')),
      roomNumber: Number.isFinite(doc.roomNumber) ? Number(doc.roomNumber) : null,
      startTime: String(doc.startTimeSlot || ''),
      endTime: String(doc.endTimeSlot || ''),
      scheduleType: doc.scheduleType,
      isCoTeacher: teacher.isCoTeacher,
      taughtWith: teacher.taughtWith,
    });
    scheduleByKey.set(key, list);
  };

  for (const day of scheduleDays) {
    // The main teacher and every co-teacher are each credited the whole class.
    for (const doc of day.classes as any[]) {
      for (const teacher of teachersOfClass(doc, identity)) {
        push(teacher.userId, day.dateKey, doc, teacher);
      }
    }
  }

  // ── EOD by user + day ─────────────────────────────────────────────────────
  const eodByKey = new Map<string, any>();
  for (const doc of eods as any[]) {
    const resolved = identity.resolve(doc.teacherId, doc.teacherName);
    if (!resolved) continue;
    eodByKey.set(`${resolved}|${toYMD(doc.date)}`, doc);
  }

  // ── Rows ──────────────────────────────────────────────────────────────────
  const todayKey = istTodayKey();
  const rows: DailyHoursRow[] = [];
  for (const user of teachers as any[]) {
    const key = String(user._id);
    for (const date of dates) {
      const dateKey = toYMD(date);
      // A day that has not happened yet is not a gap in the record.
      if (dateKey > todayKey) continue;
      rows.push(
        buildDailyHoursRow({
          user,
          date,
          isWorkingDay: workingDates.has(dateKey),
          holidayName: holidayName.get(dateKey) || null,
          attendance: attendanceByKey.get(`${key}|${dateKey}`) || null,
          schedule: (scheduleByKey.get(`${key}|${dateKey}`) || [])
            .slice()
            .sort((a, b) => a.startTime.localeCompare(b.startTime)),
          eodDoc: eodByKey.get(`${key}|${dateKey}`) || null,
        })
      );
    }
  }

  // Newest first, then teacher name — the order both views read in.
  rows.sort((a, b) => {
    const byDate = b.date.localeCompare(a.date);
    return byDate !== 0 ? byDate : a.teacherName.localeCompare(b.teacherName);
  });

  return {
    teachers: teachers.map((t: any) => ({
      userId: String(t._id),
      name: t.name,
      empCode: t.empCode || null,
    })),
    rows,
  };
}
