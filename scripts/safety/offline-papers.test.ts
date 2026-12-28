/**
 * Question papers of offline tests: who may add, replace, remove, open and list
 * them, what is refused as a file, that no file is left behind, and that no
 * student or parent answer changes when a test gets one.
 *
 * The REAL /api/offline-results router (and the student, parent and leaderboard
 * routers that also read offline tests) over a real socket, on in-memory models
 * and a bucket that only this process can see.
 *
 *   npm run safety:offline-papers
 */

// The `any`s are parsed response bodies; the routers are required after the harness.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import './withTenancy'; // first: before any model is compiled
import {
  bootRoutes,
  check,
  finish,
  section,
  seedRole,
  seedUser,
  type Harness,
  type Reply,
  type TestUser,
} from './scheduleRouteHarness';
import { bucketFails, bucketFiles, bucketLog } from './fakeBucket';
import mongoose from 'mongoose';
import { rowsIn, seed } from './memoryModels';
import TestResult from '../../src/models/TestResult';
import {
  downloadName,
  isPdf,
  originalName,
} from '../../src/services/offlineTests/questionPaper';
import { addDays, todayKey } from '../../src/utils/istDate';

const API = '/api/offline-results';
const MB = 1024 * 1024;

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

/** A PDF of about `size` bytes that says `text`, so two papers can be told apart. */
function pdf(text = 'paper', size = 0): Buffer {
  const body = `%PDF-1.4\n% ${text}\n`;
  return Buffer.from(
    `${body}${' '.repeat(Math.max(0, size - body.length - 6))}%%EOF\n`,
    'latin1',
  );
}

interface FileOf {
  name?: string;
  content?: Buffer;
  type?: string;
}

const put = (h: Harness, id: string, user: TestUser | null, file: FileOf = {}) =>
  h.upload(
    `${API}/tests/${id}/question-paper`,
    user,
    {
      field: 'file',
      name: file.name ?? 'paper.pdf',
      content: file.content ?? pdf(),
      type: file.type ?? 'application/pdf',
    },
    {},
    'PUT',
  );
const link = (h: Harness, id: string, user: TestUser | null, query = '') =>
  h.call('GET', `${API}/tests/${id}/question-paper${query}`, user);
const drop = (h: Harness, id: string, user: TestUser | null) =>
  h.call('DELETE', `${API}/tests/${id}/question-paper`, user);

const stored = (id: string): any =>
  rowsIn('TestResult').find((r) => String(r._id) === id);
const pathOf = (id: string): string | undefined =>
  stored(id)?.questionPaper?.storagePath;
const refused = (r: Reply) => [r.status, r.body?.code];

interface People {
  admin: TestUser;
  creator: TestUser;
  other: TestUser;
  helper: TestUser;
  narrow: TestUser;
  pending: TestUser;
  rejected: TestUser;
  student: TestUser;
  learner: TestUser;
  parent: TestUser;
}

function seedPeople(orgId?: string): People {
  const org = orgId ? { orgId } : {};
  // A parent's reads name an organization even where none is enforced.
  const family = { orgId: orgId ?? String(new mongoose.Types.ObjectId()) };
  const student = seedUser({
    name: 'Asha Student',
    role: 'student',
    classLevel: 'Class 10',
    batch: 'Morning',
    ...family,
  });
  const parent = seedUser({ name: 'Mr Student', role: 'parent', ...family });
  seed('GuardianLink', [
    {
      parentId: parent._id,
      studentId: student._id,
      status: 'verified',
      relationship: 'father',
      ...family,
    },
  ]);
  return {
    admin: seedUser({ name: 'Anita Admin', role: 'admin', ...org }),
    creator: seedUser({ name: 'Kiran Creator', role: 'teacher', ...org }),
    other: seedUser({ name: 'Omar Other', role: 'teacher', ...org }),
    helper: seedUser({
      name: 'Hema Helper',
      role: 'teacher',
      adminFeatures: ['offlineTests'],
      ...org,
    }),
    narrow: seedUser({
      name: 'Nisha Narrow',
      role: 'teacher',
      roleIds: [seedRole('Invigilator', ['attendance.read'])],
      ...org,
    }),
    pending: seedUser({
      name: 'Pia Pending',
      role: 'teacher',
      status: 'pending',
      ...org,
    }),
    rejected: seedUser({
      name: 'Raj Rejected',
      role: 'teacher',
      status: 'rejected',
      ...org,
    }),
    student,
    learner: seedUser({
      name: 'Lee Learner',
      role: 'student',
      accountType: 'PUBLIC_LEARNER',
      ...org,
    }),
    parent,
  };
}

