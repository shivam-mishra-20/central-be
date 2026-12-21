/**
 * Teachers' days of four punches: from the machine's punches to the stored day,
 * and from there to the rows every screen and notification shows.
 *
 * ── The pipeline ────────────────────────────────────────────────────────────
 *   importPunches   stores each punch once, as the machine gave it
 *   recomputeDays   works a date out again from ALL its punches and corrections
 *                   (computeDay.ts) and stores the answer on the date's
 *                   Attendance record
 *
 * Both can be run any number of times, in any order and by two servers at once.
 * A punch is stored once because its id is made from what it is; a day is never
 * overwritten by a calculation that knew fewer punches (`day.rev`).
 *
 * ── Why the day lives on the Attendance record ──────────────────────────────
 * Every older reader (My Attendance, the admin page, the pay summary, Daily
 * Working Hours, the exports) reads `clockIn` and `clockOut` there. They are
 * written from the same calculation, with `clockOut` only for a real punch-out,
 * so none of them can take lunch for going home.
 *
 * Organizations and dates on two punches do not come through here at all.
 */

import { createHash } from 'crypto';
import mongoose from 'mongoose';
import Attendance from '../../models/Attendance';
import AttendanceCorrection from '../../models/AttendanceCorrection';
import AttendancePunch, { punchId } from '../../models/AttendancePunch';
import Holiday from '../../models/Holiday';
import Leave from '../../models/Leave';
import User from '../../models/User';
import {
  currentTenantOrgId,
  ownOrg,
  tenantScope,
} from '../../core/tenancy/queryScope';
import {
  addDays,
  dateKeyToUtcMidnight,
  eachDateKey,
  istEndOfDay,
  istStartOfDay,
  legacyDateKey,
  minutesToSlot,
  nowMinutesIST,
  slotToMinutes,
  todayKey,
  weekdayOf,
} from '../../utils/istDate';
import { INSTITUTE_ACCOUNT_CLAUSE } from '../../utils/instituteAudience';
import {
  getEffectiveRulesBulk,
  type EffectiveRule,
} from '../attendanceRuleService';
import { TeacherIdentityIndex, teachersOfClass } from '../dailyHoursService';
import {
  formatIsoDay,
  parseDdMmYyyy,
  type EtimePunch,
} from '../etimeSyncLogic';
import { getClassesForDateRange } from '../schedule/classesForDate';
import SocketService from '../SocketService';
import {
  computeDay,
  minutesUp,
  wholeMinute,
  type ComputedDay,
  type DayCorrections,
  type DayPunch,
  type ReadPunch,
} from './computeDay';
import {
  isFourPunch,
  loadPolicyStore,
  lunchRuleApplies,
  policyFor,
  type PolicyStore,
} from './policy';

// Stored rows come back from `.lean()` without a static type.
/* eslint-disable @typescript-eslint/no-explicit-any */

const WRITE_CONCURRENCY = 8;

// ─── Teachers ────────────────────────────────────────────────────────────────

export interface PunchTeacher {
  _id: mongoose.Types.ObjectId;
  name: string;
  empCode?: string;
  firebaseUid?: string;
}

const codeOf = (user: { empCode?: unknown }) =>
  String(user.empCode ?? '').trim();

/** An account in use: approved, the institute's own, not archived. */
export const ACCOUNT_IN_USE = {
  status: { $nin: ['pending', 'rejected'] },
  ...INSTITUTE_ACCOUNT_CLAUSE,
};

/** The organization's teachers, by name. */
export async function loadTeachers(
  userIds?: string[],
): Promise<PunchTeacher[]> {
  const rows = await User.find({
    ...tenantScope(),
    role: 'teacher',
    ...ACCOUNT_IN_USE,
    ...(userIds
      ? { _id: { $in: userIds.map((id) => new mongoose.Types.ObjectId(id)) } }
      : {}),
  })
    .select('name empCode firebaseUid')
    .sort({ name: 1 })
    .lean();
  return rows as unknown as PunchTeacher[];
}

// ─── Importing ───────────────────────────────────────────────────────────────

/** A machine punch as an instant, or null when it cannot be read. */
export function readDevicePunch(
  punch: EtimePunch,
): { code: string; at: Date; dateKey: string } | null {
  const code = String(punch?.Empcode ?? '').trim();
  const [datePart, timePart] = String(punch?.PunchDate ?? '')
    .trim()
    .split(/\s+/);
  const day = parseDdMmYyyy(datePart || '');
  const time = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(timePart || '');
  if (!code || !day || !time) return null;
  const [hour, minute, second] = [time[1], time[2], time[3] ?? '0'].map(Number);
  if (hour > 23 || minute > 59 || second > 59) return null;
  const dateKey = formatIsoDay(day);
  return {
    code,
    dateKey,
    at: new Date(
      istStartOfDay(dateKey).getTime() +
        ((hour * 60 + minute) * 60 + second) * 1000,
    ),
  };
}

