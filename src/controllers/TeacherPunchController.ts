/**
 * /api/attendance/punches: teachers' days of four punches.
 *
 * Who may see what is decided here, not in the apps:
 *   me      any signed-in user, their own days only; the id is the token's
 *   all     everyone's day, read only: the people the policy names, and
 *           administrators. Any other teacher gets 403
 *   admin   everything else needs `attendance.manage` (see the routes)
 * Every query runs inside the caller's organization (services/attendance).
 */

import { Request, Response } from 'express';
import mongoose from 'mongoose';
import AttendanceCorrection from '../models/AttendanceCorrection';
import AttendanceDailyRun from '../models/AttendanceDailyRun';
import AttendancePunch from '../models/AttendancePunch';
import User from '../models/User';
import { ownOrg, tenantScope } from '../core/tenancy/queryScope';
import { isStaffAccount, staffHolds } from '../middlewares/requirePermission';
import {
  addDays,
  eachDateKey,
  formatDateKey,
  isDateKey,
  istStartOfDay,
  slotToMinutes,
  todayKey,
} from '../utils/istDate';
import {
  lastSuccessfulSync,
  officeRecipients,
} from '../services/attendance/dailyRun';
import {
  changePolicyStore,
  checkPolicyInput,
  firstFourPunchDate,
  isFourPunch,
  loadPolicyStore,
  lunchRuleApplies,
  policyFor,
  withLunchRule,
  withVersion,
  type PolicyStore,
  type PolicyVersion,
} from '../services/attendance/policy';
import {
  clockOf,
  countDay,
  daysOff,
  loadTeachers,
  problemsFirst,
  recomputeDays,
  teacherDayDetail,
  teacherDayRows,
  type DayRow,
} from '../services/attendance/teacherDays';

const MAX_OWN_DAYS = 92;
const MAX_ADMIN_DAYS = 31;

type Handler = (req: Request, res: Response) => Promise<unknown>;

/** A refusal with a sentence for the person who asked. */
class Refused extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

const handle =
  (what: string, work: Handler) => async (req: Request, res: Response) => {
    try {
      await work(req, res);
    } catch (error) {
      if (error instanceof Refused)
        return res.status(error.status).json({ message: error.message });
      console.error(`[TeacherPunches] ${what}:`, error);
      return res.status(500).json({ message: `Could not ${what}.` });
    }
  };

interface Caller {
  id: string;
  name: string;
  role: string;
  empCode: string;
}

async function callerOf(req: Request): Promise<Caller> {
  const id = String(
    (req as Request & { user?: { id?: string } }).user?.id ?? '',
  );
  const user = mongoose.Types.ObjectId.isValid(id)
    ? await User.findById(id).select('name role empCode').lean()
    : null;
  if (!user) throw new Refused('User not found', 404);
  return {
    id,
    name: user.name,
    role: user.role,
    empCode: String(user.empCode ?? '').trim(),
  };
}

const textParam = (value: unknown) =>
  typeof value === 'string' ? value.trim() : '';

function dateParam(value: unknown, fallback?: string): string {
  const text = textParam(value);
  if (!text && fallback) return fallback;
  if (!isDateKey(text)) throw new Refused('Use a date like 2026-12-21.');
  return text;
}

function idParam(value: unknown): string {
  const text = textParam(value);
  if (!mongoose.Types.ObjectId.isValid(text) || text.length !== 24)
    throw new Refused('Choose a teacher.');
  return text;
}

function rangeParams(
  req: Request,
  maxDays: number,
): { from: string; to: string } {
  const today = todayKey();
  const to = dateParam(req.query.to, today);
  const from = dateParam(req.query.from, `${to.slice(0, 7)}-01`);
  if (from > to) throw new Refused('The first date is after the last one.');
  if (from < addDays(to, 1 - maxDays))
    throw new Refused(`Choose at most ${maxDays} days.`);
  return { from, to };
}

/**
 * The people who may see everyone's day: those today's policy names. Before the
 * first policy has started, the ones it will name, so that the screen can be
 * tried beforehand.
 */
function viewerCodes(store: PolicyStore): string[] {
  const now = policyFor(store, todayKey());
  const first = store.versions[store.versions.length - 1];
  return (now.version ? now : (first ?? now)).summaryRecipientIds;
}

