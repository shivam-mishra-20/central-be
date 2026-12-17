/**
 * Reading batches writes nothing (schedule-import phase 2, task 6).
 *
 * In the existing system, every read of the batch list used to fold its
 * "Advanced" and "Basic" batches into "Advanced/Basic": it created or updated
 * the merged batch, deleted the two, and moved every student and class onto
 * the new name. All that happened inside GET requests. The merge is now a
 * one-off script (scripts/merge-advanced-basic-batches.ts) that a person runs.
 *
 * This suite seeds Advanced, Basic and Morning in the existing realm, then
 * reads batches through every path that used to merge:
 *   GET /api/schedule/batches, GET /api/schedule/firebase/batches, and
 *   getStudentBatchConfigFromDatabase() (the sign-up, student-form and
 *   class-request pickers, and the photo import).
 * It checks that every batch, student and class is byte-for-byte as before.
 *
 *   npx ts-node --transpile-only scripts/safety/batch-reads-readonly.test.ts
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
import { rowsIn, seed } from './memoryModels';
import { serviceRealm } from '../../src/core/realm/realm';
import { getStudentBatchConfigFromDatabase } from '../../src/services/batchConfigService';

const snapshot = () =>
  JSON.stringify({
    batches: rowsIn('Batch'),
    users: rowsIn('User'),
    schedules: rowsIn('Schedule'),
  });

async function main() {
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const teacher = seedUser({ name: 'Asha Verma', role: 'teacher' });
  seedUser({
    name: 'Ravi Kumar',
    role: 'student',
    classLevel: 'Class 11',
    batch: 'Basic',
  });
  seed('Batch', [
    { name: 'Advanced', classLevels: ['11'], isDefault: false },
    { name: 'Basic', classLevels: ['12'], isDefault: true },
    { name: 'Morning', classLevels: ['12'], isDefault: false },
  ]);
  seed('Schedule', [
    {
      scheduleType: 'regular',
      dayOfWeek: 'Monday',
      startTimeSlot: '09:00',
      endTimeSlot: '10:00',
      subject: 'Physics',
      classLevel: '11',
      batch: 'Advanced',
      batches: ['Advanced', 'Morning'],
      teacherId: String(teacher._id),
      isActive: true,
    },
  ]);
  const api = await bootScheduleRouter();

  try {
    section('Setting');
    check(
      'this process is the existing system (where the merge used to run)',
      serviceRealm() === 'existing',
      serviceRealm(),
    );

    const before = snapshot();

    section('GET /api/schedule/batches');
    let r = await api.call('GET', '/api/schedule/batches', admin);
    const names = (body: any) =>
      Array.isArray(body) ? body.map((b: any) => b.name) : body;
    check(
      'answers 200',
      r.status === 200,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check(
      'lists Advanced and Basic separately, as stored',
      JSON.stringify(names(r.body)) ===
        JSON.stringify(['Advanced', 'Basic', 'Morning']),
      JSON.stringify(names(r.body)),
    );
    check('changed nothing', snapshot() === before);

    r = await api.call('GET', '/api/schedule/batches?classLevel=11', teacher);
    check(
      'a teacher reading class 11 gets Advanced (200)',
      r.status === 200 &&
        JSON.stringify(names(r.body)) === JSON.stringify(['Advanced']),
      `${r.status} ${JSON.stringify(names(r.body))}`,
    );
    check('changed nothing', snapshot() === before);

    section('GET /api/schedule/firebase/batches');
    r = await api.call('GET', '/api/schedule/firebase/batches', admin);
    check(
      'lists Advanced and Basic separately (200)',
      r.status === 200 &&
        JSON.stringify(names(r.body)) ===
          JSON.stringify(['Advanced', 'Basic', 'Morning']),
      `${r.status} ${JSON.stringify(names(r.body))}`,
    );
    check('changed nothing', snapshot() === before);

    section('getStudentBatchConfigFromDatabase()');
    const config = await getStudentBatchConfigFromDatabase();
    check(
      'class 11 offers Advanced; class 12 offers Basic and Morning',
      JSON.stringify(config.batchRules['11']) ===
        JSON.stringify(['Advanced']) &&
        JSON.stringify(config.batchRules['12']) ===
          JSON.stringify(['Basic', 'Morning']),
      JSON.stringify(config.batchRules),
    );
    check('changed nothing', snapshot() === before);

    section('Afterwards');
    check(
      'no "Advanced/Basic" batch was created',
      !rowsIn('Batch').some((b) => b.name === 'Advanced/Basic'),
    );
    check(
      'the student is still in Basic',
      rowsIn('User').some((u) => u.role === 'student' && u.batch === 'Basic'),
    );
    check(
      'the class is still for Advanced',
      rowsIn('Schedule')[0]?.batch === 'Advanced',
      rowsIn('Schedule')[0]?.batch,
    );
  } finally {
    await api.close();
  }
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
