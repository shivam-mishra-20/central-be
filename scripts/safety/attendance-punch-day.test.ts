/**
 * A teacher's day of four punches, as pure functions: what each punch is
 * (computeDay), which settings a date is worked under (policy), what a day
 * counts as for pay (classifyDay), and what the notifications say (notices).
 *
 * No database, no network, no clock. Runs the same in any timezone; CI can
 * prove it with TZ=America/New_York.
 *
 *   npx ts-node --transpile-only scripts/safety/attendance-punch-day.test.ts
 */

import {
  SUGGEST_LUNCH_END_MISSING,
  SUGGEST_OUT_MISSING,
  computeDay,
  type ComputedDay,
  type DayContext,
  type DayPunch,
} from '../../src/services/attendance/computeDay';
import {
  POLICY_DEFAULTS,
  checkPolicyInput,
  emptyStore,
  firstFourPunchDate,
  isFourPunch,
  lunchRuleApplies,
  policyFor,
  readStore,
  withLunchRule,
  withVersion,
  type PolicyFields,
} from '../../src/services/attendance/policy';
import {
  failureNotice,
  officeNotice,
  teacherNotice,
} from '../../src/services/attendance/notices';
import {
  planPolicySeed,
  type SeedUser,
} from '../../src/services/attendance/policySeed';
import type { DayRow } from '../../src/services/attendance/teacherDays';
import {
  SYSTEM_DEFAULT_RULE,
  classifyDay,
  workedTimeOf,
} from '../../src/services/attendanceRuleService';
import { minutesToSlot, nowMinutesIST } from '../../src/utils/istDate';

let checks = 0;
let failures = 0;
const j = (v: unknown) => JSON.stringify(v);
function eq(label: string, actual: unknown, expected: unknown) {
  checks++;
  if (j(actual) === j(expected)) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(
      `  ✗ ${label}\n      expected ${j(expected)}\n      got      ${j(actual)}`,
    );
  }
}
const section = (title: string) => console.log(`\n${title}`);

// ── The day ─────────────────────────────────────────────────────────────────
const DAY = '2026-12-21';
/** A time on the day, in IST. "13:10" or "13:10:30". */
const t = (clock: string, day = DAY) =>
  new Date(`${day}T${clock.length === 5 ? `${clock}:00` : clock}+05:30`);
const policy: PolicyFields = {
  ...POLICY_DEFAULTS,
  mode: 'four_punch',
  effectiveFrom: DAY,
  summaryRecipientIds: ['1002', '1012'],
};
const START = t('10:30');
const END = t('19:30');
const punchesAt = (times: string[], day = DAY): DayPunch[] =>
  times.map((time, i) => ({ id: `p${i + 1}`, at: t(time, day) }));

interface Options extends DayContext {
  asOf?: string;
  final?: boolean;
  policy?: Partial<PolicyFields>;
  start?: Date | null;
  end?: Date | null;
}
const run = (times: string[] | DayPunch[], o: Options = {}): ComputedDay =>
  computeDay(
    typeof times[0] === 'string' || !times.length
      ? punchesAt(times as string[])
      : (times as DayPunch[]),
    { ...policy, ...o.policy },
    o.start === undefined ? START : o.start,
    o.end === undefined ? END : o.end,
    t(o.asOf ?? '16:00'),
    o.final ?? false,
    {
      dateKey: o.dateKey ?? DAY,
      corrections: o.corrections,
      lunchRule: o.lunchRule,
      onLeave: o.onLeave,
      dayOff: o.dayOff,
    },
  );
const clock = (d: Date | null) => (d ? minutesToSlot(nowMinutesIST(d)) : null);
const four = (d: ComputedDay) => [
  clock(d.punchIn),
  clock(d.lunchStart),
  clock(d.lunchEnd),
  clock(d.punchOut),
];
const uses = (d: ComputedDay) => d.punches.map((p) => p.use);

section('four punches');
{
  const d = run(['10:24', '13:10', '13:55', '19:35'], { final: true });
  eq('in, lunch start, lunch end, out', four(d), [
    '10:24',
    '13:10',
    '13:55',
    '19:35',
  ]);
  eq(
    '45 minutes of lunch, nothing over, not late',
    [d.breakMinutes, d.overrunMinutes, d.lateMinutes],
    [45, 0, 0],
  );
  eq(
    'hours at the institute and of work',
    [d.grossMinutes, d.netMinutes],
    [551, 506],
  );
  eq(
    'a complete day without flags',
    [d.status, d.flags, d.needsReview, d.suggestion],
    ['COMPLETE', [], false, null],
  );
  eq(
    'lunch can be at any time of the shift',
    run(['10:30', '10:45', '11:30', '19:30'], { final: true }).status,
    'COMPLETE',
  );
}