export interface ImportResult {
  /** Punches of four-punch teachers among those given. */
  punches: number;
  imported: number;
  /** Teachers with a punch among those given. */
  teacherIds: string[];
}

/**
 * Stores the punches of four-punch teachers. Everything else in the list is
 * left for the old sync.
 */
export async function importPunches(
  punches: EtimePunch[],
  teachers: PunchTeacher[],
  store: PolicyStore,
): Promise<ImportResult> {
  const teacherByCode = new Map(
    teachers.filter(codeOf).map((t) => [codeOf(t), t]),
  );
  const orgId = currentTenantOrgId();
  const wanted = new Map<string, Record<string, unknown>>();
  const teacherIds = new Set<string>();
  let fromKey = '';
  let toKey = '';
  for (const raw of punches) {
    const punch = readDevicePunch(raw);
    const teacher = punch && teacherByCode.get(punch.code);
    if (!punch || !teacher || !isFourPunch(store, punch.dateKey)) continue;
    teacherIds.add(String(teacher._id));
    if (!fromKey || punch.dateKey < fromKey) fromKey = punch.dateKey;
    if (!toKey || punch.dateKey > toKey) toKey = punch.dateKey;
    wanted.set(`${punch.code}|${punch.at.getTime()}`, {
      _id: punchId(orgId, punch.code, punch.at),
      ...ownOrg(),
      teacherId: teacher._id,
      machineUserId: punch.code,
      timestamp: punch.at,
      dateKey: punch.dateKey,
      source: 'device',
      deviceId: null,
    });
  }
  const result = { punches: wanted.size, imported: 0 };
  if (!wanted.size) return { ...result, teacherIds: [] };

  const known = await AttendancePunch.find({
    ...tenantScope(),
    dateKey: { $gte: fromKey, $lte: toKey },
  })
    .select('machineUserId timestamp')
    .lean();
  for (const row of known as any[])
    wanted.delete(`${row.machineUserId}|${new Date(row.timestamp).getTime()}`);

  const fresh = [...wanted.values()];
  if (fresh.length) {
    try {
      await AttendancePunch.insertMany(fresh, { ordered: false });
      result.imported = fresh.length;
    } catch (error: any) {
      // Another server stored some of them a moment ago; that is the same punch.
      const failed: any[] = error?.writeErrors ?? [];
      const duplicate = (e: any) => (e?.code ?? e?.err?.code) === 11000;
      const onlyDuplicates = failed.length
        ? failed.every(duplicate)
        : duplicate(error);
      if (!onlyDuplicates) throw error;
      result.imported = Math.max(0, fresh.length - Math.max(1, failed.length));
    }
  }
  return { ...result, teacherIds: [...teacherIds] };
}

// ─── Corrections ─────────────────────────────────────────────────────────────

export interface CorrectionRow {
  _id: unknown;
  teacherId: unknown;
  dateKey: string;
  action: 'add' | 'ignore' | 'undo';
  timestamp?: Date;
  punchId?: string;
  undoes?: unknown;
}

/** What a day's correction records add up to, undone ones left out. */
export function effectiveCorrections(rows: CorrectionRow[]): DayCorrections {
  const undone = new Set(
    rows.filter((r) => r.action === 'undo').map((r) => String(r.undoes)),
  );
  const standing = rows.filter((r) => !undone.has(String(r._id)));
  return {
    added: standing
      .filter((r) => r.action === 'add' && r.timestamp)
      .map((r) => ({
        id: String(r._id),
        at: new Date(r.timestamp as Date),
        source: 'manual' as const,
      })),
    ignoredIds: standing
      .filter((r) => r.action === 'ignore' && r.punchId)
      .map((r) => String(r.punchId)),
  };
}

// ─── What decides a day besides its punches ──────────────────────────────────

export interface Shift {
  start: Date | null;
  end: Date | null;
  source: 'shift' | 'classes' | null;
  /** The teacher's own grace, from their stored shift. */
  graceMinutes: number;
}

export interface Surroundings {
  shiftOf(userId: string, dateKey: string): Shift;
  onLeave(userId: string, dateKey: string): boolean;
  isDayOff(dateKey: string): boolean;
}

const at = (dateKey: string, minutes: number) =>
  new Date(istStartOfDay(dateKey).getTime() + minutes * 60 * 1000);