function seedTest(by: TestUser, fields: Record<string, unknown> = {}): string {
  const [row] = seed('TestResult', [
    {
      testName: 'Unit Test 3',
      testDate: '2026-12-28',
      class: 'Class 10',
      batch: 'Morning',
      subject: 'Physics',
      maxMarks: 50,
      studentResults: [],
      createdBy: String(by._id),
      createdAt: new Date(),
      checkingHistory: [],
      ...fields,
    },
  ]);
  return String(row._id);
}

// ── Rules ───────────────────────────────────────────────────────────────────

function rules(): void {
  section('What counts as a PDF');
  check('a PDF', isPdf(pdf()));
  check(
    'a PDF with a few stray bytes before it',
    isPdf(Buffer.concat([Buffer.from('\r\n\ufeff'), pdf()])),
  );
  check('a Word file named .pdf is not', !isPdf(Buffer.from('PK\u0003\u0004word/document.xml')));
  check('a web page is not', !isPdf(Buffer.from('<html>%PDF</html>')));
  check('half a PDF is not', !isPdf(pdf('cut', 4000).subarray(0, 2000)));
  check('an empty file is not', !isPdf(Buffer.alloc(0)));
  check(
    'the words deep inside another file do not count',
    !isPdf(Buffer.concat([Buffer.alloc(5000, 32), pdf()])),
  );

  section('Names');
  const test = {
    class: 'Class 10',
    subject: 'Physics',
    testName: 'Unit Test 3',
    testDate: '2026-12-28',
  };
  eq('download name', downloadName(test), 'Class10_Physics_UnitTest3_2026-12-28.pdf');
  eq(
    'a class saved as a number, and signs in the name',
    downloadName({ ...test, class: '11', testName: 'Ch. 5/6: "Light"' }),
    'Class11_Physics_Ch56Light_2026-12-28.pdf',
  );
  eq(
    'a Hindi name stays',
    downloadName({ ...test, class: 'Dropper', subject: 'हिंदी' }),
    'Dropper_हिंदी_UnitTest3_2026-12-28.pdf',
  );
  eq('the app’s encoded name', originalName('Unit%20Test%20(2).pdf'), 'Unit Test (2).pdf');
  eq('a plain name with a percent sign', originalName('50% test.pdf'), '50% test.pdf');
  eq('folders are dropped', originalName('C:\\papers\\..\\x.pdf'), 'x.pdf');

  section('A paper is left out of every read that does not ask for it');
  const fieldsOf = (query: any) => {
    query._applyPaths();
    return query._fields;
  };
  // The real Mongoose query, not the in-memory one.
  const query = (select?: string) => {
    const q = new (mongoose as any).Query({}, {}, TestResult, (TestResult as any).collection);
    q.op = 'find';
    return fieldsOf(select ? q.select(select) : q);
  };
  eq('an ordinary read', query(), { questionPaper: 0 });
  eq('a read of named fields', query('testName'), { testName: 1 });
  eq('a read that asks', query('testName +questionPaper'), {
    testName: 1,
    questionPaper: 1,
  });
}

// ── Upload, open, replace, remove ───────────────────────────────────────────