async function mayViewAll(
  req: Request,
  caller: Caller,
  store: PolicyStore,
): Promise<boolean> {
  const user = (req as Request & { user?: { role?: string } }).user;
  if (!isStaffAccount(user)) return false;
  // By account, as the notifications are: a code two people have names nobody.
  if (viewerCodes(store).includes(caller.empCode)) {
    const { people } = await officeRecipients([caller.empCode]);
    if (people[0]?.userId === caller.id) return true;
  }
  return staffHolds(req, 'attendance.manage');
}

/** What the screens have to know about the rules of a date. */
function rulesOf(store: PolicyStore, dateKey: string) {
  const policy = policyFor(store, dateKey);
  return {
    mode: policy.mode,
    lunchAllowedMinutes: policy.lunchAllowedMinutes,
    syncTime: policy.syncTime,
    notifyTime: policy.notifyTime,
  };
}

// ─── A teacher's own days ────────────────────────────────────────────────────

/** GET /me?from&to: the caller's own days, newest first, and today's. */
const getMine: Handler = async (req, res) => {
  const { from, to } = rangeParams(req, MAX_OWN_DAYS);
  const [caller, store, lastSync] = await Promise.all([
    callerOf(req),
    loadPolicyStore(),
    lastSuccessfulSync(),
  ]);
  const today = todayKey();
  const isTeacher = caller.role === 'teacher';
  const load = (fromKey: string, toKey: string) =>
    teacherDayRows({ fromKey, toKey, teacherIds: [caller.id], store });
  const own = isTeacher ? await load(from, to) : { rows: [] as DayRow[] };
  const todayInRange = from <= today && today <= to;
  const todayRows =
    isTeacher && !todayInRange ? (await load(today, today)).rows : own.rows;
  res.json({
    today,
    fourPunchFrom: firstFourPunchDate(store),
    rules: rulesOf(store, today),
    hasCode: Boolean(caller.empCode),
    canViewAll: await mayViewAll(req, caller, store),
    lastSyncAt: lastSync,
    todayRow: todayRows.find((row) => row.date === today) ?? null,
    days: own.rows,
  });
};

/** GET /access: whether the menu should offer everyone's day. */
const getAccess: Handler = async (req, res) => {
  const [caller, store] = await Promise.all([callerOf(req), loadPolicyStore()]);
  res.json({
    canViewAll: await mayViewAll(req, caller, store),
    fourPunchFrom: firstFourPunchDate(store),
  });
};

// ─── Everyone's day ──────────────────────────────────────────────────────────

/** GET /all?date: every teacher's day, problems first. */
const getAll: Handler = async (req, res) => {
  const [caller, store] = await Promise.all([callerOf(req), loadPolicyStore()]);
  if (!(await mayViewAll(req, caller, store)))
    throw new Refused('You do not have permission to do this.', 403);
  const today = todayKey();
  const date = dateParam(req.query.date, today);
  if (date > today) throw new Refused('That date has not come yet.');
  const [{ rows, withoutCode }, lastSync, isDayOff] = await Promise.all([
    teacherDayRows({ fromKey: date, toKey: date, store }),
    lastSuccessfulSync(),
    daysOff(date, date),
  ]);
  const fetched = rows.map((row) => row.asOf ?? '').sort();
  res.json({
    date,
    today,
    fourPunchFrom: firstFourPunchDate(store),
    rules: rulesOf(store, date),
    dayOff: isDayOff(date),
    asOf: fetched[fetched.length - 1] || null,
    lastSyncAt: lastSync,
    counts: countDay(rows),
    rows: problemsFirst(rows),
    withoutCode,
  });
};

// ─── Administration: the days ────────────────────────────────────────────────