/** Whether nobody is expected on a date: a holiday, or a Sunday not marked working. */
export async function daysOff(
  fromKey: string,
  toKey: string,
): Promise<(dateKey: string) => boolean> {
  const holidays = await Holiday.find({
    ...tenantScope(),
    date: { $gte: istStartOfDay(fromKey), $lte: istEndOfDay(toKey) },
  })
    .select('date type')
    .lean();
  const typeOf = new Map(
    (holidays as any[]).map((h) => [legacyDateKey(new Date(h.date)), h.type]),
  );
  return (dateKey) => {
    const type = typeOf.get(dateKey);
    if (type === 'holiday') return true;
    if (type === 'working') return false;
    return weekdayOf(dateKey) === 0;
  };
}

/** The approved leave of these teachers in a range, as first and last dates. */
async function loadLeave(
  teachers: PunchTeacher[],
  fromKey: string,
  toKey: string,
): Promise<Map<string, Array<[string, string]>>> {
  const leaves = await Leave.find({
    ...tenantScope(),
    status: 'approved',
    startDate: { $lte: istEndOfDay(toKey) },
    endDate: { $gte: istStartOfDay(addDays(fromKey, -1)) },
  })
    .select('teacherId startDate endDate')
    .lean();
  // A leave names its teacher by either id.
  const userIdOf = new Map<string, string>();
  for (const teacher of teachers) {
    userIdOf.set(String(teacher._id), String(teacher._id));
    if (teacher.firebaseUid)
      userIdOf.set(String(teacher.firebaseUid), String(teacher._id));
  }
  const leaveOf = new Map<string, Array<[string, string]>>();
  for (const leave of leaves as any[]) {
    const userId = userIdOf.get(String(leave.teacherId));
    if (!userId) continue;
    const list = leaveOf.get(userId) ?? [];
    list.push([
      legacyDateKey(new Date(leave.startDate)),
      legacyDateKey(new Date(leave.endDate)),
    ]);
    leaveOf.set(userId, list);
  }
  return leaveOf;
}

/** The first start and the last end of each teacher's classes, by "userId|date". */
async function loadClassSpans(
  fromKey: string,
  toKey: string,
): Promise<Map<string, { start: number; end: number }>> {
  const [everyone, days] = await Promise.all([
    // Everyone's names: one shared by two teachers must not be credited.
    User.find({ ...tenantScope(), role: 'teacher' })
      .select('name firebaseUid')
      .lean(),
    getClassesForDateRange({
      fromKey,
      toKey,
      mode: 'history',
      select: 'endTimeSlot teacherId teacherName coTeachers',
    }),
  ]);
  const identity = new TeacherIdentityIndex(everyone as any[]);
  const spans = new Map<string, { start: number; end: number }>();
  for (const day of days)
    for (const row of day.classes as any[]) {
      const start = slotToMinutes(row.startTimeSlot);
      if (start === null) continue;
      let end = slotToMinutes(row.endTimeSlot);
      if (end === null || end <= start) end = Math.min(start + 60, 24 * 60);
      for (const teacher of teachersOfClass(row, identity)) {
        const key = `${teacher.userId}|${day.dateKey}`;
        const known = spans.get(key);
        spans.set(key, {
          start: Math.min(start, known?.start ?? start),
          end: Math.max(end, known?.end ?? end),
        });
      }
    }
  return spans;
}

function storedShift(
  rule: EffectiveRule | undefined,
  dateKey: string,
): Shift | null {
  // 'default' is the built-in 10:30 the pay summary assumes, not a shift
  // anyone stored.
  if (!rule || rule.source === 'default') return null;
  const start = slotToMinutes(rule.officialInTime);
  const end = slotToMinutes(rule.officialOutTime);
  if (start === null) return null;
  return {
    start: at(dateKey, start),
    end: end !== null && end > start ? at(dateKey, end) : null,
    source: 'shift',
    graceMinutes: Number(rule.graceMinutes) || 0,
  };
}

/**
 * Shifts, leave and holidays for a range.
 *
 * A teacher's shift is the one stored for them, or for all teachers
 * (AttendanceRule). With neither, it runs from their first class of the date to
 * the end of their last. With no class either there is no shift, and nothing
 * to be late for.
 */
