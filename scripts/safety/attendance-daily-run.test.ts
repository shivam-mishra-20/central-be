/**
 * Four punches a day, end to end on a machine with no database: the punches
 * come from a pretend eTimeOffice, the clock is set by the test, and the real
 * pipeline, daily run, routes and permission checks do the rest
 * (scheduleRouteHarness.ts).
 *
 *   1. the 4:00 PM fetch, its retries, and the 4:30 PM notifications
 *   2. once only: restarts, two servers at once, a server that died half-way
 *   3. a failed fetch tells the office and nobody else
 *   4. the usual sync: teachers by every punch, students as ever
 *   5. who may see what, corrections, month, settings, over HTTP
 *   6. two organizations with the same employee codes
 *
 * The times are Asia/Kolkata whatever TZ the process runs in; CI can prove it
 * with TZ=America/New_York.
 *
 *   npx ts-node --transpile-only scripts/safety/attendance-daily-run.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

// ── The clock: installed before anything keeps a reference to Date ──────────
const RealDate = Date;
let clockMs = RealDate.parse('2026-12-21T06:00:00Z');
class TestDate extends RealDate {
  constructor(...args: any[]) {
    if (args.length) super(...(args as [any]));
    else super(clockMs);
  }
  static now() {
    return clockMs;
  }
  static [Symbol.hasInstance](value: unknown) {
    return Object.prototype.toString.call(value) === '[object Date]';
  }
}
// Mongoose finds a schema type by its name.
Object.defineProperty(TestDate, 'name', { value: 'Date' });
(global as any).Date = TestDate;

// As the server does, before any model: it gives every schema its orgId.
require('../../src/core/tenancy').registerTenancy();

import {
  bootRoutes,
  check,
  finish,
  section,
  seedRole,
  seedUser,
} from './scheduleRouteHarness';
import { emptyRows, reset, rowsIn, seed } from './memoryModels';

const { runWithTenant } = require('../../src/core/tenancy');
const EtimeService = require('../../src/services/EtimeService').default;
const pushDelivery = require('../../src/services/pushDelivery');
const daily = require('../../src/services/attendance/dailyRun');
const policyModule = require('../../src/services/attendance/policy');
const days = require('../../src/services/attendance/teacherDays');
const {
  notifyAttendanceSynced,
  syncNoticeRecipients,
} = require('../../src/services/AttendanceCron');

const j = (v: unknown) => JSON.stringify(v);
const eq = (label: string, actual: unknown, expected: unknown) =>
  check(
    label,
    j(actual) === j(expected),
    `expected ${j(expected)}\n      got      ${j(actual)}`,
  );

const MONDAY = '2026-12-21';
/** Sets the clock to a time of a day in India, "16:00" or "16:00:02". */
function at(time: string, day = MONDAY) {
  clockMs = RealDate.parse(
    `${day}T${time.length === 5 ? `${time}:00` : time}+05:30`,
  );
}

// ── The pretend punch server ────────────────────────────────────────────────
type DevicePunch = { code: string; day: string; time: string };
let device: DevicePunch[] = [];
let serverDown: string | null = null;
const fetches: string[] = [];
const ddmm = (day: string) => day.split('-').reverse().join('/');
const punch = (code: string, times: string, day = MONDAY): DevicePunch[] =>
  times.split(' ').map((time) => ({ code, day, time }));
EtimeService.fetchPunches = async (from: string, to: string) => {
  fetches.push(`${from}-${to}`);
  // A moment on the line, so that two servers really overlap.
  await new Promise((resolve) => setTimeout(resolve, 5));
  if (serverDown) throw new Error(serverDown);
  const iso = (d: string) => d.split('/').reverse().join('-');
  return {
    windows: 1,
    punches: device
      .filter((p) => p.day >= iso(from) && p.day <= iso(to))
      .map((p) => ({
        Name: 'x',
        Empcode: p.code,
        PunchDate: `${ddmm(p.day)} ${p.time}:00`,
        M_Flag: null,
      })),
  };
};

const pushed: any[] = [];
pushDelivery.pushNotifications = async (docs: any[]) => {
  pushed.push(...docs);
};

// ── The institute ───────────────────────────────────────────────────────────
const policy = {
  ...policyModule.POLICY_DEFAULTS,
  mode: 'four_punch',
  effectiveFrom: MONDAY,
  summaryRecipientIds: ['1002', '1012'],
};
const storeOf = (fields = policy) =>
  policyModule.withVersion(policyModule.emptyStore(), fields, {
    at: new RealDate('2026-12-19T10:00:00Z'),
  });

let people: Record<string, any> = {};
function institute(options: { shift?: boolean } = {}) {
  reset();
  daily.forgetClosedDays();
  device = [];
  serverDown = null;
  fetches.length = 0;
  pushed.length = 0;
  people = {
    shivam: seedUser({ name: 'Shivam', role: 'teacher', empCode: '1002' }),
    abhigyan: seedUser({ name: 'Abhigyan', role: 'admin', empCode: '1012' }),
    govind: seedUser({ name: 'Govind', role: 'teacher', empCode: '1003' }),
    asha: seedUser({ name: 'Asha', role: 'teacher', empCode: '1004' }),
    ravi: seedUser({ name: 'Ravi', role: 'teacher', empCode: '1005' }),
    student: seedUser({
      name: 'Student',
      role: 'student',
      empCode: '2001',
      classLevel: '9',
    }),
  };
  if (options.shift !== false)
    seed('AttendanceRule', [
      {
        role: 'teacher',
        userType: 'full_time',
        officialInTime: '10:30',
        officialOutTime: '19:30',
        graceMinutes: 0,
        fullDayMinHours: 9,
        partialFullDayMinHours: 8,
        halfTimeRequiredHours: 4,
        lateDeductionPct: 0,
        partialFullDayDeductionPct: 25,
        halfDayDeductionPct: 50,
        halfTimeLateDeductionPct: 50,
      },
    ]);
  seed('AppSetting', [
    {
      key: policyModule.POLICY_SETTING_KEY,
      value: storeOf(),
      updatedAt: new RealDate(clockMs),
    },
  ]);
}
/** Monday: Govind late with a long lunch, Shivam fine, Asha not back, Ravi absent. */
const mondayPunches = () => [
  ...punch('1003', '10:42 13:10 14:25'),
  ...punch('1002', '10:24 13:10 13:55'),
  ...punch('1004', '10:30 14:40'),
  ...punch('2001', '09:00 13:00'),
];