/** GET /admin/days?from&to&teacherId */
const getDays: Handler = async (req, res) => {
  const { from, to } = rangeParams(req, MAX_ADMIN_DAYS);
  const teacherId = req.query.teacherId
    ? idParam(req.query.teacherId)
    : undefined;
  const store = await loadPolicyStore();
  const [{ rows, withoutCode }, teachers, lastSync] = await Promise.all([
    teacherDayRows({
      fromKey: from,
      toKey: to,
      teacherIds: teacherId ? [teacherId] : undefined,
      store,
    }),
    loadTeachers(),
    lastSuccessfulSync(),
  ]);
  const today = todayKey();
  res.json({
    from,
    to,
    today,
    fourPunchFrom: firstFourPunchDate(store),
    rules: rulesOf(store, to > today ? today : to),
    lastSyncAt: lastSync,
    counts: countDay(rows),
    rows,
    withoutCode: teacherId ? [] : withoutCode,
    teachers: teachers.map((t) => ({
      userId: String(t._id),
      name: t.name,
      empCode: t.empCode || null,
    })),
  });
};

/** GET /admin/day?userId&date: one day, punch by punch, and what was changed. */
const getDay: Handler = async (req, res) => {
  const detail = await teacherDayDetail(
    idParam(req.query.userId),
    dateParam(req.query.date),
  );
  if (!detail) throw new Refused('Teacher not found', 404);
  res.json(detail);
};

/** The four-punch day a correction is about, or a refusal. */
async function correctableDay(body: Record<string, unknown>) {
  const userId = idParam(body.userId);
  const dateKey = dateParam(body.date);
  const store = await loadPolicyStore();
  if (dateKey > todayKey()) throw new Refused('That date has not come yet.');
  if (!isFourPunch(store, dateKey)) {
    const from = firstFourPunchDate(store);
    throw new Refused(
      from
        ? `Punches can be corrected from ${formatDateKey(from, 'en-IN', { day: 'numeric', month: 'short', year: 'numeric' })} on.`
        : 'Four punches a day are not switched on.',
    );
  }
  const [teacher] = await loadTeachers([userId]);
  if (!teacher) throw new Refused('Teacher not found', 404);
  return { userId, dateKey, store };
}

/** Works the day out again and answers with it. */
async function answerWithDay(
  res: Response,
  day: { userId: string; dateKey: string; store: PolicyStore },
  status = 200,
) {
  const done = await recomputeDays({
    fromKey: day.dateKey,
    toKey: day.dateKey,
    teacherIds: [day.userId],
    store: day.store,
    force: true,
  });
  if (done.failed) throw new Error(done.errors.join('; '));
  res.status(status).json(await teacherDayDetail(day.userId, day.dateKey));
}

/**
 * POST /admin/corrections
 *   { userId, date, action: 'add', time: 'HH:MM', reason }
 *   { userId, date, action: 'ignore', punchId, reason }
 *   { userId, date, action: 'undo', correctionId, reason }
 */
const postCorrection: Handler = async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const day = await correctableDay(body);
  const { userId, dateKey } = day;
  const reason = textParam(body.reason);
  if (reason.length < 3) throw new Refused('Give a reason.');
  if (reason.length > 300)
    throw new Refused('Keep the reason under 300 letters.');

  const [detail, caller] = await Promise.all([
    teacherDayDetail(userId, dateKey),
    callerOf(req),
  ]);
  const punches = detail?.punches ?? [];
  const change: Record<string, unknown> = {};

  if (body.action === 'add') {
    const minutes = /^\d{2}:\d{2}$/.test(textParam(body.time))
      ? slotToMinutes(textParam(body.time))
      : null;
    if (minutes === null) throw new Refused('Give a time like 13:05.');
    const timestamp = new Date(
      istStartOfDay(dateKey).getTime() + minutes * 60 * 1000,
    );
    if (timestamp > new Date())
      throw new Refused('That time has not come yet.');
    const time = clockOf(timestamp);
    if (punches.some((p) => p.time === time && p.use !== 'ignored'))
      throw new Refused(`There is already a punch at ${time}.`, 409);
    change.timestamp = timestamp;
  } else if (body.action === 'ignore') {
    const punch = await AttendancePunch.findOne({
      ...tenantScope(),
      _id: textParam(body.punchId),
      teacherId: new mongoose.Types.ObjectId(userId),
      dateKey,
    }).lean();
    if (!punch) throw new Refused('That punch was not found.', 404);
    if (punches.find((p) => p.id === punch._id)?.use === 'ignored')
      throw new Refused('That punch is already ignored.', 409);
    change.punchId = punch._id;
  } else if (body.action === 'undo') {
    const target = detail?.history.find(
      (entry) =>
        entry.id === textParam(body.correctionId) && entry.action !== 'undo',
    );
    if (!target) throw new Refused('That change was not found.', 404);
    if (target.undone) throw new Refused('That is already undone.', 409);
    change.undoes = new mongoose.Types.ObjectId(target.id);
  } else throw new Refused('Choose what to change.');

  await AttendanceCorrection.create({
    ...ownOrg(),
    teacherId: new mongoose.Types.ObjectId(userId),
    dateKey,
    action: body.action,
    ...change,
    reason,
    createdBy: new mongoose.Types.ObjectId(caller.id),
    createdByName: caller.name,
  });
  await answerWithDay(res, day, 201);
};