export async function loadSurroundings(
  teachers: PunchTeacher[],
  fromKey: string,
  toKey: string,
): Promise<Surroundings> {
  const ids = teachers.map((t) => String(t._id));
  const [rules, isDayOff, leaveOf] = await Promise.all([
    getEffectiveRulesBulk(ids, new Map(ids.map((id) => [id, 'teacher']))),
    daysOff(fromKey, toKey),
    loadLeave(teachers, fromKey, toKey),
  ]);
  const needClasses = ids.some((id) => rules.get(id)?.source === 'default');
  const spans = needClasses
    ? await loadClassSpans(fromKey, toKey)
    : new Map<string, { start: number; end: number }>();

  return {
    isDayOff,
    onLeave: (userId, dateKey) =>
      (leaveOf.get(userId) ?? []).some(
        ([from, to]) => from <= dateKey && dateKey <= to,
      ),
    shiftOf(userId, dateKey) {
      const stored = storedShift(rules.get(userId), dateKey);
      if (stored) return stored;
      const span = spans.get(`${userId}|${dateKey}`);
      if (!span)
        return { start: null, end: null, source: null, graceMinutes: 0 };
      return {
        start: at(dateKey, span.start),
        end: at(dateKey, span.end),
        source: 'classes',
        graceMinutes: 0,
      };
    },
  };
}

// ─── Working a day out ───────────────────────────────────────────────────────

interface DayInput {
  teacherId: string;
  dateKey: string;
  punches: DayPunch[];
  corrections: CorrectionRow[];
}

interface WorkedDay {
  day: ComputedDay;
  shift: Shift;
  lunchRule: boolean;
}

function workOut(
  input: DayInput,
  store: PolicyStore,
  around: Surroundings,
  asOf: Date,
  isFinal: boolean,
): WorkedDay {
  const { teacherId, dateKey } = input;
  const policy = policyFor(store, dateKey);
  const shift = around.shiftOf(teacherId, dateKey);
  const lunchRule = lunchRuleApplies(store, teacherId, dateKey);
  const day = computeDay(
    input.punches,
    {
      ...policy,
      // A grace stored with the teacher's own shift is kept if it is longer.
      lateGraceMinutes: Math.max(policy.lateGraceMinutes, shift.graceMinutes),
    },
    shift.start,
    shift.end,
    asOf,
    isFinal,
    {
      dateKey,
      corrections: effectiveCorrections(input.corrections),
      lunchRule,
      onLeave: around.onLeave(teacherId, dateKey),
      dayOff: around.isDayOff(dateKey),
    },
  );
  return { day, shift, lunchRule };
}

const revOf = (input: DayInput) =>
  input.punches.length + input.corrections.length;

async function loadDayInputs(
  teachers: PunchTeacher[],
  fromKey: string,
  toKey: string,
): Promise<{ inputs: Map<string, DayInput>; docs: Map<string, any> }> {
  const ids = teachers.map((t) => t._id);
  const range = { $gte: fromKey, $lte: toKey };
  const [punches, corrections, attendance] = await Promise.all([
    AttendancePunch.find({
      ...tenantScope(),
      teacherId: { $in: ids },
      dateKey: range,
    })
      .select('teacherId dateKey timestamp')
      .lean(),
    AttendanceCorrection.find({
      ...tenantScope(),
      teacherId: { $in: ids },
      dateKey: range,
    })
      .sort({ createdAt: 1 })
      .lean(),
    Attendance.find({
      ...tenantScope(),
      studentId: { $in: ids },
      date: { $gte: istStartOfDay(fromKey), $lte: istEndOfDay(toKey) },
    })
      .select('studentId date status clockIn clockOut day')
      .lean(),
  ]);

  const inputs = new Map<string, DayInput>();
  const inputOf = (teacherId: string, dateKey: string) => {
    const key = `${teacherId}|${dateKey}`;
    let input = inputs.get(key);
    if (!input) {
      input = { teacherId, dateKey, punches: [], corrections: [] };
      inputs.set(key, input);
    }
    return input;
  };
  for (const row of punches as any[])
    inputOf(String(row.teacherId), row.dateKey).punches.push({
      id: String(row._id),
      at: new Date(row.timestamp),
      source: 'device',
    });
  for (const row of corrections as any[])
    inputOf(String(row.teacherId), row.dateKey).corrections.push(row);

  const docs = new Map<string, any>();
  for (const row of attendance as any[]) {
    const key = `${String(row.studentId)}|${legacyDateKey(new Date(row.date))}`;
    const known = docs.get(key);
    if (!known || (row.day?.dateKey && !known.day?.dateKey)) docs.set(key, row);
  }
  return { inputs, docs };
}

/** "HH:MM" in IST. */
export const clockOf = (date: Date | string | null | undefined) =>
  date ? minutesToSlot(nowMinutesIST(new Date(date))) : null;

/**
 * The id of the Attendance record a teacher's day is created with: the same on
 * every server, so two of them creating it at once make one record.
 */
function dayRecordId(key: string): mongoose.Types.ObjectId {
  return new mongoose.Types.ObjectId(
    createHash('sha256')
      .update(`attendance-day:${currentTenantOrgId() ?? '-'}:${key}`)
      .digest('hex')
      .slice(0, 24),
  );
}

