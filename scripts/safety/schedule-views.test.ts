/**
 * The published day as each person sees it (schedule-import phase 6), over HTTP
 * through the real routers, with the institute's own sheet for 16-12-2026
 * (fixtures/make-schedule-workbook.ts) uploaded and published first.
 *
 *   1. what every class carries: type, subject, notes, co-teachers, room name
 *   2. the day itself: source, published version, "updated at"
 *   3. a combined class is one entry for its teacher, two for the institute
 *   4. a teacher's classes are theirs by id, co-teaching included, never by name
 *   5. notes that name students reach that batch, its parents and staff only
 *   6. a parent reads a verified child's day and nobody else's
 *   7. every schedule notification carries its date
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-views.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  CONFIRMED,
  bootScheduleRouter,
  check,
  finish,
  realNotifications,
  section,
  seedUser,
  sent,
} from './scheduleRouteHarness'; // first
import { rowsIn, seed } from './memoryModels';
import {
  SHEET_DATE as DAY,
  buildDailyScheduleWorkbook,
} from './fixtures/make-schedule-workbook';
import {
  BATCHES,
  ROOMS,
  SUBJECTS,
  TEACHERS,
  firstName,
} from './fixtures/schedule-sheet-institute';
import { combineClasses } from '../../src/services/schedule/scheduleView';
import { pushContentFor } from '../../src/services/pushDelivery';

const j = (v: unknown) => JSON.stringify(v);
const eq = (label: string, actual: unknown, expected: unknown) =>
  check(
    label,
    j(actual) === j(expected),
    `expected ${j(expected)}\n      got      ${j(actual)}`,
  );

const ORG = 'org-abhigyan';

async function main() {
  // ── The institute ─────────────────────────────────────────────────────────
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const people = Object.fromEntries(
    TEACHERS.map((name) => [
      firstName(name),
      seedUser({ name, role: 'teacher' }),
    ]),
  );
  const pupil = (name: string, classLevel: string, batch: string) =>
    seedUser({ name, role: 'student', classLevel, batch, orgId: ORG });
  const sanyam = pupil('Asha', '9', 'Sanyam');
  const jee = pupil('Vedant', '12', 'JEE');
  const bright = pupil('Tara', '8', 'Bright Day');
  const parent = seedUser({ name: 'Mrs Shah', role: 'parent', orgId: ORG });
  seed('GuardianLink', [
    {
      orgId: ORG,
      parentId: parent._id,
      studentId: jee._id,
      status: 'verified',
    },
    {
      orgId: ORG,
      parentId: parent._id,
      studentId: sanyam._id,
      status: 'pending',
    },
  ]);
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
      priyanshu: 'Maths',
      soniya: 'Biology',
      shivam: 'Social Studies',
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
  // A weekly Thursday, for a date with no daily schedule.
  seed('Schedule', [
    {
      scheduleType: 'regular',
      dayOfWeek: 4,
      classLevel: '9',
      batch: 'Sanyam',
      batches: ['Sanyam'],
      subject: 'Weekly Maths',
      teacherId: String(people.govind._id),
      teacherName: 'Govind Patel',
      startTimeSlot: '15:30',
      endTimeSlot: '16:30',
      roomNumber: 1,
      notes: 'Asha to bring the model',
      isActive: true,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    },
  ]);

  const api = await bootScheduleRouter();
  const day = (path = '') => `/api/schedule/days/${DAY}${path}`;
  const get = async (path: string, user: any) => {
    const r = await api.call('GET', path, user);
    if (r.status !== 200) throw new Error(`${path}: ${r.status} ${j(r.body)}`);
    return r.body;
  };
  const dayView = (user: any, date = DAY) =>
    get(`/api/schedule/day-view?with=day&date=${date}`, user);
  const institute = (user: any, query = '') =>
    get(`/api/schedule/institute-view?with=day&date=${DAY}${query}`, user);
  const at = (view: any, start: string, batch?: string) =>
    view.classes.find(
      (c: any) =>
        c.startTimeSlot === start && (!batch || c.batches.includes(batch)),
    );

  try {
    // ── The office publishes the sheet ──────────────────────────────────────
    let r = await api.upload(
      '/api/schedule/import-excel',
      admin,
      {
        field: 'file',
        name: 'Daily Schedule.xlsx',
        content: await buildDailyScheduleWorkbook(),
      },
      { date: DAY },
    );
    if (r.status !== 200) throw new Error(j(r.body));
    const draft = async () => (await get(day(), admin)).draft;
    const first = await draft();
    // At 5:30 the sheet has two teachers in P3, and Nitesh sir in two rooms.
    const rows = first.rows.map((row: any) =>
      row.startTimeSlot !== '17:30'
        ? row
        : row.teacherName === 'Chandan Singh'
          ? { ...row, roomNumber: 15 }
          : row.classLevel === '12'
            ? {
                ...row,
                teacherId: String(people.abhigyan._id),
                teacherName: 'Abhigyan Gautam',
              }
            : row,
    );
    r = await api.call('PUT', day('/draft'), admin, {
      rows,
      baseUpdatedAt: first.updatedAt,
    });
    if (r.status !== 200) throw new Error(j(r.body));
    r = await api.call('POST', day('/publish'), admin, {
      confirmed: CONFIRMED,
    });
    if (r.status !== 200)
      throw new Error(
        `the fixture could not be published: ${j((await draft())?.issues ?? r.body)}`,
      );
    const announced = sent.splice(0);

    section('What a class carries');
    let mine = await dayView(sanyam);
    const test = at(mine, '15:30');
    eq(
      'a test: its type, subject, room name and number',
      [test.type, test.subject, test.roomName, test.roomNumber],
      ['exam', 'Biology', 'P1', 12],
    );
    const coTaught = at(await dayView(bright), '15:30');
    eq(
      'two teachers: the second is a co-teacher; no room has no number',
      [
        coTaught.teacherName,
        coTaught.coTeachers.map((t: any) => t.teacherName),
        coTaught.roomNumber,
        coTaught.roomName,
      ],
      ['Kamal Joshi', ['Soniya Arora'], null, 'No room'],
    );
    const withNote = at(await dayView(jee), '18:30');
    eq(
      'the note written in the cell',
      [withNote.notes, withNote.teacherName, withNote.roomName],
      ['Vedant and Aranav B', 'Nitesh Thakur', 'Room 3'],
    );
    const list = await get(`/api/schedule/day-view?date=${DAY}`, sanyam);
    eq(
      'apps already installed still get the bare list, same classes',
      [Array.isArray(list), list.map((c: any) => c._id)],
      [true, mine.classes.map((c: any) => c._id)],
    );

    section('The day');
    const { publishedAt } = rowsIn('ScheduleDay')[0];
    eq('published once: version 1, not "updated"', mine.day, {
      dateKey: DAY,
      dayOfWeek: 3,
      source: 'daily',
      publishedVersion: 1,
      publishedAt: publishedAt.toISOString(),
      updatedAt: null,
    });
    eq(
      'the institute view says the same',
      (await institute(sanyam)).day,
      mine.day,
    );
    eq(
      'a date on the weekly timetable has no version',
      (await dayView(sanyam, '2026-12-17')).day,
      {
        dateKey: '2026-12-17',
        dayOfWeek: 4,
        source: 'weekly',
        publishedVersion: null,
        publishedAt: null,
        updatedAt: null,
      },
    );
    const live = await get('/api/schedule/live', sanyam);
    check(
      '/live carries the day too',
      live.day.dateKey === live.dateKey && live.day.source === live.source,
      j(live.day),
    );

    section('Combined classes');
    const priyanshu = await dayView(people.priyanshu);
    const together = at(priyanshu, '16:30');
    eq(
      'their teacher has it once, with both batches',
      [
        priyanshu.classes.filter((c: any) => c.startTimeSlot === '16:30')
          .length,
        together.classLabel,
        together.batches,
        together.ids.length,
        together.roomName,
      ],
      [1, 'Class 9 · Sanyam, ICSE', ['Sanyam', 'ICSE'], 2, 'P3'],
    );
    eq(
      'each batch has its own',
      [at(await dayView(sanyam), '16:30').batch, test.classLabel],
      ['Sanyam', 'Class 9 · Sanyam'],
    );
    const at1630 = (view: any) =>
      view.classes.filter(
        (c: any) => c.startTimeSlot === '16:30' && c.classLevel === '9',
      ).length;
    eq(
      'the institute view: one per batch, or once when asked',
      [
        at1630(await institute(admin)),
        at1630(await institute(people.govind)),
        at1630(await institute(people.govind, '&combined=once')),
      ],
      [2, 2, 1],
    );
    // Not in the sheet: a class of two classes, a test beside a class.
    const row = (over: any) => ({
      _id: Math.random(),
      type: 'class',
      subject: 'Maths',
      startTimeSlot: '09:00',
      endTimeSlot: '10:00',
      roomNumber: 14,
      teacherId: 't1',
      teacherName: 'Govind Patel',
      coTeachers: [],
      students: [],
      notes: '',
      ...over,
    });
    const [both, ...rest] = combineClasses([
      row({ classLevel: '9', batches: ['ICSE'], notes: 'Ch 4' }),
      row({
        classLevel: '10',
        batches: ['JEE CBSE'],
        subject: 'Maths Practical',
        notes: 'Ch 4',
        coTeachers: [{ teacherId: 't2', teacherName: 'Soniya Arora' }],
      }),
    ] as any);
    eq(
      'two classes together: both named, the note once, every teacher',
      [
        rest.length,
        both.classLabel,
        both.subject,
        both.notes,
        both.coTeachers.map((t) => t.teacherName),
      ],
      [
        0,
        'Class 9 · ICSE + Class 10 · JEE CBSE',
        'Maths / Maths Practical',
        'Ch 4',
        ['Soniya Arora'],
      ],
    );
    const apart = (label: string, a: any, b: any) =>
      eq(
        `${label}: two entries`,
        combineClasses([
          row({ classLevel: '9', batches: ['ICSE'], ...a }),
          row({ classLevel: '9', batches: ['Sanyam'], ...b }),
        ] as any).length,
        2,
      );
    apart('a test beside a class', { type: 'exam' }, {});
    apart('two rooms', {}, { roomNumber: 15 });
    apart('two teachers', {}, { teacherId: 't2', teacherName: 'Nitesh' });
    apart('half an hour later', {}, { startTimeSlot: '09:30' });

    section('Whose classes');
    const soniya = await dayView(people.soniya);
    eq(
      'a co-teacher has the class they share, and their own',
      soniya.classes.map((c: any) => `${c.startTimeSlot} ${c.classLabel}`),
      ['15:30 Class 8 · Bright Day', '16:30 Class 12 · Biology ICSE'],
    );
    const namesake = seedUser({ name: 'Soniya Arora', role: 'teacher' });
    eq(
      'somebody else of the same name has none of it',
      (await dayView(namesake)).classes,
      [],
    );

    section('Notes that name students');
    const NAMES = 'Vedant';
    const notesSeen = (view: any) =>
      view.classes.map((c: any) => c.notes).filter(Boolean);
    check(
      'the batch reads them, in the institute view as well',
      notesSeen(await institute(jee)).includes('Vedant and Aranav B') &&
        notesSeen(await institute(jee)).includes('Jasmine'),
      j(notesSeen(await institute(jee))),
    );
    const others = await institute(sanyam);
    check(
      'another batch sees the class without them',
      !j(others).includes(NAMES) &&
        !j(others).includes('Jasmine') &&
        others.classes.length === (await institute(admin)).classes.length,
      j(notesSeen(others)),
    );
    check(
      'nor are they in the old list, or the old list for teachers',
      !j(
        await get(`/api/schedule/institute-view?date=${DAY}`, sanyam),
      ).includes(NAMES),
    );
    check(
      'every teacher and the office read them',
      [people.govind, admin].length ===
        (
          await Promise.all(
            [people.govind, admin].map(async (who) =>
              j(await institute(who)).includes(NAMES),
            ),
          )
        ).filter(Boolean).length,
    );
    const weekly = (user: any) =>
      get('/api/schedule/timetable?classLevel=9&batch=Sanyam', user);
    check(
      'the weekly grid, which any student can ask for, has them for staff only',
      j(await weekly(admin)).includes('Asha to bring') &&
        !j(await weekly(jee)).includes('Asha to bring'),
    );
    r = await api.call('GET', `/api/schedule/institute-view?date=${DAY}`, null);
    eq('nobody reads any of it without signing in (401)', r.status, 401);

    section('Parents');
    const ward = (id: unknown, query = '') =>
      api.call('GET', `/api/parent/wards/${id}/schedule${query}`, parent);
    r = await ward(jee._id, `?date=${DAY}`);
    eq(
      'a verified child’s day, notes included',
      [r.status, r.body.day, r.body.classes?.map((c: any) => c.notes)],
      [200, mine.day, (await dayView(jee)).classes.map((c: any) => c.notes)],
    );
    check(
      'without what is the institute’s own',
      !('students' in r.body.classes[0]) &&
        !('sourceCell' in r.body.classes[0]),
      j(r.body.classes[0]),
    );
    eq(
      'not a child whose link is not verified, nor anybody else’s',
      [(await ward(sanyam._id)).status, (await ward(bright._id)).status],
      [404, 404],
    );
    eq(
      'a date that is not one (400)',
      (await ward(jee._id, '?date=soon')).status,
      400,
    );
    r = await api.call('GET', `/api/schedule/day-view?date=${DAY}`, parent);
    eq('and no other schedule route (403)', r.status, 403);

    section('Published again');
    const [entry] = rowsIn('Schedule').filter(
      (c) => c.dateKey === DAY && c.notes === 'Vedant and Aranav B',
    );
    r = await api.call('PUT', `/api/schedule/${entry._id}`, admin, {
      roomNumber: 14,
    });
    check('a class moves to P3', r.status === 200, j(r.body));
    mine = await dayView(jee);
    eq(
      'version 2, updated then, and the class is in P3',
      [
        mine.day.publishedVersion,
        mine.day.updatedAt,
        at(mine, '18:30').roomName,
      ],
      [2, rowsIn('ScheduleDay')[0].publishedAt.toISOString(), 'P3'],
    );

    section('Notifications');
    const changed = sent.splice(0);
    check(
      'everyone told about the day is told its date',
      announced.length > 10 &&
        changed.length > 0 &&
        [...announced, ...changed].every(({ args }) => args[4] === DAY),
      j([...announced, ...changed].map(({ fn, args }) => [fn, args[4]])),
    );
    const { sendScheduleNotification, sendTeacherNotification } =
      realNotifications;
    await sendScheduleNotification('New day', 'Text', '12', 'JEE', DAY);
    await sendScheduleNotification('Weekly class', 'Text', '12', 'JEE');
    await sendTeacherNotification(
      String(people.govind._id),
      'New day',
      'Text',
      'schedule',
      DAY,
    ).catch(() => undefined); // no pushes here
    const [forDay, forWeekly, forTeacher] = rowsIn('Notification');
    eq(
      'the inbox entry says which day, or none for a weekly class',
      [forDay.data, forWeekly.data, forTeacher.data],
      [
        { type: 'schedule_update', date: DAY },
        { type: 'schedule_update' },
        {
          type: 'schedule_update',
          role: 'teacher',
          screen: '/(teacher)/more/schedule',
          date: DAY,
        },
      ],
    );
    eq('and so does the push', pushContentFor(forDay as any).data, {
      notificationId: String(forDay._id),
      type: 'schedule_update',
      date: DAY,
    });
  } finally {
    await api.close();
  }
}

main()
  .then(() => finish())
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
