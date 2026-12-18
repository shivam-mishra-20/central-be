/**
 * Students picked for a class are saved (schedule-import phase 2, task 3).
 *
 * The admin web form sent its picks as `selectedStudents`; the schema field is
 * `students`, so Mongoose dropped every one of them and the class reached its
 * class and batch only. The web form now sends `students`, and the API still
 * reads `selectedStudents` from a page that has not reloaded since. Driven
 * over HTTP through the real router (scheduleRouteHarness.ts).
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-students.test.ts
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
import { rowsIn } from './memoryModels';

async function main() {
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const teacher = seedUser({ name: 'Asha Verma', role: 'teacher' });
  // Class 11 batch A — the class below is for class 12, so only a pick reaches them.
  const picked = seedUser({
    name: 'Ravi Kumar',
    role: 'student',
    classLevel: '11',
    batch: 'A',
  });
  const other = seedUser({
    name: 'Meera Shah',
    role: 'student',
    classLevel: '11',
    batch: 'A',
  });
  const api = await bootScheduleRouter();

  const doubtClass = (over: Record<string, unknown>) => ({
    scheduleType: 'custom',
    type: 'class',
    date: '2026-12-16',
    startTimeSlot: '15:00',
    endTimeSlot: '16:00',
    subject: 'Doubt clearing',
    classLevel: '12',
    batch: 'B',
    roomNumber: 4,
    teacherId: String(teacher._id),
    ...over,
  });
  const stored = (id: string) =>
    rowsIn('Schedule').find((r) => String(r._id) === id);
  const subjectsFor = (body: any) =>
    Array.isArray(body) ? body.map((x: any) => x.subject) : body;

  try {
    section('Create');
    let r = await api.call(
      'POST',
      '/api/schedule',
      admin,
      doubtClass({ students: [String(picked._id)] }),
    );
    const id = String(r.body?._id ?? '');
    check(
      'a class created with `students` (201)',
      r.status === 201,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check(
      'stores the picked student',
      JSON.stringify(stored(id)?.students) ===
        JSON.stringify([String(picked._id)]),
      JSON.stringify(stored(id)?.students),
    );

    r = await api.call(
      'POST',
      '/api/schedule',
      admin,
      doubtClass({
        selectedStudents: [String(other._id), String(other._id), ''],
        startTimeSlot: '17:00',
        endTimeSlot: '18:00',
      }),
    );
    const legacyId = String(r.body?._id ?? '');
    check(
      'a page still sending `selectedStudents` (201)',
      r.status === 201,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check(
      'has its pick stored as `students`, once, blanks dropped',
      JSON.stringify(stored(legacyId)?.students) ===
        JSON.stringify([String(other._id)]),
      JSON.stringify(stored(legacyId)?.students),
    );
    check(
      'and no `selectedStudents` field is stored',
      stored(legacyId) && !('selectedStudents' in stored(legacyId)!),
    );

    section('Who sees it');
    r = await api.call('GET', '/api/schedule/day-view?date=2026-12-16', picked);
    check(
      'the picked student sees the class on their day view',
      r.status === 200 && subjectsFor(r.body).includes('Doubt clearing'),
      `${r.status} ${JSON.stringify(subjectsFor(r.body))}`,
    );

    section('Edit');
    r = await api.call('PUT', `/api/schedule/${id}`, admin, {
      students: [String(picked._id), String(other._id)],
    });
    check(
      'an edit replaces the picks (200)',
      r.status === 200 &&
        JSON.stringify(stored(id)?.students) ===
          JSON.stringify([String(picked._id), String(other._id)]),
      JSON.stringify(stored(id)?.students),
    );
    r = await api.call('PUT', `/api/schedule/${id}`, admin, {
      subject: 'Doubt clearing (Maths)',
    });
    check(
      'an edit that does not mention students leaves them alone',
      r.status === 200 && stored(id)?.students?.length === 2,
      JSON.stringify(stored(id)?.students),
    );
    r = await api.call('PUT', `/api/schedule/${id}`, admin, { students: [] });
    check(
      'an empty list clears them',
      r.status === 200 && stored(id)?.students?.length === 0,
      JSON.stringify(stored(id)?.students),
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