section('lunch of 59, 60 and 61 minutes');
{
  const lunch = (end: string, o: Options = {}) =>
    run(['10:30', '13:00', end, '19:30'], { final: true, ...o });
  eq(
    '59 is within the hour',
    [
      lunch('13:59').breakMinutes,
      lunch('13:59').overrunMinutes,
      lunch('13:59').status,
    ],
    [59, 0, 'COMPLETE'],
  );
  eq(
    '60 is within the hour',
    [
      lunch('14:00').breakMinutes,
      lunch('14:00').overrunMinutes,
      lunch('14:00').status,
    ],
    [60, 0, 'COMPLETE'],
  );
  eq(
    '61 is one minute over',
    [
      lunch('14:01').breakMinutes,
      lunch('14:01').overrunMinutes,
      lunch('14:01').status,
    ],
    [61, 1, 'LUNCH_OVERRUN'],
  );
  eq(
    '60 minutes and one second is over, shown as 1',
    [lunch('14:00:01').breakMinutes, lunch('14:00:01').overrunMinutes],
    [61, 1],
  );
  eq(
    'a grace of 5 minutes covers 61',
    lunch('14:01', { policy: { lunchGraceMinutes: 5 } }).overrunMinutes,
    0,
  );
  eq(
    'and counts only what is past it',
    lunch('14:08', { policy: { lunchGraceMinutes: 5 } }).overrunMinutes,
    3,
  );
}

section('lunch still open at 4:00 PM');
{
  const under = run(['10:30', '15:20']);
  eq(
    '40 minutes so far: open, not over',
    [
      four(under),
      under.lunchOpen,
      under.breakMinutes,
      under.overrunMinutes,
      under.status,
    ],
    [['10:30', '15:20', null, null], true, 40, 0, 'COMPLETE'],
  );
  const exactly = run(['10:30', '15:00']);
  eq('exactly 60 minutes: not over', exactly.overrunMinutes, 0);
  const over = run(['10:30', '14:40']);
  eq(
    '80 minutes so far: over by 20',
    [over.lunchOpen, over.breakMinutes, over.overrunMinutes, over.status],
    [true, 80, 20, 'LUNCH_OVERRUN'],
  );
  eq(
    'no hours yet: there is no way out',
    [over.grossMinutes, over.netMinutes],
    [null, null],
  );
  eq('and it is not read as having left', over.punchOut, null);
}

section('late by 0, 1 and 12 minutes');
{
  const late = (time: string, o: Options = {}) => run([time], o);
  eq(
    '10:30 is on time',
    [late('10:30').lateMinutes, late('10:30').status],
    [0, 'COMPLETE'],
  );
  eq(
    '10:31 is 1 minute late',
    [late('10:31').lateMinutes, late('10:31').status],
    [1, 'LATE'],
  );
  eq('10:42 is 12 minutes late', late('10:42').lateMinutes, 12);
  eq('10:30:20 is late, shown as 1', late('10:30:20').lateMinutes, 1);
  eq(
    'a grace of 10 leaves 2',
    late('10:42', { policy: { lateGraceMinutes: 10 } }).lateMinutes,
    2,
  );
  eq(
    'late and lunch over',
    run(['10:42', '13:10', '14:25', '19:30'], { final: true }).status,
    'LATE_AND_OVERRUN',
  );
}

section('nothing to be late for');
{
  eq(
    'no scheduled start',
    [
      run(['12:00'], { start: null, end: null }).lateMinutes,
      run(['12:00'], { start: null, end: null }).status,
    ],
    [0, 'COMPLETE'],
  );
  const leave = run(['12:00'], { onLeave: true });
  eq(
    'approved leave',
    [leave.lateMinutes, leave.status, leave.flags],
    [0, 'COMPLETE', ['ON_LEAVE']],
  );
  const holiday = run(['12:00'], { dayOff: true });
  eq(
    'a holiday',
    [holiday.lateMinutes, holiday.status, holiday.flags],
    [0, 'COMPLETE', ['DAY_OFF']],
  );
}

