/**
 * A name is data, never a pattern (schedule-import phase 2, task 2).
 *
 * The schedule routes used to build a RegExp straight from `user.name`. A
 * teacher called "A.(b" made every one of their requests throw (an
 * unterminated group), and a "." in a name matched any character, so "A.b"
 * also read "AXb"'s classes. Now:
 *   - a teacher's classes are matched by id wherever the row carries one;
 *   - a name decides only for rows with no teacher id, escaped and matched as
 *     the whole string, case-insensitively;
 *   - the class filter on the student list is escaped the same way.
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
  exactNameRegex,
  teacherAudienceClause,
} from '../../src/services/schedule/scheduleAudience';

const NAME = 'A.(b';

async function main() {
  section('The pattern');
  let built: RegExp | null = null;
  let threw = false;
  try {
    built = exactNameRegex(NAME);
  } catch {
    threw = true;
  }
  check(
    `"${NAME}" builds a pattern instead of throwing`,
    !threw && built instanceof RegExp,
  );
  check(
    'it matches the name itself, in any case',
    !!built && built.test('A.(b') && built.test('a.(B'),
  );
  for (const other of ['AX(b', 'A.(bc', 'xA.(b', 'A.b', 'A(b', 'A..(b']) {
    check(`it does not match "${other}"`, !!built && !built.test(other));
  }
  check(
    'escapeRegExp leaves no metacharacter live',
    new RegExp(`^${escapeRegExp('.*+?^${}()|[]\\')}$`).test('.*+?^${}()|[]\\'),
  );
  check(
    'no name, no pattern',
    exactNameRegex('  ') === null && exactNameRegex(undefined) === null,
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
    'an older row that stored my name in teacherId',
    sees({ teacherId: 'a.(b' }),
  );
  check(
    'a row with no teacher id and my name',
    sees({ teacherName: NAME }) && sees({ teacherId: '', teacherName: NAME }),
  );
  check(
    "NOT a colleague's row that happens to carry my name",
    !sees({ teacherId: 'id-colleague', teacherName: NAME }),
  );
  check(
    'NOT "AX(b"\'s rows, by id or by name',
    !sees({ teacherId: 'AX(b' }) && !sees({ teacherName: 'AX(b' }),
  );
  check(
    'NOT a longer name',
    !sees({ teacherName: 'A.(b Sir' }) && !sees({ teacherId: 'A.(bc' }),
  );
  check(
    'a user with neither ids nor a name matches nothing',
    !matches({ teacherId: '', teacherName: '' }, teacherAudienceClause({})),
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
      JSON.stringify(subjects(r.body)) ===
        JSON.stringify(['Mine by id', 'Mine by name (no id)']),
      JSON.stringify(subjects(r.body)),
    );

    r = await api.call('GET', '/api/schedule', teacher);
    check(
      'the schedule list answers 200 with only their classes',
      r.status === 200 &&
        JSON.stringify(subjects(r.body)) ===
          JSON.stringify(['Mine by id', 'Mine by name (no id)']),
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
        JSON.stringify(subjects(r.body)) ===
          JSON.stringify(['Mine by name (no id)', 'Namesake']),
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
