/**
 * Phase 3.1, Wave 1 — student management on the platform, proved over real HTTP
 * with several institutes in one database.
 *
 *   T-2   codes belong to an institute; the index migration, start to finish
 *   T-3   an unavailable email reads the same whoever holds it, and is limited
 *   T-4   no credential-like field leaves, and lists are bounded
 *   T-5   a new institute's teachers start narrower; older institutes unchanged
 *   T-6   an institute's own classes work everywhere a student's class is used
 *   T-9   renaming a batch moves everything that names it, or nothing
 *   T-21  admissions is off until it is turned on
 *
 * What must NOT change is the existing system: student-baseline.e2e.test.ts.
 *
 *   TEST_MONGO_URI=mongodb://127.0.0.1:<port>/test \
 *     npx ts-node --transpile-only scripts/safety/student-wave1.e2e.test.ts
 *
 * Needs a replica set (the rename runs in a transaction).
 * E2E_TENANT_ENFORCEMENT=enforce repeats it in enforce mode.
 */

import { bootLocalApp } from './localHarness'; // first: it blanks .env
import { spawnSync } from 'child_process';
import { randomBytes } from 'crypto';
import path from 'path';
import { Checks, request, type Res } from './e2eHarness';

const PASSWORD = `Tst-${randomBytes(9).toString('hex')}!9Aa`;
const REPO = path.resolve(__dirname, '..', '..');
const PROBE_MAX = 12;
const DAY = 86_400_000;

interface Institute {
  org: string;
  admin: string;
  teacher: string;
  teacherId: string;
}