section('no punch');
{
  const none = run([]);
  eq(
    'not punched in, and not late',
    [none.status, none.flags, none.lateMinutes, none.breakMinutes],
    ['ABSENT', ['NOT_PUNCHED_IN'], 0, null],
  );
  eq('on leave is not "not punched in"', run([], { onLeave: true }).flags, [
    'ON_LEAVE',
  ]);
  eq('nor is a holiday', run([], { dayOff: true }).flags, ['DAY_OFF']);
}

section('one punch');
{
  eq(
    'while the day runs: in',
    [four(run(['10:20'])), run(['10:20']).flags],
    [['10:20', null, null, null], []],
  );
  const over = run(['10:20'], { final: true });
  eq(
    'when it is over: the way out is missing',
    [over.flags, over.status, over.grossMinutes],
    [['MISSING_OUT'], 'NEEDS_REVIEW', null],
  );
}

section('two punches: near the end of the shift, or in the middle of the day');
{
  const near = run(['10:30', '19:10'], { asOf: '19:40' });
  eq(
    '20 minutes before the end is the way out',
    [four(near), near.flags, near.status],
    [['10:30', null, null, '19:10'], ['NO_LUNCH_PUNCHES'], 'COMPLETE'],
  );
  eq(
    '30 minutes before, to the second, still is',
    run(['10:30', '19:00'], { asOf: '19:40' }).punchOut !== null,
    true,
  );
  eq(
    '31 minutes before is lunch while the day runs',
    run(['10:30', '18:59'], { asOf: '19:00' }).lunchOpen,
    true,
  );
  const mid = run(['10:30', '14:00'], { final: true });
  eq(
    'mid-day, once over: out, to be reviewed',
    [four(mid), mid.flags, mid.needsReview],
    [
      ['10:30', null, null, '14:00'],
      ['NO_LUNCH_PUNCHES', 'LEFT_EARLY_OR_LUNCH_NOT_ENDED'],
      true,
    ],
  );
  eq(
    'no lunch is left standing',
    [mid.lunchStart, mid.lunchOpen, mid.breakMinutes, mid.overrunMinutes],
    [null, false, 0, 0],
  );
  eq(
    'near the end, once over: nothing to review',
    run(['10:30', '19:20'], { final: true }).needsReview,
    false,
  );
  const noEnd = run(['10:30', '14:00'], {
    final: true,
    start: null,
    end: null,
  });
  eq(
    'with no shift nobody can say it was early',
    [noEnd.flags, noEnd.needsReview],
    [['NO_LUNCH_PUNCHES'], false],
  );
}

section('three punches');
{
  const running = run(['10:30', '13:00', '13:50']);
  eq(
    'while the day runs: back from lunch',
    [four(running), running.flags, running.breakMinutes],
    [['10:30', '13:00', '13:50', null], [], 50],
  );
  const early = run(['10:30', '13:00', '13:50'], { final: true });
  eq(
    'last punch long before the end: out is probably missing',
    [early.suggestion, early.flags, early.needsReview],
    [SUGGEST_OUT_MISSING, ['ONE_PUNCH_MISSING'], true],
  );
  eq('the suggestion is not applied', four(early), [
    '10:30',
    '13:00',
    null,
    '13:50',
  ]);
  const late = run(['10:30', '13:00', '19:25'], { final: true });
  eq(
    'last punch near the end: lunch end is probably missing',
    late.suggestion,
    SUGGEST_LUNCH_END_MISSING,
  );
  eq(
    'a lunch with no end has no length and is not "over"',
    [
      late.breakMinutes,
      late.overrunMinutes,
      late.netMinutes,
      late.grossMinutes,
    ],
    [null, 0, null, 535],
  );
  eq(
    'exactly 2 hours before the end is near it',
    run(['10:30', '13:00', '17:30'], { final: true }).suggestion,
    SUGGEST_LUNCH_END_MISSING,
  );
  eq(
    'no shift, no suggestion',
    run(['10:30', '13:00', '17:30'], { final: true, start: null, end: null })
      .suggestion,
    null,
  );
}

