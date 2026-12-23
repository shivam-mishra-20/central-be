/**
 * Monday 21 December 2026, as eTimeOffice returned it, through the real sync and
 * out of every endpoint a screen reads a teacher's day from. The rule: the 1st
 * punch is the in-time, the 2nd starts lunch, the 3rd ends it, the last is the
 * out-time.
 *
 *   1002  10:23 14:18 15:22 19:30   in, lunch 14:18–15:22 (64 min), out
 *   1003  10:28 19:34               in and out, no lunch punches
 *   1008  six punches               in, lunch, one more break, out
 *   7001  a student                 first in, last out, as always
 *
 * The test database has no aggregation, so `Attendance.aggregate` is answered
 * by the small interpreter below. It knows only the stages the attendance
 * endpoints use, and it groups, sorts and projects as MongoDB does.
 *
 *   npx ts-node --transpile-only scripts/safety/attendance-lunch-display.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

// ── The clock: installed before anything keeps a reference to Date ──────────
const RealDate = Date;
let clockMs = RealDate.parse('2026-12-22T03:30:00Z');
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
Object.defineProperty(TestDate, 'name', { value: 'Date' });
(global as any).Date = TestDate;

require('../../src/core/tenancy').registerTenancy();

import mongoose from 'mongoose';
import {
  bootRoutes,
  check,
  finish,
  section,
  seedUser,
} from './scheduleRouteHarness';
import { matches, rowsIn, seed } from './memoryModels';

const EtimeService = require('../../src/services/EtimeService').default;
const policyModule = require('../../src/services/attendance/policy');
const { clockOf } = require('../../src/services/attendance/teacherDays');
const { lunchTimesOf } = require('../../src/services/attendanceRuleService');
const Attendance = require('../../src/models/Attendance').default;

const j = (v: unknown) => JSON.stringify(v);
const eq = (label: string, actual: unknown, expected: unknown) =>
  check(
    label,
    j(actual) === j(expected),
    `expected ${j(expected)}\n      got      ${j(actual)}`,
  );

/** Sets the clock to a time of a day in India. */
function at(time: string, day: string) {
  clockMs = RealDate.parse(`${day}T${time}:00+05:30`);
}

// ── eTimeOffice, 21/12/2026: these codes' punches, in the order it sent them ─
const ETIME_21_DEC: Array<[string, string]> = [
  ['1003', '21/12/2026 19:34:00'],
  ['1002', '21/12/2026 19:30:00'],
  ['1008', '21/12/2026 18:25:00'],
  ['1008', '21/12/2026 17:34:00'],
  ['7001', '21/12/2026 17:05:00'],
  ['7001', '21/12/2026 15:24:00'],
  ['1002', '21/12/2026 15:22:00'],
  ['1008', '21/12/2026 15:13:00'],
  ['1002', '21/12/2026 14:18:00'],
  ['1008', '21/12/2026 13:17:00'],
  ['1008', '21/12/2026 12:26:00'],
  ['1008', '21/12/2026 10:32:00'],
  ['1003', '21/12/2026 10:28:00'],
  ['1002', '21/12/2026 10:23:00'],
];
EtimeService.fetchPunches = async () => ({
  windows: 1,
  punches: ETIME_21_DEC.map(([Empcode, PunchDate]) => ({
    Name: 'x',
    Empcode,
    PunchDate,
    M_Flag: null,
  })),
});

// ── Attendance.aggregate, for the stages the attendance endpoints use ────────
const isId = (v: unknown) => v instanceof mongoose.Types.ObjectId;
const pathOf = (doc: any, path: string) =>
  path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
const comparable = (v: any) =>
  v instanceof RealDate || Object.prototype.toString.call(v) === '[object Date]'
    ? new RealDate(v).getTime()
    : isId(v)
      ? String(v)
      : (v ?? null);