async function lifecycle(h: Harness, p: People): Promise<void> {
  section('Add a paper');
  const id = seedTest(p.creator);
  bucketLog.clear();
  const added = await put(h, id, p.creator, {
    name: 'Unit test – हल सहित.pdf',
    content: pdf('first'),
  });
  eq('the creator may', added.status, 200);
  eq('its name, size and who added it', { ...added.body.questionPaper, uploadedAt: null }, {
    fileName: 'Unit test – हल सहित.pdf',
    size: pdf('first').length,
    uploadedByName: 'Kiran Creator',
    uploadedAt: null,
  });
  const first = pathOf(id) as string;
  check('kept in the folder of its test', first.startsWith(`legacy/offline-tests/${id}/`), first);
  const options = bucketFiles.get(first)?.options;
  check('stored privately, as a PDF', options.public === undefined && options.contentType === 'application/pdf');
  eq('and recorded with the test', [stored(id).questionPaper.uploadedBy, stored(id).questionPaper.size], [
    String(p.creator._id),
    pdf('first').length,
  ]);

  section('Open and save it');
  for (const [who, user] of [
    ['the creator', p.creator],
    ['another teacher', p.other],
    ['a teacher with a narrow role', p.narrow],
    ['an admin', p.admin],
  ] as const) {
    eq(`${who} may`, (await link(h, id, user)).status, 200);
  }
  bucketLog.clear();
  const view = await link(h, id, p.other);
  const save = await link(h, id, p.other, '?save=1');
  eq('it is named after the test', save.body.fileName, 'Class10_Physics_UnitTest3_2026-12-28.pdf');
  eq(
    'one link shows it, the other saves it',
    bucketLog.signedAs.map((s) => s.responseDisposition?.split(';')[0]),
    ['inline', 'attachment'],
  );
  check(
    'under the readable name',
    /filename="Class10_Physics_UnitTest3_2026-12-28\.pdf"/.test(bucketLog.signedAs[1].responseDisposition ?? ''),
  );
  const minutes = (bucketLog.signedAs[0].expires - Date.now()) / 60000;
  check('the link stops working within ten minutes', minutes > 5 && minutes <= 10, `${minutes}`);
  check('no answer names the storage path', !JSON.stringify([added.body, save.body.fileName, view.body.size]).includes('legacy/'));

  section('Replace it');
  bucketLog.clear();
  const again = await put(h, id, p.admin, { name: 'v2.pdf', content: pdf('second') });
  eq('an admin may', [again.status, again.body.questionPaper.fileName, again.body.questionPaper.uploadedByName], [200, 'v2.pdf', 'Anita Admin']);
  const second = pathOf(id) as string;
  eq('the new file is stored, then the old one deleted', [bucketLog.saved, bucketLog.deleted], [[second], [first]]);
  check('the test has the new file', bucketFiles.get(second)?.bytes.equals(pdf('second')) === true);

  bucketFails.save = true;
  bucketLog.clear();
  const failed = await put(h, id, p.creator, { content: pdf('third') });
  bucketFails.save = false;
  eq('when the bucket refuses the new one: a clear answer', [failed.status, failed.body.message], [500, 'Could not save the question paper. Please try again.']);
  eq('and the old paper is still there', [pathOf(id), bucketLog.deleted, bucketFiles.has(second)], [second, [], true]);

  const real = TestResult.findOneAndUpdate;
  bucketLog.clear();
  (TestResult as any).findOneAndUpdate = () => {
    throw new Error('the database did not answer');
  };
  const noRecord = await put(h, id, p.creator, { content: pdf('fourth') });
  (TestResult as any).findOneAndUpdate = real;
  eq('when the test cannot be saved, the new file is deleted again', [noRecord.status, bucketLog.saved.length, bucketLog.deleted], [500, 1, bucketLog.saved]);
  eq('and the old paper is still there', [pathOf(id), bucketFiles.has(second)], [second, true]);

  section('Two people replace it at once');
  const both = await Promise.all([
    put(h, id, p.creator, { content: pdf('from the creator') }),
    put(h, id, p.admin, { content: pdf('from the admin') }),
  ]);
  eq('both are answered', both.map((r) => r.status), [200, 200]);
  eq('one file is left, the one the test names', [...bucketFiles.keys()].filter((k) => k.includes(id)), [pathOf(id)]);

  section('The rest of the test can be edited without touching its paper');
  const paper = pathOf(id);
  const student = { studentId: String(p.student._id), studentName: 'Asha Student', marksObtained: 40, percentage: 80, grade: 'A' };
  eq('marks', (await h.call('PUT', `${API}/tests/${id}/results`, p.creator, { studentResults: [student] })).status, 200);
  const edited = await h.call('PUT', `${API}/tests/${id}`, p.creator, {
    testName: 'Unit Test 4', testDate: '2026-12-28', class: 'Class 10', batch: 'Morning', subject: 'Physics', maxMarks: 50,
  });
  eq('name', edited.status, 200);
  eq('the note', (await h.call('PUT', `${API}/tests/${id}/note`, p.admin, { text: 'Two sets' })).body.questionPaper.size, stored(id).questionPaper.size);
  eq('the paper is the same file', pathOf(id), paper);
  eq('the download follows the new name', (await link(h, id, p.creator)).body.fileName, 'Class10_Physics_UnitTest4_2026-12-28.pdf');

  section('Remove it');
  bucketLog.clear();
  eq('the creator may', [(await drop(h, id, p.creator)).status, pathOf(id), bucketLog.deleted], [200, undefined, [paper]]);
  eq('then there is nothing to open', refused(await link(h, id, p.creator)), [404, 'NO_QUESTION_PAPER']);
  eq('removing again changes nothing', (await drop(h, id, p.creator)).status, 200);
  const marks = stored(id).studentResults.length;
  eq('the marks are still there', marks, 1);

  section('Delete the test');
  await put(h, id, p.creator);
  const last = pathOf(id);
  bucketLog.clear();
  eq('its file goes with it', [(await h.call('DELETE', `${API}/tests/${id}`, p.creator)).status, stored(id), bucketLog.deleted], [200, undefined, [last]]);
  const stuck = seedTest(p.creator);
  await put(h, stuck, p.creator);
  bucketFails.delete = true;
  eq('a bucket that does not answer does not keep the test', [(await h.call('DELETE', `${API}/tests/${stuck}`, p.creator)).status, stored(stuck)], [200, undefined]);
  bucketFails.delete = false;
  bucketLog.clear();
  const bare = seedTest(p.creator);
  eq('a test without a paper is deleted as before', [(await h.call('DELETE', `${API}/tests/${bare}`, p.creator)).status, bucketLog.deleted], [200, []]);
}