section('double taps');
{
  const d = run(['10:30', '10:31', '13:00', '13:02', '13:50', '19:30'], {
    final: true,
  });
  eq(
    'a second punch within 3 minutes is the same one',
    [four(d), d.flags, d.punchCount],
    [['10:30', '13:00', '13:50', '19:30'], [], 4],
  );
  eq('what became of each punch', uses(d), [
    'in',
    'duplicate',
    'lunch_start',
    'duplicate',
    'lunch_end',
    'out',
  ]);
  eq(
    '3 minutes to the second is still one punch',
    run(['10:30', '10:33']).punchCount,
    1,
  );
  eq('3 minutes and a second is two', run(['10:30', '10:33:01']).punchCount, 2);
  eq(
    'measured from the punch that was kept',
    run(['10:30', '10:32', '10:34']).punchCount,
    2,
  );
}

section('more than four punches');
{
  const six = run(['10:30', '13:00', '13:40', '16:00', '16:15', '19:30'], {
    final: true,
  });
  eq(
    'a second break of 15 minutes',
    [
      six.extraBreaks.map((b) => [clock(b.start), clock(b.end)]),
      six.breakMinutes,
      six.overrunMinutes,
    ],
    [[['16:00', '16:15']], 55, 0],
  );
  eq(
    'marked as extra, nothing to review',
    [six.flags, six.needsReview, six.status],
    [['EXTRA_PUNCHES'], false, 'COMPLETE'],
  );
  const over = run(['10:30', '13:00', '13:50', '16:00', '16:15', '19:30'], {
    final: true,
  });
  eq(
    'breaks add up: 50 and 15 are 5 over',
    [over.breakMinutes, over.overrunMinutes, over.status],
    [65, 5, 'LUNCH_OVERRUN'],
  );
  const five = run(['10:30', '13:00', '13:40', '16:00', '19:30'], {
    final: true,
  });
  eq(
    'five: one has no pair',
    [five.flags, five.needsReview, uses(five)],
    [
      ['UNPAIRED_PUNCH', 'EXTRA_PUNCHES'],
      true,
      ['in', 'lunch_start', 'lunch_end', 'unpaired', 'out'],
    ],
  );
  eq(
    'five: first in, last out',
    [clock(five.punchIn), clock(five.punchOut)],
    ['10:30', '19:30'],
  );
}

section('a punch that arrives late, and out of order');
{
  const before = run(['10:30', '13:50', '19:30'], { final: true });
  eq('before it: one is missing', before.flags, ['ONE_PUNCH_MISSING']);
  const after = run(
    [...punchesAt(['10:30', '13:50', '19:30']), { id: 'late', at: t('13:00') }],
    { final: true },
  );
  eq(
    'with it, wherever it stands in the list, the day is whole',
    [four(after), after.flags],
    [['10:30', '13:00', '13:50', '19:30'], []],
  );
}

section('before and after the first day of four punches');
{
  const sat = computeDay(
    punchesAt(['10:30', '13:00', '13:50', '19:30'], '2026-12-19'),
    policy,
    t('10:30', '2026-12-19'),
    null,
    t('21:00', '2026-12-19'),
    true,
    { dateKey: '2026-12-19' },
  );
  eq(
    '19 December: first punch in, last one out, as before',
    [
      sat.mode,
      clock(sat.punchIn),
      clock(sat.punchOut),
      sat.lunchStart,
      sat.flags,
    ],
    ['two_punch', '10:30', '19:30', null, []],
  );
  const two = computeDay(
    punchesAt(['10:30', '13:00'], '2026-12-20'),
    policy,
    null,
    null,
    t('16:00', '2026-12-20'),
    false,
    { dateKey: '2026-12-20' },
  );
  eq(
    '20 December: a second punch is still the way out',
    [two.mode, clock(two.punchOut)],
    ['two_punch', '13:00'],
  );
  eq(
    'not even a double tap is dropped there',
    computeDay(
      punchesAt(['10:30', '10:31'], '2026-12-20'),
      policy,
      null,
      null,
      t('16:00', '2026-12-20'),
      true,
      { dateKey: '2026-12-20' },
    ).punchCount,
    2,
  );
  eq(
    '21 December: the same two punches are in and lunch',
    [run(['10:30', '13:00']).mode, clock(run(['10:30', '13:00']).lunchStart)],
    ['four_punch', '13:00'],
  );
  eq(
    'two-punch settings never read lunch, whatever the date',
    run(['10:30', '13:00'], { policy: { mode: 'two_punch' } }).mode,
    'two_punch',
  );
}

