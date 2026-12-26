/**
 * An account anyone can make reaches the public learning areas and nothing else.
 *
 * Found in the audit of 2026-12-26: a self-registered learner has the role
 * `student`, and on this deployment (no organizations) nothing stopped it from
 * reading what the institute's students read.
 *
 * REAL routers over a real socket, in-memory models, in the mode the institute
 * runs in.
 *
 *   npm run safety:learner-gate
 */

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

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
  const { learnerMayReach } = require('../../src/middlewares/authMiddleware');
  const { socketPrincipal } = require('../../src/services/SocketService');
  const h = await bootRoutes({
    '/api/auth': router('authRoutes'),
    '/api/learner': router('learnerRoutes'),
    '/api/notifications': router('notificationRoutes'),
    '/api/resources': router('resourceRoutes'),
    '/api/doubts': router('doubtRoutes'),
    '/api/homework': router('homeworkRoutes'),
    '/api/lectures': router('lectureRoutes'),
    '/api/materials': router('materialRoutes'),
    '/api/offline-results': router('offlineResultsRoutes'),
    '/api/teacher': router('teacherRoutes'),
  });
  const stranger = seedUser({ name: 'Stranger', role: 'student', accountType: 'PUBLIC_LEARNER', learnerProfile: {} });
  const student = seedUser({ name: 'Asha', role: 'student', classLevel: 'Class 11' });
  const promoted = seedUser({ name: 'Rao', role: 'teacher', accountType: 'PUBLIC_LEARNER' });

  section('The institute is closed to a self-registered learner');
  for (const [method, path] of [
    ['GET', '/api/doubts/teachers'],
    ['POST', '/api/doubts'],
    ['GET', '/api/homework'],
    ['GET', '/api/lectures'],
    ['GET', '/api/materials'],
    ['GET', '/api/offline-results/student'],
    ['GET', '/api/offline-results/leaderboard/11'],
    ['GET', '/api/teacher/students'],
  ] as const) {
    const r = await h.call(method, path, stranger, method === 'POST' ? {} : undefined);
    eq(`${method} ${path}`, [r.status, r.body?.code], [403, 'LEARNER_SCOPE']);
  }
  const [hidden] = seed('StudyResource', [{ title: 'Paid notes', type: 'pdf', isPublic: false, status: 'published', category: 'notes' }]);
  eq('a private resource looks absent, as for a guest', (await h.call('GET', `/api/resources/${hidden._id}`, stranger)).status, 404);

  section('Their own areas are open');
  eq('their profile', (await h.call('GET', '/api/learner/me', stranger)).status, 200);
  eq('their account', (await h.call('GET', '/api/auth/me', stranger)).status, 200);
  eq('their notifications', (await h.call('GET', '/api/notifications?limit=1', stranger)).status, 200);
  const called = [
    '/api/learner/home', '/api/learner/library?status=saved', '/api/learner/saves/65f0', '/api/learner/progress',
    '/api/learner/attempts/65f0/answers', '/api/learner/attempts/65f0/submit', '/api/learner/analytics',
    '/api/learner/preferences', '/api/learner/account', '/api/public/home?classLevel=11', '/api/public/tests/filters',
    '/api/auth/profile/image', '/api/auth/change-password', '/api/notifications/register-token',
    '/api/notifications/unregister-token', '/api/notifications/65f0/read',
  ];
  eq('every call of the app\'s learner screens', called.filter((p) => !learnerMayReach(p)), []);

  section('Everyone else is unchanged');
  eq("the institute's student reads the teacher list", (await h.call('GET', '/api/doubts/teachers', student)).status, 200);
  eq('a learner account since made a teacher works as one', (await h.call('GET', '/api/teacher/students', promoted)).status, 200);

  section('Live updates');
  eq('a learner is marked as one, so it joins no class room', (await socketPrincipal(stranger.token))?.learner, true);
  eq('a student is not', (await socketPrincipal(student.token))?.learner, false);

  await h.close();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
