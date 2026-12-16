/**
 * Phase 3.1, T-1 — what student management does TODAY, written down before any
 * of it changes.
 *
 * The existing system (`/api/*`, Abhigyan Gurukul) shares every handler the
 * platform uses. Each Phase 3.1 change is meant to leave it exactly as it was,
 * so this drives the real app over HTTP in the existing realm and compares
 * every answer with a recording made from the code BEFORE the first change:
 * class spellings, error strings, response fields, the /teacher/students
 * envelope, the batch configuration, batch rename and delete, admissions, and
 * what a teacher may do.
 *
 *   TEST_MONGO_URI=mongodb://127.0.0.1:<port>/test \
 *     npx ts-node --transpile-only scripts/safety/student-baseline.e2e.test.ts
 *
 *   --record <file>   write the recording instead of comparing
 *   --realm platform  the same requests as an organization with no class
 *                     configuration of its own (for before/after comparison;
 *                     the committed recording is the existing realm's)
 *
 * Re-record only for a change to the existing system that was itself approved.
 */

import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { bootLocalApp, type Realm } from './localHarness'; // first: it blanks .env
import { request, type Res } from './e2eHarness';

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const REALM = (arg('--realm') || 'existing') as Realm;
const RECORD = arg('--record');
const GOLDEN = path.resolve(arg('--golden') || path.join(__dirname, 'fixtures', 'student-baseline.existing.json'));
const PASSWORD = `Tst-${randomBytes(9).toString('hex')}!9Aa`;
const RECORD_PATH = RECORD ? path.resolve(RECORD) : null;

