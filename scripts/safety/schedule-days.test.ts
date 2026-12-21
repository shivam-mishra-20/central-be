/**
 * Drafting, publishing, correcting and undoing a day (schedule-import phase 5),
 * over HTTP through the real routers (scheduleRouteHarness.ts).
 *
 *   1. a draft on the server: who sees it, who may save it
 *   2. the first publish; the weekly timetable before and after it
 *   3. the same file again; one changed cell; a removed class; a new batch row
 *   4. publish refused: a clash, an unmatched teacher, leave, the same class twice
 *   5. versions, restore, Clear Day, unpublish
 *   6. single-class edits on a published day
 *   7. dates from before versions; a publish cut off half way
 *   8. what does not count as a change
 *   9. what the admin is asked before publishing
 *  10. the backfill of dates from before versions
 *
 * Each sheet is a real workbook, built in memory and uploaded.
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-days.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  CONFIRMED,
  bootScheduleRouter,
  check,
  finish,
  section,
  seedUser,
  sent,
} from './scheduleRouteHarness'; // first
import { emptyRows, memoryCollection, rowsIn, seed } from './memoryModels';
import {
  BATCHES,
  ROOMS,
  SUBJECTS,
  TEACHERS,
  firstName,
  workbookOf,
} from './fixtures/schedule-sheet-institute';
import ScheduleDayVersion from '../../src/models/ScheduleDayVersion';
import { addDays, formatDateKey, todayKey } from '../../src/utils/istDate';
import {
  planDayBackfill,
  recordDays,
} from '../../src/services/schedule/dayBackfillPlan';

const j = (v: unknown) => JSON.stringify(v);
const eq = (label: string, actual: unknown, expected: unknown) =>
  check(
    label,
    j(actual) === j(expected),
    `expected ${j(expected)}\n      got      ${j(actual)}`,
  );

/** A Wednesday. */
const DAY = '2026-12-16';
const DATE_CELL = '16-12-2026';
const HEAD = [DATE_CELL, '3:30-4:30PM', '4:30-5:30PM', '5:30-6:30PM'];