function evaluate(doc: any, expr: any): any {
  if (typeof expr === 'string' && expr.startsWith('$'))
    return pathOf(doc, expr.slice(1));
  if (
    !expr ||
    typeof expr !== 'object' ||
    isId(expr) ||
    comparable(expr) !== expr
  )
    return expr;
  if ('$dateToString' in expr) {
    const date = evaluate(doc, expr.$dateToString.date);
    return date ? new RealDate(date).toISOString().slice(0, 10) : null;
  }
  if ('$toString' in expr) return String(evaluate(doc, expr.$toString));
  if ('$cond' in expr)
    return evaluate(doc, expr.$cond.if)
      ? evaluate(doc, expr.$cond.then)
      : evaluate(doc, expr.$cond.else);
  if ('$and' in expr) return expr.$and.every((e: any) => evaluate(doc, e));
  if ('$ne' in expr) {
    const [a, b] = expr.$ne.map((e: any) => comparable(evaluate(doc, e)));
    return a !== b;
  }
  if ('$gt' in expr) {
    const [a, b] = expr.$gt.map((e: any) => comparable(evaluate(doc, e)));
    return a > b;
  }
  return Object.fromEntries(
    Object.entries(expr).map(([key, value]) => [key, evaluate(doc, value)]),
  );
}

function group(docs: any[], spec: any): any[] {
  const groups = new Map<string, any>();
  for (const doc of docs) {
    const id = evaluate(doc, spec._id);
    const key = JSON.stringify(id);
    let out = groups.get(key);
    if (!out) groups.set(key, (out = { _id: id }));
    for (const [field, acc] of Object.entries<any>(spec)) {
      if (field === '_id') continue;
      const [op, arg] = Object.entries<any>(acc)[0];
      const value = evaluate(doc, arg);
      if (op === '$first') {
        if (!(field in out)) out[field] = value;
      } else if (op === '$last') out[field] = value;
      else if (op === '$sum') out[field] = (out[field] ?? 0) + Number(value);
      else if (op === '$min') {
        if (!(field in out) || comparable(value) < comparable(out[field]))
          out[field] = value;
      } else throw new Error(`aggregate: no ${op}`);
    }
  }
  return [...groups.values()];
}

function aggregate(pipeline: any[]): any[] {
  let docs = rowsIn('Attendance').map((row) => ({ ...row }));
  for (const stage of pipeline) {
    const [op, arg] = Object.entries<any>(stage)[0];
    if (op === '$match') docs = docs.filter((doc) => matches(doc, arg));
    else if (op === '$sort')
      docs = [...docs].sort((a, b) => {
        for (const [key, dir] of Object.entries<number>(arg)) {
          const x = comparable(pathOf(a, key));
          const y = comparable(pathOf(b, key));
          if (x !== y) return (x === null || x < y ? -1 : 1) * dir;
        }
        return 0;
      });
    else if (op === '$group') docs = group(docs, arg);
    else if (op === '$project')
      docs = docs.map((doc) => {
        const out: any = { _id: doc._id };
        for (const [key, value] of Object.entries(arg))
          out[key] = value === 1 ? doc[key] : evaluate(doc, value);
        return out;
      });
    else if (op === '$lookup') {
      const others = rowsIn(arg.from === 'users' ? 'User' : arg.from);
      docs = docs.map((doc) => ({
        ...doc,
        [arg.as]: others.filter(
          (o) => String(o[arg.foreignField]) === String(doc[arg.localField]),
        ),
      }));
    } else if (op === '$unwind') {
      const field = String(arg.path ?? arg).slice(1);
      docs = docs.flatMap((doc) =>
        (doc[field] ?? []).map((one: any) => ({ ...doc, [field]: one })),
      );
    } else throw new Error(`aggregate: no ${op}`);
  }
  return docs;
}
Attendance.aggregate = async (pipeline: any[]) => aggregate(pipeline);

