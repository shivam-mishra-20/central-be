/**
 * Staff access — an admin grants a teacher some or all admin features.
 *
 * In memory, over a real socket: the real routers, the real authMiddleware and
 * permission guards, the in-memory models. No database, no network.
 *
 * What it proves:
 *   1. The catalogue is closed: unknown keys are dropped, no feature carries a
 *      permission that manages access itself, and grants count for teachers only.
 *   2. Only an admin can read or change anyone's access — a teacher holding
 *      every feature still cannot, their own included.
 *   3. Each feature opens its own routes and nothing else: Class Requests does
 *      not open the Admissions desk, though both share `enquiries.manage`.
 *   4. A change applies on the next request, both ways.
 *   5. Grants stored on a student are ignored; admin accounts stay admin-only.
 *
 *   npx ts-node --transpile-only scripts/safety/staff-access.test.ts
 */

// The `any`s are parsed response bodies; routers are required after the harness.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import {
  bootRoutes,
  check,
  finish,
  section,
  seedUser,
  type Harness,
  type TestUser,
} from './scheduleRouteHarness'; // first: it blanks .env
import { rowsIn, seed } from './memoryModels';
import {
  ADMIN_FEATURES,
  ADMIN_FEATURE_KEYS,
  accessFromGrants,
  grantedFeatures,
  hasAdminFeature,
  sanitizeAdminFeatures,
} from '../../src/core/rbac/adminFeatures';
import {
  LEGACY_ROLE_PERMISSIONS,
  isValidPermission,
} from '../../src/core/rbac/permissions';
import { resolveUserPermissions } from '../../src/core/rbac/resolve';

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

const denied = (status: number) => status === 401 || status === 403;

// ── 1. The catalogue ───────────────────────────────────────────────────────

async function catalogue() {
  section('the catalogue');
  check(
    'keys are unique',
    new Set(ADMIN_FEATURE_KEYS).size === ADMIN_FEATURE_KEYS.length,
  );
  const invalid = ADMIN_FEATURES.flatMap((f) =>
    f.permissions.filter((p) => !isValidPermission(p)),
  );
  eq('every permission a feature adds is a real one', invalid, []);
  const managing = ADMIN_FEATURES.flatMap((f) =>
    f.permissions.filter((p) => p.startsWith('roles.')),
  );
  eq(
    'no feature carries roles.* (managing access is never grantable)',
    managing,
    [],
  );
  const shared = ADMIN_FEATURES.flatMap((f) =>
    f.permissions.filter(
      (p) => p === 'enquiries.manage' || p === 'enquiries.delete',
    ),
  );
  eq('no feature adds the shared enquiries permissions', shared, []);
  check(
    'every feature has a label, a description and a group',
    ADMIN_FEATURES.every((f) => f.label && f.description && f.group),
  );

  eq(
    'sanitize keeps known keys once, in catalogue order, and drops the rest',
    sanitizeAdminFeatures([
      'roomAllocation',
      'nope',
      'users',
      'users',
      42,
      null,
      'roles',
    ]),
    ['users', 'roomAllocation'],
  );
  eq('sanitize of a non-list is empty', sanitizeAdminFeatures('users'), []);

  eq(
    'a teacher holds their grants',
    grantedFeatures({ role: 'teacher', adminFeatures: ['traffic'] }),
    ['traffic'],
  );
  eq(
    'a student holds none, whatever is stored',
    grantedFeatures({ role: 'student', adminFeatures: ['traffic'] }),
    [],
  );
  eq(
    'a parent holds none',
    grantedFeatures({ role: 'parent', adminFeatures: ['users'] }),
    [],
  );
  eq(
    'an admin holds none by grant (they hold all by role)',
    grantedFeatures({ role: 'admin', adminFeatures: ['users'] }),
    [],
  );
  check(
    'the account role decides, not a narrowed effective role',
    hasAdminFeature(
      { role: 'student', accountRole: 'teacher', adminFeatures: ['events'] },
      'events',
    ),
  );

  const added = accessFromGrants({
    role: 'teacher',
    adminFeatures: ['roomAllocation', 'classRequests'],
  });
  check(
    'a grant adds its marker',
    added.includes('feature:classRequests') &&
      added.includes('feature:roomAllocation'),
  );
  check('and its own permission', added.includes('rooms.manage'));
  check('and not a shared one', !added.includes('enquiries.manage'));
}