section('midnight in India');
{
  const around = [
    { id: 'a', at: new Date('2026-12-20T18:29:59.000Z') }, // 20 Dec 23:59:59 IST
    { id: 'b', at: new Date('2026-12-20T18:30:00.000Z') }, // 21 Dec 00:00:00 IST
    { id: 'c', at: new Date('2026-12-21T18:29:59.000Z') }, // 21 Dec 23:59:59 IST
    { id: 'd', at: new Date('2026-12-21T18:30:00.000Z') }, // 22 Dec 00:00:00 IST
  ];
  const d = computeDay(around, policy, null, null, t('23:59'), true, {
    dateKey: DAY,
  });
  eq(
    'only what falls on the date in IST counts',
    d.punches.map((p) => p.id),
    ['b', 'c'],
  );
  eq(
    'and reads as IST',
    [clock(d.punchIn), clock(d.punchOut)],
    ['00:00', '23:59'],
  );
}

section('corrections');
{
  const added = run(['10:30', '13:00', '19:30'], {
    final: true,
    corrections: { added: [{ id: 'm1', at: t('13:45') }] },
  });
  eq(
    'an added punch completes the day',
    [four(added), added.flags, added.status],
    [['10:30', '13:00', '13:45', '19:30'], [], 'COMPLETE'],
  );
  eq(
    'and is marked as added by hand',
    added.punches.map((p) => p.source ?? 'device'),
    ['device', 'device', 'manual', 'device'],
  );
  const five = ['10:30', '13:00', '13:45', '15:00', '19:30'];
  const ignored = run(five, {
    final: true,
    corrections: { ignoredIds: ['p4'] },
  });
  eq(
    'an ignored punch does not count',
    [four(ignored), ignored.flags],
    [['10:30', '13:00', '13:45', '19:30'], []],
  );
  eq('but is still shown', uses(ignored), [
    'in',
    'lunch_start',
    'lunch_end',
    'ignored',
    'out',
  ]);
  eq(
    'every punch ignored: nobody came',
    run(['10:30'], { final: true, corrections: { ignoredIds: ['p1'] } }).status,
    'ABSENT',
  );
  eq(
    'an ignored punch does not hide the one after it',
    run(['10:30', '10:31'], { corrections: { ignoredIds: ['p1'] } }).punchIn,
    t('10:31'),
  );
}

section('the lunch rule switched off');
{
  const off = run(['10:30', '13:00', '15:00', '19:30'], {
    final: true,
    lunchRule: false,
  });
  eq(
    'a break of 2 hours is shown and never over',
    [off.breakMinutes, off.overrunMinutes, off.status],
    [120, 0, 'COMPLETE'],
  );
  eq('late still counts', run(['11:00'], { lunchRule: false }).lateMinutes, 30);
}

// ── Settings ────────────────────────────────────────────────────────────────
section('settings by date');
{
  const by = { at: new Date('2026-12-19T10:00:00Z') };
  const v1 = withVersion(emptyStore(), policy, by);
  eq(
    'before the first date: two punches',
    [policyFor(v1, '2026-12-20').mode, policyFor(v1, '2026-12-20').version],
    ['two_punch', 0],
  );
  eq(
    'from it on: four',
    [isFourPunch(v1, '2026-12-21'), isFourPunch(v1, '2027-03-01')],
    [true, true],
  );
  eq('first day of four punches', firstFourPunchDate(v1), '2026-12-21');
  const v2 = withVersion(
    v1,
    { ...policy, effectiveFrom: '2027-01-05', lunchAllowedMinutes: 45 },
    by,
  );
  eq(
    'a change holds from its own date',
    [
      policyFor(v2, '2027-01-04').lunchAllowedMinutes,
      policyFor(v2, '2027-01-05').lunchAllowedMinutes,
    ],
    [60, 45],
  );
  const v3 = withVersion(
    v2,
    { ...policy, effectiveFrom: '2027-01-02', lunchAllowedMinutes: 50 },
    by,
  );
  eq(
    'the newest change wins from its date on',
    [
      policyFor(v3, '2027-01-01').lunchAllowedMinutes,
      policyFor(v3, '2027-01-03').lunchAllowedMinutes,
      policyFor(v3, '2027-02-01').lunchAllowedMinutes,
    ],
    [60, 50, 50],
  );
  eq(
    'an organization with none keeps two punches',
    policyFor(readStore(undefined), '2030-01-01').mode,
    'two_punch',
  );
  eq(
    'what cannot be read is no policy',
    readStore({ versions: [{ mode: 'four_punch' }] }).versions,
    [],
  );
  eq(
    'a stored policy reads back the same',
    policyFor(readStore(JSON.parse(JSON.stringify(v1))), DAY)
      .summaryRecipientIds,
    ['1002', '1012'],
  );
}

