/**
 * A student cannot take a classmate's name, and with it their marks.
 *
 * Found in the audit of 2026-12-26: older marks carry only a name and a class,
 * and a student could change their own name from the app.
 *
 * The REAL routers over a real socket, in-memory models.
 *
 *   npm run safety:profile-name
 */

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import { bootRoutes, check, finish, section, seedUser, type TestUser } from './scheduleRouteHarness'; // first: it blanks .env
import './fakeBucket';
import { rowsIn, seed } from './memoryModels';

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

const nameOf = (user: TestUser) => rowsIn('User').find((u) => String(u._id) === String(user._id))!.name;

async function main() {
  const h = await bootRoutes({
    '/api/auth': require('../../src/routes/api/authRoutes').default,
    '/api/offline-results': require('../../src/routes/api/offlineResultsRoutes').default,
  });
  const person = { email: 'x@test.local', password: 'not-a-real-password' };
  const asha = seedUser({ ...person, name: 'Asha', email: 'asha@test.local', role: 'student', classLevel: 'Class 11' });
  const dev = seedUser({ ...person, name: 'Dev', email: 'dev@test.local', role: 'student', classLevel: 'Class 11' });
  const rao = seedUser({ ...person, name: 'Rao', email: 'rao@test.local', role: 'teacher' });
  const learner = seedUser({ ...person, name: 'Guest', email: 'guest@test.local', role: 'student', accountType: 'PUBLIC_LEARNER' });
  // An old test: its rows carry names and no account ids.
  seed('TestResult', [{ testName: 'Old test', testDate: '2025-06-01', class: 'Class 11', subject: 'Physics', maxMarks: 50, studentResults: [{ studentId: 'old-1', studentName: 'Dev', marksObtained: 41 }] }]);
  seed('OfflineResult', [{ class: 'Class 11', name: 'Asha', subject: 'Physics', marks: 9, outOf: 10, testDate: '2025-06-01' }]);
  const save = (user: TestUser, body: unknown) => h.call('PATCH', '/api/auth/profile', user, body);
  const marks = async (user: TestUser) => ((await h.call('GET', '/api/offline-results/student', user)).body as any[]).map((r) => r.marks);

  section('A student');
  const taken = await save(asha, { name: 'Dev', phone: '9000000000' });
  eq("cannot take a classmate's name", [taken.status, taken.body.code, nameOf(asha)], [403, 'NAME_LOCKED', 'Asha']);
  eq("and sees none of the classmate's marks", await marks(asha), []);
  eq('the classmate still sees them', await marks(dev), [41]);
  eq('an app that sends the unchanged name along can save a phone number', [(await save(asha, { name: ' Asha ', phone: '9111111111' })).status, rowsIn('User').find((u) => u.name === 'Asha')?.phone], [200, '9111111111']);

  section('Everyone else');
  eq('a teacher corrects their own name', [(await save(rao, { name: 'R. Rao' })).status, nameOf(rao)], [200, 'R. Rao']);
  eq('so does a learner', [(await save(learner, { name: 'Gita' })).status, nameOf(learner)], [200, 'Gita']);
  eq('no old marks are renamed from here', rowsIn('OfflineResult').map((r) => r.name), ['Asha']);

  await h.close();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