/** The calculated part of a stored day. */
function dayFields(dateKey: string, worked: WorkedDay) {
  const { day, shift, lunchRule } = worked;
  return {
    dateKey,
    scheduledStart: shift.start,
    scheduledEnd: shift.end,
    scheduleSource: shift.source,
    punchIn: day.punchIn,
    lunchStart: day.lunchStart,
    lunchEnd: day.lunchEnd,
    punchOut: day.punchOut,
    extraBreaks: day.extraBreaks,
    breakMinutes: day.breakMinutes,
    lunchOpen: day.lunchOpen,
    lateMinutes: day.lateMinutes,
    overrunMinutes: day.overrunMinutes,
    grossMinutes: day.grossMinutes,
    netMinutes: day.netMinutes,
    status: day.status,
    needsReview: day.needsReview,
    flags: day.flags as string[],
    suggestion: day.suggestion,
    punchCount: day.punchCount,
    lunchRule,
  };
}

const sameValue = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

async function writeDay(
  teacher: PunchTeacher,
  input: DayInput,
  existing: any,
  worked: WorkedDay,
  meta: { asOf: Date; now: Date; isFinal: boolean; store: PolicyStore },
): Promise<{ doc: any; changed: boolean }> {
  const { dateKey } = input;
  const rev = revOf(input);
  const fields = dayFields(dateKey, worked);
  const before = existing?.day ?? {};
  const changed =
    !existing ||
    Object.entries(fields).some(
      ([key, value]) => !sameValue(before[key], value),
    );

  const policy = policyFor(meta.store, dateKey);
  const clockOut = clockOf(fields.punchOut);
  const set: Record<string, unknown> = {
    studentId: teacher._id,
    date: dateKeyToUtcMidnight(dateKey),
    status: fields.punchIn ? 'present' : 'absent',
    markedBy: teacher._id,
    source: 'external',
    'metadata.punchCount': fields.punchCount,
    clockIn: clockOf(fields.punchIn) ?? '--:--',
    ...(clockOut ? { clockOut } : {}),
    ...(fields.lateMinutes ? { lateIn: String(fields.lateMinutes) } : {}),
    'day.fullDayWorkMinutes': policy.fullDayWorkMinutes,
    'day.policyVersion': policy.version,
    'day.asOf': meta.asOf,
    'day.rev': rev,
    'day.computedAt': meta.now,
    ...(meta.isFinal && !before.finalizedAt
      ? { 'day.finalizedAt': meta.now }
      : {}),
  };
  // Field by field, so that a `notifiedAt` set meanwhile stays.
  for (const [key, value] of Object.entries(fields)) set[`day.${key}`] = value;
  const unset: Record<string, unknown> = {
    ...(clockOut ? {} : { clockOut: 1 }),
    ...(fields.lateMinutes ? {} : { lateIn: 1 }),
  };
  const update = {
    $set: set,
    ...(Object.keys(unset).length ? { $unset: unset } : {}),
  };
  // Never over an answer that knew more punches or corrections.
  const notNewer = {
    $or: [
      { 'day.rev': { $exists: false } },
      { 'day.rev': null },
      { 'day.rev': { $lte: rev } },
    ],
  };
  const change = (id: unknown) =>
    Attendance.findOneAndUpdate({ _id: id, ...notNewer }, update, {
      new: true,
    });

  if (existing) return { doc: await change(existing._id), changed };

  const code = codeOf(teacher);
  const [year, month, day] = dateKey.split('-');
  // The key the old sync gives the same day, so the two never make two records.
  const key = code
    ? `etime-${code}-${day}/${month}/${year}`
    : `punch-${String(teacher._id)}-${dateKey}`;
  const id = dayRecordId(key);
  try {
    const doc = await Attendance.findOneAndUpdate(
      { _id: id, ...notNewer },
      { ...update, $setOnInsert: { ...ownOrg(), idempotencyKey: key } },
      { upsert: true, new: true },
    );
    return { doc, changed };
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    // Created by another server in between.
    return { doc: await change(id), changed };
  }
}

export interface RecomputeResult {
  /** Teacher days looked at. */
  days: number;
  written: number;
  failed: number;
  /** Teachers whose day reads differently now. */
  changedUserIds: string[];
  errors: string[];
}

/**
 * Works out every four-punch day in a range again and stores what changed.
 *
 * A day that is over and has been worked out as final is left alone until a
 * punch or a correction is added to it: a timetable edited next week must not
 * change who was late today. `force` works it out again regardless.
 */