section('settings an administrator can send');
{
  const ok = (input: Record<string, unknown>) =>
    checkPolicyInput(input, policy);
  eq('only what was sent changes', ok({ lunchAllowedMinutes: 45 }).fields, {
    ...policy,
    lunchAllowedMinutes: 45,
  });
  eq(
    'minutes must be whole and sensible',
    [
      ok({ lunchAllowedMinutes: -1 }).ok,
      ok({ lunchAllowedMinutes: 'x' }).ok,
      ok({ lateGraceMinutes: 2.5 }).ok,
    ],
    [false, false, false],
  );
  eq(
    'a time must be a time',
    [
      ok({ syncTime: '25:00' }).ok,
      ok({ syncTime: '4 PM' }).ok,
      ok({ syncTime: '15:45' }).ok,
    ],
    [false, false, true],
  );
  eq('there must be time to try again', ok({ syncTime: '16:25' }).ok, false);
  eq(
    'codes are trimmed and kept once',
    ok({ summaryRecipientIds: [' 1002', '1002', '1012 '] }).fields
      ?.summaryRecipientIds,
    ['1002', '1012'],
  );
  eq('a code is a code', ok({ summaryRecipientIds: ['1002; drop'] }).ok, false);
  eq('an unknown mode is refused', ok({ mode: 'three_punch' }).ok, false);
}

section('the lunch rule of one teacher, by date');
{
  const off = withLunchRule(
    emptyStore(),
    'u1',
    false,
    '2026-12-23',
    '2026-12-22',
  );
  eq(
    'off from today, not before, for nobody else',
    [
      lunchRuleApplies(off, 'u1', '2026-12-22'),
      lunchRuleApplies(off, 'u1', '2026-12-23'),
      lunchRuleApplies(off, 'u2', '2026-12-23'),
    ],
    [true, false, true],
  );
  const on = withLunchRule(off, 'u1', true, '2026-12-28', '2026-12-27');
  eq(
    'on again later: the days between stay off',
    [
      lunchRuleApplies(on, 'u1', '2026-12-27'),
      lunchRuleApplies(on, 'u1', '2026-12-28'),
    ],
    [false, true],
  );
  eq(
    'off and on the same day leaves no trace',
    withLunchRule(off, 'u1', true, '2026-12-23', '2026-12-22').lunchRuleOff,
    [],
  );
  eq(
    'the same switch twice changes nothing',
    withLunchRule(off, 'u1', false, '2026-12-24', '2026-12-23'),
    off,
  );
}

// ── Pay ─────────────────────────────────────────────────────────────────────
section('a lunch break never lowers what a day counts as');
{
  const rule = { ...SYSTEM_DEFAULT_RULE };
  const pay = (times: string[], o: Options = {}) => {
    const d = run(times, { final: true, ...o });
    const day = {
      lunchStart: d.lunchStart,
      lunchEnd: d.lunchEnd,
      netMinutes: d.netMinutes,
      fullDayWorkMinutes: policy.fullDayWorkMinutes,
    };
    return classifyDay(
      clock(d.punchIn),
      clock(d.punchOut),
      rule,
      workedTimeOf(day),
    );
  };
  eq(
    '9 hours with an hour of lunch: full day',
    pay(['10:30', '13:00', '14:00', '19:30']).attendanceStatus,
    'FULL_DAY',
  );
  eq(
    '9 hours with 2 hours of lunch: still a full day',
    pay(['10:30', '13:00', '15:00', '19:30']).attendanceStatus,
    'FULL_DAY',
  );
  eq(
    '8 h 45 with 45 minutes of lunch is 8 hours of work: full day',
    [
      pay(['10:30', '13:00', '13:45', '19:15']).attendanceStatus,
      pay(['10:30', '13:00', '13:45', '19:15']).deductionUnit,
    ],
    ['FULL_DAY', 0],
  );
  eq(
    'one minute less work: as before, ¼ day off',
    pay(['10:30', '13:00', '13:45', '19:14']).deductionUnit,
    0.25,
  );
  eq(
    '8 h 45 without lunch punches: as before',
    pay(['10:30', '19:15']).attendanceStatus,
    'PARTIAL_FULL_DAY',
  );
  eq(
    'a lunch with no end: as before',
    pay(['10:30', '13:00', '19:15']).attendanceStatus,
    'PARTIAL_FULL_DAY',
  );
  eq(
    'a short day stays short',
    pay(['10:30', '13:00', '13:30', '16:00']).attendanceStatus,
    'HALF_DAY',
  );
  eq(
    'every other caller gets what it always got',
    classifyDay('10:30', '19:15', rule),
    classifyDay('10:30', '19:15', rule, null),
  );
  const half = { ...rule, userType: 'half_time' as const };
  eq(
    'half-time staff are unchanged',
    classifyDay('10:30', '14:00', half, {
      netMinutes: 600,
      fullDayMinutes: 480,
    }).attendanceStatus,
    'HALF_DAY',
  );
}