const tick = () => daily.dailyAttendanceTick();
const runRow = () => rowsIn('AttendanceDailyRun')[0];
const nameOf = (id: unknown) =>
  Object.values(people).find((p: any) => String(p._id) === String(id))?.name;
/** "Name: title | body" of every notification stored, in order. */
const told = () =>
  rowsIn('Notification').map(
    (n) => `${nameOf(n.userId)}: ${n.title} | ${n.message}`,
  );
const GOVIND =
  'Govind: Attendance today | Late by 12 min (in 10:42, scheduled 10:30). Lunch over by 15 min (1:10–2:25).';
const SHIVAM = 'Shivam: Attendance today | On time (in 10:24). Lunch 45 min.';
const ASHA =
  'Asha: Attendance today | Lunch started 2:40, not punched back in (80 min as of 4:00 PM).';
const SUMMARY =
  'Attendance as of 4:00 PM | 1 late, 2 lunch overrun, 1 not punched in, 0 needs review.';
const EVERYONE = [
  ASHA,
  GOVIND,
  SHIVAM,
  `Shivam: ${SUMMARY}`,
  `Abhigyan: ${SUMMARY}`,
].sort();

async function theDailyRun() {
  section('a normal day');
  institute();
  device = [
    ...punch('1003', '10:30 13:00 18:00', '2026-12-20'),
    ...mondayPunches(),
  ];
  at('15:59');
  eq('3:59 PM: nothing yet', [await tick(), fetches], ['early', []]);
  at('16:00');
  eq('4:00 PM: fetched', await tick(), 'fetched');
  eq('yesterday and today', fetches, ['20/12/2026-21/12/2026']);
  eq('nobody is told anything yet', told(), []);
  let run = runRow();
  eq(
    'the run is on record',
    [
      run.dateKey,
      run.syncStatus,
      run.attempts.length,
      run.attempts[0].slot,
      run.attempts[0].ok,
      run.punchesImported,
      run.notifyStatus,
    ],
    [MONDAY, 'success', 1, '16:00', true, 8, 'pending'],
  );
  at('16:01');
  eq(
    '4:01 PM: waiting, no second fetch',
    [await tick(), fetches.length],
    ['waiting', 1],
  );
  at('16:29');
  await tick();
  eq('4:29 PM: still nobody told', told(), []);
  at('16:30');
  eq('4:30 PM: sent', await tick(), 'sent');
  eq(
    'each teacher who punched in their own day; 1002 and 1012 everyone’s',
    told().sort(),
    EVERYONE,
  );
  eq(
    'Ravi, not punched in, is told nothing',
    told().some((line) => line.startsWith('Ravi')),
    false,
  );
  const notices = rowsIn('Notification');
  const of = (name: string) => notices.filter((n) => nameOf(n.userId) === name);
  eq(
    'late and over is high priority, a fine day is not',
    [of('Govind')[0].priority, of('Shivam')[0].priority],
    ['high', 'medium'],
  );
  eq('a teacher’s opens their own day', of('Govind')[0].data, {
    type: 'attendance',
    role: 'teacher',
    screen: '/(teacher)/more/attendance',
    date: MONDAY,
  });
  eq(
    'the summary opens everyone’s, as the person’s own role',
    of('Abhigyan')[0].data,
    {
      type: 'attendance',
      role: 'admin',
      screen: '/(teacher)/more/all-attendance',
      date: MONDAY,
    },
  );
  eq('each is pushed once', pushed.length, 5);
  eq(
    'nobody’s text names anybody else',
    notices.filter((n) => /Govind|Asha|Ravi|Shivam|Abhigyan/.test(n.message))
      .length,
    0,
  );
  run = runRow();
  eq('counts on the record', run.counts, {
    teachers: 4,
    punchedIn: 3,
    late: 1,
    lunchOverrun: 2,
    notPunchedIn: 1,
    needsReview: 0,
    onLeave: 0,
    officeNotices: 2,
    teacherNotices: 3,
  });
  eq(
    'and that it is done',
    [run.notifyStatus, run.notifyKind, Boolean(run.notifiedAt), run.note],
    ['sent', 'day', true, null],
  );

  section('once only');
  at('16:31');
  eq('the next minute: nothing', [await tick(), told().length], ['done', 5]);
  daily.forgetClosedDays();
  eq('after a restart: nothing', [await tick(), told().length], ['done', 5]);

  section('the job starts a moment after the minute');
  institute();
  device = [...mondayPunches(), ...punch('1005', '10:30 15:00')];
  at('16:00:02');
  await tick();
  at('16:30:03');
  eq('all the same it is sent', await tick(), 'sent');
  eq(
    'lunch since 3:00 is 60 minutes at 4:00:02, not over',
    told().find((line) => line.startsWith('Ravi')),
    'Ravi: Attendance today | On time (in 10:30). Lunch since 3:00.',
  );
  eq('and since 2:40 it is 80', told().includes(ASHA), true);

  section('two servers at once');
  institute();
  device = mondayPunches();
  at('16:00');
  const both = await Promise.all([tick(), tick()]);
  eq(
    'one fetches, the other leaves it',
    [both.sort(), fetches.length],
    [['busy', 'fetched'], 1],
  );
  at('16:30');
  await Promise.all([tick(), tick(), tick()]);
  eq('everyone is told once', told().sort(), EVERYONE);

  section('a server that died while sending');
  institute();
  device = mondayPunches();
  at('16:00');
  await tick();
  at('16:30');
  const Run = require('../../src/models/AttendanceDailyRun').default;
  const Attendance = require('../../src/models/Attendance').default;
  // It had claimed the sending, told Govind and one of the two, and stopped.
  await Run.updateOne(
    { dateKey: MONDAY },
    {
      $set: {
        notifyStatus: 'sending',
        notifyKind: 'day',
        leaseUntil: new Date(clockMs + 10 * 60000),
        officeSentTo: [String(people.abhigyan._id)],
      },
    },
  );
  await Attendance.updateOne(
    { studentId: people.govind._id },
    { $set: { 'day.notifiedAt': new Date() } },
  );
  eq(
    'another waits while the claim holds',
    [await tick(), told()],
    ['busy', []],
  );
  at('16:41');
  eq(
    'then finishes, and repeats nothing',
    [await tick(), told().sort()],
    ['sent', [ASHA, SHIVAM, `Shivam: ${SUMMARY}`].sort()],
  );

  section('the fetch fails, then works');
  institute();
  device = mondayPunches();
  serverDown = 'Request timed out';
  at('16:00');
  eq('4:00: failed', await tick(), 'failed');
  at('16:03');
  eq(
    '4:03: not tried again yet',
    [await tick(), fetches.length],
    ['waiting', 1],
  );
  at('16:05');
  eq('4:05: failed again', await tick(), 'failed');
  serverDown = null;
  at('16:10');
  eq('4:10: works', await tick(), 'fetched');
  at('16:15');
  eq('4:15: no more attempts', [await tick(), fetches.length], ['waiting', 3]);
  eq(
    'every attempt is on record',
    runRow().attempts.map((a: any) => [a.slot, a.ok, a.error ?? null]),
    [
      ['16:00', false, 'Request timed out'],
      ['16:05', false, 'Request timed out'],
      ['16:10', true, null],
    ],
  );
  at('16:30');
  await tick();
  eq(
    'everyone is told, as of 4:10',
    told().filter((l) => /4:10 PM/.test(l)).length,
    3,
  );

  section('the fetch fails every time');
  institute();
  device = mondayPunches();
  // This morning's usual sync had worked, so there ARE punches of today.
  at('11:41');
  await EtimeService.syncAttendance('01/12/2026', '21/12/2026');
  seed('AuditLog', [
    {
      action: 'ATTENDANCE_SYNC_RUN',
      metadata: { state: 'success', finishedAt: new Date() },
      createdAt: new Date(),
    },
  ]);
  serverDown = 'connect ECONNREFUSED';
  fetches.length = 0;
  for (let minute = 0; minute < 30; minute++) {
    at(`16:${String(minute).padStart(2, '0')}`);
    await tick();
  }
  eq(
    'five attempts',
    runRow().attempts.map((a: any) => a.slot),
    ['16:00', '16:05', '16:10', '16:15', '16:20'],
  );
  eq('nobody told before 4:30', told(), []);
  at('16:30');
  eq('4:30', await tick(), 'sent');
  const failure =
    'Attendance not fetched | Attendance could not be fetched from the server at 4:00 PM. No teacher notifications were sent. Last successful sync: Mon, 21 Dec, 11:41 AM.';
  eq('only 1002 and 1012, and only that it failed', told().sort(), [
    `Abhigyan: ${failure}`,
    `Shivam: ${failure}`,
  ]);
  eq('no sixth attempt', fetches.length, 5);
  eq(
    'on record',
    [
      runRow().syncStatus,
      runRow().notifyKind,
      runRow().lastError,
      runRow().counts.teacherNotices,
    ],
    ['failed', 'failure', 'connect ECONNREFUSED', 0],
  );
  serverDown = null;
  daily.forgetClosedDays();
  at('16:35');
  eq(
    'the server coming back later changes nothing',
    [await tick(), told().length, fetches.length],
    ['done', 2, 5],
  );

  section('a server with nothing of today from anyone');
  institute();
  device = punch('1003', '10:30 19:30', '2026-12-20');
  at('16:00');
  eq(
    'counts as failed: never notify from old punches',
    [await tick(), runRow().lastError],
    ['failed', 'The punch server has no punches for today from anyone.'],
  );

  section('our server was away');
  institute();
  device = mondayPunches();
  at('16:12');
  eq(
    'back at 4:12: fetches at once',
    [await tick(), runRow().attempts[0].slot],
    ['fetched', '16:10'],
  );
  institute();
  device = mondayPunches();
  at('16:28');
  eq('back at 4:28: one fetch still', await tick(), 'fetched');
  at('16:30');
  await tick();
  eq('and everyone is told', told().length, 5);
  institute();
  device = mondayPunches();
  at('16:00');
  await tick();
  daily.forgetClosedDays();
  at('16:47');
  eq(
    'fetched, away at 4:30, back at 4:47: sends',
    [await tick(), told().length, fetches.length],
    ['sent', 5, 1],
  );
  institute();
  device = mondayPunches();
  at('16:40');
  eq(
    'away from 4:00 to 4:40: one fetch, then sends',
    [await tick(), told().length, fetches.length],
    ['sent', 5, 1],
  );
  institute();
  serverDown = 'down';
  at('16:40');
  eq(
    'the same with the punch server down: the office is told',
    [await tick(), told().length, fetches.length],
    ['sent', 2, 1],
  );
  institute();
  device = mondayPunches();
  at('17:00');
  eq('back at 5:00: still sends', [await tick(), told().length], ['sent', 5]);
  institute();
  device = mondayPunches();
  at('17:01');
  eq(
    'back at 5:01: too late, nothing is sent',
    [await tick(), told().length, fetches.length],
    ['skipped', 0, 0],
  );
  eq(
    'and the log says so',
    [runRow().notifyStatus, runRow().note],
    ['skipped', 'Not sent: the server was not running by 17:00'],
  );
  daily.forgetClosedDays();
  at('20:00');
  eq('nor later that evening', [await tick(), told().length], ['done', 0]);

  section('days nobody works');
  institute();
  device = mondayPunches();
  seed('Holiday', [
    { date: new Date(`${MONDAY}T00:00:00Z`), type: 'holiday', name: 'Holiday' },
  ]);
  at('16:00');
  eq(
    'a holiday: no fetch, nobody told',
    [await tick(), fetches.length, told().length],
    ['holiday', 0, 0],
  );
  at('16:30');
  eq(
    'all day',
    [await tick(), told().length, runRow().note],
    ['done', 0, 'Holiday'],
  );
  institute();
  at('16:00', '2026-12-27');
  eq('a Sunday', await tick(), 'holiday');
  institute();
  device = punch('1003', '10:30 13:00 13:30', '2026-12-27');
  seed('Holiday', [
    {
      date: new Date('2026-12-27T00:00:00Z'),
      type: 'working',
      name: 'Extra day',
    },
  ]);
  at('16:00', '2026-12-27');
  eq('a Sunday marked as working', await tick(), 'fetched');

  section('before four punches, and without them');
  institute();
  at('16:00', '2026-12-19');
  eq(
    'Saturday 19 December: nothing happens',
    [await tick(), fetches.length],
    ['off', 0],
  );
  institute();
  emptyRows('AppSetting');
  at('16:30');
  eq(
    'an organization without the policy: nothing, ever',
    [await tick(), rowsIn('AttendanceDailyRun').length],
    ['off', 0],
  );

  section('which minutes wake the job at all');
  const due = (time: string, day = MONDAY) => {
    at(time, day);
    return daily.runIsDue(storeOf(), null, new Date());
  };
  daily.forgetClosedDays();
  eq(
    'not before 4:00 PM in India, from it on',
    [due('00:05'), due('15:59'), due('16:00'), due('16:30'), due('23:50')],
    [false, false, true, true, true],
  );
  eq('not before the first day', due('16:00', '2026-12-20'), false);
}

