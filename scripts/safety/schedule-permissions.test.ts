/**
 * Who may create, edit and delete a class (schedule-import phase 2, task 1).
 *
 * Adding, changing or removing a class is the same authority as importing a
 * timetable: `schedule.manage` AND `classes.manage`. Teachers hold the first by
 * default but not the second, so they keep reading the timetable and lose
 * writing it. Before this, any teacher could change any class, and every
 * delete pushed "Class Cancelled" to that class's students.
 *
 * Driven over HTTP through the real router, real auth and real RBAC
 * (scheduleRouteHarness.ts). The checks that matter for a refused request:
 * 403, the stored class unchanged, and nobody notified.
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-permissions.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  bootScheduleRouter,
  check,
  finish,
  section,
  seedRole,
  seedUser,
  sent,
} from './scheduleRouteHarness'; // first: blanks .env before anything reads it
import { rowsIn } from './memoryModels';
import {
  LEGACY_ROLE_PERMISSIONS,
  STANDARD_TEACHER_PERMISSIONS,
} from '../../src/core/rbac/permissions';

async function main() {
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const teacher = seedUser({ name: 'Asha Verma', role: 'teacher' });
  const student = seedUser({
    name: 'Ravi Kumar',
    role: 'student',
    classLevel: '11',
    batch: 'A',
  });
  const helperRole = seedRole('Timetable helper', [
    'schedule.read',
    'schedule.manage',
  ]);
  const editorRole = seedRole('Timetable editor', [
    'schedule.read',
    'schedule.manage',
    'classes.manage',
  ]);
  const helper = seedUser({
    name: 'Helper Staff',
    role: 'teacher',
    roleIds: [helperRole],
  });
  const editor = seedUser({
    name: 'Editor Staff',
    role: 'teacher',
    roleIds: [editorRole],
  });

  const api = await bootScheduleRouter();

  const weekly = (over: Record<string, unknown> = {}) => ({
    scheduleType: 'regular',
    type: 'class',
    dayOfWeek: 3,
    startTimeSlot: '09:00',
    endTimeSlot: '10:00',
    subject: 'Physics',
    classLevel: '11',
    batch: 'A',
    roomNumber: 1,
    teacherId: String(teacher._id),
    ...over,
  });
  const schedules = () => rowsIn('Schedule');
  const rowById = (id: string) => schedules().find((r) => String(r._id) === id);
  const refused = (status: number, body: any) =>
    status === 403 &&
    Array.isArray(body?.required) &&
    body.required.includes('classes.manage');

  try {
    section('Default permissions');
    check(
      'a legacy teacher holds schedule.manage but not classes.manage',
      LEGACY_ROLE_PERMISSIONS.teacher.includes('schedule.manage') &&
        !LEGACY_ROLE_PERMISSIONS.teacher.includes('classes.manage'),
    );
    check(
      'so does a teacher at a platform institute (standard permissions)',
      STANDARD_TEACHER_PERMISSIONS.includes('schedule.manage') &&
        !STANDARD_TEACHER_PERMISSIONS.includes('classes.manage'),
    );

    section('Create');
    let r = await api.call('POST', '/api/schedule', teacher, weekly());
    check(
      'a teacher gets 403, naming classes.manage',
      refused(r.status, r.body),
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    r = await api.call('POST', '/api/schedule', student, weekly());
    check('a student gets 403', r.status === 403, `${r.status}`);
    r = await api.call('POST', '/api/schedule', helper, weekly());
    check(
      'a custom role with schedule.manage alone gets 403',
      refused(r.status, r.body),
      `${r.status}`,
    );
    r = await api.call('POST', '/api/schedule', null, weekly());
    check('no token gets 401', r.status === 401, `${r.status}`);
    check(
      'nothing was stored and nobody was notified',
      schedules().length === 0 && sent.length === 0,
      `${schedules().length} rows, ${sent.length} notifications`,
    );

    r = await api.call('POST', '/api/schedule', admin, weekly());
    check(
      'an admin creates the class (201)',
      r.status === 201,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    const classId = String(r.body?._id ?? '');
    check('it is stored', !!rowById(classId));
    check(
      'and its students and teacher are told',
      sent.some((n) => n.fn === 'sendScheduleNotification') &&
        sent.some((n) => n.fn === 'sendTeacherNotification'),
    );

    r = await api.call(
      'POST',
      '/api/schedule',
      editor,
      weekly({ startTimeSlot: '11:00', endTimeSlot: '12:00', roomNumber: 2 }),
    );
    check(
      'a custom role holding both permissions creates a class too (201)',
      r.status === 201,
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    section('Edit');
    sent.length = 0;
    r = await api.call('PUT', `/api/schedule/${classId}`, teacher, {
      subject: 'Chemistry',
    });
    check(
      'a teacher gets 403',
      refused(r.status, r.body),
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    r = await api.call('PUT', `/api/schedule/${classId}`, helper, {
      subject: 'Chemistry',
    });
    check(
      'a custom role with schedule.manage alone gets 403',
      refused(r.status, r.body),
      `${r.status}`,
    );
    check(
      'the class is unchanged and nobody was notified',
      rowById(classId)?.subject === 'Physics' && sent.length === 0,
      `${rowById(classId)?.subject}, ${sent.length} notifications`,
    );
    r = await api.call('PUT', `/api/schedule/${classId}`, admin, {
      subject: 'Chemistry',
    });
    check(
      'an admin edits it (200)',
      r.status === 200 && rowById(classId)?.subject === 'Chemistry',
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    section('Delete');
    sent.length = 0;
    r = await api.call('DELETE', `/api/schedule/${classId}`, teacher);
    check(
      'a teacher gets 403',
      refused(r.status, r.body),
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check(
      'the class is still active and no "Class Cancelled" went out',
      rowById(classId)?.isActive === true && sent.length === 0,
      `${rowById(classId)?.isActive}, ${sent.length} notifications`,
    );
    r = await api.call('DELETE', `/api/schedule/${classId}`, admin);
    check(
      'an admin deletes it (200)',
      r.status === 200 && r.body?.success === true,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check(
      'the weekly class is retired, not erased',
      rowById(classId)?.isActive === false && !!rowById(classId)?.effectiveTo,
    );
    check(
      'and its students are told it is cancelled',
      sent.some(
        (n) =>
          n.fn === 'sendScheduleNotification' &&
          String(n.args[0]).startsWith('Class Cancelled'),
      ),
    );

    section('Clear a day');
    r = await api.call('DELETE', '/api/schedule/date/2026-12-16', teacher);
    check(
      'a teacher gets 403',
      refused(r.status, r.body),
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    r = await api.call('DELETE', '/api/schedule/date/2026-12-16', admin);
    check(
      'an admin clears it (200)',
      r.status === 200 && r.body?.success === true,
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    section('Teachers keep read access');
    r = await api.call(
      'GET',
      '/api/schedule/day-view?date=2026-12-16',
      teacher,
    );
    check(
      'day view (200)',
      r.status === 200,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    r = await api.call(
      'GET',
      '/api/schedule/institute-view?date=2026-12-16',
      teacher,
    );
    check('institute view (200)', r.status === 200, `${r.status}`);
    r = await api.call('GET', '/api/schedule', teacher);
    check('the schedule list (200)', r.status === 200, `${r.status}`);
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
