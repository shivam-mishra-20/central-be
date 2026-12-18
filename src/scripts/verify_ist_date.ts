/**
 * Regression checks for the IST date module (`src/utils/istDate.ts`).
 *
 *     npm run verify:ist-date
 *
 * No database. The checks run once per process timezone (UTC, India, New York
 * and UTC+14) in child processes, because the whole point of the module is
 * that the server's own timezone makes no difference. The cases sit on the
 * 00:00–05:30 IST window, where the UTC date is still the previous day, and on
 * month, year and leap-day ends.
 */
import { spawnSync } from 'child_process';
import {
  addDays,
  compareSlotToNow,
  dateKeyToUtcMidnight,
  eachDateKey,
  formatDateKey,
  hasSlotEnded,
  hasSlotStarted,
  isDateKey,
  istEndOfDay,
  istStartOfDay,
  isUtcMidnight,
  legacyDateKey,
  minutesToSlot,
  nowMinutesIST,
  parseDateInput,
  sessionPhase,
  slotPhase,
  slotToMinutes,
  toDateKey,
  todayKey,
  utcDateKey,
  weekdayOf,
} from '../utils/istDate';

const ZONES = ['UTC', 'Asia/Kolkata', 'America/New_York', 'Pacific/Kiritimati'];

let failures = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures += 1;
    console.log(`FAIL  ${name}\n      expected ${e}\n      actual   ${a}`);
  } else {
    console.log(`ok    ${name}`);
  }
}
function throws(name: string, fn: () => unknown) {
  try {
    fn();
    failures += 1;
    console.log(`FAIL  ${name}\n      expected a RangeError, got none`);
  } catch (error) {
    check(name, error instanceof RangeError, true);
  }
}
const at = (iso: string) => new Date(iso);