// ── The institute ───────────────────────────────────────────────────────────
const MONDAY = '2026-12-21';
const people = {
  shivam: seedUser({ name: 'Shivam Mishra', role: 'teacher', empCode: '1002' }),
  garima: seedUser({ name: 'Garima Kavar', role: 'teacher', empCode: '1003' }),
  kedar: seedUser({ name: 'Kedar Pathak', role: 'teacher', empCode: '1008' }),
  abhigyan: seedUser({
    name: 'Abhigyan Gautam',
    role: 'admin',
    empCode: '1012',
  }),
  student: seedUser({
    name: 'A student',
    role: 'student',
    empCode: '7001',
    classLevel: '9',
  }),
};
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
    // What scripts/attendance-policy-seed.ts writes.
    value: policyModule.withVersion(
      policyModule.emptyStore(),
      {
        ...policyModule.POLICY_DEFAULTS,
        mode: 'four_punch',
        effectiveFrom: MONDAY,
        summaryRecipientIds: ['1002', '1012'],
      },
      { at: new RealDate('2026-12-19T10:00:00Z') },
    ),
    updatedAt: new RealDate(clockMs),
  },
]);

const recordOf = (person: { _id: unknown }) =>
  rowsIn('Attendance').find(
    (row) => String(row.studentId) === String(person._id),
  );
/** In, lunch start, lunch end, out of a stored day, "HH:MM" in India. */
const fourTimes = (day: any) =>
  [day?.punchIn, day?.lunchStart, day?.lunchEnd, day?.punchOut].map(clockOf);
/** The same four from an admin endpoint's row. */
const rowTimes = (row: any) => [
  row?.inTime,
  row?.lunchStart,
  row?.lunchEnd,
  row?.outTime,
];

const SHIVAM = ['10:23', '14:18', '15:22', '19:30'];
const GARIMA = ['10:28', null, null, '19:34'];
const KEDAR = ['10:32', '12:26', '13:17', '18:25'];
const STUDENT = ['15:24', null, null, '17:05'];