// ── 2. The resolver ────────────────────────────────────────────────────────

async function resolver() {
  section('resolved permissions');
  const plain = await resolveUserPermissions({ role: 'teacher' });
  const granted = await resolveUserPermissions({
    role: 'teacher',
    adminFeatures: ['roomAllocation', 'leaves'],
  });
  check(
    'a teacher with grants keeps every legacy teacher permission',
    LEGACY_ROLE_PERMISSIONS.teacher.every((p) => granted.permissions.has(p)),
  );
  check(
    'and gains rooms.manage and leaves.approve',
    granted.permissions.has('rooms.manage') &&
      granted.permissions.has('leaves.approve'),
  );
  check(
    'which a plain teacher does not have',
    !plain.permissions.has('rooms.manage') &&
      !plain.permissions.has('leaves.approve'),
  );
  check(
    'nothing else: no attendance.manage',
    !granted.permissions.has('attendance.manage'),
  );
  const student = await resolveUserPermissions({
    role: 'student',
    adminFeatures: ['roomAllocation'],
  });
  check(
    'a student with stored grants gains nothing',
    !student.permissions.has('rooms.manage') &&
      !student.permissions.has('feature:roomAllocation'),
  );
}

// ── 3. The routes ──────────────────────────────────────────────────────────

interface People {
  admin: TestUser;
  plain: TestUser;
  ravi: TestUser; // given features during the run
  all: TestUser; // given every feature
  student: TestUser; // a student with grants stored on them
}

function people(): People {
  return {
    admin: seedUser({ name: 'Asha Admin', role: 'admin' }),
    plain: seedUser({ name: 'Plain Teacher', role: 'teacher' }),
    // A password, so the role change near the end can save (the schema requires one).
    ravi: seedUser({
      name: 'Ravi Teacher',
      role: 'teacher',
      password: 'Password123!',
    }),
    all: seedUser({
      name: 'Every Feature',
      role: 'teacher',
      adminFeatures: [...ADMIN_FEATURE_KEYS],
    }),
    student: seedUser({
      name: 'Sam Student',
      role: 'student',
      classLevel: '10',
      adminFeatures: [...ADMIN_FEATURE_KEYS],
    }),
  };
}