/** POST /admin/recalculate { userId, date }: after a leave, a shift or the timetable changed. */
const postRecalculate: Handler = async (req, res) => {
  await answerWithDay(
    res,
    await correctableDay((req.body ?? {}) as Record<string, unknown>),
  );
};

// ─── Administration: the month ───────────────────────────────────────────────

/** GET /admin/monthly?month=2026-12 */
const getMonthly: Handler = async (req, res) => {
  const today = todayKey();
  const month = textParam(req.query.month) || today.slice(0, 7);
  if (!isDateKey(`${month}-01`)) throw new Refused('Use a month like 2026-12.');
  const from = `${month}-01`;
  if (from > today) throw new Refused('That month has not come yet.');
  const to = addDays(`${addDays(from, 31).slice(0, 7)}-01`, -1);
  const last = to > today ? today : to;
  const store = await loadPolicyStore();
  const [{ rows, withoutCode }, isDayOff] = await Promise.all([
    teacherDayRows({ fromKey: from, toKey: to, store }),
    daysOff(from, to),
  ]);
  const teachers = new Map<string, MonthRow>();
  for (const row of rows) {
    const month = teachers.get(row.userId) ?? emptyMonth(row);
    teachers.set(row.userId, month);
    if (row.in) month.daysPresent += 1;
    else if (row.onLeave) month.leaveDays += 1;
    if (row.lateMinutes) {
      month.lateCount += 1;
      month.lateMinutes += row.lateMinutes;
    }
    if (row.overrunMinutes) {
      month.overrunCount += 1;
      month.overrunMinutes += row.overrunMinutes;
    }
    if (row.needsReview) month.reviewDays += 1;
  }
  const fourPunchFrom = firstFourPunchDate(store);
  res.json({
    month,
    from,
    to: last,
    workingDays: eachDateKey(from, last).filter((d) => !isDayOff(d)).length,
    fourPunchFrom,
    teachers: [...teachers.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    ),
    withoutCode,
  });
};

interface MonthRow {
  userId: string;
  name: string;
  empCode: string | null;
  daysPresent: number;
  leaveDays: number;
  lateCount: number;
  lateMinutes: number;
  overrunCount: number;
  overrunMinutes: number;
  reviewDays: number;
}

const emptyMonth = (row: DayRow): MonthRow => ({
  userId: row.userId,
  name: row.name,
  empCode: row.empCode,
  daysPresent: 0,
  leaveDays: 0,
  lateCount: 0,
  lateMinutes: 0,
  overrunCount: 0,
  overrunMinutes: 0,
  reviewDays: 0,
});

// ─── Administration: the daily run ───────────────────────────────────────────

/** GET /admin/runs?limit: the latest daily runs. */
const getRuns: Handler = async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 90);
  const runs = await AttendanceDailyRun.find({ ...tenantScope() })
    .sort({ dateKey: -1 })
    .limit(limit)
    .lean();
  res.json({
    runs: runs.map((run) => ({
      date: run.dateKey,
      syncStatus: run.syncStatus,
      syncStartedAt: run.syncStartedAt ?? null,
      syncFinishedAt: run.syncFinishedAt ?? null,
      attempts: run.attempts ?? [],
      punchesImported: run.punchesImported ?? 0,
      lastError: run.lastError ?? null,
      notifyStatus: run.notifyStatus,
      notifyKind: run.notifyKind ?? null,
      notifiedAt: run.notifiedAt ?? null,
      counts: run.counts ?? null,
      note: run.note ?? null,
    })),
  });
};

