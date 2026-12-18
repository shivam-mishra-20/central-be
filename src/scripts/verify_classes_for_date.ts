/**
 * Regression checks for "which classes run on this date"
 * (`services/schedule/classesForDate.ts`) and for /live's current/next pick.
 *
 *     npm run verify:classes-for-date
 *
 * No database. `find` / `findOne` of Schedule and ScheduleDay are replaced by a
 * small in-memory evaluator that runs the helper's REAL queries against
 * hand-built rows, so the checks cover the query shape (tenancy, dateKey, the
 * legacy `date` fallback, filters) as well as the rules applied afterwards.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the in-memory stand-in for
   Mongo below evaluates untyped documents and query objects. */
process.env.TENANT_ENFORCEMENT = 'warn';
delete process.env.LEGACY_DATA_ORG_ID;
delete process.env.ORG_ID;

import Schedule from '../models/Schedule';
import ScheduleDay from '../models/ScheduleDay';
import {
  customDateFields,
  customRowDateKey,
  dateHasDailySchedule,
  endBoundaryKey,
  getClassesForDate,
  getClassesForDateRange,
  loadLiveSchedule,
  pickClassesForDate,
  pickLiveClasses,
  startBoundaryKey,
  weeklyRowAppliesOn,
} from '../services/schedule/classesForDate';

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

// ── A tiny Mongo-query evaluator (only the operators the helper emits) ──────
type Doc = Record<string, any>;

function valuesAt(doc: Doc, path: string): any[] {
  const value = doc[path];
  return Array.isArray(value) ? value : [value];
}
function equals(a: any, b: any): boolean {
  if (a instanceof Date && b instanceof Date)
    return a.getTime() === b.getTime();
  return a === b;
}
function cmp(a: any, b: any): number {
  const x = a instanceof Date ? a.getTime() : a;
  const y = b instanceof Date ? b.getTime() : b;
  return x < y ? -1 : x > y ? 1 : 0;
}
function matchesField(doc: Doc, path: string, cond: any): boolean {
  const raw = doc[path];
  const present = raw !== undefined && raw !== null;
  if (cond === null) return !present;
  if (cond instanceof RegExp)
    return valuesAt(doc, path).some(
      (v) => typeof v === 'string' && cond.test(v),
    );
  if (typeof cond !== 'object' || cond instanceof Date) {
    return valuesAt(doc, path).some((v) => equals(v, cond));
  }
  return Object.entries(cond).every(([op, arg]: [string, any]) => {
    switch (op) {
      case '$in':
        return arg.some((x: any) =>
          x === null ? !present : valuesAt(doc, path).some((v) => equals(v, x)),
        );
      case '$ne':
        return arg === null
          ? present
          : !valuesAt(doc, path).some((v) => equals(v, arg));
      case '$exists':
        return arg ? raw !== undefined : raw === undefined;
      case '$gte':
        return present && cmp(raw, arg) >= 0;
      case '$lte':
        return present && cmp(raw, arg) <= 0;
      case '$size':
        return Array.isArray(raw) && raw.length === arg;
      default:
        throw new Error(`fake model: unsupported operator ${op}`);
    }
  });
}
function matches(doc: Doc, query: Doc): boolean {
  return Object.entries(query).every(([key, cond]) => {
    if (key === '$and') return (cond as Doc[]).every((q) => matches(doc, q));
    if (key === '$or') return (cond as Doc[]).some((q) => matches(doc, q));
    return matchesField(doc, key, cond);
  });
}