async function main() {
  const t = new Checks();
  const uri = process.env.TEST_MONGO_URI as string;
  const { port, mongoose, close } = await bootLocalApp('platform', { ACCOUNT_KEY_PROBE_MAX: String(PROBE_MAX) });

  /* eslint-disable @typescript-eslint/no-var-requires */
  const { withoutTenantScope, runWithTenant } = require('../../src/core/tenancy/context');
  const { clearOrgStateCache } = require('../../src/core/tenancy/orgState');
  const { socketPrincipal } = require('../../src/services/SocketService');
  const { BATCH_NAME_FIELDS } = require('../../src/services/batchLifecycle');
  const model = (name: string) => require(`../../src/models/${name}`).default;
  /* eslint-enable @typescript-eslint/no-var-requires */
  const User = model('User');
  const Role = model('Role');
  const EOD = model('EOD');
  const db = mongoose.connection.db!;
  const col = (name: string) => db.collection(name);
  const { ObjectId } = mongoose.Types;
  const unscoped = <T>(fn: () => Promise<T>) => withoutTenantScope('e2e:student-wave1', fn) as Promise<T>;
  const call = (method: string, url: string, token?: string, body?: unknown, headers?: Record<string, string>): Promise<Res> =>
    request(port, method, url, { token, body, headers });
  const say = (r: Res) => `${r.status} ${r.raw.slice(0, 260)}`;
  const is = (label: string, r: Res, status: number, also = true) => t.check(label, r.status === status && also, say(r));

  const login = async (email: string): Promise<{ token: string; id: string }> => {
    const r = await call('POST', '/api/auth/login', undefined, { email, password: PASSWORD, session: 'refresh' });
    if (!r.json?.token) throw new Error(`login ${email}: ${say(r)}`);
    return { token: r.json.token, id: String(r.json.user?._id ?? r.json.user?.id) };
  };
  const account = async (org: string, tag: string, role: string, extra: Record<string, unknown> = {}) => {
    const user = await unscoped<{ _id: unknown }>(() =>
      User.create({ name: `Name of ${tag}`, email: `${tag}@wave1.test`, password: PASSWORD, role, status: 'approved', orgId: org, ...extra }),
    );
    return String(user._id);
  };
  const student = (token: string, tag: string, body: Record<string, unknown>) =>
    call('POST', '/api/users', token, {
      name: `Name of ${tag}`,
      email: `${tag}@wave1.test`,
      password: PASSWORD,
      role: 'student',
      empCode: tag.toUpperCase(),
      ...body,
    });
  const stored = (tag: string) => col('users').findOne({ email: `${tag}@wave1.test` });
  const script = (file: string, args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', `scripts/${file}`, ...args], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 90_000,
      env: { ...process.env, PLATFORM_MONGODB_URI: uri, MONGO_URI: '', MONGODB_URI: '', LEGACY_DB_NAMES: '', ...env },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };

  try {
    /* ══ Institutes, created the way the console creates them ═══════════════ */
    // The live platform database still has the platform-wide code index.
    await col('users').createIndex({ empCode: 1 }, { unique: true, sparse: true, name: 'empCode_1' });
    await unscoped(() => model('PlatformUser').create({ name: 'Owner', email: 'owner@wave1.test', password: PASSWORD, role: 'owner' }));
    const owner = (await call('POST', '/api/platform/login', undefined, { email: 'owner@wave1.test', password: PASSWORD })).json?.token;
    await call('POST', '/api/platform/plans/seed-defaults', owner, {});

    const onboard = async (key: string, addOns: string[] = []): Promise<Institute> => {
      const r = await call('POST', '/api/platform/orgs/onboard', owner, {
        organization: { name: `Institute ${key}`, slug: `wave1-${key}`, status: 'active' },
        configuration: {
          classLevels: [
            { key: '5', label: 'Class 5' },
            { key: '10', label: 'Grade Ten', aliases: ['10', 'X'] },
            { key: 'dropper', label: 'Dropper Batch' },
            { key: 'Class 8', label: 'Class 8' }, // what the web's own editor saves
          ],
          subjects: [{ name: 'Physics' }],
          rooms: [{ name: 'Room 1', capacity: 30 }],
        },
        subscription: { planKey: 'professional', addOns },
        admin: { name: `Admin ${key}`, email: `admin-${key}@wave1.test`, password: PASSWORD },
      });
      if (!r.json?.orgId || !r.json.complete) throw new Error(`onboard ${key}: ${say(r)}`);
      const admin = (await login(`admin-${key}@wave1.test`)).token;
      const made = await call('POST', '/api/users', admin, {
        name: `Teacher ${key}`,
        email: `teacher-${key}@wave1.test`,
        password: PASSWORD,
        role: 'teacher',
        empCode: `T-${key}`,
      });
      if (made.status !== 201) throw new Error(`teacher ${key}: ${say(made)}`);
      const teacher = await login(`teacher-${key}@wave1.test`);
      return { org: String(r.json.orgId), admin, teacher: teacher.token, teacherId: teacher.id };
    };
    const A = await onboard('a');
    const B = await onboard('b');
    const C = await onboard('c', ['admissions']);
    // An institute from before these defaults: no marker, no subscription, no classes of its own.
    const old = String(
      (await unscoped<{ _id: unknown }>(() => model('Org').create({ name: 'Older institute', slug: 'wave1-old', status: 'active' })))._id,
    );
    await account(old, 'admin-old', 'admin');
    await account(old, 'teacher-old', 'teacher', { empCode: 'T-OLD' });
    const oldAdmin = (await login('admin-old@wave1.test')).token;
    const oldTeacher = (await login('teacher-old@wave1.test')).token;

    /* ══ T-6 ════════════════════════════════════════════════════════════════ */
    t.section('T-6  an institute’s own classes');
    for (const [tag, spelling, expected] of [
      ['cls1', 'dropper', 'dropper'],
      ['cls2', 'Dropper Batch', 'dropper'],
      ['cls3', ' DROPPER ', 'dropper'],
      ['cls4', '10', 'Class 10'],
      ['cls5', '10th', 'Class 10'],
      ['cls6', 'Grade Ten', 'Class 10'],
      ['cls7', 'x', 'Class 10'],
      ['cls8', 'Class-10', 'Class 10'],
      ['cls9', '5', 'Class 5'],
    ]) {
      const r = await student(A.admin, tag, { classLevel: spelling });
      const row = await stored(tag);
      t.check(`"${spelling}" → ${expected}`, r.status === 201 && row?.classLevel === expected, `${say(r)} stored=${row?.classLevel}`);
    }
    // A class whose key is "Class 8": every spelling must end up as one value.
    const eights: string[] = [];
    for (const [tag, spelling] of [['cls10', 'Class 8'], ['cls11', '8'], ['cls12', 'class 8']]) {
      const r = await student(A.admin, tag, { classLevel: spelling });
      eights.push(r.status === 201 ? String((await stored(tag))?.classLevel) : say(r));
    }
    t.check('three spellings of a class keyed "Class 8" are stored as one', new Set(eights).size === 1 && /^class 8$/i.test(eights[0]), eights.join(' | '));
    for (const spelling of ['7', '12', 'Dropper 10', '', 'Nursery']) {
      const r = await student(A.admin, 'cls-no', { classLevel: spelling });
      is(`"${spelling}" is refused`, r, 400, !(await stored('cls-no')));
    }
    const made = await call('POST', '/api/schedule/batches', A.admin, { name: 'Morning', classLevels: ['Dropper Batch', '10th', 'Nursery'] });
    is('a batch can be created for them, in the institute’s class order', made, 201, JSON.stringify(made.json?.classLevels) === '["10","dropper"]');
    for (const spelling of ['dropper', 'Dropper Batch', 'X']) {
      const r = await call('GET', `/api/schedule/batches?classLevel=${encodeURIComponent(spelling)}`, A.admin);
      is(`batches of "${spelling}"`, r, 200, r.json?.length === 1);
    }
    const none = await call('GET', '/api/schedule/batches?classLevel=5', A.admin);
    is('a class without any has none', none, 200, none.json?.length === 0);
    is('a class with a batch now needs one', await student(A.admin, 'cls-nb', { classLevel: 'dropper' }), 400);
    const placed = await student(A.admin, 'drop1', { classLevel: 'dropper', batch: 'morning' });
    is('a student is placed in it', placed, 201, (await stored('drop1'))?.batch === 'Morning');
    const invite = (tag: string, body: Record<string, unknown>, token = A.admin) =>
      call('POST', '/api/org-admin/invitations', token, { name: 'Invited', email: `${tag}@wave1.test`, role: 'student', empCode: tag.toUpperCase(), ...body });
    const invited = await invite('drop2', { classLevel: 'Dropper Batch', batch: 'Morning' });
    is('and can be invited to it', invited, 201, (await stored('drop2'))?.classLevel === 'dropper');
    is('an invitation to an unknown class is a 400', await invite('drop3', { classLevel: '7' }), 400);

    const listed = async (url: string, token = A.admin) => {
      const r = await call('GET', url, token);
      const rows = (r.json?.students ?? r.json) as { email?: string; name?: string }[] | null;
      return Array.isArray(rows) ? rows.map((s) => (s.email ? s.email.split('@')[0] : s.name)).sort().join() : say(r);
    };
    const lists = (label: string, got: string, expected: string) => t.check(label, got === expected, got);
    const droppers = 'cls1,cls2,cls3,drop1,drop2';
    lists('/users filters by it', await listed('/api/users?role=student&classLevel=Dropper%20Batch'), droppers);
    lists('/users finds "Grade Ten" students, stored as Class 10', await listed('/api/users?role=student&classLevel=Grade%20Ten'), 'cls4,cls5,cls6,cls7,cls8');
    lists('/teacher/students filters by it', await listed('/api/teacher/students?classLevel=dropper', A.teacher), droppers);
    is('an institute with no classes of its own keeps 7–12', await student(oldAdmin, 'old-dropper', { classLevel: 'dropper' }), 400);
    const nine = await student(oldAdmin, 'old9', { classLevel: 'class 9' });
    is('  … and their spellings', nine, 201, (await stored('old9'))?.classLevel === 'Class 9');

    // What a teacher sets for the class must reach the student in it.
    const pupil = (await login('drop1@wave1.test')).token;
    const homework = (title: string, extra: Record<string, unknown>) =>
      call('POST', '/api/homework', A.teacher, {
        title,
        subject: 'Physics',
        classLevel: 'dropper',
        assignedClasses: ['dropper'],
        status: 'published',
        dueDate: new Date(Date.now() + 7 * DAY),
        ...extra,
      });
    is('homework can be set for the class', await homework('HW-CLASS', { assignmentType: 'class' }), 201);
    is('  … and for the batch', await homework('HW-BATCH', { assignmentType: 'batch', assignedBatches: ['Morning'] }), 201);
    const inA = <T>(fn: () => Promise<T>) => runWithTenant({ orgId: A.org, source: 'script' }, fn) as Promise<T>;
    const teacherId = new ObjectId(A.teacherId);
    const exam = (title: string, extra: Record<string, unknown>) =>
      inA(() =>
        model('Exam').create({
          title,
          classLevel: 'dropper',
          isPublished: true,
          createdBy: teacherId,
          totalDurationMins: 30,
          schedule: { startAt: new Date(Date.now() - 1000), endAt: new Date(Date.now() + DAY) },
          ...extra,
        }),
      );
    await exam('EXAM-BATCH', { batch: 'Morning' });
    await exam('EXAM-GROUP', { batch: 'Other', assignedTo: { users: [], groups: ['dropper', 'Morning'] } });
    await inA(async () => {
      await model('Schedule').create({
        title: 'SLOT',
        scheduleType: 'regular',
        dayOfWeek: 1,
        startTimeSlot: '09:00',
        endTimeSlot: '10:00',
        subject: 'SLOT-SUBJECT',
        classLevel: 'dropper',
        roomNumber: 1,
        createdBy: teacherId,
        batch: 'Morning',
        batches: ['Morning', 'Other'],
      });
      await model('Announcement').create({ title: 'NOTE', content: 'x', target: 'batch', targetBatch: 'Morning', createdBy: teacherId });
      await model('Announcement').create({ title: 'CLASS-NOTE', content: 'x', target: 'class', targetClass: 'dropper', createdBy: teacherId });
      const test = { testDate: new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10), class: 'dropper', subject: 'Physics', maxMarks: 50, studentResults: [], createdBy: teacherId };
      await model('TestResult').create({ ...test, testName: 'TEST-CLASS', assignmentType: 'class', assignedClasses: ['dropper'] });
      await model('TestResult').create({ ...test, testName: 'TEST-BATCH', assignmentType: 'batch', batch: 'Morning', assignedBatches: ['Morning'] });
      await model('Course').create({ title: 'COURSE-CLASS', description: 'x', subject: 'Physics', classLevel: 'dropper', instructor: teacherId, status: 'published' });
    });
    const material = { subject: 'Physics', fileUrl: 'https://files.invalid/a.pdf', fileName: 'a.pdf', fileType: 'pdf', fileSize: 1, classLevel: 'dropper', assignedClasses: ['dropper'], isPublished: true };
    is('study material can be shared with the class', await call('POST', '/api/materials', A.teacher, { ...material, title: 'MAT-CLASS', assignmentType: 'class' }), 201);
    is('  … and with the batch', await call('POST', '/api/materials', A.teacher, { ...material, title: 'MAT-BATCH', assignmentType: 'batch', assignedBatches: ['Morning'] }), 201);
    /** Everything set for the class or the batch, as one of its students finds it. */
    const studentSeesEverything = async (batch: string) => {
      for (const [what, url, ...marks] of [
        ['homework', '/api/homework', 'HW-CLASS', 'HW-BATCH'],
        ['exams', '/api/attempts/assigned', 'EXAM-BATCH', 'EXAM-GROUP'],
        ['study material', '/api/materials', 'MAT-CLASS', 'MAT-BATCH'],
        ['written tests', '/api/offline-results/student/upcoming', 'TEST-CLASS', 'TEST-BATCH'],
        ['announcements', '/api/announcements', '"NOTE"', 'CLASS-NOTE'],
        ['the timetable', `/api/schedule/timetable?classLevel=dropper&batch=${batch}`, 'SLOT-SUBJECT'],
        ['courses', '/api/courses', 'COURSE-CLASS'],
      ]) {
        const r = await call('GET', url, pupil);
        const missing = marks.filter((m) => !r.raw.includes(m));
        t.check(`the student sees ${what}`, r.status === 200 && !missing.length, `missing ${missing.join()} in ${say(r)}`);
      }
    };
    await studentSeesEverything('Morning');

    /* ══ T-9 ════════════════════════════════════════════════════════════════ */
    t.section('T-9  renaming and deleting a batch');
    await EOD.collection.insertOne({
      orgId: A.org,
      teacherId: A.teacherId,
      classes: [{ subject: 'Physics', batch: 'Other' }, { subject: 'Physics', batch: 'Morning' }],
    });
    const batchB = await call('POST', '/api/schedule/batches', B.admin, { name: 'Morning', classLevels: ['10'] });
    is('another institute has a batch of the same name', batchB, 201);
    is('  … with a student in it', await student(B.admin, 'bstu', { classLevel: '10', batch: 'Morning' }), 201);
    const evening = await call('POST', '/api/schedule/batches', A.admin, { name: 'Evening', classLevels: ['10'] });
    const id = made.json._id;
    const rename = (name: string, token = A.admin, batch = id) => call('PUT', `/api/schedule/batches/${batch}`, token, { name });
    const homeworkDate = (await col('homeworks').findOne({ title: 'HW-BATCH' }))?.updatedAt;

    is('another batch’s name is refused, whatever its case', await rename(' evening '), 409);
    is('an empty name is refused', await rename('  '), 400);
    is('another institute cannot rename it', await rename('Hijack', B.admin), 404);
    is('a teacher cannot rename it', await rename('Hijack', A.teacher), 403);
    // A failure half way must leave nothing renamed.
    const updateMany = EOD.updateMany;
    EOD.updateMany = () => {
      throw new Error('simulated failure');
    };
    const failed = await rename('Half');
    EOD.updateMany = updateMany;
    is('a rename that fails part way', failed, 500);
    const half = await Promise.all([
      col('users').countDocuments({ batch: 'Half' }),
      col('exams').countDocuments({ batch: 'Half' }),
      col('batches').countDocuments({ name: 'Half' }),
    ]);
    t.check('  … changes nothing', half.every((n) => n === 0), half.join());

    is('a rename', await rename('Dawn'), 200);
    const moved = JSON.stringify({
      students: await col('users').countDocuments({ orgId: A.org, batch: 'Dawn' }),
      exam: await col('exams').countDocuments({ batch: 'Dawn' }),
      groups: (await col('exams').findOne({ title: 'EXAM-GROUP' }))?.assignedTo.groups,
      slot: (await col('schedules').findOne({ title: 'SLOT' }))?.batches,
      note: (await col('announcements').findOne({ title: 'NOTE' }))?.targetBatch,
      eod: (await EOD.collection.findOne({ orgId: A.org }))?.classes.map((c: { batch: string }) => c.batch),
      left: await col('users').countDocuments({ orgId: A.org, batch: 'Morning' }),
    });
    const expected = JSON.stringify({
      students: 2,
      exam: 1,
      groups: ['dropper', 'Dawn'],
      slot: ['Dawn', 'Other'],
      note: 'Dawn',
      eod: ['Other', 'Dawn'],
      left: 0,
    });
    t.check('moves every place that names it', moved === expected, moved);
    await studentSeesEverything('Dawn');
    t.check('the homework’s own dates are untouched', String((await col('homeworks').findOne({ title: 'HW-BATCH' }))?.updatedAt) === String(homeworkDate));
    t.check(
      'the other institute’s batch and student are untouched',
      (await stored('bstu'))?.batch === 'Morning' && (await col('batches').countDocuments({ orgId: B.org, name: 'Morning' })) === 1,
    );
    t.check('it is in the audit log', (await col('auditlogs').countDocuments({ action: 'batch.rename' })) === 1);
    const inUse = await call('DELETE', `/api/schedule/batches/${id}`, A.admin);
    is('a batch with students cannot be deleted', inUse, 409, inUse.json?.code === 'BATCH_IN_USE');
    is('another institute cannot delete it, nor learn that it is in use', await call('DELETE', `/api/schedule/batches/${id}`, B.admin), 404);
    is('an empty one can be deleted', await call('DELETE', `/api/schedule/batches/${evening.json?._id}`, A.admin), 200);
    // Every field the rename claims to move, one document each, in two institutes.
    const whole = await call('POST', '/api/schedule/batches', A.admin, { name: 'Zed', classLevels: ['5'] });
    const fields = BATCH_NAME_FIELDS.map((f: { model: any; path: string; holds: string }, i: number) => ({ ...f, tag: `field-${i}` }));
    for (const { model: m, path: field, holds, tag } of fields) {
      const [top, leaf] = field.split('.');
      const names = ['Zed', 'Zed 2', 'zed'];
      const value =
        holds === 'one' ? 'Zed'
        : holds === 'list' ? names
        : holds === 'entries' ? [{ [leaf]: 'Zed' }, { [leaf]: 'zed' }]
        : [{ [leaf]: ['Zed 2'] }, { [leaf]: names }];
      const body = !holds.startsWith('entr') && leaf ? { [top]: { [leaf]: value } } : { [top]: value };
      for (const org of [A.org, B.org]) await m.collection.insertOne({ ...body, orgId: org, tag, email: `${tag}-${org}@wave1.test`, teacherId: `${tag}-${org}` });
    }
    is(`a rename across all ${fields.length} fields`, await rename('Zeta', A.admin, whole.json?._id), 200);
    const wrong: string[] = [];
    for (const { model: m, path: field, holds, tag } of fields) {
      const projection = { _id: 0, orgId: 0, email: 0, teacherId: 0, tag: 0 };
      const read = async (org: string) => JSON.stringify(await m.collection.findOne({ orgId: org, tag }, { projection }));
      const [mine, theirs] = [await read(A.org), await read(B.org)];
      // Exactly the one name, nothing that merely resembles it, and only here.
      if (mine !== theirs.replace('"Zed"', '"Zeta"') || !theirs.includes('"Zed"')) wrong.push(`${m.modelName}.${field} (${holds}): ${mine} / ${theirs}`);
      await m.collection.deleteMany({ tag });
    }
    t.check('  … moved each of them, here and not in the other institute', wrong.length === 0, wrong.join(' | '));

    // A batch that shares its name with a class.
    const sharing = await call('POST', '/api/schedule/batches', A.admin, { name: 'X', classLevels: ['5'] });
    await exam('EXAM-CLASS-X', { classLevel: '10', assignedTo: { users: [], groups: ['X'] } });
    is('a batch named like a class can be renamed', await rename('Y', A.admin, sharing.json?._id), 200);
    const groups = JSON.stringify((await col('exams').findOne({ title: 'EXAM-CLASS-X' }))?.assignedTo.groups);
    t.check('  … and the class’s own exams are left alone', groups === '["X"]', groups);

    /* ══ T-2 ════════════════════════════════════════════════════════════════ */
    t.section('T-2  codes, before the index migration');
    is('an institute uses S-101', await student(A.admin, 's101', { classLevel: 'Class 8', empCode: 'S-101' }), 201);
    const blocked = await student(B.admin, 'b101', { classLevel: '5', empCode: 'S-101' });
    is('a code another institute holds is a clean refusal, not a 500', blocked, 400, blocked.json?.code === 'CODE_TAKEN' && !/s101|Name of/i.test(blocked.raw));

    t.section('T-2  the migration');
    const migrate = (args: string[], env?: Record<string, string>) => script('student-code-index.ts', args, env);
    const ran = (label: string, r: { code: number | null; out: string }, code: number, text: RegExp) =>
      t.check(label, r.code === code && text.test(r.out), `${r.code} ${r.out.slice(-400)}`);
    const indexNames = async () => (await col('users').indexes()).map((i) => i.name);
    ran('with no step it connects to nothing', migrate([], { PLATFORM_MONGODB_URI: 'mongodb://127.0.0.1:9/test' }), 0, /nothing was connected to/);
    ran('the database has to be named', migrate(['--check']), 1, /REFUSED.*--database test/);
    ran('the existing system’s database is refused', migrate(['--build', '--database', 'test'], { MONGO_URI: 'mongodb://127.0.0.1:9/test' }), 1, /REFUSED.*existing system/);
    ran('the old index cannot be dropped first', migrate(['--drop-global', '--database', 'test']), 1, /REFUSED.*--build first/);
    t.check('  … and is still there', (await indexNames()).includes('empCode_1'));
    ran('the check only reads', migrate(['--check', '--database', 'test']), 0, /codes repeated in an org +\{\}/);
    ran('MG-1 builds the new index', migrate(['--build', '--database', 'test']), 0, /Built orgId_1_empCode_1/);
    ran('MG-2 drops the old one', migrate(['--drop-global', '--database', 'test']), 0, /Dropped empCode_1/);
    await User.createIndexes(); // what the next start of the platform does
    const names = await indexNames();
    t.check('a restart does not bring it back', names.includes('orgId_1_empCode_1') && !names.includes('empCode_1'), names.join());

    t.section('T-2  codes, after it');
    is('two institutes can use the same code', await student(B.admin, 'b101', { classLevel: '5', empCode: 'S-101' }), 201);
    const twice = await student(B.admin, 'b102', { classLevel: '5', empCode: 'S-101' });
    is('one institute cannot use it twice', twice, 400, twice.json?.code === 'CODE_TAKEN');
    const b101 = String((await stored('b101'))?._id);
    is('keeping your own code is not a conflict', await call('PUT', `/api/users/${b101}`, B.admin, { empCode: 'S-101', name: 'Still S-101' }), 200);
    const race = await Promise.all(['race1', 'race2', 'race3', 'race4'].map((tag) => student(B.admin, tag, { classLevel: '5', empCode: 'RACE' })));
    t.check(
      'four at once: one wins, the rest are refused cleanly',
      race.map((r) => r.status).sort().join() === '201,400,400,400' && race.every((r) => r.status === 201 || r.json?.code === 'CODE_TAKEN'),
      race.map(say).join(' | '),
    );
    await account(B.org, 'nocode1', 'admin');
    await account(B.org, 'nocode2', 'admin');
    t.check('accounts with no code are not limited to one', (await col('users').countDocuments({ orgId: B.org, empCode: { $exists: false } })) >= 2);

    /* ══ T-3 ════════════════════════════════════════════════════════════════ */
    t.section('T-3  what an unavailable email says');
    await account(A.org, 'prober', 'admin');
    const prober = (await login('prober@wave1.test')).token;
    // Class 8 has no batches: any edit of a student whose class gained one after
    // they joined is refused until they are placed in it (in both realms, as before).
    const target = String((await stored('cls10'))?._id);
    const code = () => `P${randomBytes(4).toString('hex')}`;
    const ask: [string, (email: string) => Promise<Res>][] = [
      ['create', (email) => call('POST', '/api/users', prober, { name: 'P', email, password: PASSWORD, role: 'student', empCode: code(), classLevel: 'Class 8' })],
      ['update', (email) => call('PUT', `/api/users/${target}`, prober, { email })],
      ['invite', (email) => call('POST', '/api/org-admin/invitations', prober, { name: 'P', email, role: 'student', empCode: code(), classLevel: 'Class 8' })],
    ];
    let refused = 0;
    for (const [what, send] of ask) {
      const own = await send('cls1@wave1.test');
      const theirs = await send('bstu@wave1.test');
      refused += 2;
      t.check(
        `${what}: the same answer for one’s own student and another institute’s`,
        own.status >= 400 && own.status === theirs.status && own.raw === theirs.raw && own.json?.code === 'EMAIL_UNAVAILABLE',
        `${say(own)} | ${say(theirs)}`,
      );
    }
    let edits = 200;
    for (let i = 0; i < PROBE_MAX + 3 && edits === 200; i++) edits = (await call('PUT', `/api/users/${target}`, prober, { name: `Edit ${i}` })).status;
    t.check('ordinary edits are never counted', edits === 200, String(edits));
    while (refused < PROBE_MAX) {
      const r = await ask[0][1]('bstu@wave1.test');
      if (r.json?.code !== 'EMAIL_UNAVAILABLE') {
        is(`refusal ${refused + 1} of ${PROBE_MAX} is still an ordinary one`, r, 400);
        break;
      }
      refused++;
    }
    is(`after ${PROBE_MAX} refusals the account has to wait`, await ask[0][1]('bstu@wave1.test'), 429);
    is('  … a colleague does not', await call('PUT', `/api/users/${target}`, A.admin, { name: 'Colleague edit' }), 200);

    /* ══ T-4 ════════════════════════════════════════════════════════════════ */
    t.section('T-4  fields and bounds');
    const secrets = {
      pushToken: 'SECRET-push',
      inviteTokenHash: 'SECRET-invite',
      passwordResetToken: 'SECRET-reset',
      passwordResetExpires: new Date('2031-01-01'),
      firebaseUid: 'SECRET-firebase',
    };
    const pending = await account(A.org, 'waiting', 'student', { status: 'pending', classLevel: 'Class 5' });
    await col('users').updateMany({ email: { $in: ['cls1@wave1.test', 'teacher-a@wave1.test', 'waiting@wave1.test'] } }, { $set: secrets });
    const cls1 = String((await stored('cls1'))?._id);
    const clean = (r: Res) => !/SECRET-|"tokenVersion"|"password/.test(r.raw);
    for (const [label, url, token, about] of [
      ['GET /users', '/api/users', A.admin, 'cls1@'],
      ['GET /users/:id', `/api/users/${cls1}`, A.admin, 'cls1@'],
      ['GET /users/pending', '/api/users/pending', A.admin, 'waiting@'],
      ['GET /teacher/profile', '/api/teacher/profile', A.teacher, 'teacher-a@'],
      ['GET /teacher/students', '/api/teacher/students', A.teacher, 'cls1@'],
    ]) {
      const r = await call('GET', url, token);
      is(`${label} carries no credential`, r, 200, r.raw.includes(about) && clean(r));
    }
    const own = await call('PUT', '/api/users/me/profile', A.teacher, { phone: '9000000003' });
    is('PUT /users/me/profile neither', own, 200, clean(own));
    const approved = await call('PUT', `/api/users/${pending}/approve`, A.admin, { empCode: 'WAITING', classLevel: 'Class 8' });
    is('the pending student can still be approved', approved, 200, clean(approved) && (await stored('waiting'))?.status === 'approved');
    await col('users').insertMany(
      Array.from({ length: 230 }, (_, i) => ({
        name: `Bulk ${i}`,
        email: `bulk${i}@wave1.test`,
        password: 'x',
        role: 'student',
        status: 'approved',
        accountType: 'INSTITUTE_STUDENT',
        orgId: C.org,
        classLevel: 'Class 5',
        batch: '',
      })),
    );
    const many = await call('GET', '/api/teacher/students?limit=100000', C.teacher);
    t.check(
      'at most 200 students at a time, with the true total',
      many.status === 200 && many.json?.students?.length === 200 && many.raw.includes('230'),
      JSON.stringify({ ...many.json, students: many.json?.students?.length }),
    );
    const page2 = await call('GET', '/api/teacher/students?limit=200&page=2', C.teacher);
    t.check('  … and the rest on the next page', page2.status === 200 && page2.json?.students?.length === 30, String(page2.json?.students?.length));

    /* ══ T-5 ════════════════════════════════════════════════════════════════ */
    t.section('T-5  a new institute’s teachers');
    const permissions = async (token: string) => {
      const r = await call('GET', '/api/me/context', token);
      const list = r.json?.permissions ?? r.json?.user?.permissions;
      if (!Array.isArray(list)) throw new Error(`no permissions in /me/context: ${say(r)}`);
      return new Set<string>(list);
    };
    const withheld = ['students.delete', 'students.import', 'students.export', 'teachers.read', 'teachers.create', 'teachers.update', 'teachers.delete'];
    const kept = ['students.read', 'students.create', 'students.update', 'exams.publish', 'results.override', 'attendance.mark'];
    const systemTeacher = await unscoped<{ _id: unknown; permissions: string[] }>(() => Role.findOne({ orgId: A.org, key: 'teacher' }).lean());
    await account(A.org, 'roled', 'teacher', { empCode: 'T-ROLED', roleIds: [systemTeacher._id] });
    const roled = (await login('roled@wave1.test')).token;
    t.check(
      'the stored Teacher role says what it grants',
      withheld.every((p) => !systemTeacher.permissions.includes(p)) && kept.every((p) => systemTeacher.permissions.includes(p)),
      systemTeacher.permissions.join(),
    );
    for (const [who, token, n] of [
      ['by role name', A.teacher, 1],
      ['with the system Teacher role', roled, 2],
    ] as const) {
      const p = await permissions(token);
      t.check(`${who}: teaches, enrols and edits students`, kept.every((x) => p.has(x)), kept.filter((x) => !p.has(x)).join());
      t.check(`${who}: does not delete, import or export them, or manage teachers`, withheld.every((x) => !p.has(x)), withheld.filter((x) => p.has(x)).join());
      is(`${who}: deleting a student`, await call('DELETE', `/api/users/${cls1}`, token), 403);
      is(`${who}: creating a teacher`, await call('POST', '/api/users', token, { name: 'T', email: `t${n}@wave1.test`, password: PASSWORD, role: 'teacher', empCode: `TT${n}` }), 403);
      is(`${who}: inviting a teacher`, await invite(`ti${n}`, { role: 'teacher' }, token), 403);
      is(`${who}: editing a student`, await call('PUT', `/api/users/${target}`, token, { name: 'Edited by teacher' }), 200);
      is(`${who}: still a teacher to routes that ask for one`, await call('GET', '/api/teacher/dashboard-stats', token), 200);
      t.check(`${who}: and to sockets`, (await socketPrincipal(token))?.role === 'teacher');
    }
    t.check('the student is still there', Boolean(await stored('cls1')));
    t.check('an administrator may export', (await permissions(A.admin)).has('students.export'));
    is('an administrator may delete', await call('DELETE', `/api/users/${String((await stored('cls3'))?._id)}`, A.admin), 200);

    t.section('T-5  an institute from before');
    const before = await permissions(oldTeacher);
    t.check(
      'its teachers keep what they had, and gain nothing',
      ['students.delete', 'students.import', 'teachers.create', 'teachers.delete'].every((p) => before.has(p)) && !before.has('students.export'),
      [...before].join(),
    );
    is('  … including deleting a student', await call('DELETE', `/api/users/${String((await stored('old9'))?._id)}`, oldTeacher), 200);
    const defaults = (...args: string[]) => script('teacher-defaults.ts', args);
    ran('the database has to be named', defaults(), 1, /REFUSED.*--database test/);
    ran('one institute at a time', defaults('--database', 'test', '--apply'), 1, /REFUSED.*--org/);
    const report = defaults('--database', 'test');
    t.check('the report lists it, and only it', report.code === 0 && /wave1-old .*teachers affected: 1/.test(report.out) && !/wave1-[abc]/.test(report.out), report.out);
    t.check('  … and changes nothing', !(await col('orgs').findOne({ slug: 'wave1-old' }))?.teacherPermissions);
    ran('it can be switched over', defaults('--database', 'test', '--org', 'wave1-old', '--apply'), 0, /standard/);
    clearOrgStateCache();
    t.check('  … and its teachers are then like everyone else’s', !(await permissions(oldTeacher)).has('students.delete'));
    ran('and back', defaults('--database', 'test', '--org', 'wave1-old', '--revert'), 0, /legacy/);
    clearOrgStateCache();
    t.check('  … exactly as it was', [...(await permissions(oldTeacher))].sort().join() === [...before].sort().join());

    t.section('T-5  custom roles decide who sees students');
    const custom = async (tag: string, grants: string[]) => {
      const role = await unscoped<{ _id: unknown }>(() => Role.create({ orgId: A.org, key: tag, name: tag, permissions: grants, isSystem: false, isActive: true }));
      await account(A.org, tag, 'teacher', { empCode: `T-${tag}`, roleIds: [role._id] });
      return (await login(`${tag}@wave1.test`)).token;
    };
    const examiner = await custom('examiner', ['exams.read', 'exams.create', 'results.read']);
    const desk = await custom('desk', ['students.read', 'students.create']);
    const mentor = await custom('mentor', ['students.read', 'results.read']);
    const areas: [string, string][] = [
      ['roster', '/api/teacher/students'],
      ['batches', '/api/teacher/batches'],
      ['marks', '/api/teacher/performance'],
      ['a report', `/api/teacher/student-report/${cls1}`],
    ];
    for (const [who, token, want] of [
      ['without students.read', examiner, [403, 403, 403, 403]],
      ['students.read only', desk, [200, 200, 403, 403]],
      ['students and results', mentor, [200, 200, 200, 200]],
      ['a student', pupil, [403, 403, 403, 403]],
    ] as const) {
      const got = await Promise.all(areas.map(([, url]) => call('GET', url, token).then((r) => r.status)));
      t.check(`${who}: ${areas.map(([name], i) => `${name} ${want[i]}`).join(', ')}`, got.join() === want.join(), got.join());
    }
    is('a student report is about a student', await call('GET', `/api/teacher/student-report/${A.teacherId}`, mentor), 404);
    is('  … of one’s own institute', await call('GET', `/api/teacher/student-report/${b101}`, A.admin), 404);

    /* ══ T-21 ═══════════════════════════════════════════════════════════════ */
    t.section('T-21  admissions');
    const desks = ['/api/admissions/admin/leads', '/api/admissions/admin/meta', '/api/agts/admin/leads'];
    for (const [who, token, want] of [
      ['a new institute', A.admin, 403],
      ['one without a subscription', oldAdmin, 403],
      ['one that has it turned on', C.admin, 200],
    ] as const) {
      const got = await Promise.all(desks.map((url) => call('GET', url, token)));
      t.check(`${who}: ${want}`, got.every((r) => r.status === want && (want === 200 || r.json?.code === 'MODULE_NOT_ENABLED')), got.map(say).join(' | '));
    }
    const offered = async (token: string) => {
      const r = await call('GET', '/api/org-admin/plan', token);
      return r.status === 200 ? /"admissions"/.test(r.raw) : say(r);
    };
    t.check('an institute is not offered it', (await offered(A.admin)) === false, String(await offered(A.admin)));
    t.check('  … unless it has it', (await offered(C.admin)) === true, String(await offered(C.admin)));
  } finally {
    await close();
  }
  t.report();
}

main().catch((error) => {
  console.error('[student-wave1] FAILED:', error instanceof Error ? error.stack : error);
  process.exit(1);
});
