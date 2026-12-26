/**
 * Small doors a student's own account should not open, and password guessing.
 *
 * Found in the audit of 2026-12-26: drafts of lectures, any syllabus and any
 * teacher's leave could be read by id, and nothing counted wrong passwords
 * across accounts or networks.
 *
 * REAL routers over a real socket, in-memory models.
 *
 *   npm run safety:student-reads
 */

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

process.env.LOGIN_NETWORK_RATE_LIMIT_MAX = '12';
process.env.LOGIN_ACCOUNT_RATE_LIMIT_MAX = '5';

import { bootRoutes, check, finish, section, seedUser } from './scheduleRouteHarness'; // first: it blanks .env
import './fakeBucket';
import { seed } from './memoryModels';

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

const router = (name: string) => require(`../../src/routes/api/${name}`).default;

async function main() {
  process.env.LOGIN_NETWORK_RATE_LIMIT_MAX = '12';
  process.env.LOGIN_ACCOUNT_RATE_LIMIT_MAX = '5';
  const h = await bootRoutes({
    '/api/auth': router('authRoutes'),
    '/api/lectures': router('lectureRoutes'),
    '/api/syllabus': router('syllabusRoutes'),
    '/api/leaves': router('leaveRoutes'),
  });
  const asha = seedUser({ name: 'Asha', role: 'student', classLevel: 'Class 11' });
  const rao = seedUser({ name: 'Rao', role: 'teacher' });
  const iyer = seedUser({ name: 'Iyer', role: 'teacher' });
  const admin = seedUser({ name: 'Admin', role: 'admin' });
  const lecture = { youtubeVideoId: 'x', subject: 'Physics', classLevel: 'Class 11', instructor: rao._id, order: 1 };
  const [draft] = seed('Lecture', [{ ...lecture, title: 'Draft', status: 'draft' }]);
  const [ready] = seed('Lecture', [{ ...lecture, title: 'Ready', status: 'published' }]);
  const [syllabus] = seed('Syllabus', [{ subject: 'Physics', classLevel: '12', teacherId: String(rao._id), isActive: true }]);
  const [leave] = seed('Leave', [{ teacherId: String(rao._id), teacherName: 'Rao', leaveType: 'sick', reason: 'Surgery', status: 'approved', startDate: new Date('2026-12-01'), endDate: new Date('2026-12-31') }]);
  const get = async (path: string, user: any) => (await h.call('GET', path, user)).status;

  section('A student');
  eq('cannot open a draft lecture', await get(`/api/lectures/${draft._id}`, asha), 404);
  eq('opens a published one', await get(`/api/lectures/${ready._id}`, asha), 200);
  eq('cannot open a syllabus by id', await get(`/api/syllabus/${syllabus._id}`, asha), 403);
  eq("cannot open a teacher's leave", await get(`/api/leaves/${leave._id}`, asha), 403);
  eq('nor ask who is on leave', await get(`/api/leaves/check/${rao._id}?date=2026-12-10`, asha), 403);

  section('Staff are unchanged');
  eq('the teacher opens their draft', await get(`/api/lectures/${draft._id}`, rao), 200);
  eq('and their syllabus', await get(`/api/syllabus/${syllabus._id}`, rao), 200);
  eq('and their leave', await get(`/api/leaves/${leave._id}`, rao), 200);
  eq("a colleague does not see its reason", [
    await get(`/api/leaves/${leave._id}`, iyer),
    (await h.call('GET', `/api/leaves/check/${rao._id}?date=2026-12-10`, iyer)).body,
  ], [403, { onLeave: true, leave: null }]);
  eq('an admin opens it', await get(`/api/leaves/${leave._id}`, admin), 200);

  section('Signing in');
  const login = async (email: unknown, password: unknown) => (await h.call('POST', '/api/auth/login', null, { email, password })).status;
  eq('an email that is not text is refused before the database', await login({ $gt: '' }, 'x'), 400);
  eq('so is a password', await login('asha@test.local', { $gt: '' }), 400);
  const one: number[] = [];
  for (let i = 0; i < 6; i++) one.push(await login('nobody@test.local', 'wrong'));
  eq('one account: the sixth wrong try waits', one, [404, 404, 404, 404, 404, 429]);
  const many: number[] = [];
  for (let i = 0; i < 6; i++) many.push(await login(`person${i}@test.local`, 'wrong'));
  check('a list of accounts from one network waits too', many.includes(429), many.join());

  await h.close();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