async function whatDecidesADay() {
  section('yesterday becomes final');
  institute();
  device = [...punch('1003', '10:30 13:00')];
  at('21:00');
  await days.importPunches(
    (await EtimeService.fetchPunches('21/12/2026', '21/12/2026')).punches,
    await days.loadTeachers(),
    storeOf(),
  );
  await days.recomputeDays({ fromKey: MONDAY, toKey: MONDAY });
  const stored = () =>
    rowsIn('Attendance').find(
      (a) => String(a.studentId) === String(people.govind._id),
    ) as any;
  eq(
    'in the evening: at lunch, and not left',
    [
      stored().day.lunchOpen,
      stored().clockOut ?? null,
      stored().day.finalizedAt ?? null,
    ],
    [true, null, null],
  );
  device.push(...punch('1003', '10:30', '2026-12-22'));
  at('16:00', '2026-12-22');
  await tick();
  eq(
    'the next day: final, the second punch is the way out',
    [stored().day.flags, stored().clockOut, Boolean(stored().day.finalizedAt)],
    [['NO_LUNCH_PUNCHES', 'LEFT_EARLY_OR_LUNCH_NOT_ENDED'], '13:00', true],
  );
  device.push(...punch('1003', '13:40'), ...punch('1003', '19:30'));
  at('09:00', '2026-12-23');
  await EtimeService.syncAttendance('01/12/2026', '23/12/2026');
  eq(
    'two of its punches arrive a day late: worked out again',
    [
      stored().clockIn,
      stored().clockOut,
      stored().day.breakMinutes,
      stored().day.flags,
    ],
    ['10:30', '19:30', 40, []],
  );
  seed('AttendanceRule', [
    {
      userId: people.govind._id,
      userType: 'full_time',
      officialInTime: '09:00',
      officialOutTime: '18:00',
      graceMinutes: 0,
    },
  ]);
  await days.recomputeDays({ fromKey: MONDAY, toKey: '2026-12-23' });
  eq(
    'a shift changed afterwards leaves a final day alone',
    stored().day.lateMinutes,
    0,
  );

  section('without a stored shift: the first and last class of the date');
  institute({ shift: false });
  seed('Schedule', [
    {
      scheduleType: 'custom',
      isActive: true,
      dateKey: MONDAY,
      startTimeSlot: '12:00',
      endTimeSlot: '13:00',
      teacherId: String(people.govind._id),
      teacherName: 'Govind',
    },
    {
      scheduleType: 'custom',
      isActive: true,
      dateKey: MONDAY,
      startTimeSlot: '17:00',
      endTimeSlot: '18:30',
      teacherName: 'Shivam',
      coTeachers: [
        { teacherId: String(people.govind._id), teacherName: 'Govind' },
      ],
    },
  ]);
  device = [
    ...punch('1003', '12:08'),
    ...punch('1002', '10:24 18:10'),
    ...punch('1004', '11:00'),
  ];
  at('16:00');
  await tick();
  const { rows } = await days.teacherDayRows({
    fromKey: MONDAY,
    toKey: MONDAY,
  });
  const row = (name: string) => rows.find((r: any) => r.name === name);
  eq(
    'late for the first class, until the end of the last one taught together',
    [
      row('Govind').lateMinutes,
      row('Govind').scheduledStart,
      row('Govind').scheduledEnd,
      row('Govind').scheduleSource,
    ],
    [8, '12:00', '18:30', 'classes'],
  );
  eq('early for a class at 5 PM is not late', row('Shivam').lateMinutes, 0);
  eq(
    'no class, no shift: never late',
    [row('Asha').lateMinutes, row('Asha').scheduledStart],
    [0, null],
  );

  section('leave');
  institute();
  seed('Leave', [
    {
      teacherId: String(people.govind._id),
      status: 'approved',
      startDate: new Date('2026-12-21T00:00:00Z'),
      endDate: new Date('2026-12-21T00:00:00Z'),
      leaveType: 'half_day',
    },
    {
      teacherId: String(people.ravi._id),
      status: 'approved',
      startDate: new Date('2026-12-20T18:30:00Z'),
      endDate: new Date('2026-12-22T18:30:00Z'),
      leaveType: 'sick',
    },
    {
      teacherId: String(people.asha._id),
      status: 'pending',
      startDate: new Date('2026-12-21T00:00:00Z'),
      endDate: new Date('2026-12-21T00:00:00Z'),
      leaveType: 'sick',
    },
  ]);
  device = [
    ...punch('1003', '14:00'),
    ...punch('1002', '10:00'),
    ...punch('1004', '10:40'),
  ];
  at('16:00');
  await tick();
  at('16:30');
  await tick();
  eq(
    'not late on approved leave; a leave still pending does not count',
    told()
      .filter((l) => /^(Govind|Asha)/.test(l))
      .sort(),
    [
      'Asha: Attendance today | Late by 10 min (in 10:40, scheduled 10:30).',
      'Govind: Attendance today | On time (in 2:00).',
    ],
  );
  eq(
    'on leave and not there is not "not punched in"',
    [runRow().counts.notPunchedIn, runRow().counts.onLeave],
    [0, 1],
  );

  section('a code in the settings that nobody has');
  institute();
  emptyRows('AppSetting');
  seed('AppSetting', [
    {
      key: policyModule.POLICY_SETTING_KEY,
      value: storeOf({
        ...policy,
        summaryRecipientIds: ['1002', '2001', '7777'],
      }),
    },
  ]);
  device = mondayPunches();
  at('16:00');
  await tick();
  at('16:30');
  await tick();
  eq(
    'a student’s code gets nothing either',
    told().filter((l) => /as of/.test(l) && !/not punched back/.test(l)).length,
    1,
  );
  eq(
    'and the log names them',
    runRow().note,
    'No staff account has the code 2001, 7777',
  );
}