async function main() {
  // ── The institute ─────────────────────────────────────────────────────────
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const desk = seedUser({ name: 'Second Admin', role: 'admin' });
  const people = Object.fromEntries(
    TEACHERS.map((name) => [
      firstName(name),
      // Nitesh sir also signs in through Firebase; his leaves are filed there.
      seedUser({
        name,
        role: 'teacher',
        ...(name.startsWith('Nitesh') ? { firebaseUid: 'fb-nitesh' } : {}),
      }),
    ]),
  );
  const student = seedUser({
    name: 'Asha',
    role: 'student',
    classLevel: '9',
    batch: 'Sanyam',
  });
  seed(
    'Subject',
    SUBJECTS.map(([name, aliases], order) => ({
      name,
      aliases,
      order,
      isActive: true,
    })),
  );
  const subjectOf = (name: string) =>
    rowsIn('Subject').find((row) => row.name === name)?._id;
  seed(
    'TeacherProfile',
    Object.entries({
      govind: 'Maths',
      nitesh: 'Chemistry',
      chandan: 'Biology',
      abhigyan: 'Maths',
      ayesha: 'English',
    }).map(([who, subject]) => ({
      teacherId: String(people[who]._id),
      aliases: [],
      defaultSubjectId: subjectOf(subject),
    })),
  );
  seed(
    'Batch',
    BATCHES.map(([name, classLevels, aliases]) => ({
      name,
      classLevels,
      aliases,
    })),
  );
  seed('AppSetting', [
    { key: 'SCHEDULE_ROOMS', value: { rooms: ROOMS, nextNumber: 20 } },
  ]);
  // Every Wednesday, for a date without a daily schedule.
  seed('Schedule', [
    {
      scheduleType: 'regular',
      dayOfWeek: 3,
      classLevel: '9',
      batch: 'Sanyam',
      batches: ['Sanyam'],
      subject: 'Weekly Maths',
      startTimeSlot: '15:30',
      endTimeSlot: '16:30',
      roomNumber: 1,
      isActive: true,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    },
  ]);

  const api = await bootScheduleRouter();
  const upload = async (rows: unknown[][], date = DAY) =>
    api.upload(
      '/api/schedule/import-excel',
      admin,
      {
        field: 'file',
        name: 'Daily Schedule.xlsx',
        content: await workbookOf({ Sheet1: rows }),
      },
      { date },
    );
  const day = (path = '', date = DAY) => `/api/schedule/days/${date}${path}`;
  const publish = (body: object = {}, date = DAY) =>
    api.call('POST', day('/publish', date), admin, {
      confirmed: CONFIRMED,
      ...body,
    });
  const restore = (body: object, date = DAY) =>
    api.call('POST', day('/restore', date), admin, {
      confirmed: CONFIRMED,
      ...body,
    });
  const seenBy = async (user: any, date = DAY) =>
    (
      await api.call('GET', `/api/schedule/day-view?date=${date}`, user)
    ).body.map((c: any) => `${c.startTimeSlot} ${c.subject}`);
  const stored = (date = DAY) =>
    rowsIn('Schedule').filter((row) => row.dateKey === date);
  const active = (date = DAY) => stored(date).filter((row) => row.isActive);
  const describe = (row: any) =>
    `${row.startTimeSlot} ${row.classLevel} ${row.batches.join('+')} ${row.teacherName ?? '-'} ${row.roomNumber ?? '-'}`;
  /** Everyone told since last asked: "Class 9 Sanyam" or the teacher's first name → the message. */
  const told = () => {
    const out: Record<string, string[]> = {};
    for (const { fn, args } of sent.splice(0)) {
      const [to, title, body] =
        fn === 'sendTeacherNotification'
          ? [
              Object.keys(people).find(
                (who) => String(people[who]._id) === args[0],
              ),
              args[1],
              args[2],
            ]
          : [`Class ${args[2]} ${args[3] ?? ''}`.trim(), args[0], args[1]];
      (out[String(to)] ??= []).push(`${title} | ${body}`);
    }
    return Object.fromEntries(
      Object.entries(out).sort(([a], [b]) => a.localeCompare(b)),
    );
  };

  const FIRST = [
    HEAD,
    ['9th Sanyam', 'Govind sir P2', '', 'Nitesh sir P4'],
    ['9th ICSE', 'Chandan sir P3', 'No class', ''],
    ['10th JEE CBSE', '', 'Bio test', ''],
  ];

  try {
    section('A draft on the server');
    eq('before anything: the weekly class', await seenBy(student), [
      '15:30 Weekly Maths',
    ]);
    let r = await upload(FIRST);
    check('the sheet is read', r.status === 200, j(r.body));
    const { updatedAt } = r.body.draft;
    r = await api.call('GET', day(), desk);
    const draft = r.body.draft;
    eq(
      'its rows are the date’s draft, for another admin too',
      [
        r.body.status,
        r.body.publishedVersion,
        draft.updatedBy,
        draft.rows.length,
        draft.source.type,
        draft.source.fileName,
        draft.source.sheetName,
        draft.source.fileHash.length,
      ],
      [
        'draft',
        0,
        'Office Admin',
        4,
        'excel',
        'Daily Schedule.xlsx',
        'Sheet1',
        64,
      ],
    );
    check(
      'with what the review screen shows beside them',
      draft.review.sheet.view.rows.length === 4 &&
        draft.review.summary.offCells === 1 &&
        draft.issues.every((i: any) => i.severity !== 'error'),
      j(draft.review).slice(0, 300),
    );
    eq(
      'nobody else sees a draft, and nobody was told',
      [await seenBy(student), stored().length, sent.length],
      [['15:30 Weekly Maths'], 0, 0],
    );
    for (const [method, path] of [
      ['GET', ''],
      ['GET', '/versions'],
      ['PUT', '/draft'],
      ['DELETE', '/draft'],
      ['POST', '/preview'],
      ['POST', '/publish'],
      ['POST', '/restore'],
      ['POST', '/unpublish'],
    ]) {
      r = await api.call(
        method,
        day(path),
        people.govind,
        method === 'GET' ? undefined : {},
      );
      eq(`a teacher may not ${method} ${path || '/'} (403)`, r.status, 403);
    }
    r = await api.call(
      'GET',
      `/api/schedule/days?from=${DAY}&to=${DAY}`,
      admin,
    );
    eq(
      'the date is listed as a draft',
      r.body.map((d: any) => [d.dateKey, d.status, d.draft.errors]),
      [[DAY, 'draft', 0]],
    );

    const save = (user: any, rows: unknown, baseUpdatedAt: unknown) =>
      api.call('PUT', day('/draft'), user, { rows, baseUpdatedAt });
    r = await save(
      desk,
      draft.rows.map((row: any) =>
        row.source.rowLabel === '9th ICSE' ? { ...row, note: 'Revision' } : row,
      ),
      updatedAt,
    );
    check('the other admin goes on with it', r.status === 200, j(r.body));
    const second = r.body.updatedAt;
    r = await save(admin, draft.rows, updatedAt);
    eq(
      'and the first is not let overwrite that unseen (409)',
      [r.status, r.body.code],
      [409, 'DRAFT_CHANGED'],
    );
    r = await api.call('GET', day(), admin);
    eq(
      'the saved edit is there, with the sheet still beside it',
      [
        r.body.draft.updatedBy,
        r.body.draft.updatedAt,
        r.body.draft.rows.map((row: any) => row.note).filter(Boolean),
        r.body.draft.source.fileName,
        r.body.draft.review.sheet.tab,
      ],
      ['Second Admin', second, ['Revision'], 'Daily Schedule.xlsx', 'Sheet1'],
    );
    r = await save(admin, [{ $where: 'x', 'a.b': 1, tempId: 'x' }], second);
    eq(
      'names a database could read as commands are not stored',
      rowsIn('ScheduleDay')[0].draft.rows,
      [{ tempId: 'x' }],
    );

    section('The first publish');
    await upload(FIRST);
    sent.length = 0;
    r = await api.call('POST', day('/preview'), admin);
    const planned = r.body;
    eq(
      'the summary first: what is new, and who will be told',
      [
        planned.firstPublish,
        planned.changed,
        planned.summary,
        planned.messages.batches.map((m: any) => m.label),
        planned.messages.teachers.map((m: any) => m.name),
      ],
      [
        true,
        true,
        { added: 4, changed: 0, removed: 0, unchanged: 0 },
        ['Class 9 Sanyam', 'Class 9 ICSE', 'Class 10 JEE CBSE'],
        ['Govind Patel', 'Nitesh Thakur', 'Chandan Singh'],
      ],
    );
    eq('looking at it changes nothing', [stored().length, sent.length], [0, 0]);
    r = await publish({ draftUpdatedAt: updatedAt });
    eq('a draft that moved on is not published (409)', r.status, 409);
    r = await publish({
      draftUpdatedAt: planned.draftUpdatedAt,
      fromVersion: planned.publishedVersion,
    });
    eq(
      'published as version 1',
      [r.status, r.body.changed, r.body.version, r.body.firstPublish],
      [200, true, 1, true],
    );
    eq('each class is saved once', active().map(describe).sort(), [
      '15:30 9 ICSE Chandan Singh 14',
      '15:30 9 Sanyam Govind Patel 13',
      '16:30 10 JEE CBSE - -',
      '17:30 9 Sanyam Nitesh Thakur 15',
    ]);
    eq(
      'one "schedule is out" for each batch with classes, and each teacher',
      told(),
      {
        chandan: [
          'Schedule for Wed 16 Dec | 3:30 PM Class 9 ICSE, Biology, room P3',
        ],
        'Class 10 JEE CBSE': [
          'Schedule for Wed 16 Dec | 4:30 PM Test: Biology',
        ],
        'Class 9 ICSE': [
          'Schedule for Wed 16 Dec | 3:30 PM Biology, Chandan Singh, room P3',
        ],
        'Class 9 Sanyam': [
          'Schedule for Wed 16 Dec | 3:30 PM Maths, Govind Patel, room P2\n5:30 PM Chemistry, Nitesh Thakur, room P4',
        ],
        govind: [
          'Schedule for Wed 16 Dec | 3:30 PM Class 9 Sanyam, Maths, room P2',
        ],
        nitesh: [
          'Schedule for Wed 16 Dec | 5:30 PM Class 9 Sanyam, Chemistry, room P4',
        ],
      },
    );
    eq(
      'the daily classes have replaced the weekly one',
      await seenBy(student),
      ['15:30 Maths', '17:30 Chemistry'],
    );
    r = await api.call('GET', day(), admin);
    eq(
      'the draft is used up; who published it is kept',
      [
        r.body.status,
        r.body.publishedVersion,
        r.body.publishedBy,
        r.body.draft,
      ],
      ['published', 1, 'Office Admin', null],
    );
    r = await publish();
    eq('there is nothing left to publish (404)', r.status, 404);

    section('The same file again');
    const before = j(stored());
    await upload(FIRST);
    r = await api.call('POST', day('/preview'), admin);
    eq(
      'the summary says so',
      [r.body.changed, r.body.summary, r.body.messages],
      [
        false,
        { added: 0, changed: 0, removed: 0, unchanged: 4 },
        { batches: [], teachers: [] },
      ],
    );
    r = await publish();
    eq(
      '"Nothing changed"',
      [r.status, r.body.changed, r.body.message, r.body.version],
      [200, false, 'Nothing changed.', 1],
    );
    eq(
      'no class written, no version kept, nobody told, the draft gone',
      [
        j(stored()) === before,
        rowsIn('ScheduleDayVersion').length,
        sent.length,
        rowsIn('ScheduleDay')[0].draft ?? null,
      ],
      [true, 1, 0, null],
    );

    section('One changed cell');
    const CHANGED = [
      HEAD,
      ['9th Sanyam', 'Govind sir P2', '', "Ayesha ma'am P5"],
      ['9th ICSE', 'Chandan sir P3', 'No class', ''],
      ['10th JEE CBSE', '', 'Bio test', ''],
    ];
    const at = (start: string, batch: string) =>
      active().find(
        (row) => row.startTimeSlot === start && row.batch === batch,
      );
    const was = at('17:30', 'Sanyam');
    const others = () =>
      j(active().filter((row) => String(row._id) !== String(was?._id)));
    const untouched = others();
    await upload(CHANGED);
    r = await publish();
    eq(
      'one class is changed, nothing else',
      [r.body.version, r.body.summary],
      [2, { added: 0, changed: 1, removed: 0, unchanged: 3 }],
    );
    eq(
      'it is the same row, and the others were not written',
      [
        String(at('17:30', 'Sanyam')?._id) === String(was?._id),
        describe(at('17:30', 'Sanyam')),
        others() === untouched,
      ],
      [true, '17:30 9 Sanyam Ayesha Khan 16', true],
    );
    eq('only that batch and the two teachers are told', told(), {
      ayesha: [
        'Schedule for Wed 16 Dec | 5:30 PM Class 9 Sanyam, English, room P5',
      ],
      'Class 9 Sanyam': [
        'Schedule updated: Wed 16 Dec | 5:30 PM: Chemistry → English, Nitesh Thakur → Ayesha Khan, room P5',
      ],
      nitesh: [
        'Schedule updated: Wed 16 Dec | Removed: 5:30 PM Class 9 Sanyam, Chemistry, room P4',
      ],
    });

    section('A removed class, and a new batch row');
    await upload([
      HEAD,
      ['9th Sanyam', 'Govind sir P2', '', 'No class'],
      ['9th ICSE', 'Chandan sir P3', 'No class', ''],
      ['10th JEE CBSE', '', 'Bio test', ''],
    ]);
    r = await publish();
    eq(
      'the class is retired, not erased',
      [
        r.body.summary,
        stored().find((row) => String(row._id) === String(was?._id))?.isActive,
      ],
      [{ added: 0, changed: 0, removed: 1, unchanged: 3 }, false],
    );
    eq('its batch and its teacher are told', told(), {
      ayesha: [
        'Schedule updated: Wed 16 Dec | Removed: 5:30 PM Class 9 Sanyam, English, room P5',
      ],
      'Class 9 Sanyam': [
        'Schedule updated: Wed 16 Dec | Cancelled: 5:30 PM English, Ayesha Khan, room P5',
      ],
    });
    await upload([
      HEAD,
      ['9th Sanyam', 'Govind sir P2', '', 'No class'],
      ['9th ICSE', 'Chandan sir P3', 'No class', ''],
      ['10th JEE CBSE', '', 'Bio test', ''],
      ['12th JEE', '', 'Chandan sir P6', ''],
    ]);
    r = await publish();
    eq('a new row is one new class', r.body.summary, {
      added: 1,
      changed: 0,
      removed: 0,
      unchanged: 3,
    });
    eq('only the new batch and its teacher are told', told(), {
      chandan: [
        'Schedule updated: Wed 16 Dec | Added: 4:30 PM Class 12 JEE, Biology, room P6',
      ],
      'Class 12 JEE': [
        'Schedule for Wed 16 Dec | 4:30 PM Biology, Chandan Singh, room P6',
      ],
    });

    section('Publishing refused');
    const refused = async (
      why: string,
      rows: unknown[][],
      rule: string,
      date = DAY,
    ) => {
      const standing = j(active(date));
      await upload([[rows[0][0], ...HEAD.slice(1)], ...rows.slice(1)], date);
      const answer = await publish({}, date);
      check(
        `${why} (${rule})`,
        answer.status === 400 &&
          answer.body.code === 'DRAFT_HAS_ERRORS' &&
          answer.body.issues.some(
            (i: any) => i.severity === 'error' && i.rule === rule,
          ) &&
          j(active(date)) === standing &&
          sent.length === 0,
        j(answer.body),
      );
    };
    await refused(
      'two teachers in one room',
      [
        [DATE_CELL],
        ['9th Sanyam', 'Govind sir P2'],
        ['9th ICSE', 'Chandan sir P2'],
      ],
      'roomDoubleBooking',
    );
    await refused(
      'a teacher who is nobody’s',
      [[DATE_CELL], ['9th Sanyam', 'Zoya sir P2']],
      'unknownTeacher',
    );
    await refused(
      'a room that is not on the list',
      [[DATE_CELL], ['9th Sanyam', 'Govind sir P9']],
      'unknownRoom',
    );
    await refused(
      'a batch that does not exist',
      [[DATE_CELL], ['9th Nayan', 'Govind sir P2']],
      'unknownBatch',
    );
    await refused(
      'one batch with two classes at one time',
      [
        [DATE_CELL],
        ['9th Sanyam', 'Govind sir P2'],
        ['9th Sanyam', 'Chandan sir P3'],
      ],
      'duplicateClass',
    );
    seed('Leave', [
      {
        teacherId: 'fb-nitesh',
        teacherName: 'Nitesh Thakur',
        status: 'approved',
        leaveType: 'sick',
        startDate: new Date('2026-12-18T00:00:00Z'),
        endDate: new Date('2026-12-18T00:00:00Z'),
      },
    ]);
    await refused(
      'a teacher on leave, though the leave names his other id',
      [['18-12-2026'], ['9th Sanyam', 'Nitesh sir P2']],
      'teacherOnLeave',
      '2026-12-18',
    );
    eq(
      'that date still has its weekly timetable to fall back to',
      (await api.call('GET', day('', '2026-12-18'), admin)).body.status,
      'draft',
    );
    r = await api.call('DELETE', day('/draft', '2026-12-18'), admin);
    eq(
      'a draft can be thrown away, and then there is nothing about the date',
      [
        r.status,
        (await api.call('GET', day('', '2026-12-18'), admin)).body.status,
      ],
      [200, null],
    );
    await upload([HEAD, ['9th Sanyam', 'Govind sir', '', '']]);
    r = await api.call('POST', day('/preview'), admin);
    eq(
      'a missing room is only a warning',
      [r.body.valid, r.body.issues.map((i: any) => i.rule)],
      [true, ['missingRoom']],
    );
    await api.call('DELETE', day('/draft'), admin);
    eq(
      'throwing away a newer draft leaves what is published',
      [
        (await api.call('GET', day(), admin)).body.publishedVersion,
        active().length,
      ],
      [4, 4],
    );

    section('Versions, and restoring one');
    r = await api.call('GET', day('/versions'), admin);
    eq(
      'every publish is kept, newest first',
      r.body.map((v: any) => [
        v.version,
        v.action,
        v.classes,
        v.summary,
        v.source.fileName,
        v.publishedBy,
      ]),
      [
        [
          4,
          'publish',
          4,
          { added: 1, changed: 0, removed: 0 },
          'Daily Schedule.xlsx',
          'Office Admin',
        ],
        [
          3,
          'publish',
          3,
          { added: 0, changed: 0, removed: 1 },
          'Daily Schedule.xlsx',
          'Office Admin',
        ],
        [
          2,
          'publish',
          4,
          { added: 0, changed: 1, removed: 0 },
          'Daily Schedule.xlsx',
          'Office Admin',
        ],
        [
          1,
          'publish',
          4,
          { added: 4, changed: 0, removed: 0 },
          'Daily Schedule.xlsx',
          'Office Admin',
        ],
      ],
    );
    r = await api.call('POST', day('/preview'), admin, { version: 1 });
    eq('the summary of a restore', r.body.summary, {
      added: 1,
      changed: 0,
      removed: 1,
      unchanged: 3,
    });
    r = await restore({ version: 9 });
    eq('a version there never was (404)', r.status, 404);
    r = await restore({ version: 1, fromVersion: 3 });
    eq('a day that moved on since it was looked at (409)', r.status, 409);
    sent.length = 0;
    r = await restore({ version: 1, fromVersion: 4 });
    eq(
      'is published as the next version',
      [r.status, r.body.version],
      [200, 5],
    );
    eq('the day is as version 1 was', active().map(describe).sort(), [
      '15:30 9 ICSE Chandan Singh 14',
      '15:30 9 Sanyam Govind Patel 13',
      '16:30 10 JEE CBSE - -',
      '17:30 9 Sanyam Nitesh Thakur 15',
    ]);
    eq(
      'the class that comes back is the row it was: reports still point to it',
      String(at('17:30', 'Sanyam')?._id),
      String(was?._id),
    );
    eq('and the people it changes something for are told', told(), {
      chandan: [
        'Schedule updated: Wed 16 Dec | Removed: 4:30 PM Class 12 JEE, Biology, room P6',
      ],
      'Class 12 JEE': [
        'Schedule updated: Wed 16 Dec | Cancelled: 4:30 PM Biology, Chandan Singh, room P6',
      ],
      'Class 9 Sanyam': [
        'Schedule updated: Wed 16 Dec | Added: 5:30 PM Chemistry, Nitesh Thakur, room P4',
      ],
      nitesh: [
        'Schedule for Wed 16 Dec | 5:30 PM Class 9 Sanyam, Chemistry, room P4',
      ],
    });
    r = await api.call('GET', day('/versions'), admin);
    eq(
      'it says which version it brought back',
      [r.body[0].action, r.body[0].restoredFrom],
      ['restore', 1],
    );
    r = await restore({ version: 5 });
    eq(
      'restoring what is already there changes nothing',
      [r.body.changed, r.body.version, sent.length],
      [false, 5, 0],
    );

    section('Clear Day');
    r = await api.call('DELETE', `/api/schedule/date/${DAY}`, admin);
    eq(
      'publishes the date without classes',
      [r.status, r.body.cleared, r.body.version, active().length],
      [200, 4, 6, 0],
    );
    eq(
      'the weekly class does not come back, and nobody is told',
      [await seenBy(student), sent.length],
      [[], 0],
    );
    r = await api.call('DELETE', `/api/schedule/date/${DAY}`, admin);
    eq(
      'clearing it again changes nothing',
      [r.body.cleared, r.body.version],
      [0, 6],
    );
    r = await restore({ version: 5 });
    eq('a clear can be undone', [r.body.version, active().length], [7, 4]);
    told();
    const OTHER_WEDNESDAY = '2026-12-23';
    r = await api.call(
      'DELETE',
      `/api/schedule/date/${OTHER_WEDNESDAY}`,
      admin,
    );
    eq(
      'clearing a date that only had weekly classes leaves it without any',
      [r.body.version, await seenBy(student, OTHER_WEDNESDAY)],
      [1, []],
    );
    eq(
      'the weekly classes themselves are untouched',
      await seenBy(student, '2026-12-30'),
      ['15:30 Weekly Maths'],
    );

    section('A sheet with no class all day');
    const HOLIDAY = '2027-01-06';
    const holidaySheet = (cell: string) =>
      upload(
        [
          ['06-01-2027', ...HEAD.slice(1)],
          ['9th Sanyam', cell, '', ''],
        ],
        HOLIDAY,
      );
    await holidaySheet('No class');
    told();
    r = await publish({}, HOLIDAY);
    eq(
      'is published as a day without classes, and nobody is told',
      [r.status, r.body.version, await seenBy(student, HOLIDAY), told()],
      [200, 1, [], {}],
    );
    await holidaySheet('Govind sir P2');
    await publish({}, HOLIDAY);
    told();
    await holidaySheet('No class');
    r = await publish({}, HOLIDAY);
    eq(
      'when there had been a class, those it was for are told',
      [r.body.version, Object.keys(told())],
      [3, ['Class 9 Sanyam', 'govind']],
    );
    r = await api.call('PUT', day('/draft', HOLIDAY), admin, {
      rows: [],
      source: { type: 'photo' },
      baseUpdatedAt: null,
    });
    eq(
      'a photo nothing was read from cannot be published',
      [r.body.valid, (await publish({}, HOLIDAY)).status],
      [false, 400],
    );

    section('One class edited by hand');
    const nitesh = at('17:30', 'Sanyam');
    r = await api.call('PUT', `/api/schedule/${nitesh?._id}`, admin, {
      roomNumber: 17,
    });
    eq(
      'is a new version of the day',
      [r.status, (await api.call('GET', day(), admin)).body.publishedVersion],
      [200, 8],
    );
    eq('and tells only its people, and what changed', told(), {
      'Class 9 Sanyam': ['Schedule updated: Wed 16 Dec | 5:30 PM: room P6'],
      nitesh: [
        'Schedule updated: Wed 16 Dec | 5:30 PM Class 9 Sanyam: room P6',
      ],
    });
    await api.call('PUT', `/api/schedule/${nitesh?._id}`, admin, {
      roomNumber: 17,
    });
    eq(
      'saving it unchanged is no version and no message',
      [rowsIn('ScheduleDay')[0].publishedVersion, sent.length],
      [8, 0],
    );
    r = await api.call('POST', '/api/schedule', admin, {
      scheduleType: 'custom',
      date: DAY,
      classLevel: '9',
      batches: ['ICSE'],
      subject: 'Doubt class',
      startTimeSlot: '18:30',
      endTimeSlot: '19:30',
      teacherId: String(people.chandan._id),
      roomNumber: 1,
    });
    eq(
      'a class added',
      [r.status, told()],
      [
        201,
        {
          chandan: [
            'Schedule updated: Wed 16 Dec | Added: 6:30 PM Class 9 ICSE, Doubt class, Room 1',
          ],
          'Class 9 ICSE': [
            'Schedule updated: Wed 16 Dec | Added: 6:30 PM Doubt class, Chandan Singh, Room 1',
          ],
        },
      ],
    );
    const added = r.body._id;
    r = await api.call('PUT', `/api/schedule/${added}`, admin, {
      date: '2026-12-17',
    });
    eq(
      'moved to another date: both days have a new version',
      [
        r.status,
        (await api.call('GET', day(), admin)).body.publishedVersion,
        (await api.call('GET', day('', '2026-12-17'), admin)).body
          .publishedVersion,
        active('2026-12-17').length,
      ],
      [200, 10, 1, 1],
    );
    eq('and its people hear about both', Object.values(told()), [
      [
        'Schedule updated: Wed 16 Dec | Removed: 6:30 PM Class 9 ICSE, Doubt class, Room 1',
        'Schedule for Thu 17 Dec | 6:30 PM Class 9 ICSE, Doubt class, Room 1',
      ],
      [
        'Schedule updated: Wed 16 Dec | Cancelled: 6:30 PM Doubt class, Chandan Singh, Room 1',
        'Schedule for Thu 17 Dec | 6:30 PM Doubt class, Chandan Singh, Room 1',
      ],
    ]);
    r = await api.call('DELETE', `/api/schedule/${added}`, admin);
    eq(
      'removed: the date stays published, without classes',
      [
        r.status,
        (await api.call('GET', day('', '2026-12-17'), admin)).body
          .publishedVersion,
        active('2026-12-17').length,
        Object.keys(told()),
      ],
      [200, 2, 0, ['chandan', 'Class 9 ICSE']],
    );
    r = await api.call('GET', day('/versions'), admin);
    eq(
      'edits are in the list of versions',
      r.body.slice(0, 3).map((v: any) => [v.version, v.action, v.source.type]),
      [
        [10, 'edit', 'manual'],
        [9, 'edit', 'manual'],
        [8, 'edit', 'manual'],
      ],
    );

    section('A date from before versions');
    const OLD = '2026-12-09';
    const old = {
      scheduleType: 'custom',
      type: 'class',
      dateKey: OLD,
      date: new Date(`${OLD}T00:00:00Z`),
      classLevel: '9',
      batch: 'Sanyam',
      batches: ['Sanyam'],
      subject: 'Maths',
      teacherId: String(people.govind._id),
      teacherName: 'Govind Patel',
      coTeachers: [],
      startTimeSlot: '15:30',
      endTimeSlot: '16:30',
      roomNumber: 13,
      isActive: true,
      source: 'photo',
      createdBy: admin._id,
      createdAt: new Date('2026-12-08T10:00:00Z'),
    };
    // Imported twice, as the old import allowed.
    seed('Schedule', [old, { ...old, roomNumber: 2 }]);
    eq('is live as it was', await seenBy(student, OLD), [
      '15:30 Maths',
      '15:30 Maths',
    ]);
    eq(
      'and listed as published',
      (
        await api.call('GET', `/api/schedule/days?from=${OLD}&to=${OLD}`, admin)
      ).body.map((d: any) => [d.status, d.publishedVersion]),
      [['published', 0]],
    );
    await upload(
      [
        ['09-12-2026', ...HEAD.slice(1)],
        ['9th Sanyam', 'Govind sir P2', '', ''],
      ],
      OLD,
    );
    r = await publish({}, OLD);
    const versionsOfOld = (await api.call('GET', day('/versions', OLD), admin))
      .body;
    eq(
      'its first publish keeps what was there as version 1, and drops the copy',
      [
        r.body.version,
        r.body.summary,
        versionsOfOld.map((v: any) => [v.version, v.action, v.classes]),
        active(OLD).map(describe),
      ],
      [
        2,
        { added: 0, changed: 1, removed: 1, unchanged: 0 },
        [
          [2, 'publish', 1],
          [1, 'existing', 2],
        ],
        ['15:30 9 Sanyam Govind Patel 13'],
      ],
    );
    told();

    section('A publish cut off half way');
    const CUT = '2026-12-22';
    const cutSheet = [
      ['22-12-2026', ...HEAD.slice(1)],
      ['9th Sanyam', 'Govind sir P2', '', ''],
      ['9th ICSE', '', 'Chandan sir P3', ''],
    ];
    await upload(cutSheet, CUT);
    const versionModel = ScheduleDayVersion as any;
    const realSave = versionModel.findOneAndUpdate;
    versionModel.findOneAndUpdate = () => {
      throw new Error('the connection was lost');
    };
    r = await publish({}, CUT);
    versionModel.findOneAndUpdate = realSave;
    eq(
      'is an error, and tells nobody',
      [r.status, sent.length, active(CUT).length],
      [500, 0, 2],
    );
    r = await publish({}, CUT);
    eq(
      'sent again it is finished: each class once, everyone told',
      [
        r.status,
        r.body.version,
        r.body.firstPublish,
        active(CUT).length,
        Object.keys(told()),
        rowsIn('ScheduleDay').find((d) => d.dateKey === CUT)?.publishing ??
          null,
      ],
      [
        200,
        1,
        true,
        2,
        ['chandan', 'Class 9 ICSE', 'Class 9 Sanyam', 'govind'],
        null,
      ],
    );

    section('Unpublishing a date');
    const GONE = '2027-01-13'; // a Wednesday
    const goneTop = ['13-01-2027', ...HEAD.slice(1)];
    const sanyam = ['9th Sanyam', 'Govind sir P2', '', ''];
    const unpublish = (body: unknown = {}, date = GONE) =>
      api.call('POST', day('/unpublish', date), admin, body);
    const statusOf = async (date = GONE) => {
      const { body } = await api.call('GET', day('', date), admin);
      return [body.status, body.publishedVersion, Boolean(body.draft)];
    };
    /** "Updated at", as everyone sees it. */
    const updatedSince = async (date = GONE) =>
      (
        await api.call(
          'GET',
          `/api/schedule/day-view?date=${date}&with=day`,
          student,
        )
      ).body.day.updatedAt;
    const withdrawn = (date: string) => [
      `Schedule withdrawn: ${date} | The schedule for ${date} was withdrawn.`,
    ];
    r = await unpublish();
    eq(
      'a date that is not published has nothing to withdraw (409)',
      [r.status, r.body.code],
      [409, 'NOT_PUBLISHED'],
    );
    await upload(
      [goneTop, sanyam, ['9th ICSE', '', 'Chandan sir P3', '']],
      GONE,
    );
    await publish({}, GONE);
    await upload([goneTop, sanyam], GONE);
    await publish({}, GONE);
    check('published again, it says so', (await updatedSince()) !== null);
    await upload([goneTop, ['9th Sanyam', '', 'Nitesh sir P4', '']], GONE);
    told();
    r = await unpublish({ fromVersion: 1 });
    eq(
      'refused when the day has changed since the admin looked (409)',
      [r.status, r.body.code, active(GONE).length],
      [409, 'DAY_CHANGED', 1],
    );
    r = await unpublish({ fromVersion: 2 });
    eq(
      'its classes are switched off',
      [r.status, r.body.changed, r.body.summary.removed, active(GONE).length],
      [200, true, 1, 0],
    );
    eq('the weekly timetable applies again', await seenBy(student, GONE), [
      '15:30 Weekly Maths',
    ]);
    eq(
      'everyone told about the date is told, also who a later version left out',
      told(),
      {
        chandan: withdrawn('Wed 13 Jan'),
        'Class 9 ICSE': withdrawn('Wed 13 Jan'),
        'Class 9 Sanyam': withdrawn('Wed 13 Jan'),
        govind: withdrawn('Wed 13 Jan'),
      },
    );
    eq('marked unpublished; the waiting draft stays', await statusOf(), [
      'unpublished',
      3,
      true,
    ]);
    eq(
      'the list of dates says the same',
      (
        await api.call(
          'GET',
          `/api/schedule/days?from=${GONE}&to=${GONE}`,
          admin,
        )
      ).body.map((d: any) => [d.status, d.publishedBy]),
      [['unpublished', 'Office Admin']],
    );
    r = await unpublish();
    eq(
      'a second time: refused, nobody told',
      [r.status, sent.length],
      [409, 0],
    );
    await api.call('DELETE', day('/draft', GONE), admin);
    r = await api.call('GET', day('/versions', GONE), admin);
    eq(
      'throwing the draft away keeps the date’s history, the unpublish in it',
      [
        await statusOf(),
        r.body.map((v: any) => [v.version, v.action, v.classes]),
      ],
      [
        ['unpublished', 3, false],
        [
          [3, 'unpublish', 0],
          [2, 'publish', 1],
          [1, 'publish', 2],
        ],
      ],
    );
    r = await restore({ version: 3 }, GONE);
    eq('an unpublish is not a version to restore (404)', r.status, 404);
    r = await api.call('POST', day('/preview', GONE), admin, { version: 2 });
    eq(
      'bringing a version back would be a first publish',
      [r.body.firstPublish, r.body.publishedVersion, r.body.changed],
      [true, 3, true],
    );
    await upload([goneTop, sanyam], GONE);
    r = await publish({}, GONE);
    eq(
      'published again later: a first publish, numbered on from before',
      [r.body.version, r.body.firstPublish, await updatedSince(), told()],
      [
        4,
        true,
        null,
        {
          'Class 9 Sanyam': [
            'Schedule for Wed 13 Jan | 3:30 PM Maths, Govind Patel, room P2',
          ],
          govind: [
            'Schedule for Wed 13 Jan | 3:30 PM Class 9 Sanyam, Maths, room P2',
          ],
        },
      ],
    );
    eq(
      'each class is in the list once',
      [active(GONE).length, await seenBy(student, GONE)],
      [1, ['15:30 Maths']],
    );
    await unpublish();
    eq(
      'withdrawn again: only those told since it came back',
      Object.keys(told()),
      ['Class 9 Sanyam', 'govind'],
    );
    r = await restore({ version: 1 }, GONE);
    eq(
      'an earlier version can be brought back, as a first publish',
      [
        r.body.version,
        r.body.firstPublish,
        active(GONE).length,
        await updatedSince(),
        Object.keys(told()).length,
      ],
      [6, true, 2, null, 4],
    );
    versionModel.findOneAndUpdate = () => {
      throw new Error('the connection was lost');
    };
    r = await unpublish();
    versionModel.findOneAndUpdate = realSave;
    eq(
      'cut off half way: an error, nobody told, and the date still published',
      [r.status, sent.length, (await statusOf())[0]],
      [500, 0, 'published'],
    );
    r = await unpublish();
    eq(
      'sent again it is finished, and everyone told',
      [r.status, r.body.version, (await statusOf())[0], Object.keys(told())],
      [
        200,
        7,
        'unpublished',
        ['chandan', 'Class 9 ICSE', 'Class 9 Sanyam', 'govind'],
      ],
    );
    r = await api.call('POST', '/api/schedule', admin, {
      scheduleType: 'custom',
      date: GONE,
      classLevel: '9',
      batches: ['Sanyam'],
      subject: 'Doubt class',
      startTimeSlot: '18:30',
      endTimeSlot: '19:30',
    });
    eq(
      'a dated class added by hand publishes it again, as a first publish',
      [r.status, await statusOf(), await updatedSince(), told()],
      [
        201,
        ['published', 8, false],
        null,
        {
          'Class 9 Sanyam': ['Schedule for Wed 13 Jan | 6:30 PM Doubt class'],
        },
      ],
    );
    const OLD_GONE = '2026-12-02';
    seed('Schedule', [
      {
        ...old,
        dateKey: OLD_GONE,
        date: new Date(`${OLD_GONE}T00:00:00Z`),
      },
    ]);
    r = await unpublish({}, OLD_GONE);
    eq(
      'a date from before versions: its classes are kept as version 1 first',
      [
        r.status,
        (await api.call('GET', day('/versions', OLD_GONE), admin)).body.map(
          (v: any) => [v.version, v.action, v.classes],
        ),
        active(OLD_GONE).length,
        Object.keys(told()),
      ],
      [
        200,
        [
          [2, 'unpublish', 0],
          [1, 'existing', 1],
        ],
        0,
        ['Class 9 Sanyam', 'govind'],
      ],
    );

    section('What is not a change');
    const COMBINED = '2026-12-24';
    const top = ['24-12-2026', ...HEAD.slice(1)];
    await upload([top, ['9th Sanyam', 'Govind sir P2', '', '']], COMBINED);
    await publish({}, COMBINED);
    told();
    await upload(
      [
        top,
        ['9th Sanyam', 'Govind sir P2', '', ''],
        ['9th ICSE', 'Govind sir P2', '', ''],
      ],
      COMBINED,
    );
    await publish({}, COMBINED);
    eq('a class that others join is the same class to its own batch', told(), {
      'Class 9 ICSE': [
        'Schedule for Thu 24 Dec | 3:30 PM Maths, Govind Patel, room P2',
      ],
      govind: [
        'Schedule updated: Thu 24 Dec | 3:30 PM Class 9 Sanyam: now Class 9 ICSE + Class 9 Sanyam',
      ],
    });
    const FIREBASE = '2026-12-25';
    const row = {
      tempId: 'a',
      classLevel: '9',
      batches: ['Sanyam'],
      subject: 'Chemistry',
      startTimeSlot: '15:30',
      endTimeSlot: '16:30',
      teacherId: 'fb-nitesh',
      teacherName: 'Nitesh Thakur',
      roomNumber: 1,
    };
    const put = (teacherId: string) =>
      api.call('PUT', day('/draft', FIREBASE), admin, {
        rows: [{ ...row, teacherId }],
        source: { type: 'photo', fileName: 'board.jpg' },
        replace: true,
      });
    await put('fb-nitesh');
    await publish({}, FIREBASE);
    eq('a teacher is told under his account', Object.keys(told()), [
      'Class 9 Sanyam',
      'nitesh',
    ]);
    await put(String(people.nitesh._id));
    r = await publish({}, FIREBASE);
    eq(
      'the same teacher by his other id is no change',
      [r.body.changed, sent.length],
      [false, 0],
    );
    eq(
      'a photo’s rows are published the same way',
      active(FIREBASE).map((c) => [c.source, c.subject]),
      [['photo', 'Chemistry']],
    );

    section('What the admin is asked before publishing');
    const dated = (dateKey: string) => dateKey.split('-').reverse().join('-');
    const sheetFor = (dateKey: string, ...rows: unknown[][]) =>
      upload([[dated(dateKey), ...HEAD.slice(1)], ...rows], dateKey);
    const oneClass = ['9th Sanyam', 'Govind sir P2', '', ''];
    const asked = async (dateKey: string, body: unknown = {}) =>
      (
        await api.call('POST', day('/preview', dateKey), admin, body)
      ).body.confirmations.map((c: any) => c.rule);
    const YESTERDAY = addDays(todayKey(), -1);
    const IN_A_WEEK = addDays(todayKey(), 7);
    const LATER = addDays(todayKey(), 8);
    // Nothing of the sections above may be in the way, whatever today is.
    ['Schedule', 'ScheduleDay', 'ScheduleDayVersion', 'Leave'].forEach(
      emptyRows,
    );
    for (const dateKey of [YESTERDAY, todayKey(), IN_A_WEEK, LATER])
      await sheetFor(dateKey, oneClass);
    eq(
      'a date that is over, and one more than 7 days ahead; nothing between',
      [
        await asked(YESTERDAY),
        await asked(todayKey()),
        await asked(IN_A_WEEK),
        await asked(LATER),
      ],
      [['datePast'], [], [], ['dateFarAhead']],
    );
    told();
    r = await publish({ confirmed: [] }, YESTERDAY);
    eq(
      'unanswered it is not published (409), and the question comes back',
      [
        r.status,
        r.body.code,
        r.body.confirmations.map((c: any) => c.message),
        active(YESTERDAY).length,
        sent.length,
      ],
      [
        409,
        'CONFIRMATION_NEEDED',
        [
          `${formatDateKey(YESTERDAY, 'en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} is already over. People are still notified of what changes.`,
        ],
        0,
        0,
      ],
    );
    r = await publish({ confirmed: ['dateFarAhead'] }, YESTERDAY);
    eq('the answer to another question does not count', r.status, 409);
    r = await publish({ confirmed: ['datePast'] }, YESTERDAY);
    eq(
      'confirmed, it is published like any other',
      [r.status, Object.keys(told())],
      [200, ['Class 9 Sanyam', 'govind']],
    );
    r = await publish({ confirmed: undefined }, todayKey());
    eq('today needs no answer', r.status, 200);
    await sheetFor(YESTERDAY, oneClass);
    eq('publishing the same again asks nothing', await asked(YESTERDAY), []);
    r = await publish({ confirmed: [] }, YESTERDAY);
    eq('and changes nothing', [r.status, r.body.changed], [200, false]);

    await sheetFor(
      IN_A_WEEK,
      oneClass,
      ['9th ICSE', 'Govind sir P2', '', ''],
      ['10th JEE CBSE', 'Govind sir P2', '', ''],
    );
    r = await api.call('POST', day('/preview', IN_A_WEEK), admin);
    eq(
      'one teacher, one room, two classes: a warning on its rows, and a question',
      [
        r.body.valid,
        Array.from(
          new Set(
            r.body.issues
              .filter((i: any) => i.severity === 'warning')
              .map((i: any) => i.rule),
          ),
        ),
        r.body.confirmations,
      ],
      [
        true,
        ['combinedAcrossClasses'],
        [
          {
            rule: 'combinedAcrossClasses',
            message:
              'Combined across classes: Class 10 JEE CBSE + Class 9 ICSE + Class 9 Sanyam, 3:30 PM with Govind Patel. They sit together.',
          },
        ],
      ],
    );
    eq(
      'refused until it is confirmed',
      [
        (await publish({ confirmed: [] }, IN_A_WEEK)).status,
        (await publish({ confirmed: ['combinedAcrossClasses'] }, IN_A_WEEK))
          .status,
        active(IN_A_WEEK).length,
      ],
      [409, 200, 3],
    );
    await sheetFor(
      IN_A_WEEK,
      ['9th Sanyam', 'Govind sir P2', '', 'Nitesh sir P4'],
      ['9th ICSE', 'Govind sir P2', '', ''],
      ['10th JEE CBSE', 'Govind sir P2', '', ''],
    );
    eq(
      'a combined class already published is not asked about again',
      await asked(IN_A_WEEK),
      [],
    );
    await sheetFor(IN_A_WEEK, oneClass, [
      '10th JEE CBSE',
      'Chandan sir P2',
      '',
      '',
    ]);
    r = await api.call('POST', day('/preview', IN_A_WEEK), admin);
    eq(
      'two teachers in one room is an error as before',
      [
        r.body.valid,
        r.body.issues.some((i: any) => i.rule === 'roomDoubleBooking'),
        r.body.confirmations,
      ],
      [false, true, []],
    );

    await sheetFor(YESTERDAY, ['9th Sanyam', 'Nitesh sir P4', '', '']);
    await publish({}, YESTERDAY);
    eq(
      'restoring a version asks the same',
      await asked(YESTERDAY, { version: 1 }),
      ['datePast'],
    );
    eq(
      'and is refused without the answer',
      [
        (await restore({ version: 1, confirmed: [] }, YESTERDAY)).status,
        (await restore({ version: 1 }, YESTERDAY)).status,
      ],
      [409, 200],
    );
    told();

    section('The backfill');
    const legacy = (
      orgId: string | undefined,
      dateKey: string,
      hour: number,
    ) => ({
      ...old,
      orgId,
      dateKey,
      createdAt: new Date(Date.UTC(2026, 11, 1, hour)),
    });
    const days = memoryCollection([
      { orgId: 'a', dateKey: '2026-12-02', status: 'published' },
      {
        orgId: 'a',
        dateKey: '2026-12-03',
        status: 'draft',
        draft: { rows: [] },
      },
    ]);
    const versions = memoryCollection([]);
    const customRows = [
      legacy('a', '2026-12-01', 5),
      legacy('a', '2026-12-01', 9),
      legacy('b', '2026-12-01', 7),
      legacy('a', '2026-12-02', 5),
      legacy('a', '2026-12-03', 5),
      legacy(undefined, '2026-12-01', 5),
    ];
    const plan = planDayBackfill(customRows, days.rows as any);
    eq(
      'one date per organization, published ones left alone',
      [
        plan.alreadyPublished,
        plan.toRecord.map((d) => [
          d.orgId,
          d.dateKey,
          d.version.rows.length,
          d.hasDraft,
        ]),
      ],
      [
        1,
        [
          [undefined, '2026-12-01', 1, false],
          ['a', '2026-12-01', 2, false],
          ['a', '2026-12-03', 1, true],
          ['b', '2026-12-01', 1, false],
        ],
      ],
    );
    eq(
      'planning writes nothing',
      [days.rows.length, versions.rows.length],
      [2, 0],
    );
    eq('recorded', await recordDays(plan.toRecord, days, versions), 4);
    eq(
      'as published, version 1, on the day the newest class was saved; a draft is kept',
      days.rows.map((d: any) => [
        d.orgId,
        d.dateKey,
        d.status,
        d.publishedVersion,
        d.publishedAt?.toISOString().slice(0, 13),
        Boolean(d.draft),
      ]),
      [
        ['a', '2026-12-02', 'published', undefined, undefined, false],
        ['a', '2026-12-03', 'published', 1, '2026-12-01T05', true],
        [undefined, '2026-12-01', 'published', 1, '2026-12-01T05', false],
        ['a', '2026-12-01', 'published', 1, '2026-12-01T09', false],
        ['b', '2026-12-01', 'published', 1, '2026-12-01T07', false],
      ],
    );
    eq(
      'run again, it does nothing',
      [
        await recordDays(plan.toRecord, days, versions),
        planDayBackfill(customRows, days.rows as any).toRecord.length,
        versions.rows.length,
      ],
      [0, 0, 4],
    );

    section('Old ways in');
    for (const path of ['/api/schedule/bulk', '/api/schedule/bulk/validate']) {
      r = await api.call('POST', path, admin, { date: DAY, entries: [] });
      eq(`${path} is gone (404)`, r.status, 404);
    }
  } finally {
    await api.close();
  }
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