// ── Files that are refused ──────────────────────────────────────────────────

async function badFiles(h: Harness, p: People): Promise<void> {
  section('Files that are refused');
  const id = seedTest(p.creator);
  bucketLog.clear();
  eq('a photo renamed to .pdf', refused(await put(h, id, p.creator, { content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) })), [422, 'NOT_A_PDF']);
  eq('a Word file', refused(await put(h, id, p.creator, { name: 'paper.docx', type: 'application/msword' })), [422, 'NOT_A_PDF']);
  eq('half a PDF', refused(await put(h, id, p.creator, { content: pdf('cut', 5000).subarray(0, 3000) })), [422, 'NOT_A_PDF']);
  eq('one byte over 20 MB', refused(await put(h, id, p.creator, { content: pdf('big', 20 * MB + 1) })), [413, 'FILE_TOO_LARGE']);
  eq('no file at all', refused(await h.upload(`${API}/tests/${id}/question-paper`, p.creator, null, { a: 'b' }, 'PUT')), [400, 'NO_FILE']);
  eq('the wrong field', refused(await h.upload(`${API}/tests/${id}/question-paper`, p.creator, { field: 'paper', name: 'a.pdf', content: pdf(), type: 'application/pdf' }, {}, 'PUT')), [400, 'BAD_UPLOAD']);
  eq('nothing was stored', [bucketLog.saved, pathOf(id)], [[], undefined]);
  eq('exactly 20 MB is fine', (await put(h, id, p.creator, { content: pdf('big', 20 * MB) })).status, 200);
  eq('a PDF the phone gave no type for', (await put(h, id, p.creator, { type: 'application/octet-stream' })).status, 200);
}