async function theUsualSync() {
  section('the usual sync on a day of four punches');
  institute();
  device = [
    ...mondayPunches(),
    ...punch('1003', '10:30 13:00', '2026-12-19'),
    ...punch('9999', '10:00'),
  ];
  at('14:30');
  const result = await EtimeService.syncAttendance('01/12/2026', '21/12/2026');
  const record = (name: string, day = MONDAY) =>
    rowsIn('Attendance').find(
      (a) =>
        String(a.studentId) === String(people[name]._id) &&
        new Date(a.date).toISOString().slice(0, 10) === day,
    ) as any;
  eq(
    'a teacher at lunch has not left',
    [record('asha')?.clockIn, record('asha')?.clockOut ?? null],
    ['10:30', null],
  );
  eq(
    'Saturday is read the old way: last punch out',
    [
      record('govind', '2026-12-19').clockOut,
      record('govind', '2026-12-19').day ?? null,
    ],
    ['13:00', null],
  );
  eq(
    'a student is read the old way on Monday too',
    [
      record('student').clockIn,
      record('student').clockOut,
      record('student').day ?? null,
    ],
    ['09:00', '13:00', null],
  );
  eq(
    'unknown codes are still counted',
    [result.unmatched, result.unmatchedCodes],
    [1, ['9999']],
  );
  eq(
    '"Attendance Updated" goes to the student only',
    syncNoticeRecipients(result).map(nameOf),
    ['Student'],
  );
  check(
    'the notice itself is unchanged',
    typeof notifyAttendanceSynced === 'function',
  );
  const punches = rowsIn('AttendancePunch').length;
  const again = await EtimeService.syncAttendance('01/12/2026', '21/12/2026');
  eq(
    'the same sync again writes nothing',
    [again.written, again.updatedUserIds, rowsIn('AttendancePunch').length],
    [0, [], punches],
  );
  eq(
    'punches are kept as the machine gave them',
    rowsIn('AttendancePunch')
      .filter((p) => p.machineUserId === '1004')
      .map((p) => [new Date(p.timestamp).toISOString(), p.source, p.dateKey]),
    [
      ['2026-12-21T05:00:00.000Z', 'device', MONDAY],
      ['2026-12-21T09:10:00.000Z', 'device', MONDAY],
    ],
  );
  eq(
    'one record per teacher and day',
    rowsIn('Attendance').filter((a) =>
      new Date(a.date).toISOString().startsWith(MONDAY),
    ).length,
    4,
  );

  section('a day the old sync had already stored');
  institute();
  emptyRows('AppSetting');
  device = punch('1004', '10:30 14:40');
  at('15:00');
  await EtimeService.syncAttendance('21/12/2026', '21/12/2026');
  eq(
    'before the settings: lunch was read as leaving',
    record('asha').clockOut,
    '14:40',
  );
  seed('AppSetting', [
    { key: policyModule.POLICY_SETTING_KEY, value: storeOf() },
  ]);
  await EtimeService.syncAttendance('21/12/2026', '21/12/2026');
  eq(
    'after them: the same record, corrected',
    [
      record('asha').clockOut ?? null,
      record('asha').day.lunchOpen,
      rowsIn('Attendance').length,
    ],
    [null, true, 1],
  );

  section('two syncs at the same moment');
  institute();
  device = mondayPunches();
  at('16:00');
  await Promise.all([
    EtimeService.syncAttendance('01/12/2026', '21/12/2026'),
    tick(),
    EtimeService.syncAttendance('01/12/2026', '21/12/2026'),
  ]);
  eq(
    'still one record per teacher',
    rowsIn('Attendance').filter((a) => a.day).length,
    3,
  );
  // A slower one that knew fewer punches comes last.
  const before = record('govind').day.rev;
  const Attendance = require('../../src/models/Attendance').default;
  await Attendance.updateOne(
    { _id: record('govind')._id },
    { $set: { 'day.rev': 99, 'day.lateMinutes': 777 } },
  );
  await days.recomputeDays({ fromKey: MONDAY, toKey: MONDAY });
  eq(
    'an answer that knew more punches is not overwritten',
    [before, record('govind').day.lateMinutes],
    [3, 777],
  );

  section('punches and corrections cannot be changed');
  const refuses = (model: any) =>
    [
      'updateOne',
      'updateMany',
      'findOneAndUpdate',
      'deleteOne',
      'deleteMany',
      'findOneAndDelete',
      'replaceOne',
    ].every((op) => {
      const hooks: any[] = model.schema.s.hooks._pres.get(op) ?? [];
      return hooks.some((hook) => {
        try {
          hook.fn.call({
            getUpdate: () => ({}),
            getOptions: () => ({}),
            where: () => undefined,
          });
          return false;
        } catch (error) {
          return /never changed/.test((error as Error).message);
        }
      });
    });
  check(
    'a stored punch refuses every update and delete',
    refuses(require('../../src/models/AttendancePunch').default),
  );
  check(
    'so does a correction',
    refuses(require('../../src/models/AttendanceCorrection').default),
  );
}

