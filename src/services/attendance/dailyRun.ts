/**
 * The daily run: at 4:00 PM fetch the punches, at 4:30 PM tell every teacher
 * about their own day and the office about everyone's.
 *
 * ── Minute by minute ────────────────────────────────────────────────────────
 * `dailyAttendanceTick` is called every minute (TeacherAttendanceCron) and does
 * whatever is due, so nothing is lost when the server restarts in between: the
 * next tick reads the run's record and goes on from there.
 *
 *   syncTime          fetch today and yesterday; yesterday becomes final
 *   +5 +10 +15 +20    again, while it has not succeeded
 *   notifyTime        the fetch succeeded: one notification to each teacher who
 *                     has punched in, one summary to the office
 *                     it did not: one notification to the office, none to teachers
 *   +30               too late; the day is closed as skipped
 *
 * All times are Asia/Kolkata, whatever the server's clock is set to.
 *
 * ── Once ────────────────────────────────────────────────────────────────────
 * Every step is claimed with one atomic update before it starts: an attempt by
 * its time slot, the sending by `notifyStatus`, each teacher's notification by
 * `day.notifiedAt` on their own record, each office one by `officeSentTo`. Two
 * servers, or one restarted half-way, cannot send anything twice. If a server
 * dies between claiming a notification and sending it, that one is lost; the
 * other way round would send it twice.
 *
 * ── Never stale ─────────────────────────────────────────────────────────────
 * Notifications are built only from days worked out after today's successful
 * fetch. An answer with no punch of today from anybody counts as a failed
 * fetch: the machine has not handed its punches over yet.
 */

import Attendance from '../../models/Attendance';
import AttendanceDailyRun, {
  dailyRunId,
  type IAttendanceDailyRun,
} from '../../models/AttendanceDailyRun';
import AuditLog from '../../models/AuditLog';
import User from '../../models/User';
import {
  currentTenantOrgId,
  ownOrg,
  tenantScope,
} from '../../core/tenancy/queryScope';
import {
  addDays,
  dateKeyToUtcMidnight,
  minutesToSlot,
  nowMinutesIST,
  slotToMinutes,
  todayKey,
} from '../../utils/istDate';
import EtimeService from '../EtimeService';
import { formatDdMmYyyy } from '../etimeSyncLogic';
import { createAndSendNotification } from '../notificationService';
import { wholeMinute } from './computeDay';
import {
  failureNotice,
  officeNotice,
  teacherNotice,
  type Notice,
} from './notices';
import {
  CATCH_UP_MINUTES,
  OFFICE_ROLES,
  FETCH_SLOT_OFFSETS,
  loadPolicyStore,
  policyFor,
  type PolicyStore,
  type PolicyVersion,
} from './policy';
import {
  ACCOUNT_IN_USE,
  countDay,
  daysOff,
  importPunches,
  loadTeachers,
  readDevicePunch,
  recomputeDays,
  teacherDayRows,
} from './teacherDays';

const MINUTE_MS = 60 * 1000;
/** Longer than a fetch with all of its own retries can take. */
const FETCH_LEASE_MS = 5 * MINUTE_MS;
const SEND_LEASE_MS = 10 * MINUTE_MS;

export const TEACHER_SCREEN = '/(teacher)/more/attendance';
export const ALL_TEACHERS_SCREEN = '/(teacher)/more/all-attendance';

export type TickOutcome =
  | 'off'
  | 'early'
  | 'holiday'
  | 'busy'
  | 'fetched'
  | 'failed'
  | 'waiting'
  | 'sent'
  | 'skipped'
  | 'done';

type Run = Pick<
  IAttendanceDailyRun,
  | '_id'
  | 'syncStatus'
  | 'syncStartedAt'
  | 'attempts'
  | 'notifyStatus'
  | 'notifyKind'
  | 'leaseUntil'
  | 'officeSentTo'
>;