// ── Who may not ─────────────────────────────────────────────────────────────

async function access(h: Harness, p: People): Promise<void> {
  section('Who may change a paper');
  const id = seedTest(p.creator);
  await put(h, id, p.creator);
  const before = pathOf(id);
  bucketLog.clear();
  eq('not another teacher', [refused(await put(h, id, p.other)), refused(await drop(h, id, p.other))], [[403, 'NOT_TEST_OWNER'], [403, 'NOT_TEST_OWNER']]);
  eq('not someone whose role cannot edit tests', refused(await put(h, id, p.narrow)), [403, 'PERMISSION_DENIED']);
  for (const [who, user, status] of [
    ['a student', p.student, 403],
    ['a public learner', p.learner, 403],
    ['a parent', p.parent, 403],
    ['nobody signed in', null, 401],
    ['a teacher who was turned down', p.rejected, 401],
  ] as const) {
    eq(
      `${who}: no upload, removal, link or list`,
      [
        (await put(h, id, user)).status,
        (await drop(h, id, user)).status,
        (await link(h, id, user)).status,
        (await h.call('GET', `${API}/question-papers`, user)).status,
      ],
      [status, status, status, status],
    );
  }
  eq('a teacher still waiting for approval opens nothing', [refused(await link(h, id, p.pending)), refused(await h.call('GET', `${API}/question-papers`, p.pending))], [[403, 'PERMISSION_DENIED'], [403, 'PERMISSION_DENIED']]);
  const none = seedTest(p.creator);
  eq('a student is told the same whether or not there is a paper', (await link(h, none, p.student)).body, (await link(h, id, p.student)).body);
  eq('nothing was stored, signed or deleted', [bucketLog.saved, bucketLog.signed, bucketLog.deleted, pathOf(id)], [[], [], [], before]);
  eq('a teacher given Offline Tests may, as an admin does', (await put(h, id, p.helper)).status, 200);
  eq('a test that does not exist', [refused(await put(h, String(new mongoose.Types.ObjectId()), p.admin)), refused(await link(h, 'nonsense', p.admin))], [[404, 'TEST_NOT_FOUND'], [404, 'TEST_NOT_FOUND']]);
}

// ── What students and parents receive ───────────────────────────────────────

async function readers(h: Harness, p: People): Promise<void> {
  section('Nothing a student or parent receives changes when a test gets a paper');
  const row = { studentId: String(p.student._id), studentName: 'Asha Student', marksObtained: 40, percentage: 80, grade: 'A' };
  const done = seedTest(p.creator, { testName: 'Marked test', studentResults: [row], testDate: '2026-12-20' });
  const next = seedTest(p.creator, { testName: 'Coming test', testDate: addDays(todayKey(), 3) });
  const own = String(p.student._id);
  const reads: [string, TestUser, string][] = [
    ['her results', p.student, `${API}/student`],
    ['her coming tests', p.student, `${API}/student/upcoming`],
    ['her results by id', p.student, `${API}/students/${own}/results`],
    ['the class leaderboard', p.student, `${API}/leaderboard/Class 10`],
    ['the leaderboard', p.student, '/api/leaderboard?classLevel=10'],
    ['her progress', p.student, '/api/analytics/me/progress?mode=combined'],
    ['her child list, for a parent', p.parent, '/api/parent/wards'],
    ['the child’s results, for a parent', p.parent, `/api/parent/wards/${own}/results`],
    ['the child’s progress, for a parent', p.parent, `/api/parent/wards/${own}/progress`],
  ];
  const all = async () => {
    const out: Record<string, Reply> = {};
    for (const [label, user, path] of reads) out[label] = await h.call('GET', path, user);
    return out;
  };
  const before = await all();
  for (const id of [done, next]) await put(h, id, p.creator, { name: 'secret-name.pdf' });
  const after = await all();
  for (const [label] of reads) {
    check(
      `${label}: the same answer`,
      after[label].status === 200 &&
        JSON.stringify(before[label]) === JSON.stringify(after[label]) && !/questionPaper|secret-name|storagePath/.test(JSON.stringify(after[label])),
      `${after[label].status} ${JSON.stringify(after[label].body).slice(0, 300)}`,
    );
  }
  check('and they do list the tests', JSON.stringify([after['her results'], after['her coming tests']]).includes('Coming test') && JSON.stringify(after['her results']).includes('Marked test'));
  eq('she still cannot open the test itself', [(await h.call('GET', `${API}/tests/${next}`, p.student)).status, (await h.call('GET', `${API}/tests`, p.student)).status], [403, 403]);
}