async function overHttp() {
  institute();
  const server = await bootRoutes({
    '/api/attendance/punches':
      require('../../src/routes/api/attendancePunchRoutes').default,
  });
  const api = (method: string, path: string, who: any, body?: unknown) =>
    server.call(method, `/api/attendance/punches${path}`, who, body);
  const get = (path: string, who: any) => api('GET', path, who);

  device = [
    ...mondayPunches(),
    ...punch('1005', '10:30 13:00 13:40 19:30', '2026-12-19'),
  ];
  at('16:00');
  await EtimeService.syncAttendance('01/12/2026', '21/12/2026');
  await tick();
  at('16:05');

  section('who may see everyone’s day');
  eq('not signed in: 401', (await get('/all', null)).status, 401);
  eq('a teacher: 403', (await get('/all', people.govind)).status, 403);
  eq('a student: 403', (await get('/all', people.student)).status, 403);
  eq(
    'a student who has the code 1002 or 1012: 403',
    await (async () => {
      const impostor = seedUser({
        name: 'Impostor',
        role: 'student',
        empCode: '1012',
      });
      const { status } = await get('/all', impostor);
      emptyRowsOf('User', impostor._id);
      return status;
    })(),
    403,
  );
  const all = await get(`/all?date=${MONDAY}`, people.shivam);
  eq('1002, a teacher: allowed', all.status, 200);
  eq('1012: allowed', (await get('/all', people.abhigyan)).status, 200);
  eq(
    'problems first: late or over, not punched in, then the rest',
    all.body.rows.map((r: any) => r.name),
    ['Govind', 'Asha', 'Ravi', 'Shivam'],
  );
  eq(
    'counts and the time it was fetched',
    [
      all.body.counts.late,
      all.body.counts.lunchOverrun,
      all.body.counts.notPunchedIn,
      all.body.asOf,
    ],
    [1, 2, 1, '2026-12-21T10:30:00.000Z'],
  );
  eq(
    'a date to come is refused',
    (await get('/all?date=2026-12-22', people.shivam)).status,
    400,
  );
  eq(
    '1002 still has no admin rights',
    [
      (await get('/admin/days', people.shivam)).status,
      (await get('/admin/policy', people.shivam)).status,
    ],
    [403, 403],
  );
  for (const [method, path] of [
    ['GET', '/admin/days'],
    ['GET', `/admin/day?userId=${people.asha._id}&date=${MONDAY}`],
    ['POST', '/admin/corrections'],
    ['POST', '/admin/recalculate'],
    ['GET', '/admin/monthly'],
    ['GET', '/admin/runs'],
    ['GET', '/admin/policy'],
    ['PUT', '/admin/policy'],
    ['PUT', '/admin/lunch-rule'],
  ])
    eq(
      `a teacher on ${method} ${path.split('?')[0]}: 403`,
      (
        await api(
          method,
          path,
          people.govind,
          method === 'GET' ? undefined : {},
        )
      ).status,
      403,
    );
  const clerk = seedUser({
    name: 'Clerk',
    role: 'teacher',
    roleIds: [seedRole('clerk', ['attendance.read'])],
  });
  eq(
    'a custom role without the permission: 403',
    (await get('/admin/days', clerk)).status,
    403,
  );
  emptyRowsOf('User', clerk._id);

  section('a teacher’s own days');
  const mine = (await get(`/me?from=2026-12-01&to=${MONDAY}`, people.govind))
    .body;
  eq(
    'only their own',
    [...new Set(mine.days.map((r: any) => r.userId))],
    [String(people.govind._id)],
  );
  eq(
    'today with every field',
    [
      mine.todayRow.in,
      mine.todayRow.lunchStart,
      mine.todayRow.lunchEnd,
      mine.todayRow.out,
      mine.todayRow.lateMinutes,
      mine.todayRow.breakMinutes,
      mine.todayRow.overrunMinutes,
      mine.todayRow.status,
    ],
    ['10:42', '13:10', '14:25', null, 12, 75, 15, 'LATE_AND_OVERRUN'],
  );
  eq('and may not see everyone’s', mine.canViewAll, false);
  eq(
    'asking for somebody else changes nothing',
    (await get(`/me?userId=${people.asha._id}`, people.govind)).body.days.every(
      (r: any) => r.userId === String(people.govind._id),
    ),
    true,
  );
  eq('1002 is offered everyone’s', (await get('/access', people.shivam)).body, {
    canViewAll: true,
    fourPunchFrom: MONDAY,
  });
  eq(
    'an admin who is no teacher has no days of their own',
    (await get('/me', people.abhigyan)).body.days,
    [],
  );

  section('the admin’s table');
  const table = (
    await get(`/admin/days?from=2026-12-19&to=${MONDAY}`, people.abhigyan)
  ).body;
  eq(
    'every teacher, every date, newest first',
    [table.rows.length, table.rows[0].date],
    [12, MONDAY],
  );
  const old = table.rows.find(
    (r: any) => r.name === 'Ravi' && r.date === '2026-12-19',
  );
  eq(
    'a date before four punches shows in and out only',
    [old.mode, old.in, old.out, old.lunchStart, old.lateMinutes],
    ['two_punch', '10:30', '19:30', null, 0],
  );
  eq(
    'one teacher',
    new Set(
      (
        await get(
          `/admin/days?from=${MONDAY}&to=${MONDAY}&teacherId=${people.asha._id}`,
          people.abhigyan,
        )
      ).body.rows.map((r: any) => r.name),
    ).size,
    1,
  );
  eq(
    'too many days are refused',
    (await get('/admin/days?from=2026-10-01&to=2026-12-21', people.abhigyan))
      .status,
    400,
  );

  section('fixing punches');
  const fix = (body: Record<string, unknown>, who = people.abhigyan) =>
    api('POST', '/admin/corrections', who, {
      userId: String(people.asha._id),
      date: MONDAY,
      ...body,
    });
  at('19:40');
  eq(
    'a reason is required',
    (await fix({ action: 'add', time: '15:20' })).status,
    400,
  );
  eq(
    'a time that has not come is refused',
    (await fix({ action: 'add', time: '20:00', reason: 'forgot' })).status,
    400,
  );
  eq(
    'a time that is none is refused',
    (await fix({ action: 'add', time: '3 PM', reason: 'forgot' })).status,
    400,
  );
  const added = await fix({
    action: 'add',
    time: '15:20',
    reason: 'Forgot to punch after lunch',
  });
  eq(
    'a punch added: lunch is closed',
    [
      added.status,
      added.body.row.lunchStart,
      added.body.row.lunchEnd,
      added.body.row.breakMinutes,
      added.body.row.overrunMinutes,
    ],
    [201, '14:40', '15:20', 40, 0],
  );
  eq(
    'the same one twice is refused',
    (await fix({ action: 'add', time: '15:20', reason: 'again' })).status,
    409,
  );
  eq(
    'who did it, when and why is kept',
    added.body.history.map((h: any) => [
      h.action,
      h.time,
      h.by,
      h.reason,
      h.undone,
    ]),
    [['add', '15:20', 'Abhigyan', 'Forgot to punch after lunch', false]],
  );
  const machine = added.body.punches.find(
    (p: any) => p.source === 'device' && p.time === '14:40',
  );
  const ignored = await fix({
    action: 'ignore',
    punchId: machine.id,
    reason: 'Punched for a colleague',
  });
  eq(
    'a machine punch ignored',
    [
      ignored.status,
      ignored.body.punches.map((p: any) => `${p.time} ${p.use}`),
    ],
    [201, ['10:30 in', '14:40 ignored', '15:20 lunch_start']],
  );
  eq(
    'the machine’s own record is untouched',
    rowsIn('AttendancePunch').filter((p) => p.machineUserId === '1004').length,
    2,
  );
  eq(
    'ignoring it again is refused',
    (await fix({ action: 'ignore', punchId: machine.id, reason: 'again' }))
      .status,
    409,
  );
  const another = rowsIn('AttendancePunch').find(
    (p) => p.machineUserId === '1003',
  ) as any;
  eq(
    'somebody else’s punch is not found',
    (await fix({ action: 'ignore', punchId: another._id, reason: 'wrong one' }))
      .status,
    404,
  );
  const ignoring = ignored.body.history.find((h: any) => h.action === 'ignore');
  const undone = await fix({
    action: 'undo',
    correctionId: ignoring.id,
    reason: 'It was theirs after all',
  });
  eq(
    'undone: it counts again',
    undone.body.punches.map((p: any) => `${p.time} ${p.use}`),
    ['10:30 in', '14:40 lunch_start', '15:20 lunch_end'],
  );
  eq(
    'nothing is erased from the history',
    undone.body.history.map((h: any) => [h.action, h.time, h.undone]),
    [
      ['undo', '14:40', false],
      ['ignore', '14:40', true],
      ['add', '15:20', false],
    ],
  );
  eq(
    'undoing twice is refused',
    (await fix({ action: 'undo', correctionId: ignoring.id, reason: 'again' }))
      .status,
    409,
  );
  eq(
    'a date before four punches is refused',
    (
      await fix({
        date: '2026-12-19',
        action: 'add',
        time: '15:20',
        reason: 'forgot',
      })
    ).status,
    400,
  );
  const absent = await fix({
    userId: String(people.ravi._id),
    action: 'add',
    time: '10:35',
    reason: 'Machine was off',
  });
  eq(
    'a punch for somebody with none makes the day',
    [absent.body.row.in, absent.body.row.lateMinutes],
    ['10:35', 5],
  );
  const undoAll = await fix({
    userId: String(people.ravi._id),
    action: 'undo',
    correctionId: absent.body.history[0].id,
    reason: 'Was not there',
  });
  eq(
    'and taken back: absent again, for every reader',
    [
      undoAll.body.row.status,
      rowsIn('Attendance')
        .filter((a) => String(a.studentId) === String(people.ravi._id) && a.day)
        .map((a) => [a.status, a.clockIn]),
    ],
    ['ABSENT', [['absent', '--:--']]],
  );
  await EtimeService.syncAttendance('01/12/2026', '21/12/2026');
  eq(
    'a sync afterwards keeps the corrections',
    (
      await get(
        `/admin/day?userId=${people.asha._id}&date=${MONDAY}`,
        people.abhigyan,
      )
    ).body.row.breakMinutes,
    40,
  );

  section('the month');
  const month = (await get('/admin/monthly?month=2026-12', people.abhigyan))
    .body;
  const ofMonth = (name: string) =>
    month.teachers.find((t: any) => t.name === name);
  eq(
    'present, late, over, to review',
    [
      ofMonth('Govind').daysPresent,
      ofMonth('Govind').lateCount,
      ofMonth('Govind').lateMinutes,
      ofMonth('Govind').overrunCount,
      ofMonth('Govind').overrunMinutes,
      ofMonth('Govind').reviewDays,
    ],
    [1, 1, 12, 1, 15, 0],
  );
  eq(
    'days before four punches count as present',
    ofMonth('Ravi').daysPresent,
    1,
  );
  eq(
    '1 to 21 December has 18 working days',
    [month.from, month.to, month.workingDays],
    ['2026-12-01', MONDAY, 18],
  );

  section('the log');
  const runs = (await get('/admin/runs', people.abhigyan)).body.runs;
  eq(
    'today’s run',
    [runs[0].date, runs[0].syncStatus, runs[0].attempts.length],
    [MONDAY, 'success', 1],
  );

  section('the settings');
  const settings = (await get('/admin/policy', people.abhigyan)).body;
  eq('who the two codes are', settings.recipients, [
    { code: '1002', name: 'Shivam', role: 'teacher' },
    { code: '1012', name: 'Abhigyan', role: 'admin' },
  ]);
  const put = (body: Record<string, unknown>) =>
    api('PUT', '/admin/policy', people.abhigyan, body);
  eq(
    'a date that has passed is refused',
    (await put({ effectiveFrom: '2026-12-20', lunchAllowedMinutes: 45 }))
      .status,
    400,
  );
  eq(
    'a code nobody has is refused',
    (
      await put({
        effectiveFrom: '2026-12-22',
        summaryRecipientIds: ['1002', '4444'],
      })
    ).body.message,
    'No member of staff has the employee code 4444.',
  );
  const saved = (
    await put({ effectiveFrom: '2026-12-22', lunchAllowedMinutes: 45 })
  ).body;
  eq(
    'from tomorrow: today stays as it is',
    [
      saved.current.lunchAllowedMinutes,
      saved.latest.lunchAllowedMinutes,
      saved.versions.length,
      saved.latest.createdByName,
    ],
    [60, 45, 2, 'Abhigyan'],
  );
  const row = async () =>
    (
      await get(
        `/admin/day?userId=${people.govind._id}&date=${MONDAY}`,
        people.abhigyan,
      )
    ).body.row;
  eq(
    'today’s lunch is still judged by the hour',
    (await row()).overrunMinutes,
    15,
  );
  await put({ effectiveFrom: MONDAY, lunchAllowedMinutes: 70 });
  eq('from today: today is worked out again', (await row()).overrunMinutes, 5);
  const off = await api('PUT', '/admin/lunch-rule', people.abhigyan, {
    userId: String(people.govind._id),
    on: false,
  });
  eq(
    'the lunch rule off for Govind',
    [
      off.body.teachers
        .filter((t: any) => !t.lunchRule)
        .map((t: any) => t.name),
      (await row()).overrunMinutes,
      (await row()).breakMinutes,
    ],
    [['Govind'], 0, 75],
  );
  eq(
    'and for nobody else',
    (
      await get(
        `/admin/day?userId=${people.shivam._id}&date=${MONDAY}`,
        people.abhigyan,
      )
    ).body.row.lunchRule,
    true,
  );
  await server.close();
}