async function grant(h: Harness, p: People, features: string[]) {
  const r = await h.call(
    'PUT',
    `/api/staff-access/teachers/${p.ravi._id}`,
    p.admin,
    { features },
  );
  if (r.status !== 200)
    throw new Error(`grant failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r;
}

async function managing(h: Harness, p: People) {
  section('who manages access');
  const features = await h.call('GET', '/api/staff-access/features', p.admin);
  eq('an admin reads the features', features.status, 200);
  eq(
    'the list is the catalogue',
    (features.body.features || []).map((f: any) => f.key),
    [...ADMIN_FEATURE_KEYS],
  );

  const teachers = await h.call('GET', '/api/staff-access/teachers', p.admin);
  eq('an admin lists the teachers', teachers.status, 200);
  const names = (teachers.body.teachers || []).map((t: any) => t.name);
  check(
    'every teacher, and no one else',
    names.includes('Ravi Teacher') &&
      names.includes('Every Feature') &&
      !names.includes('Sam Student') &&
      !names.includes('Asha Admin'),
  );
  const every = (teachers.body.teachers || []).find(
    (t: any) => t.name === 'Every Feature',
  );
  eq('with what each holds', every?.adminFeatures, [...ADMIN_FEATURE_KEYS]);

  for (const [who, user] of [
    ['a plain teacher', p.plain],
    ['a teacher with every feature', p.all],
    ['a student', p.student],
  ] as const) {
    const read = await h.call('GET', '/api/staff-access/teachers', user);
    check(`${who} cannot list access (${read.status})`, denied(read.status));
    const self = await h.call(
      'PUT',
      `/api/staff-access/teachers/${user._id}`,
      user,
      { features: ['users'] },
    );
    check(
      `${who} cannot change access, their own included (${self.status})`,
      denied(self.status),
    );
  }
  const nobody = await h.call('GET', '/api/staff-access/features', null);
  eq('nor can anyone signed out', nobody.status, 401);

  const saved = await h.call(
    'PUT',
    `/api/staff-access/teachers/${p.ravi._id}`,
    p.admin,
    {
      features: ['classRequests', 'made-up', 'classRequests'],
    },
  );
  eq('an admin saves a grant', saved.status, 200);
  eq('stored once, unknown keys left out', saved.body.teacher?.adminFeatures, [
    'classRequests',
  ]);
  eq('and the unknown key is reported back', saved.body.ignored, ['made-up']);
  const row = rowsIn('User').find((u) => String(u._id) === String(p.ravi._id));
  eq('the record holds it', row?.adminFeatures, ['classRequests']);
  const audit = rowsIn('AuditLog').find(
    (a) =>
      a.action === 'staff-access.update' && a.entityId === String(p.ravi._id),
  );
  check(
    'and the change is in the audit log',
    !!audit && JSON.stringify(audit.metadata?.added) === '["classRequests"]',
  );

  const onStudent = await h.call(
    'PUT',
    `/api/staff-access/teachers/${p.student._id}`,
    p.admin,
    { features: ['users'] },
  );
  eq('a student cannot be given features', onStudent.status, 404);
  const onAdmin = await h.call(
    'PUT',
    `/api/staff-access/teachers/${p.admin._id}`,
    p.admin,
    { features: ['users'] },
  );
  eq('nor an admin account', onAdmin.status, 404);
  const badId = await h.call(
    'PUT',
    '/api/staff-access/teachers/not-an-id',
    p.admin,
    { features: [] },
  );
  eq('a bad id is refused', badId.status, 400);
  const notList = await h.call(
    'PUT',
    `/api/staff-access/teachers/${p.ravi._id}`,
    p.admin,
    { features: 'users' },
  );
  eq('features must be a list', notList.status, 400);
}

async function me(h: Harness, p: People) {
  section('what the website is told');
  await grant(h, p, ['offlineTests', 'traffic']);
  const ravi = await h.call('GET', '/api/auth/me', p.ravi);
  eq('a teacher sees their grants on /auth/me', ravi.body.adminFeatures, [
    'offlineTests',
    'traffic',
  ]);
  const student = await h.call('GET', '/api/auth/me', p.student);
  eq('a student with stored grants sees none', student.body.adminFeatures, []);
  const plain = await h.call('GET', '/api/auth/me', p.plain);
  eq('a plain teacher sees none', plain.body.adminFeatures, []);
}

/** [label, method, path, the feature that opens it] */
const GATED: [string, string, string, string][] = [
  ['Class Requests list', 'GET', '/api/class-requests', 'classRequests'],
  [
    'AGAT leads (Admissions desk)',
    'GET',
    '/api/agts/admin/leads',
    'admissions',
  ],
  [
    'admission leads (Admissions desk)',
    'GET',
    '/api/admissions/admin/leads',
    'admissions',
  ],
  ['AGAT results', 'GET', '/api/scholarship/results', 'agat'],
  [
    'offline tests admin list',
    'GET',
    '/api/offline-results/admin/tests',
    'offlineTests',
  ],
  [
    'room allocation dates',
    'GET',
    '/api/room-allocations/dates',
    'roomAllocation',
  ],
  ['registration records', 'GET', '/api/users/registrations', 'registrations'],
  [
    'attendance admin (today)',
    'GET',
    '/api/attendance/admin/today',
    'attendance',
  ],
  [
    'one person\u2019s attendance (Teacher Report)',
    'GET',
    '/api/attendance/admin/user/000000000000000000000001',
    'teacherReport',
  ],
  [
    'every teacher\u2019s daily reports',
    'GET',
    '/api/eod/admin/all',
    'classReports',
  ],
];

async function gates(h: Harness, p: People) {
  section('each feature opens its own routes');
  for (const [label, method, path, feature] of GATED) {
    await grant(h, p, []);
    const before = await h.call(method, path, p.ravi);
    check(
      `${label}: closed to a teacher without it (${before.status})`,
      denied(before.status),
    );
    await grant(h, p, [feature]);
    const after = await h.call(method, path, p.ravi);
    check(
      `${label}: open once "${feature}" is granted (${after.status})`,
      !denied(after.status),
      JSON.stringify(after.body).slice(0, 200),
    );
    const asAdmin = await h.call(method, path, p.admin);
    check(
      `${label}: still open to an admin (${asAdmin.status})`,
      !denied(asAdmin.status),
    );
    const asStudent = await h.call(method, path, p.student);
    check(
      `${label}: still closed to a student with stored grants (${asStudent.status})`,
      denied(asStudent.status),
    );
  }

  section('a shared permission does not leak between features');
  await grant(h, p, ['classRequests']);
  const desk = await h.call('GET', '/api/agts/admin/leads', p.ravi);
  check(
    `Class Requests does not open the Admissions desk (${desk.status})`,
    denied(desk.status),
  );
  const agat = await h.call('GET', '/api/scholarship/results', p.ravi);
  check(`nor AGAT results (${agat.status})`, denied(agat.status));
  await grant(h, p, ['admissions']);
  const requests = await h.call('GET', '/api/class-requests', p.ravi);
  check(
    `and the Admissions desk does not open Class Requests (${requests.status})`,
    denied(requests.status),
  );
  const wipe = await h.call(
    'DELETE',
    '/api/admissions/admin/leads/000000000000000000000001',
    p.ravi,
  );
  check(
    `the desk never deletes a family: that stays with admins (${wipe.status})`,
    denied(wipe.status),
  );

  section('a change applies on the next request');
  await grant(h, p, ['roomAllocation']);
  const open = await h.call('GET', '/api/room-allocations/dates', p.ravi);
  check(`granted: open (${open.status})`, !denied(open.status));
  await grant(h, p, []);
  const closed = await h.call('GET', '/api/room-allocations/dates', p.ravi);
  check(
    `taken away: closed again at once (${closed.status})`,
    denied(closed.status),
  );
}

async function teacherReport(h: Harness, p: People) {
  section('Teacher Report and leave');
  const other = seedUser({ name: 'Other Teacher', role: 'teacher' });
  const [leave] = seed('Leave', [
    {
      teacherId: String(other._id),
      teacherName: 'Other Teacher',
      teacherEmail: 'other@test.local',
      leaveType: 'sick',
      startDate: new Date('2026-12-21T00:00:00Z'),
      endDate: new Date('2026-12-21T00:00:00Z'),
      reason: 'Fever',
      status: 'pending',
    },
  ]);
  seed('Leave', [
    {
      teacherId: String(p.ravi._id),
      teacherName: 'Ravi Teacher',
      teacherEmail: 'ravi@test.local',
      leaveType: 'personal',
      startDate: new Date('2026-12-22T00:00:00Z'),
      endDate: new Date('2026-12-22T00:00:00Z'),
      reason: 'Errand',
      status: 'pending',
    },
  ]);
  const whose = (body: any) =>
    (Array.isArray(body) ? body : body?.leaves || body?.data || [])
      .map((l: any) => l.teacherName)
      .sort();

  await grant(h, p, []);
  eq(
    'without a grant, a teacher lists only their own leave',
    whose((await h.call('GET', '/api/leaves?scope=all', p.ravi)).body),
    ['Ravi Teacher'],
  );

  await grant(h, p, ['teacherReport']);
  eq(
    'with the Teacher Report, the report sees everyone\u2019s leave',
    whose((await h.call('GET', '/api/leaves?scope=all', p.ravi)).body),
    ['Other Teacher', 'Ravi Teacher'],
  );
  eq(
    'but their own leave page still lists only theirs',
    whose((await h.call('GET', '/api/leaves', p.ravi)).body),
    ['Ravi Teacher'],
  );
  const approveWithout = await h.call(
    'PATCH',
    `/api/leaves/${leave._id}/status`,
    p.ravi,
    { status: 'approved' },
  );
  check(
    `the report does not approve leave (${approveWithout.status})`,
    denied(approveWithout.status),
  );

  // Only the every-teacher view reads `teacherId`, and it refuses a bad one
  // before reading anything (the in-memory models cannot run the report's
  // aggregation, so the scope is told apart by that refusal).
  const hours = await h.call(
    'GET',
    '/api/daily-hours?from=2026-12-01&to=2026-12-21&teacherId=bad',
    p.ravi,
  );
  eq(
    'with the Teacher Report, daily hours are the every-teacher view',
    hours.status,
    400,
  );
  await grant(h, p, []);
  const own = await h.call(
    'GET',
    '/api/daily-hours?from=2026-12-01&to=2026-12-21&teacherId=bad',
    p.ravi,
  );
  check(
    `without it, their own view, which ignores teacherId (${own.status})`,
    own.status !== 400 && !denied(own.status),
  );

  await grant(h, p, ['leaves']);
  eq(
    'Leave approvals lists everyone\u2019s leave',
    whose((await h.call('GET', '/api/leaves', p.ravi)).body),
    ['Other Teacher', 'Ravi Teacher'],
  );
  const approve = await h.call(
    'PATCH',
    `/api/leaves/${leave._id}/status`,
    p.ravi,
    { status: 'approved' },
  );
  eq('and approves it', approve.status, 200);
}

async function accounts(h: Harness, p: People) {
  section('Manage Users never reaches admin accounts');
  await grant(h, p, ['users']);
  const make = await h.call('POST', '/api/users', p.ravi, {
    name: 'New Admin',
    email: 'new.admin@test.local',
    password: 'Password123!',
    role: 'admin',
  });
  check(`cannot create an admin (${make.status})`, denied(make.status));
  const promote = await h.call('PUT', `/api/users/${p.plain._id}`, p.ravi, {
    role: 'admin',
  });
  check(
    `cannot make a teacher an admin (${promote.status})`,
    denied(promote.status),
  );
  const touch = await h.call('PUT', `/api/users/${p.admin._id}`, p.ravi, {
    name: 'Changed',
  });
  check(`cannot edit an admin (${touch.status})`, denied(touch.status));

  section('a teacher who stops being a teacher loses their grants');
  await grant(h, p, ['traffic', 'events']);
  // Made an admin (a role change that saves in memory; a student's needs the
  // batch configuration's aggregation).
  const promoted = await h.call('PUT', `/api/users/${p.ravi._id}`, p.admin, {
    role: 'admin',
  });
  eq('an admin changes the role', promoted.status, 200);
  const row = rowsIn('User').find((u) => String(u._id) === String(p.ravi._id));
  eq('and the stored grants are cleared', row?.adminFeatures, []);
}

async function main() {
  await catalogue();
  await resolver();
  const p = people();
  const h = await bootRoutes({
    '/api/staff-access': require('../../src/routes/api/staffAccessRoutes')
      .default,
    '/api/auth': require('../../src/routes/api/authRoutes').default,
    '/api/users': require('../../src/routes/api/userRoutes').default,
    '/api/class-requests': require('../../src/routes/api/classRequestRoutes')
      .default,
    '/api/agts': require('../../src/routes/api/agtsRoutes').default,
    '/api/admissions': require('../../src/routes/api/admissionRoutes').default,
    '/api/scholarship': require('../../src/routes/api/scholarshipRoutes')
      .default,
    '/api/offline-results': require('../../src/routes/api/offlineResultsRoutes')
      .default,
    '/api/room-allocations':
      require('../../src/routes/api/roomAllocationRoutes').default,
    '/api/attendance': require('../../src/routes/api/attendanceRoutes').default,
    '/api/eod': require('../../src/routes/api/eodRoutes').default,
    '/api/leaves': require('../../src/routes/api/leaveRoutes').default,
    '/api/daily-hours': require('../../src/routes/api/dailyHoursRoutes')
      .default,
  });
  try {
    await managing(h, p);
    await me(h, p);
    await gates(h, p);
    await teacherReport(h, p);
    await accounts(h, p);
  } finally {
    await h.close();
  }
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