/** Ids, dates and hashes vary per run; everything else is the contract. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, stable(v)]));
  }
  if (typeof value === 'string') {
    if (/^[0-9a-f]{24}$/i.test(value)) return '<id>';
    if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value)) return '<date>';
    return value.replace(/[0-9a-f]{24}/gi, '<id>');
  }
  return value;
}

async function main() {
  const { port, mongoose, close } = await bootLocalApp(REALM);
  const seen: Record<string, unknown> = {};

  try {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const { withoutTenantScope } = require('../../src/core/tenancy/context');
    const User = require('../../src/models/User').default;
    /* eslint-enable @typescript-eslint/no-var-requires */
    const db = mongoose.connection.db!;
    const unscoped = <T>(fn: () => Promise<T>) => withoutTenantScope('e2e:student-baseline', fn) as Promise<T>;

    if (REALM === 'existing') {
      // The unique indexes Abhigyan's database carries. Code never builds them there.
      await db.collection('users').createIndex({ email: 1 }, { unique: true });
      await db.collection('users').createIndex({ empCode: 1 }, { unique: true, sparse: true });
    }

    let orgId: string | undefined;
    if (REALM === 'platform') {
      const Org = require('../../src/models/Org').default; // eslint-disable-line @typescript-eslint/no-var-requires
      const org = await unscoped<{ _id: unknown }>(() => Org.create({ name: 'Baseline Institute', slug: 'baseline-institute', status: 'active' }));
      orgId = String(org._id);
    }

    const make = (tag: string, role: string, extra: Record<string, unknown> = {}) =>
      unscoped<{ _id: unknown }>(() =>
        User.create({ name: `Base ${tag}`, email: `${tag}@baseline.test`, password: PASSWORD, role, status: 'approved', ...(orgId ? { orgId } : {}), ...extra }),
      );
    await make('admin', 'admin');
    await make('teacher', 'teacher', { empCode: 'BASE-T1' });
    const known = await make('known', 'student', {
      empCode: 'BASE-S1', classLevel: 'Class 9', phone: '9000000001',
      pushToken: 'ExponentPushToken[baseline]', firebaseUid: 'firebase-baseline', inviteTokenHash: 'invite-hash',
      passwordResetToken: 'reset-hash', passwordResetExpires: new Date('2031-01-01'), tokenVersion: 0,
    });
    const pending = await make('pending', 'student', { status: 'pending', classLevel: 'Class 9' });

    const call = (method: string, url: string, token?: string, body?: unknown): Promise<Res> => request(port, method, url, { token, body });
    const login = async (tag: string): Promise<string> => {
      const r = await call('POST', '/api/auth/login', undefined, { email: `${tag}@baseline.test`, password: PASSWORD, ...(orgId ? { session: 'refresh' } : {}) });
      if (!r.json?.token) throw new Error(`login ${tag}: ${r.status} ${r.raw.slice(0, 200)}`);
      return r.json.token;
    };
    const admin = await login('admin');
    const teacher = await login('teacher');
    const student = await login('known');

    const record = (label: string, r: Res, view?: (json: any) => unknown) => {
      if (label in seen) throw new Error(`duplicate label: ${label}`);
      seen[label] = { status: r.status, body: stable(view && r.status < 400 ? view(r.json) : r.json) };
    };
    const keysOf = (row: Record<string, unknown> | undefined) => Object.keys(row ?? {}).sort();

    /* ══ Batches ═══════════════════════════════════════════════════════════ */
    const batchIds: Record<string, string> = {};
    for (const [name, classLevels] of [
      ['Lakshya', ['11', 'Class 12']],
      ['Commerce', ['12th']],
      ['Advanced', ['10']],
      ['Basic', ['10']],
      ['No class', []],
      ['Wrong class', ['6', 'Dropper']],
      ['Mixed', ['Dropper', 'Class-8']],
    ] as [string, string[]][]) {
      const r = await call('POST', '/api/schedule/batches', admin, { name, classLevels });
      if (r.json?._id) batchIds[name] = r.json._id;
      record(`batch create: ${name}`, r, (b) => ({ name: b.name, classLevels: b.classLevels }));
    }
    record('batch create: duplicate name', await call('POST', '/api/schedule/batches', admin, { name: 'Lakshya', classLevels: ['9'] }), (b) => ({ name: b.name, classLevels: b.classLevels }));
    if (REALM === 'existing') {
      // No unique (orgId, name) index is declared there; keep one row per name.
      await db.collection('batches').deleteOne({ name: 'Lakshya', classLevels: ['9'] });
    }
    record('batch create: as teacher', await call('POST', '/api/schedule/batches', teacher, { name: 'T', classLevels: ['9'] }));
    const batchView = (rows: any[]) => rows.map((b) => ({ name: b.name, classLevels: b.classLevels }));
    record('batch list', await call('GET', '/api/schedule/batches', admin), batchView);
    for (const spelling of ['11', 'Class 12', '8th', 'Dropper']) {
      record(`batch list: class ${spelling}`, await call('GET', `/api/schedule/batches?classLevel=${encodeURIComponent(spelling)}`, admin), batchView);
    }
    record('student batch config (staff)', await call('GET', '/api/users/student-batch-config', admin));
    record('student batch config (public)', await call('GET', '/api/auth/public-student-batch-config'));

    /* ══ Class spellings and batches on create ═════════════════════════════ */
    let n = 0;
    const create = async (label: string, body: Record<string, unknown>) => {
      n += 1;
      const email = `s${n}@baseline.test`;
      const r = await call('POST', '/api/users', admin, { name: `Student ${n}`, email, password: PASSWORD, role: 'student', empCode: `BASE-N${n}`, ...body });
      const saved = r.json?.id ? await db.collection('users').findOne({ email }) : null;
      seen[`create: ${label}`] = {
        status: r.status,
        body: stable(r.json),
        stored: saved ? { classLevel: saved.classLevel, batch: saved.batch, status: saved.status, registrationSource: saved.registrationSource } : null,
      };
      return r;
    };
    for (const spelling of ['9', 'Class 9', 'class 9', '9th', 'Class-9', ' IX 9 ', '09', '7', '8', '6', '13', 'Class 6', 'Dropper', 'XI', '']) {
      await create(`class "${spelling}"`, { classLevel: spelling, batch: spelling === '8' ? 'Mixed' : undefined });
    }
    await create('class missing', {});
    await create('class 11, batch exact', { classLevel: '11', batch: 'Lakshya' });
    await create('class 11, batch other case', { classLevel: 'Class 11', batch: ' lakshya ' });
    await create('class 11, batch missing', { classLevel: '11' });
    await create('class 12, batch unknown', { classLevel: '12', batch: 'Nope' });
    await create('class 10, merged batch', { classLevel: '10', batch: 'Advanced/Basic' });
    await create('class 10, former batch', { classLevel: '10', batch: 'Advanced' });

    /* ══ Uniqueness and required fields ════════════════════════════════════ */
    await create('no code', { classLevel: '9', empCode: undefined });
    await create('duplicate email', { classLevel: '9', email: 'KNOWN@baseline.test' });
    await create('duplicate code', { classLevel: '9', empCode: 'BASE-S1' });
    await create('unknown role', { role: 'owner' });
    await create('as another admin', { role: 'admin', empCode: undefined });
    const id = String(known._id);
    const updateView = (u: any) => u;
    record('update: code of another student', await call('PUT', `/api/users/${id}`, admin, { empCode: 'BASE-N1' }), updateView);
    record('update: email of another student', await call('PUT', `/api/users/${id}`, admin, { email: 's1@baseline.test' }), updateView);
    record('update: own code and email unchanged', await call('PUT', `/api/users/${id}`, admin, { empCode: 'BASE-S1', email: 'known@baseline.test' }), updateView);
    record('update: class with batches, none given', await call('PUT', `/api/users/${id}`, admin, { classLevel: '11' }), updateView);
    record('update: class and batch', await call('PUT', `/api/users/${id}`, admin, { classLevel: '11', batch: 'LAKSHYA' }), updateView);
    record('update: unsupported class', await call('PUT', `/api/users/${id}`, admin, { classLevel: 'Dropper' }), updateView);
    record('approve: no code', await call('PUT', `/api/users/${pending._id}/approve`, admin, {}));
    record('approve: code in use', await call('PUT', `/api/users/${pending._id}/approve`, admin, { empCode: 'BASE-S1' }));

    /* ══ Response shapes ═══════════════════════════════════════════════════ */
    record('list: student fields', await call('GET', '/api/users?role=student&search=known', admin), (rows) => ({ array: Array.isArray(rows), count: rows.length, fields: keysOf(rows[0]), row: rows[0] }));
    record('get: student fields', await call('GET', `/api/users/${id}`, admin), keysOf);
    record('pending: fields', await call('GET', '/api/users/pending', admin), (rows) => ({ count: rows.length, fields: keysOf(rows[0]) }));
    record('registrations: fields', await call('GET', '/api/users/registrations?search=known', admin), (rows) => ({ count: rows.length, fields: keysOf(rows[0]) }));
    for (const query of ['classLevel=11', 'classLevel=Class%209', 'classLevel=Dropper', 'batch=Lakshya', 'role=teacher']) {
      record(`list: ${query}`, await call('GET', `/api/users?${query}`, admin), (rows) => rows.map((u: any) => u.name).sort());
    }
    record('list: as student', await call('GET', '/api/users', student));
    record('approve', await call('PUT', `/api/users/${pending._id}/approve`, admin, { empCode: 'BASE-P1' }));

    /* ══ The teacher area ══════════════════════════════════════════════════ */
    const envelope = (j: any) => ({ keys: keysOf(j), returned: j.students?.length, total: j.total, page: j.page, totalPages: j.totalPages, fields: keysOf(j.students?.find((s: any) => s.name === 'Base known')) });
    for (const query of ['', '?limit=200', '?limit=5', '?limit=5&page=2', '?limit=1000', '?limit=0', '?limit=abc', '?limit=-3', '?page=0', '?classLevel=11', '?classLevel=Class%209&batch=', '?batch=Lakshya', '?search=known']) {
      record(`teacher/students${query}`, await call('GET', `/api/teacher/students${query}`, teacher), envelope);
    }
    for (const [who, token] of [['teacher', teacher], ['admin', admin], ['student', student]] as const) {
      record(`teacher/students as ${who}`, await call('GET', '/api/teacher/students?search=known', token), envelope);
      record(`teacher/batches as ${who}`, await call('GET', '/api/teacher/batches', token), (j) => ({ batches: [...j.batches].sort((a: any, b: any) => a.name.localeCompare(b.name)) }));
      record(`teacher/performance as ${who}`, await call('GET', '/api/teacher/performance', token));
      record(`teacher/student-report as ${who}`, await call('GET', `/api/teacher/student-report/${id}`, token), (j) => ({ keys: keysOf(j), student: keysOf(j.student) }));
      record(`teacher/profile as ${who}`, await call('GET', '/api/teacher/profile', token), keysOf);
      record(`teacher/dashboard-stats as ${who}`, await call('GET', '/api/teacher/dashboard-stats', token));
      record(`schedule/students as ${who}`, await call('GET', '/api/schedule/students?classLevel=11', token));
    }
    record('teacher permissions', await call('GET', '/api/me/context', teacher), (j) => ({ permissions: j.permissions, source: j.permissionSource }));

    /* ══ What a teacher may do to accounts ═════════════════════════════════ */
    const asTeacher = await call('POST', '/api/users', teacher, { name: 'By teacher', email: 'by-teacher@baseline.test', password: PASSWORD, role: 'student', empCode: 'BASE-BT', classLevel: '9' });
    record('teacher creates a student', asTeacher);
    record('teacher edits a student', await call('PUT', `/api/users/${asTeacher.json?.id}`, teacher, { name: 'By teacher 2' }));
    record('teacher deletes a student', await call('DELETE', `/api/users/${asTeacher.json?.id}`, teacher));
    const colleague = await call('POST', '/api/users', teacher, { name: 'Colleague', email: 'colleague@baseline.test', password: PASSWORD, role: 'teacher', empCode: 'BASE-T2' });
    record('teacher creates a teacher', colleague);
    record('teacher deletes a teacher', await call('DELETE', `/api/users/${colleague.json?.id}`, teacher));

    /* ══ Renaming and deleting a batch ═════════════════════════════════════ */
    record('batch rename', await call('PUT', `/api/schedule/batches/${batchIds.Lakshya}`, admin, { name: 'Lakshya 2' }), (b) => ({ name: b.name, classLevels: b.classLevels }));
    seen['batch rename: students'] = { onOldName: await db.collection('users').countDocuments({ batch: 'Lakshya' }), onNewName: await db.collection('users').countDocuments({ batch: 'Lakshya 2' }) };
    record('batch change classes', await call('PUT', `/api/schedule/batches/${batchIds.Commerce}`, admin, { classLevels: ['Class 12', '11th'] }), (b) => ({ name: b.name, classLevels: b.classLevels }));
    record('batch change classes: none valid', await call('PUT', `/api/schedule/batches/${batchIds.Commerce}`, admin, { classLevels: ['Dropper'] }));
    record('batch delete while in use', await call('DELETE', `/api/schedule/batches/${batchIds.Mixed}`, admin));
    record('batch delete: unknown', await call('DELETE', `/api/schedule/batches/${'0'.repeat(24)}`, admin));

    /* ══ Public registration ═══════════════════════════════════════════════ */
    for (const classLevel of ['9', '9th', 'Dropper', '6']) {
      record(
        `public register: class "${classLevel}"`,
        await call('POST', '/api/auth/public-register', undefined, {
          name: 'Public', email: `public-${classLevel}@baseline.test`, password: PASSWORD, phone: '9000000002', classLevel, board: 'CBSE', targetExams: ['Foundation'], profileImage: 'https://example.test/p.png',
        }),
      );
    }

    /* ══ Admissions ════════════════════════════════════════════════════════ */
    record('admissions: meta', await call('GET', '/api/admissions/admin/meta', admin), keysOf);
    record('admissions: leads', await call('GET', '/api/admissions/admin/leads', admin), keysOf);
    record('admissions: leads as teacher', await call('GET', '/api/admissions/admin/leads', teacher));
    record('admissions: seats (public)', await call('GET', '/api/admissions/seats'), keysOf);
    record('agts: leads', await call('GET', '/api/agts/admin/leads', admin), keysOf);
    record('agts: tests (public)', await call('GET', '/api/agts/tests'), keysOf);
  } finally {
    await close();
  }

  if (RECORD_PATH) {
    fs.mkdirSync(path.dirname(RECORD_PATH), { recursive: true });
    fs.writeFileSync(RECORD_PATH, `${JSON.stringify(seen, null, 1)}\n`);
    console.log(`recorded ${Object.keys(seen).length} answers (${REALM}) → ${RECORD_PATH}`);
    process.exit(0);
  }

  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
  let failures = 0;
  for (const label of new Set([...Object.keys(golden), ...Object.keys(seen)])) {
    const before = JSON.stringify(golden[label]);
    const now = JSON.stringify(seen[label]);
    if (before === now) continue;
    failures += 1;
    console.log(`  ✗ ${label}\n      before: ${before ?? '(absent)'}\n      now:    ${now ?? '(absent)'}`);
  }
  const total = Object.keys(golden).length;
  console.log(`\n  ${total - failures}/${total} answers unchanged (${REALM} realm).\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error('[student-baseline] FAILED:', error instanceof Error ? error.stack : error);
  process.exit(1);
});