const ddMmYyyy = (dateKey: string) => {
  const [year, month, day] = dateKey.split('-').map(Number);
  return formatDdMmYyyy({ year, month, day });
};

// ─── The fetch ───────────────────────────────────────────────────────────────

/**
 * Fetches the four-punch teachers' punches of a range and works their days out
 * again. Throws when the service could not be read, or has nothing for the last
 * date from anyone.
 */
export async function fetchTeacherDays(
  fromKey: string,
  toKey: string,
  startedAt: Date,
  store: PolicyStore,
): Promise<{ imported: number; failed: number; errors: string[] }> {
  const { punches } = await EtimeService.fetchPunches(
    ddMmYyyy(fromKey),
    ddMmYyyy(toKey),
  );
  if (!punches.some((punch) => readDevicePunch(punch)?.dateKey === toKey))
    throw new Error('The punch server has no punches for today from anyone.');
  const { imported } = await importPunches(
    punches,
    await loadTeachers(),
    store,
  );
  const { failed, errors } = await recomputeDays({
    fromKey,
    toKey,
    asOf: startedAt,
    now: startedAt,
    store,
  });
  return { imported, failed, errors };
}

/** When punches were last fetched successfully, by this run or the usual sync. */
export async function lastSuccessfulSync(): Promise<Date | null> {
  const [run, sync] = await Promise.all([
    AttendanceDailyRun.findOne({ ...tenantScope(), syncStatus: 'success' })
      .sort({ dateKey: -1 })
      .select('syncFinishedAt')
      .lean(),
    AuditLog.findOne({
      ...tenantScope(),
      action: 'ATTENDANCE_SYNC_RUN',
      'metadata.state': 'success',
    })
      .sort({ createdAt: -1 })
      .select('createdAt metadata')
      .lean(),
  ]);
  const audit = sync as unknown as {
    createdAt?: Date;
    metadata?: { finishedAt?: Date };
  } | null;
  const times = [
    run?.syncFinishedAt,
    audit?.metadata?.finishedAt ?? audit?.createdAt,
  ]
    .filter(Boolean)
    .map((at) => new Date(at as Date).getTime());
  return times.length ? new Date(Math.max(...times)) : null;
}

// ─── The people it tells ─────────────────────────────────────────────────────

export interface OfficeRecipient {
  userId: string;
  name: string;
  role: string;
  code: string;
}

/**
 * The staff accounts the policy names, by employee code. A code nobody has,
 * that two accounts have, or that is not a member of staff's, is returned as
 * `unknown`: it is sent nothing and may see nothing more.
 */
export async function officeRecipients(
  codes: string[],
): Promise<{ people: OfficeRecipient[]; unknown: string[] }> {
  if (!codes.length) return { people: [], unknown: [] };
  const users = (await User.find({
    ...tenantScope(),
    ...ACCOUNT_IN_USE,
    empCode: { $in: codes },
    role: { $in: OFFICE_ROLES },
  })
    .select('name role empCode')
    .lean()) as unknown as Array<{
    _id: unknown;
    name: string;
    role: string;
    empCode: string;
  }>;
  const people: OfficeRecipient[] = [];
  const unknown: string[] = [];
  for (const code of codes) {
    const found = users.filter((user) => String(user.empCode).trim() === code);
    if (found.length !== 1) unknown.push(code);
    else
      people.push({
        userId: String(found[0]._id),
        name: found[0].name,
        role: found[0].role,
        code,
      });
  }
  return { people, unknown };
}

function send(
  userId: string,
  role: string,
  screen: string,
  dateKey: string,
  notice: Notice,
) {
  return createAndSendNotification({
    userId,
    title: notice.title,
    body: notice.body,
    type: 'attendance',
    priority: notice.priority,
    data: { type: 'attendance', role, screen, date: dateKey },
  });
}

// ─── One minute of it ────────────────────────────────────────────────────────