// ── What staff see ──────────────────────────────────────────────────────────

async function lists(h: Harness, p: People): Promise<void> {
  section('Staff lists say which tests have a paper');
  const paper = seedTest(p.creator, { testName: 'With paper', checking: { teacherId: String(p.other._id), teacherName: 'Omar Other', deadline: new Date(Date.now() + 1e8), status: 'assigned', assignedAt: new Date(), statusUpdatedAt: new Date() } });
  const plain = seedTest(p.creator, { testName: 'Without paper' });
  await put(h, paper, p.creator, { name: 'mine.pdf' });
  const pick = (list: any[], id: string) => {
    const found = list.find((t) => t._id === id);
    return found && (found.questionPaper?.fileName ?? null);
  };
  const answers = {
    teacher: await h.call('GET', `${API}/tests`, p.creator),
    office: await h.call('GET', `${API}/admin/tests?pageSize=100`, p.admin),
    checking: await h.call('GET', `${API}/checking/mine`, p.other),
    one: await h.call('GET', `${API}/tests/${paper}`, p.creator),
    papers: await h.call('GET', `${API}/question-papers?pageSize=100`, p.other),
  };
  eq('the teacher’s list', [pick(answers.teacher.body, paper), pick(answers.teacher.body, plain)], ['mine.pdf', null]);
  eq('the office’s list', [pick(answers.office.body.items, paper), pick(answers.office.body.items, plain)], ['mine.pdf', null]);
  eq('papers to check', pick(answers.checking.body.items, paper), 'mine.pdf');
  eq('the test itself, with and without', [answers.one.body.questionPaper.fileName, (await h.call('GET', `${API}/tests/${plain}`, p.creator)).body.questionPaper], ['mine.pdf', null]);
  check('none of them names the storage path', !/storagePath|legacy\//.test(JSON.stringify(answers)));

  section('The papers every teacher can open');
  const row = answers.papers.body.items.find((t: any) => t._id === paper);
  eq('a teacher sees a test they did not create', [row?.testName, row?.createdByName], ['With paper', 'Kiran Creator']);
  eq('only the test and its paper', Object.keys(row).sort(), ['_id', 'batch', 'class', 'createdByName', 'questionPaper', 'subject', 'testDate', 'testName']);
  check('tests without a paper are not listed', !answers.papers.body.items.some((t: any) => t._id === plain));
  eq('searched by name', (await h.call('GET', `${API}/question-papers?q=with%20PAPER`, p.other)).body.items.map((t: any) => t._id), [paper]);
  eq('nothing for a class with none', (await h.call('GET', `${API}/question-papers?class=Class%2012`, p.other)).body.total, 0);
  eq('a teacher’s own list still shows only their own tests', pick((await h.call('GET', `${API}/tests`, p.helper)).body, paper), undefined);
}

// ── A test is created once ──────────────────────────────────────────────────

async function createdOnce(h: Harness, p: People): Promise<void> {
  section('Asking twice creates one test');
  const body = { testName: 'Once', testDate: '2026-12-01', class: 'Class 10', subject: 'Maths', maxMarks: 20, clientId: 'phone-1' };
  const count = () => rowsIn('TestResult').filter((t) => t.testName === 'Once').length;
  const a = await h.call('POST', `${API}/tests`, p.creator, body);
  const b = await h.call('POST', `${API}/tests`, p.creator, { ...body, maxMarks: 25 });
  eq('the second answer is the first test', [a.status, b.status, b.body._id === a.body._id, b.body.alreadyCreated, b.body.maxMarks], [201, 200, true, true, 20]);
  eq('one test', count(), 1);
  const c = await h.call('POST', `${API}/tests`, p.other, body);
  eq('someone else’s request is their own', [c.status, c.body._id === a.body._id], [201, false]);
  const { clientId: _clientId, ...plain } = body;
  await h.call('POST', `${API}/tests`, p.creator, plain);
  await h.call('POST', `${API}/tests`, p.creator, plain);
  eq('an app from before this creates as it always did', count(), 4);
}

// ── Two organizations ───────────────────────────────────────────────────────

async function organizations(h: Harness): Promise<void> {
  section('Another organization, with isolation enforced');
  process.env.TENANT_MODE = 'claim';
  process.env.TENANT_ENFORCEMENT = 'enforce';
  const [A, B] = [String(new mongoose.Types.ObjectId()), String(new mongoose.Types.ObjectId())];
  seed('Org', [A, B].map((id) => ({ _id: new mongoose.Types.ObjectId(id), name: id, status: 'active' })));
  const here = seedPeople(A);
  const there = seedPeople(B);
  const id = seedTest(here.creator, { orgId: A });
  const added = await put(h, id, here.creator);
  eq('its own teacher adds a paper', added.status, 200);
  const path = pathOf(id) as string;
  check('kept under the organization', path?.startsWith(`organizations/${A}/offline-tests/${id}/`), path);
  eq('its own colleagues open it', (await link(h, id, here.other)).status, 200);
  bucketLog.clear();
  for (const [who, user] of [['their admin', there.admin], ['their teacher', there.other]] as const) {
    eq(
      `${who}: there is no such test`,
      [refused(await link(h, id, user)), refused(await put(h, id, user)), refused(await drop(h, id, user)), (await h.call('DELETE', `${API}/tests/${id}`, user)).status],
      [[404, 'TEST_NOT_FOUND'], [404, 'TEST_NOT_FOUND'], [404, 'TEST_NOT_FOUND'], 404],
    );
    eq(`${who}: not in the list`, (await h.call('GET', `${API}/question-papers`, user)).body.total, 0);
  }
  eq('nothing was touched', [bucketLog.saved, bucketLog.signed, bucketLog.deleted, pathOf(id)], [[], [], [], path]);
  // A record pointing at another organization's file still gives nobody a link.
  const forged = seedTest(there.creator, { orgId: B, questionPaper: { ...stored(id).questionPaper } });
  eq('a path of another organization is not signed', [(await link(h, forged, there.admin)).status, bucketLog.signed], [500, []]);
}

async function main(): Promise<void> {
  rules();
  const p = seedPeople();
  const h = await bootRoutes({
    [API]: require('../../src/routes/api/offlineResultsRoutes').default,
    '/api/leaderboard': require('../../src/routes/api/leaderboardRoutes').default,
    '/api/analytics': require('../../src/routes/api/analyticsRoutes').default,
    '/api/parent': require('../../src/routes/api/parentRoutes').default,
  });
  try {
    await lifecycle(h, p);
    await badFiles(h, p);
    await access(h, p);
    await readers(h, p);
    await lists(h, p);
    await createdOnce(h, p);
    await organizations(h);
  } finally {
    await h.close();
  }
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