// ── Texts ───────────────────────────────────────────────────────────────────
section('what a teacher is told');
{
  const row = (times: string[], o: Options = {}): DayRow => {
    const d = run(times, o);
    const asOf = t(o.asOf ?? '16:00');
    const until = d.lunchEnd ?? (d.lunchOpen ? asOf : null);
    return {
      userId: 'u1',
      name: 'Teacher',
      empCode: '1003',
      date: DAY,
      mode: 'four_punch',
      isFinal: Boolean(o.final),
      asOf: asOf.toISOString(),
      scheduledStart: o.start === null ? null : '10:30',
      scheduledEnd: '19:30',
      scheduleSource: 'shift',
      in: clock(d.punchIn),
      lunchStart: clock(d.lunchStart),
      lunchEnd: clock(d.lunchEnd),
      out: clock(d.punchOut),
      extraBreaks: d.extraBreaks.map((b) => ({
        start: clock(b.start) as string,
        end: clock(b.end) as string,
      })),
      lunchOpen: d.lunchOpen,
      lunchMinutes:
        d.lunchStart && until
          ? Math.ceil((until.getTime() - d.lunchStart.getTime()) / 60000)
          : null,
      breakMinutes: d.breakMinutes,
      lateMinutes: d.lateMinutes,
      overrunMinutes: d.overrunMinutes,
      grossMinutes: d.grossMinutes,
      netMinutes: d.netMinutes,
      status: d.status,
      needsReview: d.needsReview,
      flags: d.flags,
      suggestion: d.suggestion,
      onLeave: false,
      dayOff: false,
      lunchRule: true,
      notifiedAt: null,
    };
  };
  const told = (times: string[], o: Options = {}, onTime = true) =>
    teacherNotice(row(times, o), { notifyOnTimeTeachers: onTime });
  const said = (times: string[], o: Options = {}) => {
    const n = told(times, o);
    return n && `${n.title}: ${n.body}`;
  };
  eq('late and lunch over, in red', told(['10:42', '13:10', '14:25']), {
    title: 'Attendance today',
    body: 'Late by 12 min (in 10:42, scheduled 10:30). Lunch over by 15 min (1:10–2:25).',
    priority: 'high',
  });
  eq(
    'not back from lunch',
    said(['10:30', '14:40']),
    'Attendance today: Lunch started 2:40, not punched back in (80 min as of 4:00 PM).',
  );
  eq('all fine', told(['10:24', '13:10', '13:55']), {
    title: 'Attendance today',
    body: 'On time (in 10:24). Lunch 45 min.',
    priority: 'medium',
  });
  eq(
    'at lunch right now',
    said(['10:24', '15:40']),
    'Attendance today: On time (in 10:24). Lunch since 3:40.',
  );
  eq('no lunch yet', said(['10:24']), 'Attendance today: On time (in 10:24).');
  eq(
    'no shift that day',
    said(['12:05'], { start: null, end: null }),
    'Attendance today: In at 12:05.',
  );
  eq(
    'a punch without its pair',
    said(['10:24', '13:00', '13:40', '15:00', '15:50']),
    'Attendance today: One punch missing. Please contact the office.',
  );
  eq(
    'two breaks',
    said(['10:24', '13:00', '13:50', '15:00', '15:20', '15:55']),
    'Attendance today: Breaks over by 10 min (lunch 1:00–1:50 and 1 more break).',
  );
  eq('nobody who has not punched in', told([]), null);
  eq(
    'nothing for a fine day when the settings say so',
    told(['10:24'], {}, false),
    null,
  );
  eq(
    'a problem is told all the same',
    told(['10:42'], {}, false)?.body,
    'Late by 12 min (in 10:42, scheduled 10:30).',
  );
}