export async function recomputeDays(options: {
  fromKey: string;
  toKey: string;
  teacherIds?: string[];
  /**
   * When the punches were fetched; an open lunch counts up to here. Without it
   * nothing was fetched, and a day keeps the time it was last fetched at.
   */
  asOf?: Date;
  now?: Date;
  force?: boolean;
  store?: PolicyStore;
}): Promise<RecomputeResult> {
  const now = options.now ?? new Date();
  const today = todayKey(now);
  const store = options.store ?? (await loadPolicyStore());
  const toKey = options.toKey > today ? today : options.toKey;
  const result: RecomputeResult = {
    days: 0,
    written: 0,
    failed: 0,
    changedUserIds: [],
    errors: [],
  };
  const dates =
    options.fromKey <= toKey
      ? eachDateKey(options.fromKey, toKey).filter((d) => isFourPunch(store, d))
      : [];
  if (!dates.length) return result;
  const teachers = await loadTeachers(options.teacherIds);
  if (!teachers.length) return result;

  const { inputs, docs } = await loadDayInputs(teachers, dates[0], toKey);
  const docOf = (input: DayInput) =>
    docs.get(`${input.teacherId}|${input.dateKey}`);
  const due = [...inputs.values()].filter((input) => {
    if (!isFourPunch(store, input.dateKey)) return false;
    result.days += 1;
    const before = docOf(input)?.day;
    return (
      options.force ||
      !before?.finalizedAt ||
      Number(before.rev ?? -1) !== revOf(input)
    );
  });
  if (!due.length) return result;

  const around = await loadSurroundings(teachers, dates[0], toKey);
  const teacherById = new Map(teachers.map((t) => [String(t._id), t]));
  const changed = new Set<string>();
  for (let i = 0; i < due.length; i += WRITE_CONCURRENCY) {
    const slice = due.slice(i, i + WRITE_CONCURRENCY);
    const outcomes = await Promise.allSettled(
      slice.map(async (input) => {
        const isFinal = input.dateKey < today;
        const asOf = wholeMinute(
          new Date(options.asOf ?? docOf(input)?.day?.asOf ?? now),
        );
        return writeDay(
          teacherById.get(input.teacherId) as PunchTeacher,
          input,
          docOf(input),
          workOut(input, store, around, asOf, isFinal),
          { asOf, now, isFinal, store },
        );
      }),
    );
    outcomes.forEach((outcome, index) => {
      const { teacherId, dateKey } = slice[index];
      if (outcome.status === 'rejected') {
        result.failed += 1;
        if (result.errors.length < 5)
          result.errors.push(
            `${teacherId} ${dateKey}: ${outcome.reason?.message || outcome.reason}`,
          );
        return;
      }
      if (!outcome.value.changed || !outcome.value.doc) return;
      result.written += 1;
      changed.add(teacherId);
      try {
        SocketService.emitToUser(
          teacherId,
          'attendance_update',
          outcome.value.doc,
        );
      } catch {
        // A missed live update is not a failed save; the record is stored.
      }
    });
  }
  result.changedUserIds = [...changed];
  return result;
}

// ─── Rows ────────────────────────────────────────────────────────────────────

/** One teacher's date as every screen shows it. Times are "HH:MM" in IST. */
export interface DayRow {
  userId: string;
  name: string;
  empCode: string | null;
  date: string;
  mode: 'two_punch' | 'four_punch';
  /** The day is over: only a late punch or a correction can still change it. */
  isFinal: boolean;
  /** The punches shown were fetched at this time. */
  asOf: string | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  scheduleSource: 'shift' | 'classes' | null;
  in: string | null;
  lunchStart: string | null;
  lunchEnd: string | null;
  out: string | null;
  extraBreaks: Array<{ start: string; end: string }>;
  lunchOpen: boolean;
  /** The lunch alone; null when there was none or its end is not known. */
  lunchMinutes: number | null;
  /** Lunch and every other break together. */
  breakMinutes: number | null;
  lateMinutes: number;
  overrunMinutes: number;
  grossMinutes: number | null;
  netMinutes: number | null;
  status: string;
  needsReview: boolean;
  flags: string[];
  suggestion: string | null;
  onLeave: boolean;
  dayOff: boolean;
  lunchRule: boolean;
  notifiedAt: string | null;
}

const iso = (date: unknown) =>
  date ? new Date(date as string).toISOString() : null;

const realTime = (value: unknown) =>
  value && value !== '--:--' ? String(value) : null;

type RowBase = Pick<
  DayRow,
  'userId' | 'name' | 'empCode' | 'date' | 'isFinal' | 'onLeave' | 'dayOff'
>;