// ─── Administration: the settings ────────────────────────────────────────────

const latestOf = (store: PolicyStore): PolicyVersion =>
  store.versions.reduce(
    (newest, version) => (version.version > newest.version ? version : newest),
    policyFor(store, '1999-01-01'),
  );

async function settingsView(store: PolicyStore) {
  const today = todayKey();
  const latest = latestOf(store);
  const [{ people, unknown }, teachers] = await Promise.all([
    officeRecipients(latest.summaryRecipientIds),
    loadTeachers(),
  ]);
  return {
    today,
    /** What today is worked under. */
    current: policyFor(store, today),
    /** The newest settings; an edit starts from these. */
    latest,
    versions: [...store.versions].sort((a, b) => b.version - a.version),
    recipients: latest.summaryRecipientIds.map((code) => {
      const person = people.find((p) => p.code === code);
      return { code, name: person?.name ?? null, role: person?.role ?? null };
    }),
    unknownRecipients: unknown,
    teachers: teachers.map((t) => ({
      userId: String(t._id),
      name: t.name,
      empCode: t.empCode || null,
      lunchRule: lunchRuleApplies(store, String(t._id), today),
    })),
  };
}

/** GET /admin/policy */
const getPolicy: Handler = async (_req, res) => {
  res.json(await settingsView(await loadPolicyStore()));
};

/** Today's days read the settings as they are now. */
async function recomputeToday(store: PolicyStore, teacherIds?: string[]) {
  const today = todayKey();
  await recomputeDays({
    fromKey: today,
    toKey: today,
    teacherIds,
    store,
    force: true,
  });
}

/** PUT /admin/policy: the settings from a date on, today at the earliest. */
const putPolicy: Handler = async (req, res) => {
  const caller = await callerOf(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const today = todayKey();
  const check = checkPolicyInput(body, latestOf(await loadPolicyStore()));
  if (!check.ok || !check.fields) throw new Refused(check.message);
  const fields = check.fields;
  if (fields.effectiveFrom < today)
    throw new Refused(
      'New settings start today at the earliest. Days already worked keep the rules they were worked under.',
    );
  if (fields.effectiveFrom > addDays(today, 366))
    throw new Refused('Choose a start date within a year.');
  if (fields.mode === 'four_punch') {
    const { unknown } = await officeRecipients(fields.summaryRecipientIds);
    if (unknown.length)
      throw new Refused(
        `No member of staff has the employee code ${unknown.join(', ')}.`,
      );
  }
  const store = await changePolicyStore(
    (before) =>
      withVersion(before, fields, {
        id: caller.id,
        name: caller.name,
        at: new Date(),
      }),
    caller.name,
  );
  if (fields.effectiveFrom === today) await recomputeToday(store);
  res.json(await settingsView(store));
};

/** PUT /admin/lunch-rule { userId, on }: from today, for one teacher. */
const putLunchRule: Handler = async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const userId = idParam(body.userId);
  if (typeof body.on !== 'boolean') throw new Refused('Choose on or off.');
  const on = body.on;
  const caller = await callerOf(req);
  if (!(await loadTeachers([userId])).length)
    throw new Refused('Teacher not found', 404);
  const today = todayKey();
  const store = await changePolicyStore(
    (before) => withLunchRule(before, userId, on, today, addDays(today, -1)),
    caller.name,
  );
  await recomputeToday(store, [userId]);
  res.json(await settingsView(store));
};

export const TeacherPunchController = {
  getMine: handle('load your attendance', getMine),
  getAccess: handle('check your access', getAccess),
  getAll: handle('load the attendance', getAll),
  getDays: handle('load the attendance', getDays),
  getDay: handle('load the day', getDay),
  postCorrection: handle('save the change', postCorrection),
  postRecalculate: handle('work the day out again', postRecalculate),
  getMonthly: handle('load the month', getMonthly),
  getRuns: handle('load the daily runs', getRuns),
  getPolicy: handle('load the settings', getPolicy),
  putPolicy: handle('save the settings', putPolicy),
  putLunchRule: handle('save the lunch rule', putLunchRule),
};

export default TeacherPunchController;