section('what the office is told');
{
  const counts = {
    teachers: 14,
    punchedIn: 13,
    late: 3,
    lunchOverrun: 2,
    notPunchedIn: 1,
    needsReview: 1,
    onLeave: 0,
  };
  eq('the day in one line', officeNotice(counts, t('16:00')), {
    title: 'Attendance as of 4:00 PM',
    body: '3 late, 2 lunch overrun, 1 not punched in, 1 needs review.',
    priority: 'high',
  });
  eq(
    'a retry says its own time',
    officeNotice(counts, t('16:10')).title,
    'Attendance as of 4:10 PM',
  );
  eq(
    'a day without problems',
    officeNotice(
      {
        ...counts,
        late: 0,
        lunchOverrun: 0,
        notPunchedIn: 0,
        needsReview: 0,
        onLeave: 1,
      },
      t('16:00'),
    ).body,
    'No problems. 13 punched in, 1 on leave.',
  );
  eq('the fetch failed', failureNotice('16:00', t('11:41')), {
    title: 'Attendance not fetched',
    body: 'Attendance could not be fetched from the server at 4:00 PM. No teacher notifications were sent. Last successful sync: Mon, 21 Dec, 11:41 AM.',
    priority: 'high',
  });
  eq(
    'and never worked before',
    failureNotice('16:00', null).body.endsWith(
      'Last successful sync: none on record.',
    ),
    true,
  );
}

section('setting it up (scripts/attendance-policy-seed.ts)');
{
  const fields = {
    ...POLICY_DEFAULTS,
    mode: 'four_punch' as const,
    effectiveFrom: '2026-12-21',
    summaryRecipientIds: ['1002', '1012'],
  };
  const at = new Date('2026-12-19T10:00:00Z');
  const staff = [
    { _id: 1, name: 'A', role: 'teacher', empCode: '1002' },
    { _id: 2, name: 'B', role: 'admin', empCode: '1012' },
    { _id: 3, name: 'C', role: 'teacher', empCode: '1003' },
    { _id: 4, name: 'D', role: 'teacher' },
  ];
  const plan = (users: SeedUser[], stored?: unknown) =>
    planPolicySeed(users, stored, fields, at);
  const good = plan(staff);
  eq('shows the name and role behind each code', good.recipients, [
    '1002  A, teacher',
    '1012  B, admin',
  ]);
  eq(
    'four punches from the 21st, two until then',
    [
      isFourPunch(good.store!, '2026-12-21'),
      isFourPunch(good.store!, '2026-12-20'),
    ],
    [true, false],
  );
  eq('names teachers whose punches cannot be matched', good.teachers, {
    total: 3,
    withoutCode: ['D'],
    sharedCodes: [],
  });
  eq(
    'run again: nothing to write',
    [plan(staff, good.store).store, plan(staff, good.store).alreadySet],
    [null, true],
  );
  eq(
    'a code nobody has: refused',
    [plan(staff.slice(0, 1)).refusals, plan(staff.slice(0, 1)).store],
    [['No member of staff has the code 1012.'], null],
  );
  eq(
    'a code two have: refused',
    plan([...staff, { _id: 5, name: 'E', role: 'teacher', empCode: '1002' }])
      .refusals,
    ['2 members of staff have the code 1002; it must be one.'],
  );
  eq(
    'a student with the code: refused',
    plan([staff[0], { _id: 5, name: 'S', role: 'student', empCode: '1012' }])
      .refusals,
    ['No member of staff has the code 1012.'],
  );
  eq(
    'an account refused or archived does not count',
    [
      plan([
        ...staff,
        { _id: 5, role: 'teacher', empCode: '1002', status: 'rejected' },
      ]).refusals,
      plan([
        ...staff,
        { _id: 5, role: 'teacher', empCode: '1002', archivedAt: at },
      ]).refusals,
    ],
    [[], []],
  );
  eq(
    'a code stored with a space: refused, it would not be found',
    plan([{ ...staff[0], empCode: '1002 ' }, staff[1]]).refusals.length,
    1,
  );
  eq(
    'settings already there stay, under the new ones',
    plan(staff, {
      versions: [{ ...POLICY_DEFAULTS, version: 4 }],
      lunchRuleOff: [{ userId: 'x', from: '2026-12-01' }],
    }).store?.versions.map((v) => v.version),
    [4, 5],
  );
}

console.log(`\n  ${checks - failures}/${checks} checks passed.\n`);
process.exit(failures ? 1 : 0);