function storedRow(base: RowBase, day: any): DayRow {
  const start = day.lunchStart ? new Date(day.lunchStart) : null;
  const until = day.lunchEnd ?? (day.lunchOpen ? day.asOf : null);
  return {
    ...base,
    mode: 'four_punch',
    asOf: iso(day.asOf),
    scheduledStart: clockOf(day.scheduledStart),
    scheduledEnd: clockOf(day.scheduledEnd),
    scheduleSource: day.scheduleSource ?? null,
    in: clockOf(day.punchIn),
    lunchStart: clockOf(day.lunchStart),
    lunchEnd: clockOf(day.lunchEnd),
    out: clockOf(day.punchOut),
    extraBreaks: (day.extraBreaks ?? []).map((gap: any) => ({
      start: clockOf(gap.start) as string,
      end: clockOf(gap.end) as string,
    })),
    lunchOpen: Boolean(day.lunchOpen),
    lunchMinutes:
      start && until
        ? minutesUp(new Date(until).getTime() - start.getTime())
        : null,
    breakMinutes: day.breakMinutes ?? null,
    lateMinutes: day.lateMinutes ?? 0,
    overrunMinutes: day.overrunMinutes ?? 0,
    grossMinutes: day.grossMinutes ?? null,
    netMinutes: day.netMinutes ?? null,
    status: day.status ?? 'COMPLETE',
    needsReview: Boolean(day.needsReview),
    flags: day.flags ?? [],
    suggestion: day.suggestion ?? null,
    lunchRule: day.lunchRule !== false,
    notifiedAt: iso(day.notifiedAt),
  };
}

/** A date with no stored day: nobody punched, or it was on two punches. */
function plainRow(
  base: RowBase,
  doc: any,
  worked: WorkedDay,
  fourPunch: boolean,
): DayRow {
  const clockIn = realTime(doc?.clockIn);
  const empty = fourPunch && !clockIn;
  return {
    ...base,
    mode: empty ? 'four_punch' : 'two_punch',
    asOf: null,
    scheduledStart: clockOf(worked.shift.start),
    scheduledEnd: clockOf(worked.shift.end),
    scheduleSource: worked.shift.source,
    in: clockIn,
    lunchStart: null,
    lunchEnd: null,
    out: realTime(doc?.clockOut),
    extraBreaks: [],
    lunchOpen: false,
    lunchMinutes: null,
    breakMinutes: null,
    lateMinutes: 0,
    overrunMinutes: 0,
    grossMinutes: null,
    netMinutes: null,
    status: clockIn ? 'COMPLETE' : 'ABSENT',
    needsReview: false,
    flags: empty ? worked.day.flags : [],
    suggestion: null,
    lunchRule: worked.lunchRule,
    notifiedAt: null,
  };
}

/** Every teacher's row for every date of a range that has come, newest first. */
export async function teacherDayRows(options: {
  fromKey: string;
  toKey: string;
  teacherIds?: string[];
  now?: Date;
  store?: PolicyStore;
}): Promise<{
  rows: DayRow[];
  /** Teachers the machine cannot know: they have no employee code. */
  withoutCode: Array<{ userId: string; name: string }>;
  store: PolicyStore;
}> {
  const now = options.now ?? new Date();
  const today = todayKey(now);
  const store = options.store ?? (await loadPolicyStore());
  const toKey = options.toKey > today ? today : options.toKey;
  const teachers = await loadTeachers(options.teacherIds);
  if (!teachers.length || options.fromKey > toKey)
    return { rows: [], withoutCode: [], store };

  const [{ docs }, around] = await Promise.all([
    loadDayInputs(teachers, options.fromKey, toKey),
    loadSurroundings(teachers, options.fromKey, toKey),
  ]);
  const rows: DayRow[] = [];
  for (const dateKey of eachDateKey(options.fromKey, toKey).reverse())
    for (const teacher of teachers) {
      const userId = String(teacher._id);
      const doc = docs.get(`${userId}|${dateKey}`);
      // Nothing recorded, and nothing to expect of someone with no code.
      if (!doc && !codeOf(teacher)) continue;
      const base: RowBase = {
        userId,
        name: teacher.name,
        empCode: codeOf(teacher) || null,
        date: dateKey,
        isFinal: dateKey < today,
        onLeave: around.onLeave(userId, dateKey),
        dayOff: around.isDayOff(dateKey),
      };
      if (doc?.day?.dateKey) {
        rows.push(storedRow(base, doc.day));
        continue;
      }
      const empty = {
        teacherId: userId,
        dateKey,
        punches: [],
        corrections: [],
      };
      rows.push(
        plainRow(
          base,
          doc,
          workOut(empty, store, around, now, base.isFinal),
          isFourPunch(store, dateKey),
        ),
      );
    }
  return {
    rows,
    withoutCode: teachers
      .filter((t) => !codeOf(t))
      .map((t) => ({ userId: String(t._id), name: t.name })),
    store,
  };
}