/** Days this process knows to be finished, so that it stops asking. */
const closed = new Set<string>();
export const isDayClosed = (
  orgId: string | null | undefined,
  dateKey: string,
) => closed.has(dailyRunId(orgId, dateKey));
/** Tests start a day over. */
export const forgetClosedDays = () => closed.clear();

async function runOf(id: string, dateKey: string): Promise<Run> {
  const found = await AttendanceDailyRun.findById(id).lean();
  if (found) return found as unknown as Run;
  try {
    await AttendanceDailyRun.create({
      _id: id,
      ...ownOrg(),
      dateKey,
    });
  } catch (error) {
    // Another server made it a moment ago.
    if ((error as { code?: number })?.code !== 11000) throw error;
  }
  return (await AttendanceDailyRun.findById(id).lean()) as unknown as Run;
}

const leaseFree = (now: Date) => ({
  $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }],
});

/** The attempt that is due now, or null. */
export function dueSlot(
  policy: Pick<PolicyVersion, 'syncTime' | 'notifyTime'>,
  minute: number,
  tried: string[],
): string | null {
  const sync = slotToMinutes(policy.syncTime) as number;
  const notify = slotToMinutes(policy.notifyTime) as number;
  if (minute < sync) return null;
  if (minute >= notify)
    // The server was away all the while: one try, then say what came of it.
    return tried.length ? null : minutesToSlot(minute);
  const due = FETCH_SLOT_OFFSETS.map((offset) => sync + offset)
    .filter((slot) => slot < notify && slot <= minute)
    .pop() as number;
  const slot = minutesToSlot(due);
  return tried.includes(slot) ? null : slot;
}

async function attemptFetch(
  run: Run,
  slot: string,
  dateKey: string,
  store: PolicyStore,
  clock: () => Date,
): Promise<'busy' | 'fetched' | 'failed'> {
  const startedAt = clock();
  const claimed = (await AttendanceDailyRun.findOneAndUpdate(
    {
      _id: run._id,
      syncStatus: { $ne: 'success' },
      notifyStatus: 'pending',
      'attempts.slot': { $ne: slot },
      // As read: another server's attempt in between makes this claim fail.
      attempts: { $size: run.attempts.length },
      ...leaseFree(startedAt),
    },
    {
      $set: {
        syncStatus: 'running',
        leaseUntil: new Date(startedAt.getTime() + FETCH_LEASE_MS),
        ...(run.syncStartedAt ? {} : { syncStartedAt: startedAt }),
      },
      $push: { attempts: { slot, startedAt } },
    },
    { new: true },
  ).lean()) as unknown as Run | null;
  if (!claimed) return 'busy';

  const mine = `attempts.${claimed.attempts.length - 1}`;
  const label = `[TeacherAttendance] ${dateKey} fetch ${slot}`;
  try {
    const result = await fetchTeacherDays(
      addDays(dateKey, -1),
      dateKey,
      startedAt,
      store,
    );
    const finishedAt = clock();
    await AttendanceDailyRun.updateOne(
      { _id: run._id },
      {
        $set: {
          syncStatus: 'success',
          syncFinishedAt: finishedAt,
          lastError: result.failed ? result.errors.join('; ') : null,
          leaseUntil: null,
          [`${mine}.finishedAt`]: finishedAt,
          [`${mine}.ok`]: true,
          [`${mine}.punchesImported`]: result.imported,
        },
        $inc: { punchesImported: result.imported },
      },
    );
    console.log(`${label}: ok, ${result.imported} new punches`);
    return 'fetched';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const finishedAt = clock();
    await AttendanceDailyRun.updateOne(
      { _id: run._id },
      {
        $set: {
          syncStatus: 'failed',
          syncFinishedAt: finishedAt,
          lastError: message,
          leaseUntil: null,
          [`${mine}.finishedAt`]: finishedAt,
          [`${mine}.ok`]: false,
          [`${mine}.error`]: message,
        },
      },
    );
    console.error(`${label}: FAILED: ${message}`);
    return 'failed';
  }
}

