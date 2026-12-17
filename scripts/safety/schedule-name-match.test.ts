/**
 * A name is data, never a pattern (schedule-import phase 2, task 2), and never
 * decides whose class it is (phase 6, task 2).
 *
 * The schedule routes used to build a RegExp straight from `user.name`. A
 * teacher called "A.(b" made every one of their requests throw (an
 * unterminated group), and a "." in a name matched any character, so "A.b"
 * also read "AXb"'s classes. Now:
 *   - a teacher's classes are matched by id only, co-teaching included;
 *   - classes that name a teacher without an id are linked by a script
 *     (scripts/schedule-teacher-ids.ts), whose plan is checked here;
 *   - the class filter on the student list is escaped.
 *
 * Pure checks of the filter (scheduleAudience.ts) against an in-memory query
 * evaluator, then the real routes over HTTP (scheduleRouteHarness.ts).
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-name-match.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  bootScheduleRouter,
  check,
  finish,
  section,
  seedUser,
} from './scheduleRouteHarness'; // first
import { matches, seed } from './memoryModels';
import {
  escapeRegExp,
  teacherAudienceClause,
} from '../../src/services/schedule/scheduleAudience';
import { planTeacherIds } from '../../src/services/schedule/teacherIdPlan';

const NAME = 'A.(b';

async function main() {
  section('The pattern');
  check(
    'escapeRegExp leaves no metacharacter live',
    new RegExp(`^${escapeRegExp('.*+?^${}()|[]\\')}$`).test('.*+?^${}()|[]\\'),
  );

  section('Whose rows a teacher sees');
  const me = { id: 'id-me', _id: 'id-me', firebaseUid: 'fb-me', name: NAME };
  const clause = teacherAudienceClause(me);
  const sees = (row: Record<string, unknown>) => matches(row, clause);
  check(
    'a row with my id',
    sees({ teacherId: 'id-me', teacherName: 'Someone' }),
  );
  check('a row with my Firebase uid', sees({ teacherId: 'fb-me' }));
  check(
    'a row I teach together with someone else',
    sees({ teacherId: 'id-other', coTeachers: [{ teacherId: 'fb-me' }] }),
  );
  check(
    'NOT a row that has only my name, wherever it is written',
    !sees({ teacherId: NAME }) &&
      !sees({ teacherName: NAME }) &&
      !sees({ teacherId: '', teacherName: NAME }) &&
      !sees({ teacherId: 'id-other', coTeachers: [{ teacherName: NAME }] }),
  );
  check(
    "NOT a colleague's row that happens to carry my name",
    !sees({ teacherId: 'id-colleague', teacherName: NAME }),
  );
  check(
    'a user with no id matches nothing',
    !matches({ teacherId: '', teacherName: '' }, teacherAudienceClause({})),
  );

  section('Classes with a name and no id: what the script would link');
  const accounts = [
    { _id: 'u1', name: 'Govind  Patel', firebaseUid: 'fb1' },
    { _id: 'u2', name: 'Nitesh Thakur' },
    { _id: 'u3', name: 'nitesh thakur' },
    { _id: 'u4', name: 'Soniya Arora', orgId: 'org-2' },
  ];
  const plan = planTeacherIds(
    [
      { _id: 1, teacherId: 'u1', teacherName: 'Govind Patel' },
      { _id: 2, teacherId: 'fb1' },
      { _id: 3, teacherId: 'govind patel ' },
      {
        _id: 4,
        teacherName: 'GOVIND PATEL',
        coTeachers: [
          { teacherId: 'u2' },
          { teacherId: '', teacherName: 'Govind Patel' },
        ],
      },
      { _id: 5, teacherName: 'Nitesh Thakur' },
      { _id: 6, teacherName: 'Soniya Arora' },
      { _id: 7, orgId: 'org-2', teacherName: 'Soniya Arora' },
      { _id: 8, teacherName: 'TBA' },
      { _id: 9, teacherId: 'deleted-account', teacherName: 'Govind Patel' },
    ],
    accounts,
  );
  check(
    'a whole name that is one teacher’s, in their own organization',
    JSON.stringify(plan.links.map((l) => [l.rowId, l.field, l.to])) ===
      JSON.stringify([
        [3, 'teacherId', 'u1'],
        [4, 'teacherId', 'u1'],
        [4, 'coTeachers.1.teacherId', 'u1'],
        [7, 'teacherId', 'u4'],
      ]),
    JSON.stringify(plan.links),
  );
  check(
    'a name two teachers have, and one nobody has, are left for a person',
    plan.linked === 3 &&
      JSON.stringify([...plan.several]) ===
        JSON.stringify([['Nitesh Thakur', 1]]) &&
      JSON.stringify([...plan.nobody]) ===
        JSON.stringify([
          ['Soniya Arora', 1],
          ['deleted-account', 1],
        ]),
    JSON.stringify([plan.linked, [...plan.several], [...plan.nobody]]),
  );

  section('Over HTTP');
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const teacher = seedUser({ name: NAME, role: 'teacher' });
  const lookalike = seedUser({ name: 'AX(b', role: 'teacher' });
  const namesake = seedUser({ name: NAME, role: 'teacher' }); // a different person, same name
  const createdBy = admin._id;
  const wed = (over: Record<string, unknown>) => ({
    scheduleType: 'regular',
    type: 'class',
    isActive: true,
    dayOfWeek: 3,
    startTimeSlot: '09:00',
    endTimeSlot: '10:00',
    classLevel: '11',
    batch: 'A',
    batches: ['A'],
    roomNumber: 1,
    createdBy,
    ...over,
  });
  seed('Schedule', [
    wed({
      subject: 'Mine by id',
      teacherId: String(teacher._id),
      teacherName: NAME,
    }),
    wed({
      subject: 'Mine by name (no id)',
      teacherName: NAME,
      startTimeSlot: '10:00',
      endTimeSlot: '11:00',
    }),
    wed({
      subject: 'Lookalike',
      teacherId: String(lookalike._id),
      teacherName: 'AX(b',
      roomNumber: 2,
    }),
    wed({
      subject: 'Namesake',
      teacherId: String(namesake._id),
      teacherName: NAME,
      roomNumber: 3,
    }),
  ]);

  const api = await bootScheduleRouter();
  try {
    let r = await api.call(
      'GET',
      '/api/schedule/day-view?date=2026-12-16',
      teacher,
    );
    const subjects = (body: any) =>
      Array.isArray(body) ? body.map((x: any) => x.subject).sort() : body;
    check(
      `day view for "${NAME}" answers 200`,
      r.status === 200,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check(
      'and shows only their classes',
      JSON.stringify(subjects(r.body)) === JSON.stringify(['Mine by id']),
      JSON.stringify(subjects(r.body)),
    );

    r = await api.call('GET', '/api/schedule', teacher);
    check(
      'the schedule list answers 200 with only their classes',
      r.status === 200 &&
        JSON.stringify(subjects(r.body)) === JSON.stringify(['Mine by id']),
      `${r.status} ${JSON.stringify(subjects(r.body))}`,
    );

    r = await api.call(
      'GET',
      '/api/schedule/day-view?date=2026-12-16',
      namesake,
    );
    check(
      "their namesake sees only the namesake's class",
      r.status === 200 &&
        JSON.stringify(subjects(r.body)) === JSON.stringify(['Namesake']),
      `${r.status} ${JSON.stringify(subjects(r.body))}`,
    );

    seed('User', [
      {
        name: 'Student One',
        role: 'student',
        status: 'approved',
        classLevel: 'Class 1(',
      },
      {
        name: 'Student Two',
        role: 'student',
        status: 'approved',
        classLevel: 'Class 1',
      },
    ]);
    r = await api.call(
      'GET',
      `/api/schedule/students?classLevel=${encodeURIComponent('1(')}`,
      admin,
    );
    check(
      'the student list takes a class with "(" in it (200, not 500)',
      r.status === 200,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check(
      'and returns that class only',
      Array.isArray(r.body) &&
        r.body.length === 1 &&
        r.body[0].name === 'Student One',
      JSON.stringify(r.body),
    );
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