export interface DayCounts {
  teachers: number;
  punchedIn: number;
  late: number;
  lunchOverrun: number;
  notPunchedIn: number;
  needsReview: number;
  onLeave: number;
}

export function countDay(rows: DayRow[]): DayCounts {
  const count = (test: (row: DayRow) => boolean) => rows.filter(test).length;
  return {
    teachers: rows.length,
    punchedIn: count((r) => Boolean(r.in)),
    late: count((r) => r.lateMinutes > 0),
    lunchOverrun: count((r) => r.overrunMinutes > 0),
    notPunchedIn: count((r) => r.flags.includes('NOT_PUNCHED_IN')),
    needsReview: count((r) => r.needsReview),
    onLeave: count((r) => r.onLeave && !r.in),
  };
}

/** Problems first: late or over, then not punched in, then to be reviewed. */
export function problemRank(row: DayRow): number {
  if (row.lateMinutes > 0 || row.overrunMinutes > 0) return 0;
  if (row.flags.includes('NOT_PUNCHED_IN')) return 1;
  if (row.needsReview) return 2;
  return row.in ? 3 : 4;
}

export function problemsFirst(rows: DayRow[]): DayRow[] {
  const minutes = (row: DayRow) => row.lateMinutes + row.overrunMinutes;
  return [...rows].sort(
    (a, b) =>
      problemRank(a) - problemRank(b) ||
      minutes(b) - minutes(a) ||
      a.name.localeCompare(b.name),
  );
}

// ─── One day, punch by punch ─────────────────────────────────────────────────

export interface DayDetail {
  row: DayRow | null;
  punches: Array<{
    id: string;
    time: string;
    source: 'device' | 'manual';
    use: ReadPunch['use'];
    /** The standing correction about it: the one that added or ignores it. */
    correctionId: string | null;
  }>;
  history: Array<{
    id: string;
    action: 'add' | 'ignore' | 'undo';
    time: string | null;
    reason: string;
    by: string;
    at: string | null;
    undone: boolean;
    undoes: string | null;
  }>;
}

export async function teacherDayDetail(
  teacherId: string,
  dateKey: string,
  now = new Date(),
): Promise<DayDetail | null> {
  const store = await loadPolicyStore();
  const teachers = await loadTeachers([teacherId]);
  if (!teachers.length) return null;
  const [{ rows }, { inputs }, around] = await Promise.all([
    teacherDayRows({
      fromKey: dateKey,
      toKey: dateKey,
      teacherIds: [teacherId],
      now,
      store,
    }),
    loadDayInputs(teachers, dateKey, dateKey),
    loadSurroundings(teachers, dateKey, dateKey),
  ]);
  const row = rows[0] ?? null;
  const input = inputs.get(`${teacherId}|${dateKey}`);
  if (!input || !isFourPunch(store, dateKey))
    return { row, punches: [], history: [] };
  const asOf = row?.asOf ? new Date(row.asOf) : now;
  const { day } = workOut(input, store, around, asOf, dateKey < todayKey(now));

  const corrections = input.corrections as any[];
  const byId = new Map(corrections.map((c) => [String(c._id), c]));
  const undone = new Set(
    corrections.filter((c) => c.action === 'undo').map((c) => String(c.undoes)),
  );
  const ignoredBy = new Map(
    corrections
      .filter((c) => c.action === 'ignore' && !undone.has(String(c._id)))
      .map((c) => [String(c.punchId), String(c._id)]),
  );
  const deviceTime = new Map(
    input.punches.map((p) => [String(p.id), clockOf(p.at)]),
  );
  const timeOf = (c: any): string | null => {
    if (c?.action === 'add') return clockOf(c.timestamp);
    if (c?.action === 'ignore')
      return deviceTime.get(String(c.punchId)) ?? null;
    return c ? timeOf(byId.get(String(c.undoes))) : null;
  };
  return {
    row,
    punches: day.punches.map((punch) => ({
      id: String(punch.id),
      time: clockOf(punch.at) as string,
      source: punch.source ?? 'device',
      use: punch.use,
      correctionId:
        punch.source === 'manual'
          ? String(punch.id)
          : (ignoredBy.get(String(punch.id)) ?? null),
    })),
    history: corrections
      .map((c) => ({
        id: String(c._id),
        action: c.action,
        time: timeOf(c),
        reason: c.reason,
        by: c.createdByName || '',
        at: iso(c.createdAt),
        undone: undone.has(String(c._id)),
        undoes: c.undoes ? String(c.undoes) : null,
      }))
      .reverse(),
  };
}