async function close(
  id: string,
  change: Record<string, unknown>,
  what: string,
): Promise<void> {
  await AttendanceDailyRun.updateOne(
    { _id: id, notifyStatus: { $in: ['pending', 'sending'] } },
    { $set: { notifyStatus: 'skipped', leaseUntil: null, ...change } },
  );
  closed.add(id);
  console.log(`[TeacherAttendance] ${id}: ${what}`);
}

/** Each teacher their own day. Returns what the log should mention. */
async function tellTeachers(
  dateKey: string,
  fetchedAt: Date,
  policy: PolicyVersion,
  store: PolicyStore,
  clock: () => Date,
) {
  const { rows } = await teacherDayRows({
    fromKey: dateKey,
    toKey: dateKey,
    now: clock(),
    store,
  });
  let notFresh = 0;
  for (const row of rows) {
    if (!row.in || row.mode !== 'four_punch') continue;
    if (!row.asOf || new Date(row.asOf) < wholeMinute(fetchedAt)) {
      notFresh += 1;
      continue;
    }
    const notice = teacherNotice(row, policy);
    if (!notice) continue;
    const claimed = await Attendance.findOneAndUpdate(
      {
        ...tenantScope(),
        studentId: row.userId,
        date: dateKeyToUtcMidnight(dateKey),
        'day.dateKey': dateKey,
        'day.notifiedAt': null,
      },
      { $set: { 'day.notifiedAt': clock() } },
      { new: true },
    );
    if (claimed)
      await send(row.userId, 'teacher', TEACHER_SCREEN, dateKey, notice);
  }
  return { rows, notFresh };
}