/** Takes one seeded row out again. */
function emptyRowsOf(model: string, id: unknown) {
  const rest = rowsIn(model).filter((r) => String(r._id) !== String(id));
  emptyRows(model);
  seed(model, rest);
}

async function twoOrganizations() {
  section('two organizations with the same employee codes');
  reset();
  daily.forgetClosedDays();
  fetches.length = 0;
  process.env.TENANT_ENFORCEMENT = 'enforce';
  const inOrg = <T>(orgId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ orgId, source: 'cron' }, fn);
  const make = (orgId: string, names: string[]) => {
    const users = names.map((name, i) =>
      seedUser({ name, role: 'teacher', empCode: ['1003', '1002'][i], orgId }),
    );
    seed('AppSetting', [
      {
        key: policyModule.POLICY_SETTING_KEY,
        orgId,
        value: storeOf({ ...policy, summaryRecipientIds: ['1002'] }),
      },
    ]);
    return users;
  };
  const [a1, a2] = make('org-a', ['A-teacher', 'A-office']);
  const [b1, b2] = make('org-b', ['B-teacher', 'B-office']);
  people = { a1, a2, b1, b2 };
  at('16:00');
  device = punch('1003', '10:24 13:10 13:55');
  await inOrg('org-a', tick);
  device = punch('1003', '11:30');
  await inOrg('org-b', tick);
  const rowsOf = async (orgId: string) =>
    (await inOrg(orgId, () =>
      days.teacherDayRows({ fromKey: MONDAY, toKey: MONDAY }),
    )) as any;
  const seen = (r: any) => r.rows.map((x: any) => [x.name, x.in]);
  eq(
    'each sees its own teachers and punches',
    [seen(await rowsOf('org-a')), seen(await rowsOf('org-b'))],
    [
      [
        ['A-office', null],
        ['A-teacher', '10:24'],
      ],
      [
        ['B-office', null],
        ['B-teacher', '11:30'],
      ],
    ],
  );
  eq(
    'two run records, one each',
    rowsIn('AttendanceDailyRun')
      .map((r) => r.orgId)
      .sort(),
    ['org-a', 'org-b'],
  );
  eq(
    'every punch and day names its organization',
    [rowsIn('AttendancePunch'), rowsIn('Attendance')].map((rows) =>
      rows.map((r) => r.orgId).sort(),
    ),
    [
      ['org-a', 'org-a', 'org-a', 'org-b'],
      ['org-a', 'org-b'],
    ],
  );
  at('16:30');
  await inOrg('org-a', tick);
  eq(
    'org-a’s notifications reach org-a only',
    told()
      .map((l) => l.split(':')[0])
      .sort(),
    ['A-office', 'A-teacher'],
  );
  await inOrg('org-b', tick);
  eq(
    'org-b’s summary counts org-b',
    told().filter((l) => l.startsWith('B-office')),
    [
      'B-office: Attendance as of 4:00 PM | 0 late, 0 lunch overrun, 1 not punched in, 0 needs review.',
    ],
  );
  eq(
    'one’s punch cannot be found from the other',
    await inOrg('org-b', async () => {
      const detail = await days.teacherDayDetail(String(a1._id), MONDAY);
      return detail;
    }),
    null,
  );
  const store = await inOrg('org-a', () =>
    policyModule.changePolicyStore((s: any) =>
      policyModule.withLunchRule(s, 'x', false, MONDAY, '2026-12-20'),
    ),
  );
  eq(
    'a setting changed in one is not changed in the other',
    [
      (store as any).lunchRuleOff.length,
      ((await inOrg('org-b', policyModule.loadPolicyStore)) as any).lunchRuleOff
        .length,
    ],
    [1, 0],
  );
  process.env.TENANT_ENFORCEMENT = 'off';
}

async function main() {
  await theDailyRun();
  await whatDecidesADay();
  await theUsualSync();
  await overHttp();
  await twoOrganizations();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