async function main() {
  // The usual sync, the morning after.
  at('09:00', '2026-12-22');
  await EtimeService.syncAttendance('21/12/2026', '21/12/2026');

  section('what is stored for 21 December');
  const shivam = recordOf(people.shivam);
  eq('1002: in, lunch start, lunch end, out', fourTimes(shivam?.day), SHIVAM);
  eq(
    '1002: clock-in and clock-out on the record, for every older reader',
    [shivam?.clockIn, shivam?.clockOut],
    ['10:23', '19:30'],
  );
  eq(
    '1002: lunch 64 min, 4 over the hour; 9 h 7 min in, 8 h 3 min of work',
    [
      shivam?.day.breakMinutes,
      shivam?.day.overrunMinutes,
      shivam?.day.lateMinutes,
      shivam?.day.status,
      shivam?.day.grossMinutes,
      shivam?.day.netMinutes,
    ],
    [64, 4, 0, 'LUNCH_OVERRUN', 547, 483],
  );
  const garima = recordOf(people.garima);
  eq('1003: two punches are in and out', fourTimes(garima?.day), GARIMA);
  eq('1003: flagged, not guessed', garima?.day.flags, ['NO_LUNCH_PUNCHES']);
  const kedar = recordOf(people.kedar);
  eq(
    '1008: in, the 2nd and 3rd as lunch, the last as out',
    fourTimes(kedar?.day),
    KEDAR,
  );
  eq(
    '1008: the 4th and 5th are one more break',
    (kedar?.day.extraBreaks ?? []).map((gap: any) => [
      clockOf(gap.start),
      clockOf(gap.end),
    ]),
    [['15:13', '17:34']],
  );
  const student = recordOf(people.student);
  eq(
    'a student: first in, last out, no four-punch day',
    [student?.clockIn, student?.clockOut, student?.day?.dateKey ?? null],
    ['15:24', '17:05', null],
  );
  eq(
    'the lunch the admin lists send, from the stored day',
    lunchTimesOf(shivam?.day),
    {
      fourPunch: true,
      lunchStart: '14:18',
      lunchEnd: '15:22',
    },
  );
  eq(
    'nothing for a record with no four-punch day',
    lunchTimesOf(student?.day),
    {
      fourPunch: false,
      lunchStart: null,
      lunchEnd: null,
    },
  );

  const server = await bootRoutes({
    '/api/attendance/punches':
      require('../../src/routes/api/attendancePunchRoutes').default,
    '/api/attendance': require('../../src/routes/api/attendanceRoutes').default,
    '/api/daily-hours': require('../../src/routes/api/dailyHoursRoutes')
      .default,
  });
  const get = async (path: string, who: any) => {
    const reply = await server.call('GET', path, who);
    if (reply.status !== 200)
      console.log(
        `      ${path}: ${reply.status} ${j(reply.body).slice(0, 300)}`,
      );
    return reply.body;
  };
  const byName = (rows: any[], person: { _id: unknown }, key = 'userId') =>
    (rows ?? []).find((row) => String(row[key]) === String(person._id));

  section('the admin Attendance page: one day');
  const byDate = (
    await get(`/api/attendance/admin/by-date?date=${MONDAY}`, people.abhigyan)
  )?.data;
  eq('1002', rowTimes(byName(byDate, people.shivam)), SHIVAM);
  eq('1003', rowTimes(byName(byDate, people.garima)), GARIMA);
  eq('1008', rowTimes(byName(byDate, people.kedar)), KEDAR);
  eq('the student', rowTimes(byName(byDate, people.student)), STUDENT);
  eq(
    'which rows are days of four punches',
    [people.shivam, people.garima, people.student].map(
      (person) => byName(byDate, person)?.fourPunch,
    ),
    [true, true, false],
  );

  section('the admin Attendance page: the export it loads, and the downloads');
  const exported = (
    await get(
      `/api/attendance/admin/export?from=${MONDAY}&to=${MONDAY}`,
      people.abhigyan,
    )
  )?.users;
  const recordIn = (person: { _id: unknown }) =>
    byName(exported, person)?.records?.find((row: any) => row.date === MONDAY);
  eq('1002', rowTimes(recordIn(people.shivam)), SHIVAM);
  eq('1003', rowTimes(recordIn(people.garima)), GARIMA);
  eq('1008', rowTimes(recordIn(people.kedar)), KEDAR);
  eq('the student', rowTimes(recordIn(people.student)), STUDENT);

  section('one person: the drawer, and the Teacher Report’s Attendance tab');
  const own = (
    await get(
      `/api/attendance/admin/user/${people.shivam._id}?from=${MONDAY}&to=${MONDAY}`,
      people.abhigyan,
    )
  )?.attendance;
  eq('1002', rowTimes(own?.find((row: any) => row.date === MONDAY)), SHIVAM);

  section('the Teacher Report: daily hours');
  const hours = await get(
    `/api/daily-hours?from=${MONDAY}&to=${MONDAY}`,
    people.abhigyan,
  );
  const hourRow = (hours?.rows ?? hours?.data ?? []).find(
    (row: any) =>
      String(row.teacherId ?? row.userId) === String(people.shivam._id) &&
      row.date === MONDAY,
  );
  eq('1002', rowTimes(hourRow), SHIVAM);

  section('the teacher’s own page, and everyone’s day (site and app)');
  const mine = await get(
    `/api/attendance/punches/me?from=${MONDAY}&to=${MONDAY}`,
    people.shivam,
  );
  const myDay = (mine?.days ?? []).find((row: any) => row.date === MONDAY);
  eq(
    '1002 sees their own day',
    [myDay?.in, myDay?.lunchStart, myDay?.lunchEnd, myDay?.out],
    SHIVAM,
  );
  eq(
    'and the lunch, 64 min, over by 4',
    [myDay?.lunchMinutes, myDay?.overrunMinutes],
    [64, 4],
  );
  const all = await get(
    `/api/attendance/punches/all?date=${MONDAY}`,
    people.shivam,
  );
  const dayOf = (person: { _id: unknown }) => {
    const row = byName(all?.rows ?? all?.days, person);
    return [row?.in, row?.lunchStart, row?.lunchEnd, row?.out];
  };
  eq('everyone’s day: 1002', dayOf(people.shivam), SHIVAM);
  eq('everyone’s day: 1003', dayOf(people.garima), GARIMA);
  eq('everyone’s day: 1008', dayOf(people.kedar), KEDAR);

  section('the admin page, today, as it was that evening');
  at('21:00', MONDAY);
  const today = (await get('/api/attendance/admin/today', people.abhigyan))
    ?.data;
  eq('1002', rowTimes(byName(today, people.shivam)), SHIVAM);

  await server.close();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