async function notifyEveryone(
  run: Run,
  dateKey: string,
  policy: PolicyVersion,
  store: PolicyStore,
  clock: () => Date,
): Promise<'busy' | 'sent'> {
  const now = clock();
  const claimed = (await AttendanceDailyRun.findOneAndUpdate(
    {
      _id: run._id,
      syncStatus: run.syncStatus,
      $or: [
        { notifyStatus: 'pending' },
        // Another server started sending and never finished.
        { notifyStatus: 'sending', leaseUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        notifyStatus: 'sending',
        notifyKind:
          run.notifyKind ?? (run.syncStatus === 'success' ? 'day' : 'failure'),
        leaseUntil: new Date(now.getTime() + SEND_LEASE_MS),
      },
    },
    { new: true },
  ).lean()) as unknown as Run | null;
  if (!claimed) return 'busy';

  const notes: string[] = [];
  let counts: Record<string, number> = {};
  let notice: Notice;
  if (claimed.notifyKind === 'day') {
    const fetched = claimed.attempts.filter((a) => a.ok).pop();
    const fetchedAt = new Date(fetched?.startedAt ?? now);
    const { rows, notFresh } = await tellTeachers(
      dateKey,
      fetchedAt,
      policy,
      store,
      clock,
    );
    if (notFresh)
      notes.push(
        `${notFresh} ${notFresh === 1 ? 'teacher was' : 'teachers were'} not notified: their day could not be saved`,
      );
    counts = { ...countDay(rows) };
    notice = officeNotice(countDay(rows), fetchedAt);
  } else {
    notice = failureNotice(policy.syncTime, await lastSuccessfulSync());
  }

  const { people, unknown } = await officeRecipients(
    policy.summaryRecipientIds,
  );
  if (unknown.length)
    notes.push(`No staff account has the code ${unknown.join(', ')}`);
  for (const person of people) {
    const mine = await AttendanceDailyRun.updateOne(
      { _id: run._id, officeSentTo: { $ne: person.userId } },
      { $addToSet: { officeSentTo: person.userId } },
    );
    if (mine.modifiedCount === 1)
      await send(
        person.userId,
        person.role,
        ALL_TEACHERS_SCREEN,
        dateKey,
        notice,
      );
  }

  const finished = (await AttendanceDailyRun.findById(
    run._id,
  ).lean()) as unknown as Run;
  counts.officeNotices = finished.officeSentTo.length;
  counts.teacherNotices = await Attendance.countDocuments({
    ...tenantScope(),
    date: dateKeyToUtcMidnight(dateKey),
    'day.notifiedAt': { $ne: null },
  });
  await AttendanceDailyRun.updateOne(
    { _id: run._id },
    {
      $set: {
        notifyStatus: 'sent',
        notifiedAt: clock(),
        counts,
        note: notes.length ? notes.join('. ') : null,
        leaseUntil: null,
      },
    },
  );
  console.log(
    `[TeacherAttendance] ${dateKey} notified (${claimed.notifyKind}): ${counts.teacherNotices} teachers, ${counts.officeNotices} office`,
  );
  return 'sent';
}

/**
 * Does whatever is due for the current organization. Call it inside that
 * organization's context (forEachOrg), as often as you like.
 */
export async function dailyAttendanceTick(
  clock: () => Date = () => new Date(),
): Promise<TickOutcome> {
  const now = clock();
  const dateKey = todayKey(now);
  const id = dailyRunId(currentTenantOrgId(), dateKey);
  if (closed.has(id)) return 'done';

  const store = await loadPolicyStore();
  const policy = policyFor(store, dateKey);
  if (policy.mode !== 'four_punch') return 'off';
  const minute = nowMinutesIST(now);
  if (minute < (slotToMinutes(policy.syncTime) as number)) return 'early';
  const notifyAt = slotToMinutes(policy.notifyTime) as number;

  let run = await runOf(id, dateKey);
  if (run.notifyStatus === 'sent' || run.notifyStatus === 'skipped') {
    closed.add(id);
    return 'done';
  }
  if (!run.attempts.length && (await daysOff(dateKey, dateKey))(dateKey)) {
    await close(
      id,
      { syncStatus: 'skipped', note: 'Holiday' },
      'holiday, nothing to do',
    );
    return 'holiday';
  }
  if (minute > notifyAt + CATCH_UP_MINUTES) {
    const note =
      run.notifyStatus === 'sending'
        ? 'The server stopped while sending; the rest was not sent'
        : `Not sent: the server was not running by ${minutesToSlot(notifyAt + CATCH_UP_MINUTES)}`;
    await close(
      id,
      { ...(run.attempts.length ? {} : { syncStatus: 'skipped' }), note },
      `SKIPPED, ${note}`,
    );
    return 'skipped';
  }

  if (run.syncStatus !== 'success' && run.notifyStatus === 'pending') {
    const slot = dueSlot(
      policy,
      minute,
      run.attempts.map((attempt) => attempt.slot),
    );
    if (slot) {
      const outcome = await attemptFetch(run, slot, dateKey, store, clock);
      if (outcome === 'busy' || nowMinutesIST(clock()) < notifyAt)
        return outcome;
      run = await runOf(id, dateKey);
    }
  }
  if (nowMinutesIST(clock()) < notifyAt) return 'waiting';
  // A fetch is still running on another server; its answer decides.
  if (
    run.syncStatus === 'running' &&
    run.leaseUntil &&
    new Date(run.leaseUntil) > clock()
  )
    return 'busy';
  const outcome = await notifyEveryone(run, dateKey, policy, store, clock);
  if (outcome === 'sent') closed.add(id);
  return outcome;
}

/** Whether an organization's policy has anything left to do now. */
export function runIsDue(
  store: PolicyStore,
  orgId: string | null | undefined,
  now: Date,
): boolean {
  const dateKey = todayKey(now);
  const policy = policyFor(store, dateKey);
  return (
    policy.mode === 'four_punch' &&
    nowMinutesIST(now) >= (slotToMinutes(policy.syncTime) as number) &&
    !isDayClosed(orgId, dateKey)
  );
}