function runChecks() {
  // ── The 00:00–05:30 IST window ──────────────────────────────────────────
  check(
    '23:59:59.999 IST is still the 15th',
    toDateKey(at('2026-12-15T18:29:59.999Z')),
    '2026-12-15',
  );
  check(
    '00:00 IST is the 16th',
    toDateKey(at('2026-12-15T18:30:00.000Z')),
    '2026-12-16',
  );
  check(
    '00:00 IST reads 0 minutes',
    nowMinutesIST(at('2026-12-15T18:30:00.000Z')),
    0,
  );
  check(
    '05:29 IST is the 16th',
    toDateKey(at('2026-12-15T23:59:59.000Z')),
    '2026-12-16',
  );
  check(
    '…while its UTC date is the 15th',
    utcDateKey(at('2026-12-15T23:59:59.000Z')),
    '2026-12-15',
  );
  check(
    '05:30 IST is UTC midnight',
    toDateKey(at('2026-12-16T00:00:00.000Z')),
    '2026-12-16',
  );
  check(
    '05:30 IST reads 330 minutes',
    nowMinutesIST(at('2026-12-16T00:00:00.000Z')),
    330,
  );
  check(
    '09:30 IST reads 570 minutes',
    nowMinutesIST(at('2026-12-16T04:00:00.000Z')),
    570,
  );
  check(
    'todayKey takes an explicit now',
    todayKey(at('2026-12-15T20:00:00.000Z')),
    '2026-12-16',
  );

  // ── Month, year and leap-day ends ───────────────────────────────────────
  check(
    '31 Jan 23:59 IST',
    toDateKey(at('2026-01-31T18:29:59.999Z')),
    '2026-01-31',
  );
  check(
    '1 Feb 00:00 IST',
    toDateKey(at('2026-01-31T18:30:00.000Z')),
    '2026-02-01',
  );
  check(
    '31 Dec 23:59 IST',
    toDateKey(at('2026-12-31T18:29:59.999Z')),
    '2026-12-31',
  );
  check(
    '1 Jan 00:00 IST (new year in India, not yet in UTC)',
    toDateKey(at('2026-12-31T18:30:00.000Z')),
    '2027-01-01',
  );
  check(
    '1 Jan 05:00 IST',
    toDateKey(at('2026-12-31T23:30:00.000Z')),
    '2027-01-01',
  );
  check(
    'leap day 2028 starts at 18:30 UTC on the 28th',
    toDateKey(at('2028-02-28T18:30:00.000Z')),
    '2028-02-29',
  );
  check(
    '1 Mar 2028 after the leap day',
    toDateKey(at('2028-02-29T18:30:00.000Z')),
    '2028-03-01',
  );
  check(
    '1 Mar 2027 (no leap day)',
    toDateKey(at('2027-02-28T18:30:00.000Z')),
    '2027-03-01',
  );

  // ── Weekdays ────────────────────────────────────────────────────────────
  check('2026-12-16 is a Wednesday', weekdayOf('2026-12-16'), 3);
  check('2026-12-20 is a Sunday', weekdayOf('2026-12-20'), 0);
  check('2027-01-01 is a Friday', weekdayOf('2027-01-01'), 5);
  check('2028-02-29 is a Tuesday', weekdayOf('2028-02-29'), 2);
  const mondayEarly = at('2026-12-20T18:45:00.000Z'); // Mon 21 Dec, 00:15 IST
  check(
    '00:15 IST Monday is a Monday in IST',
    weekdayOf(toDateKey(mondayEarly)),
    1,
  );
  check('…though its UTC weekday is Sunday', mondayEarly.getUTCDay(), 0);

  // ── Day arithmetic ──────────────────────────────────────────────────────
  check('addDays over a year end', addDays('2026-12-31', 1), '2027-01-01');
  check(
    'addDays back over a month end',
    addDays('2027-03-01', -1),
    '2027-02-28',
  );
  check(
    'addDays back onto a leap day',
    addDays('2028-03-01', -1),
    '2028-02-29',
  );
  check('addDays by a week', addDays('2026-12-28', 7), '2027-01-04');
  check(
    'eachDateKey across a year end',
    eachDateKey('2026-12-30', '2027-01-02'),
    ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'],
  );
  check(
    'eachDateKey reversed is empty',
    eachDateKey('2027-01-02', '2026-12-30'),
    [],
  );
  throws('eachDateKey refuses a runaway range', () =>
    eachDateKey('2020-01-01', '2026-01-01'),
  );

  // ── IST day bounds agree with Intl ──────────────────────────────────────
  check(
    'istStartOfDay(1 Jan)',
    istStartOfDay('2027-01-01').toISOString(),
    '2026-12-31T18:30:00.000Z',
  );
  check(
    'istEndOfDay(31 Dec)',
    istEndOfDay('2026-12-31').toISOString(),
    '2026-12-31T18:29:59.999Z',
  );
  for (const key of [
    '2026-12-16',
    '2027-01-01',
    '2026-03-01',
    '2028-02-29',
    '2026-10-25',
    '2026-03-29',
  ]) {
    const start = istStartOfDay(key);
    check(`bounds of ${key}: start is that day`, toDateKey(start), key);
    check(`bounds of ${key}: start reads 00:00`, nowMinutesIST(start), 0);
    check(
      `bounds of ${key}: the ms before is the day before`,
      toDateKey(new Date(start.getTime() - 1)),
      addDays(key, -1),
    );
    check(
      `bounds of ${key}: end is that day`,
      toDateKey(istEndOfDay(key)),
      key,
    );
    check(
      `bounds of ${key}: the ms after is the next day`,
      toDateKey(new Date(istEndOfDay(key).getTime() + 1)),
      addDays(key, 1),
    );
  }

  // ── Stored `date` values (legacy field) ─────────────────────────────────
  check(
    'dateKeyToUtcMidnight matches new Date("YYYY-MM-DD")',
    dateKeyToUtcMidnight('2026-12-16').getTime(),
    new Date('2026-12-16').getTime(),
  );
  check(
    'UTC midnight row → its date',
    legacyDateKey(at('2026-12-16T00:00:00.000Z')),
    '2026-12-16',
  );
  check(
    'IST-midnight row (18:30Z the day before) → the day meant',
    legacyDateKey(at('2026-12-15T18:30:00.000Z')),
    '2026-12-16',
  );
  check(
    'isUtcMidnight yes',
    isUtcMidnight(at('2026-12-16T00:00:00.000Z')),
    true,
  );
  check(
    'isUtcMidnight no (18:30Z)',
    isUtcMidnight(at('2026-12-15T18:30:00.000Z')),
    false,
  );
  check(
    'isUtcMidnight no (1 ms past)',
    isUtcMidnight(at('2026-12-16T00:00:00.001Z')),
    false,
  );

  check('formatDateKey en-IN', formatDateKey('2026-12-16'), '16/12/2026');
  check(
    'formatDateKey on a year end',
    formatDateKey('2026-12-31'),
    '31/12/2026',
  );
  check(
    'formatDateKey with options',
    formatDateKey('2027-01-01', 'en-IN', { day: 'numeric', month: 'short' }),
    '1 Jan',
  );
  throws('formatDateKey refuses a non-date', () => formatDateKey('2026-02-30'));

  // ── Validation ──────────────────────────────────────────────────────────
  check('isDateKey: real date', isDateKey('2026-12-16'), true);
  check('isDateKey: leap day 2028', isDateKey('2028-02-29'), true);
  check('isDateKey: no leap day 2026', isDateKey('2026-02-29'), false);
  check('isDateKey: month 13', isDateKey('2026-13-01'), false);
  check('isDateKey: day 00', isDateKey('2026-12-00'), false);
  check('isDateKey: unpadded', isDateKey('2026-1-01'), false);
  check('isDateKey: padded with a space', isDateKey(' 2026-12-16'), false);
  check('isDateKey: a timestamp', isDateKey('2026-12-16T00:00:00.000Z'), false);
  check('isDateKey: not a string', isDateKey(20261216), false);
  throws('weekdayOf refuses a non-date', () => weekdayOf('16/12/2026'));
  throws('addDays refuses an impossible date', () => addDays('2026-02-30', 1));
  throws('toDateKey refuses an invalid Date', () => toDateKey(new Date(NaN)));

  // ── Client input ────────────────────────────────────────────────────────
  check(
    'parseDateInput: a key as written',
    parseDateInput('2026-12-16'),
    '2026-12-16',
  );
  check('parseDateInput: trims', parseDateInput(' 2026-12-16 '), '2026-12-16');
  check(
    'parseDateInput: old client, device midnight in India',
    parseDateInput('2026-12-15T18:30:00.000Z'),
    '2026-12-16',
  );
  check(
    'parseDateInput: UTC midnight instant',
    parseDateInput('2026-12-16T00:00:00.000Z'),
    '2026-12-16',
  );
  check(
    'parseDateInput: explicit +05:30',
    parseDateInput('2026-12-16T09:00:00+05:30'),
    '2026-12-16',
  );
  check(
    'parseDateInput: an evening in New York is the next day in India',
    parseDateInput('2026-12-16T23:30:00-05:00'),
    '2026-12-17',
  );
  check(
    'parseDateInput: no zone → the date as written',
    parseDateInput('2026-12-16T23:30:00'),
    '2026-12-16',
  );
  check(
    'parseDateInput: a Date → its IST date',
    parseDateInput(at('2026-12-15T19:00:00.000Z')),
    '2026-12-16',
  );
  check('parseDateInput: impossible date', parseDateInput('2026-02-30'), null);
  check('parseDateInput: garbage', parseDateInput('next tuesday'), null);
  check('parseDateInput: empty', parseDateInput(''), null);
  check('parseDateInput: invalid Date', parseDateInput(new Date(NaN)), null);
  check('parseDateInput: a number', parseDateInput(1765843200000), null);

  // ── Slots against the IST clock ─────────────────────────────────────────
  check('slotToMinutes 09:30', slotToMinutes('09:30'), 570);
  check('slotToMinutes 9:30', slotToMinutes('9:30'), 570);
  check('slotToMinutes 00:00', slotToMinutes('00:00'), 0);
  check('slotToMinutes 23:59', slotToMinutes('23:59'), 1439);
  check('slotToMinutes 24:00', slotToMinutes('24:00'), null);
  check('slotToMinutes 12:60', slotToMinutes('12:60'), null);
  check('slotToMinutes 0930', slotToMinutes('0930'), null);
  check('slotToMinutes empty', slotToMinutes(''), null);
  check('minutesToSlot 570', minutesToSlot(570), '09:30');
  check('minutesToSlot 0', minutesToSlot(0), '00:00');

  const nineThirty = at('2026-12-16T04:00:00.000Z'); // 09:30 IST
  check('compareSlotToNow earlier', compareSlotToNow('09:00', nineThirty), -1);
  check(
    'compareSlotToNow same minute',
    compareSlotToNow('09:30', nineThirty),
    0,
  );
  check('compareSlotToNow later', compareSlotToNow('10:00', nineThirty), 1);
  check(
    'compareSlotToNow malformed',
    compareSlotToNow('soon', nineThirty),
    null,
  );
  check(
    'hasSlotStarted at the minute',
    hasSlotStarted('09:30', nineThirty),
    true,
  );
  check('hasSlotStarted before', hasSlotStarted('09:31', nineThirty), false);
  check(
    'hasSlotEnded at the end minute',
    hasSlotEnded('09:30', nineThirty),
    true,
  );
  check(
    'slotPhase ongoing',
    slotPhase('09:00', '10:00', nineThirty),
    'ongoing',
  );
  check(
    'slotPhase starts this minute',
    slotPhase('09:30', '10:30', nineThirty),
    'ongoing',
  );
  check(
    'slotPhase ended this minute',
    slotPhase('08:30', '09:30', nineThirty),
    'completed',
  );
  check(
    'slotPhase upcoming',
    slotPhase('10:00', '11:00', nineThirty),
    'upcoming',
  );
  check(
    'slotPhase zero-length → one hour',
    slotPhase('09:00', '09:00', nineThirty),
    'ongoing',
  );
  check(
    'slotPhase malformed start',
    slotPhase('nine', '10:00', nineThirty),
    null,
  );

  const justAfterMidnight = at('2026-12-15T18:40:00.000Z'); // 00:10 IST on the 16th
  check(
    'sessionPhase: earlier date is completed',
    sessionPhase('2026-12-15', '23:00', '23:59', justAfterMidnight),
    'completed',
  );
  check(
    'sessionPhase: later date is upcoming',
    sessionPhase('2026-12-17', '00:00', '01:00', justAfterMidnight),
    'upcoming',
  );
  check(
    'sessionPhase: 00:00–01:00 on the 16th is ongoing at 00:10 IST (UTC date is still the 15th)',
    sessionPhase('2026-12-16', '00:00', '01:00', justAfterMidnight),
    'ongoing',
  );
}

const zone = process.env.IST_DATE_CHILD;
if (zone) {
  const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
  console.log(
    `── process timezone: ${zone} (Intl reports ${resolved}, offset ${-new Date('2026-12-16T00:00:00Z').getTimezoneOffset()} min)`,
  );
  runChecks();
  if (failures > 0) {
    console.log(`\n${failures} check(s) failed under TZ=${zone}.`);
    process.exit(1);
  }
  console.log(`\nAll IST date checks passed under TZ=${zone}.`);
} else {
  let failedZones = 0;
  for (const tz of ZONES) {
    const tsNode = require.resolve('ts-node/dist/bin');
    const result = spawnSync(
      process.execPath,
      [tsNode, '--transpile-only', __filename],
      {
        env: { ...process.env, TZ: tz, IST_DATE_CHILD: tz },
        encoding: 'utf8',
      },
    );
    process.stdout.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    if (result.status !== 0) failedZones += 1;
  }
  if (failedZones > 0) {
    console.log(
      `\nIST date checks FAILED in ${failedZones} of ${ZONES.length} process timezones.`,
    );
    process.exit(1);
  }
  console.log(
    `\nIST date checks passed in all ${ZONES.length} process timezones: ${ZONES.join(', ')}.`,
  );
}