let rows: Doc[] = [];
/** ScheduleDay rows. None, unless a check is about publishing. */
let days: Doc[] = [];
const queries: Doc[] = [];
function chain(result: () => any) {
  const self: any = {
    select: () => self,
    sort: () => self,
    lean: async () => result(),
  };
  return self;
}
for (const [model, stored] of [
  [Schedule, () => rows],
  [ScheduleDay, () => days],
] as [any, () => Doc[]][]) {
  model.find = (query: Doc) => {
    queries.push(query);
    return chain(() =>
      stored()
        .filter((row) => matches(row, query))
        .map((row) => ({ ...row })),
    );
  };
  model.findOne = (query: Doc) => {
    queries.push(query);
    return chain(() => stored().find((row) => matches(row, query)) ?? null);
  };
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// Wednesday 16 Dec 2026. Tuesday is the 15th, Thursday the 17th.
const ORG = 'org-1';
const OTHER = 'org-2';
const WED = 3;
const TUE = 2;

let seq = 0;
const weekly = (over: Doc): Doc => ({
  _id: `w${++seq}`,
  orgId: ORG,
  scheduleType: 'regular',
  type: 'class',
  isActive: true,
  subject: 'Physics',
  classLevel: '11',
  batch: 'A',
  batches: ['A'],
  roomNumber: 1,
  teacherId: 't-physics',
  startTimeSlot: '09:00',
  endTimeSlot: '10:00',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});
const daily = (over: Doc): Doc => ({
  _id: `d${++seq}`,
  orgId: ORG,
  scheduleType: 'custom',
  type: 'class',
  isActive: true,
  subject: 'Maths',
  classLevel: '11',
  batch: 'A',
  batches: ['A'],
  roomNumber: 2,
  teacherId: 't-maths',
  startTimeSlot: '09:00',
  endTimeSlot: '10:00',
  createdAt: new Date('2026-12-10T00:00:00Z'),
  ...over,
});
const ids = (list: Doc[]) => list.map((row) => row._id);

const baseRows: Doc[] = [
  // Weekly Wednesday rows, with every window case.
  weekly({ _id: 'wed-physics', dayOfWeek: WED }),
  weekly({
    _id: 'wed-chem-12',
    dayOfWeek: WED,
    subject: 'Chemistry',
    classLevel: 'Class 12',
    batch: 'B',
    batches: ['B'],
    roomNumber: 5,
    teacherId: 't-chem',
    startTimeSlot: '11:00',
    endTimeSlot: '12:00',
  }),
  weekly({
    _id: 'wed-future',
    dayOfWeek: WED,
    effectiveFrom: new Date('2026-12-17T00:00:00Z'),
  }),
  weekly({
    _id: 'wed-ended',
    dayOfWeek: WED,
    effectiveTo: new Date('2026-12-15T23:59:59.999Z'),
  }),
  // Retired by the old DELETE on a UTC server, "end of the 16th": still covers the 16th.
  weekly({
    _id: 'wed-ends-today-utc',
    dayOfWeek: WED,
    startTimeSlot: '15:00',
    endTimeSlot: '16:00',
    isActive: false,
    effectiveTo: new Date('2026-12-16T23:59:59.999Z'),
  }),
  // Created after the date: live screens still show it, history does not count it.
  weekly({
    _id: 'wed-created-later',
    dayOfWeek: WED,
    startTimeSlot: '13:00',
    endTimeSlot: '14:00',
    createdAt: new Date('2026-12-20T05:00:00Z'),
  }),
  weekly({ _id: 'wed-inactive', dayOfWeek: WED, isActive: false }),
  weekly({ _id: 'wed-other-org', dayOfWeek: WED, orgId: OTHER }),
  // Tuesday rows: what a UTC reading of 00:10 IST Wednesday would wrongly pick.
  weekly({
    _id: 'tue-midnight',
    dayOfWeek: TUE,
    startTimeSlot: '00:00',
    endTimeSlot: '01:00',
  }),
  // Thursday rows for the range check.
  weekly({ _id: 'thu-physics', dayOfWeek: 4 }),
];

// ── Pure pieces ─────────────────────────────────────────────────────────────
check(
  'customDateFields keeps date at UTC midnight',
  customDateFields('2026-12-16').date.toISOString(),
  '2026-12-16T00:00:00.000Z',
);
check(
  'customRowDateKey prefers dateKey',
  customRowDateKey({
    dateKey: '2026-12-16',
    date: new Date('2026-12-01T00:00:00Z'),
  }),
  '2026-12-16',
);
check(
  'customRowDateKey: legacy UTC midnight',
  customRowDateKey({ date: new Date('2026-12-16T00:00:00Z') }),
  '2026-12-16',
);
check(
  'customRowDateKey: legacy device midnight in India',
  customRowDateKey({ date: new Date('2026-12-15T18:30:00Z') }),
  '2026-12-16',
);
check('customRowDateKey: nothing usable', customRowDateKey({}), null);

check(
  'end: old DELETE on a UTC server (23:59:59.999Z) → that UTC day',
  endBoundaryKey(new Date('2026-12-16T23:59:59.999Z')),
  '2026-12-16',
);
check(
  'end: IST end of day (18:29:59.999Z) → that day',
  endBoundaryKey(new Date('2026-12-16T18:29:59.999Z')),
  '2026-12-16',
);
check(
  'end: "YYYY-MM-DD" stored as UTC midnight → that day',
  endBoundaryKey(new Date('2026-12-16T00:00:00Z')),
  '2026-12-16',
);
check(
  'end: device midnight in India (18:30Z the day before) → the day meant',
  endBoundaryKey(new Date('2026-12-15T18:30:00Z')),
  '2026-12-16',
);
check('end: absent → open', endBoundaryKey(undefined), null);
check(
  'start: device midnight in India → the day meant',
  startBoundaryKey(new Date('2026-12-15T18:30:00Z')),
  '2026-12-16',
);
check(
  'start: created 02:00 IST on the 16th (20:30Z on the 15th) → the 16th',
  startBoundaryKey(new Date('2026-12-15T20:30:00Z')),
  '2026-12-16',
);

const createdLater = {
  isActive: true,
  createdAt: new Date('2026-12-20T05:00:00Z'),
};
check(
  'live mode ignores createdAt',
  weeklyRowAppliesOn(createdLater, '2026-12-16', 'live'),
  true,
);
check(
  'history mode starts at createdAt',
  weeklyRowAppliesOn(createdLater, '2026-12-16', 'history'),
  false,
);
const retired = {
  isActive: false,
  effectiveTo: new Date('2026-12-16T18:29:59.999Z'),
};
check(
  'live mode hides a retired slot',
  weeklyRowAppliesOn(retired, '2026-12-16', 'live'),
  false,
);
check(
  'history mode counts a retired slot up to its end',
  weeklyRowAppliesOn(retired, '2026-12-16', 'history'),
  true,
);
check(
  'history mode stops after its end',
  weeklyRowAppliesOn(retired, '2026-12-17', 'history'),
  false,
);
check(
  'history mode skips a retired slot with no end',
  weeklyRowAppliesOn({ isActive: false }, '2026-12-16', 'history'),
  false,
);

const picked = pickClassesForDate({
  dateKey: '2026-12-16',
  hasDailySchedule: true,
  customRows: [
    daily({ _id: 'p1', dateKey: '2026-12-16' }),
    daily({ _id: 'p2', dateKey: '2026-12-17' }),
  ],
  weeklyRows: [weekly({ _id: 'p3', dayOfWeek: WED })],
});
check(
  'pick: a daily date takes only its own custom rows',
  [picked.source, ids(picked.classes)],
  ['daily', ['p1']],
);

check(
  'pickLiveClasses at 09:30',
  (() => {
    const { currentClass, nextClass } = pickLiveClasses(
      [
        daily({ _id: 'b', startTimeSlot: '10:00', endTimeSlot: '11:00' }),
        daily({ _id: 'a', startTimeSlot: '09:00', endTimeSlot: '10:00' }),
      ],
      570,
    );
    return [currentClass?._id, nextClass?._id];
  })(),
  ['a', 'b'],
);
check(
  'pickLiveClasses: a class ending this minute is over',
  pickLiveClasses(
    [daily({ _id: 'a', startTimeSlot: '08:30', endTimeSlot: '09:30' })],
    570,
  ).currentClass,
  null,
);

// ── The model keeps dateKey and date in step (pre-validate hook) ────────────
async function modelHook() {
  const base = {
    subject: 'Maths',
    classLevel: '11',
    roomNumber: 1,
    startTimeSlot: '09:00',
    endTimeSlot: '10:00',
    createdBy: '64b000000000000000000001',
  };
  const validated = async (fields: Record<string, unknown>) => {
    const doc: any = new Schedule({ ...base, ...fields });
    try {
      await doc.validate();
      return {
        dateKey: doc.dateKey ?? null,
        date: doc.date ? doc.date.toISOString() : null,
      };
    } catch (error: any) {
      return {
        error:
          Object.keys(error?.errors ?? {}).join(',') || String(error?.message),
      };
    }
  };
  check(
    'hook: date "YYYY-MM-DD" → dateKey',
    await validated({ scheduleType: 'custom', date: '2026-12-16' }),
    {
      dateKey: '2026-12-16',
      date: '2026-12-16T00:00:00.000Z',
    },
  );
  check(
    'hook: dateKey only → date at UTC midnight',
    await validated({ scheduleType: 'custom', dateKey: '2026-12-31' }),
    {
      dateKey: '2026-12-31',
      date: '2026-12-31T00:00:00.000Z',
    },
  );
  check(
    'hook: device midnight in India → its IST day',
    await validated({
      scheduleType: 'custom',
      date: new Date('2026-12-15T18:30:00Z'),
    }),
    { dateKey: '2026-12-16', date: '2026-12-15T18:30:00.000Z' },
  );
  check(
    'hook: both given → dateKey wins, date follows',
    await validated({
      scheduleType: 'custom',
      dateKey: '2026-12-16',
      date: new Date('2026-12-01T00:00:00Z'),
    }),
    { dateKey: '2026-12-16', date: '2026-12-16T00:00:00.000Z' },
  );
  check(
    'hook: weekly rows carry no dateKey',
    await validated({
      scheduleType: 'regular',
      dayOfWeek: 3,
      dateKey: '2026-12-16',
    }),
    {
      dateKey: null,
      date: null,
    },
  );
  check(
    'hook: impossible dateKey is refused',
    await validated({ scheduleType: 'custom', dateKey: '2026-02-30' }),
    {
      error: 'dateKey',
    },
  );
}

// ── Loaded through the real queries ─────────────────────────────────────────
async function main() {
  await modelHook();

  // 1. A date WITHOUT daily rows gets the weekly timetable.
  rows = [...baseRows];
  let day = await getClassesForDate({ orgId: ORG, dateKey: '2026-12-16' });
  check('no daily rows → weekly', day.source, 'weekly');
  check('weekday is Wednesday', day.weekday, WED);
  check(
    'weekly rows that apply on the 16th, in time order (window, retired, other org, inactive excluded)',
    ids(day.classes),
    ['wed-physics', 'wed-chem-12', 'wed-created-later'],
  );

  const history = await getClassesForDate({
    orgId: ORG,
    dateKey: '2026-12-16',
    mode: 'history',
  });
  check(
    'history mode: retired-on-the-day counts, created-later does not',
    ids(history.classes),
    ['wed-physics', 'wed-chem-12', 'wed-ends-today-utc'],
  );

  // 2. A date WITH daily rows gets only the daily rows.
  rows = [
    ...baseRows,
    daily({
      _id: 'd-maths',
      dateKey: '2026-12-16',
      date: new Date('2026-12-16T00:00:00Z'),
      startTimeSlot: '10:00',
      endTimeSlot: '11:00',
    }),
    // Written before dateKey existed, from a device's local midnight in India.
    daily({
      _id: 'd-legacy-ist',
      date: new Date('2026-12-15T18:30:00Z'),
      subject: 'Biology',
      startTimeSlot: '09:00',
      endTimeSlot: '10:00',
    }),
    // Written before dateKey existed, from a "YYYY-MM-DD" string.
    daily({
      _id: 'd-legacy-utc',
      date: new Date('2026-12-16T00:00:00Z'),
      subject: 'English',
      classLevel: '12',
      batch: 'B',
      batches: ['B'],
      startTimeSlot: '12:00',
      endTimeSlot: '13:00',
    }),
    daily({ _id: 'd-cleared', dateKey: '2026-12-16', isActive: false }),
    daily({ _id: 'd-next-day', dateKey: '2026-12-17' }),
    daily({ _id: 'd-other-org', dateKey: '2026-12-16', orgId: OTHER }),
  ];
  day = await getClassesForDate({ orgId: ORG, dateKey: '2026-12-16' });
  check('daily rows → daily', day.source, 'daily');
  check(
    "only that date's active daily rows, legacy rows included, no weekly rows",
    ids(day.classes),
    ['d-legacy-ist', 'd-maths', 'd-legacy-utc'],
  );
  check(
    'dateHasDailySchedule yes',
    await dateHasDailySchedule({ orgId: ORG, dateKey: '2026-12-16' }),
    true,
  );
  check(
    'dateHasDailySchedule is per organization (org-2 has none on the 17th)',
    await dateHasDailySchedule({ orgId: OTHER, dateKey: '2026-12-17' }),
    false,
  );

  // The decision is organization-wide: a class missing from the daily
  // schedule gets nothing, not its weekly slot.
  const class12 = await getClassesForDate({
    orgId: ORG,
    dateKey: '2026-12-16',
    filters: { classLevel: 'Class 12' },
  });
  check(
    'filter on a daily date stays daily',
    [class12.source, ids(class12.classes)],
    ['daily', ['d-legacy-utc']],
  );
  const noChem = await getClassesForDate({
    orgId: ORG,
    dateKey: '2026-12-16',
    filters: { teacherId: 't-chem' },
  });
  check(
    'a teacher absent from the daily schedule gets no weekly class',
    [noChem.source, ids(noChem.classes)],
    ['daily', []],
  );

  // Another organization's daily rows do not switch this one to daily.
  rows = [
    ...baseRows,
    daily({ _id: 'x', orgId: OTHER, dateKey: '2026-12-16' }),
  ];
  day = await getClassesForDate({ orgId: ORG, dateKey: '2026-12-16' });
  check(
    "another org's daily rows are invisible",
    [day.source, ids(day.classes)],
    ['weekly', ['wed-physics', 'wed-chem-12', 'wed-created-later']],
  );

  // 3. Filters on weekly rows.
  rows = [...baseRows];
  const f = async (filters: any) =>
    ids(
      (await getClassesForDate({ orgId: ORG, dateKey: '2026-12-16', filters }))
        .classes,
    );
  check(
    'filter classLevel "12" matches a row saved as "Class 12"',
    await f({ classLevel: '12' }),
    ['wed-chem-12'],
  );
  check('filter batch matches batches[]', await f({ batch: 'B' }), [
    'wed-chem-12',
  ]);
  check('filter teacherId', await f({ teacherId: ['t-chem'] }), [
    'wed-chem-12',
  ]);
  check('filter room', await f({ room: '5' }), ['wed-chem-12']);
  check('filter teacherId [] matches nothing', await f({ teacherId: [] }), []);

  // fallbackMatch is tried for weekly rows only, when match finds none.
  day = await getClassesForDate({
    orgId: ORG,
    dateKey: '2026-12-16',
    match: { batch: 'Z' },
    fallbackMatch: { batch: 'B' },
  });
  check(
    'fallbackMatch used when match finds no weekly rows',
    ids(day.classes),
    ['wed-chem-12'],
  );

  // 4. A range decides each date on its own.
  rows = [
    ...baseRows,
    daily({
      _id: 'd-thu',
      dateKey: '2026-12-17',
      startTimeSlot: '08:00',
      endTimeSlot: '09:00',
    }),
  ];
  const range = await getClassesForDateRange({
    orgId: ORG,
    fromKey: '2026-12-15',
    toKey: '2026-12-17',
  });
  check(
    'range: Tue weekly, Wed weekly, Thu daily',
    range.map((d) => [d.dateKey, d.source, ids(d.classes)]),
    [
      ['2026-12-15', 'weekly', ['tue-midnight']],
      [
        '2026-12-16',
        'weekly',
        ['wed-physics', 'wed-chem-12', 'wed-created-later'],
      ],
      ['2026-12-17', 'daily', ['d-thu']],
    ],
  );

  // 5. Published days (ScheduleDay). The checks above are dates whose classes
  //    were saved before days were published as such; they count as published.
  days = [
    // Published with no classes: no weekly fallback.
    { orgId: ORG, dateKey: '2026-12-16', status: 'published' },
    // A draft is not a schedule yet.
    { orgId: ORG, dateKey: '2026-12-15', status: 'draft' },
  ];
  const decided = await getClassesForDateRange({
    orgId: ORG,
    fromKey: '2026-12-15',
    toKey: '2026-12-17',
  });
  check(
    'a drafted date stays weekly; one published empty has no classes',
    decided.map((d) => [d.dateKey, d.source, ids(d.classes)]),
    [
      ['2026-12-15', 'weekly', ['tue-midnight']],
      ['2026-12-16', 'daily', []],
      ['2026-12-17', 'daily', ['d-thu']],
    ],
  );
  const empty = await getClassesForDate({ orgId: ORG, dateKey: '2026-12-16' });
  check(
    'and the same asked one date at a time',
    [empty.source, empty.classes],
    ['daily', []],
  );
  check(
    "another organization's published day is not this one's",
    await dateHasDailySchedule({ orgId: OTHER, dateKey: '2026-12-16' }),
    false,
  );
  days = [];

  // 6. /live: current and next class by the IST clock.
  rows = [
    ...baseRows,
    daily({
      _id: 'live-midnight',
      dateKey: '2026-12-16',
      startTimeSlot: '00:00',
      endTimeSlot: '01:00',
    }),
    daily({
      _id: 'live-0900',
      dateKey: '2026-12-16',
      startTimeSlot: '09:00',
      endTimeSlot: '10:00',
    }),
    daily({
      _id: 'live-1000',
      dateKey: '2026-12-16',
      startTimeSlot: '10:00',
      endTimeSlot: '11:00',
    }),
  ];
  // 00:10 IST on Wednesday the 16th is still 18:40 UTC on Tuesday the 15th.
  let live = await loadLiveSchedule({
    orgId: ORG,
    now: new Date('2026-12-15T18:40:00Z'),
  });
  check(
    'live at 00:10 IST: the IST date',
    [live.dateKey, live.weekday, live.source],
    ['2026-12-16', WED, 'daily'],
  );
  check(
    'live at 00:10 IST: the daily midnight class is current',
    live.currentClass?._id,
    'live-midnight',
  );
  check('live at 00:10 IST: next is 09:00', live.nextClass?._id, 'live-0900');
  check('live at 00:10 IST: no Tuesday or weekly rows', ids(live.classes), [
    'live-midnight',
    'live-0900',
    'live-1000',
  ]);

  live = await loadLiveSchedule({
    orgId: ORG,
    now: new Date('2026-12-16T04:00:00Z'),
  }); // 09:30 IST
  check(
    'live at 09:30 IST: current 09:00 daily, next 10:00',
    [live.currentClass?._id, live.nextClass?._id],
    ['live-0900', 'live-1000'],
  );

  live = await loadLiveSchedule({
    orgId: ORG,
    now: new Date('2026-12-16T05:30:00Z'),
  }); // 11:00 IST
  check(
    'live at 11:00 IST: nothing current, nothing next',
    [live.currentClass, live.nextClass],
    [null, null],
  );

  // Without daily rows, /live falls back to the weekly timetable.
  rows = [...baseRows];
  live = await loadLiveSchedule({
    orgId: ORG,
    now: new Date('2026-12-16T03:45:00Z'),
  }); // 09:15 IST
  check(
    'live without daily rows: weekly 09:00 is current',
    [live.source, live.currentClass?._id, live.nextClass?._id],
    ['weekly', 'wed-physics', 'wed-chem-12'],
  );

  // Every query named the organization.
  const unscoped = queries.filter(
    (q) => !JSON.stringify(q).includes('"orgId"'),
  );
  check('every query carried the organization filter', unscoped.length, 0);

  if (failures > 0) {
    console.log(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll classes-for-date checks passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
