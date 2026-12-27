/**
 * Offline tests: the results-status rule, the admin list's filters and counts,
 * notes, paper-checking assignments, who may see and change what, the
 * notifications each change sends, and the reminder job.
 *
 * The REAL /api/offline-results router over a real socket (scheduleRouteHarness:
 * real auth, real RBAC, in-memory models, notifications recorded, not sent).
 *
 *   npm run safety:offline-tests
 */

// The `any`s are parsed response bodies; the router is required after the harness.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import {
  bootRoutes,
  check,
  finish,
  section,
  seedRole,
  seedUser,
  sent,
  type Harness,
  type TestUser,
} from './scheduleRouteHarness'; // first: it blanks .env
import './fakeBucket';
import { matches, rowsIn, seed } from './memoryModels';
import {
  countStudents,
  dueReminder,
  formatDeadline,
  freshReminders,
  isOverdue,
  keepUnsentRows,
  istWeek,
  resultsStatusFilter,
  resultsStatusOf,
  withBlanksAbsent,
  type ResultsStatus,
} from '../../src/services/offlineTests/rules';
import { notices } from '../../src/services/offlineTests/messages';
import { planDeclaredAtBackfill } from '../../src/services/offlineTests/backfill';
import { runCheckingReminders } from '../../src/services/offlineTests/reminders';
import { todayKey, addDays } from '../../src/utils/istDate';

const HOUR = 60 * 60 * 1000;

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

// teacherRoutes also carries the AI content tools, whose queue dials Redis at
// import. None of them is called here.
{
  const path = require.resolve('../../src/controllers/aiContentController');
  require.cache[path] = {
    id: path,
    filename: path,
    loaded: true,
    exports: new Proxy({}, { get: () => () => undefined }),
  } as any;
}

/** Notices sent through sendStaffNotifications since `from`: [ids, title, body]. */
function staffNotices(from = 0): {
  to: string[];
  title: string;
  body: string;
  data: any;
  actionUrl: string;
}[] {
  return sent
    .slice(from)
    .filter((s) => s.fn === 'sendStaffNotifications')
    .map((s) => {
      const [ids, notice] = s.args as [string[], any];
      return {
        to: ids.map(String).sort(),
        title: notice.title,
        body: notice.body,
        data: notice.data,
        actionUrl: notice.actionUrl,
      };
    });
}

function absentRule(): void {
  section('No entry means absent; a typed 0 is a mark');
  const typed = { studentId: 'a', marksObtained: 0, percentage: 0, grade: 'F' };
  const marked = { studentId: 'b', marksObtained: 31, percentage: 62 };
  eq(
    'marks and a typed 0 are saved as they are',
    withBlanksAbsent([typed, marked]),
    [typed, marked],
  );
  const absent = {
    marksObtained: 0,
    percentage: 0,
    grade: 'AB',
    isAbsent: true,
  };
  for (const [label, row] of [
    ['null', { studentId: 'c', marksObtained: null }],
    ['an empty string', { studentId: 'c', marksObtained: ' ' }],
    ['missing', { studentId: 'c' }],
    [
      'marked absent with marks left over',
      {
        studentId: 'c',
        marksObtained: 12,
        percentage: 24,
        grade: 'F',
        isAbsent: true,
      },
    ],
  ] as const) {
    const [saved] = withBlanksAbsent<any>([row]);
    eq(
      `${label}: Absent`,
      {
        marksObtained: saved.marksObtained,
        percentage: saved.percentage,
        grade: saved.grade,
        isAbsent: saved.isAbsent,
      },
      absent,
    );
  }
  eq(
    'the counts tell them apart',
    countStudents({ studentResults: [typed, marked, { isAbsent: true }] }),
    { studentCount: 3, absentCount: 1 },
  );
}

function rules(): void {
  section('The results status: one rule, in IST');
  // 18 Dec 2026 19:00 UTC is 19 Dec 00:30 IST: the server's UTC date is still the 18th.
  const lateNight = new Date('2026-12-18T19:00:00Z');
  const today = todayKey(lateNight);
  eq('today is the IST date, not the UTC one', today, '2026-12-19');
  eq(
    'a test dated today (IST) with no marks is pending',
    resultsStatusOf({ testDate: '2026-12-19', studentResults: [] }, today),
    'pending',
  );
  eq(
    'a test dated yesterday with no marks is pending',
    resultsStatusOf({ testDate: '2026-12-18', studentResults: [] }, today),
    'pending',
  );
  eq(
    'a test dated tomorrow with no marks is upcoming',
    resultsStatusOf({ testDate: '2026-12-20', studentResults: [] }, today),
    'upcoming',
  );
  eq(
    'any saved marks declare it, whatever the date',
    resultsStatusOf(
      { testDate: '2026-12-25', studentResults: [{ studentId: 'a' }] },
      today,
    ),
    'declared',
  );
  eq(
    'a test with no student rows at all is pending',
    resultsStatusOf({ testDate: '2026-12-01' }, today),
    'pending',
  );

  const samples = [
    { testDate: '2026-12-19', studentResults: [] },
    { testDate: '2026-12-18', studentResults: [] },
    { testDate: '2026-12-20', studentResults: [] },
    { testDate: '2026-12-20', studentResults: [{ studentId: 'a' }] },
    {
      testDate: '2026-12-01',
      studentResults: [{ studentId: 'a' }, { studentId: 'b' }],
    },
    { testDate: '2026-12-01' },
  ];
  const agree = (['pending', 'upcoming', 'declared'] as ResultsStatus[]).every(
    (status) =>
      samples.every(
        (doc) =>
          matches(doc, resultsStatusFilter(status, today)) ===
          (resultsStatusOf(doc, today) === status),
      ),
  );
  check(
    'the database filter for each status picks exactly the tests the rule names',
    agree,
  );

  section('Overdue');
  const now = new Date('2026-12-19T11:30:00Z');
  check(
    'the deadline reached and not uploaded: overdue',
    isOverdue({ status: 'checked', deadline: now }, now),
  );
  check(
    'a minute before the deadline: not overdue',
    !isOverdue(
      { status: 'assigned', deadline: new Date(now.getTime() + 60_000) },
      now,
    ),
  );
  check(
    'marks uploaded is never overdue',
    !isOverdue(
      { status: 'marks_uploaded', deadline: new Date(now.getTime() - HOUR) },
      now,
    ),
  );
  check('no assignment is never overdue', !isOverdue(null, now));

  section('Deadlines and weeks are IST');
  eq(
    '5:00 PM IST is written as such',
    formatDeadline(new Date('2026-12-19T11:30:00Z')),
    'Sat 19 Dec, 5:00 PM',
  );
  eq(
    'midnight IST is 12:00 AM',
    formatDeadline(new Date('2026-12-19T18:30:00Z')),
    'Sun 20 Dec, 12:00 AM',
  );
  const week = istWeek(new Date('2026-12-19T19:00:00Z')); // Sun 20 Dec 00:30 IST
  eq(
    'the week runs Monday 14 Dec 00:00 IST …',
    week.from.toISOString(),
    '2026-12-13T18:30:00.000Z',
  );
  eq(
    '… to Sunday 20 Dec 23:59:59.999 IST',
    week.to.toISOString(),
    '2026-12-20T18:29:59.999Z',
  );

  section('Which reminder is due');
  const deadline = new Date('2026-12-20T11:30:00Z');
  const open = (reminders: any = {}) => ({
    status: 'checking' as const,
    deadline,
    reminders: {
      before24hAt: null,
      before3hAt: null,
      before1hAt: null,
      overdueAt: null,
      ...reminders,
    },
  });
  eq(
    '25 hours before: nothing',
    dueReminder(open(), new Date(deadline.getTime() - 25 * HOUR)),
    null,
  );
  eq(
    '24 hours before: the 24-hour reminder',
    dueReminder(open(), new Date(deadline.getTime() - 24 * HOUR)),
    { send: 'before24h', close: [] },
  );
  eq(
    'once sent, not again',
    dueReminder(
      open({ before24hAt: new Date() }),
      new Date(deadline.getTime() - 23 * HOUR),
    ),
    null,
  );
  eq(
    '2 hours before, 24-hour one never sent: only the 3-hour one, the other closed',
    dueReminder(open(), new Date(deadline.getTime() - 2 * HOUR)),
    { send: 'before3h', close: ['before24h'] },
  );
  eq(
    '1 hour before: the last reminder',
    dueReminder(
      open({ before24hAt: new Date(), before3hAt: new Date() }),
      new Date(deadline.getTime() - HOUR),
    ),
    { send: 'before1h', close: [] },
  );
  eq(
    'half an hour before, the server was down since the day before: only the 1-hour one',
    dueReminder(open(), new Date(deadline.getTime() - HOUR / 2)),
    { send: 'before1h', close: ['before24h', 'before3h'] },
  );
  eq(
    'papers given before there was a 1-hour reminder get it too',
    dueReminder(
      {
        status: 'checking',
        deadline,
        reminders: {
          before24hAt: new Date(),
          before3hAt: new Date(),
          overdueAt: null,
        } as any,
      },
      new Date(deadline.getTime() - HOUR),
    ),
    { send: 'before1h', close: [] },
  );
  eq(
    'at the deadline: overdue',
    dueReminder(
      open({
        before24hAt: new Date(),
        before3hAt: new Date(),
        before1hAt: new Date(),
      }),
      deadline,
    ),
    { send: 'overdue', close: [] },
  );
  eq(
    'marks uploaded: nothing, ever',
    dueReminder({ ...open(), status: 'marks_uploaded' }, deadline),
    null,
  );
  const assignedLate = freshReminders(
    deadline,
    new Date(deadline.getTime() - 10 * HOUR),
  );
  check(
    'assigned 10 hours before: the 24-hour reminder is passed over, the 3-hour one is kept',
    !!assignedLate.before24hAt &&
      assignedLate.before3hAt === null &&
      assignedLate.overdueAt === null,
  );
  const assignedVeryLate = freshReminders(
    deadline,
    new Date(deadline.getTime() - 2 * HOUR),
  );
  check(
    'assigned 2 hours before: the 1-hour reminder still comes',
    !!assignedVeryLate.before24hAt &&
      !!assignedVeryLate.before3hAt &&
      assignedVeryLate.before1hAt === null,
  );
  check(
    'assigned half an hour before: no reminder, they have just been told',
    !!freshReminders(deadline, new Date(deadline.getTime() - HOUR / 2))
      .before1hAt,
  );
  const assignedEarly = freshReminders(
    deadline,
    new Date(deadline.getTime() - 30 * HOUR),
  );
  check(
    'assigned 30 hours before: every reminder is still due',
    !assignedEarly.before24hAt &&
      !assignedEarly.before3hAt &&
      !assignedEarly.before1hAt &&
      !assignedEarly.overdueAt,
  );

  section('What staff are told');
  const test = {
    _id: 't1',
    testName: 'Unit Test 3',
    class: '11',
    batch: 'JEE',
    subject: 'Physics',
    note: { text: 'Check Q4 by the new key.' },
  };
  const assigned = notices.assigned(test, new Date('2026-12-19T11:30:00Z'));
  eq(
    'assignment: title',
    assigned.title,
    'Paper checking assigned: Unit Test 3',
  );
  eq(
    'assignment: who it is for, the deadline in IST, what is expected, the note',
    assigned.body,
    'Class 11 · JEE · Physics. Please complete the checking by Sat 19 Dec, 5:00 PM and keep the status updated. Note: Check Q4 by the new key.',
  );
  eq('a tap in the app opens the teacher’s checking list', assigned.data, {
    type: 'offline_checking',
    event: 'assigned',
    role: 'teacher',
    testId: 't1',
    screen: '/(teacher)/more/my-checking',
  });
  eq(
    'and the main-site link opens the assignment',
    assigned.actionUrl,
    '/student-dashboard/my-checking?test=t1',
  );
  eq(
    'reminder text',
    notices.reminder(test, '3h', new Date('2026-12-19T11:30:00Z'), 'checking')
      .body,
    'Unit Test 3 (Class 11 · JEE · Physics) is due by Sat 19 Dec, 5:00 PM. Current status: Checking. Please update the status.',
  );
  eq(
    'admins’ links open the admin page',
    notices.progress(test, 'Ravi', 'checked').actionUrl,
    '/student-dashboard/admin/offline-tests?test=t1',
  );

  section('Backfill plan: when existing results were declared');
  const updated = new Date('2026-11-02T10:00:00Z');
  const plan = planDeclaredAtBackfill([
    { _id: 1, testName: 'A', studentResults: [{}], updatedAt: updated },
    { _id: 2, testName: 'B', studentResults: [], updatedAt: updated },
    { _id: 3, testName: 'C', studentResults: [{}], resultsDeclaredAt: updated },
    { _id: 4, testName: 'D', studentResults: [{}], createdAt: updated },
  ]);
  eq(
    'tests with marks and no date get their last save; others are left alone',
    plan.changes.map((c) => [c._id, c.resultsDeclaredAt.toISOString()]),
    [
      [1, updated.toISOString()],
      [4, updated.toISOString()],
    ],
  );
  eq(
    'the counts it reports',
    [plan.alreadySet, plan.noMarks, plan.undated],
    [1, 1, 0],
  );
}

// ── The routes ──────────────────────────────────────────────────────────────

interface People {
  admin: TestUser;
  admin2: TestUser;
  ravi: TestUser;
  meera: TestUser;
  creator: TestUser;
  narrow: TestUser;
  student: TestUser;
}

function seedPeople(): People {
  const narrowRole = seedRole('Invigilator', ['attendance.read']);
  return {
    admin: seedUser({ name: 'Anita Admin', role: 'admin' }),
    admin2: seedUser({ name: 'Bharat Admin', role: 'admin' }),
    ravi: seedUser({ name: 'Ravi Teacher', role: 'teacher' }),
    meera: seedUser({ name: 'Meera Teacher', role: 'teacher' }),
    creator: seedUser({ name: 'Kiran Creator', role: 'teacher' }),
    narrow: seedUser({
      name: 'Nisha Narrow',
      role: 'teacher',
      roleIds: [narrowRole],
    }),
    student: seedUser({
      name: 'Asha Student',
      role: 'student',
      classLevel: 'Class 11',
      batch: 'JEE',
    }),
  };
}

function seedTests(p: People): Record<string, string> {
  const today = todayKey();
  const rows = seed('TestResult', [
    {
      testName: 'Physics Unit 1',
      testDate: addDays(today, -3),
      class: 'Class 11',
      batch: 'JEE',
      subject: 'Physics',
      maxMarks: 50,
      studentResults: [],
      createdBy: String(p.creator._id),
      createdAt: new Date(Date.now() - 9 * HOUR),
      checkingHistory: [],
    },
    {
      testName: 'Physics Unit 2',
      testDate: addDays(today, -1),
      class: '11',
      batch: 'NEET',
      subject: 'Physics',
      maxMarks: 50,
      studentResults: [],
      createdBy: String(p.creator._id),
      createdAt: new Date(Date.now() - 8 * HOUR),
      checkingHistory: [],
    },
    {
      testName: 'Chemistry (Mock) 1',
      testDate: addDays(today, -5),
      class: 'Class 11',
      batch: 'JEE',
      subject: 'Chemistry',
      maxMarks: 80,
      studentResults: [
        {
          studentId: String(p.student._id),
          studentName: 'Asha Student',
          marksObtained: 60,
          percentage: 75,
          grade: 'B+',
        },
      ],
      resultsDeclaredAt: new Date(),
      createdBy: String(p.admin._id),
      createdAt: new Date(Date.now() - 7 * HOUR),
      checkingHistory: [],
    },
    {
      testName: 'Maths Weekly',
      testDate: addDays(today, 2),
      class: 'Class 12',
      batch: 'JEE',
      subject: 'Maths',
      maxMarks: 25,
      studentResults: [],
      createdBy: String(p.admin._id),
      createdAt: new Date(Date.now() - 6 * HOUR),
      checkingHistory: [],
    },
    {
      testName: 'Biology Old',
      testDate: addDays(today, -40),
      class: 'Class 12',
      batch: 'NEET',
      subject: 'Biology',
      maxMarks: 100,
      studentResults: [
        {
          studentId: 'x',
          studentName: 'Old',
          marksObtained: 10,
          percentage: 10,
          grade: 'F',
        },
      ],
      createdBy: String(p.creator._id),
      createdAt: new Date(Date.now() - 5 * HOUR),
      checkingHistory: [],
    },
  ]);
  return {
    unit1: String(rows[0]._id),
    unit2: String(rows[1]._id),
    chem: String(rows[2]._id),
    maths: String(rows[3]._id),
    bio: String(rows[4]._id),
  };
}

const ids = (items: any[]) => items.map((i) => i.testName);

async function adminList(h: Harness, p: People): Promise<void> {
  section('Admin list: pending first, filters that combine, counts');
  const list = await h.call('GET', '/api/offline-results/admin/tests', p.admin);
  eq('it answers', list.status, 200);
  eq(
    'results pending first (newest first), then the rest (newest first)',
    ids(list.body.items),
    [
      'Physics Unit 2',
      'Physics Unit 1',
      'Maths Weekly',
      'Chemistry (Mock) 1',
      'Biology Old',
    ],
  );
  eq(
    'each row says its status in words the client labels',
    list.body.items.map((i: any) => i.resultsStatus),
    ['pending', 'pending', 'upcoming', 'declared', 'declared'],
  );
  check(
    'rows carry no student marks',
    list.body.items.every((i: any) => !('studentResults' in i)),
  );
  eq(
    'counts: pending, overdue, declared this week, upcoming',
    list.body.counts,
    { pending: 2, overdue: 0, declaredThisWeek: 1, upcoming: 1 },
  );

  const page2 = await h.call(
    'GET',
    '/api/offline-results/admin/tests?pageSize=2&page=2',
    p.admin,
  );
  eq(
    'a page straddling the two parts is exact',
    [ids(page2.body.items), page2.body.total, page2.body.pages],
    [['Maths Weekly', 'Chemistry (Mock) 1'], 5, 3],
  );

  const q = (s: string) =>
    h
      .call('GET', `/api/offline-results/admin/tests?${s}`, p.admin)
      .then((r) => ids(r.body.items));
  eq('class matches "11" and "Class 11"', await q('class=Class%2011'), [
    'Physics Unit 2',
    'Physics Unit 1',
    'Chemistry (Mock) 1',
  ]);
  eq('class + subject', await q('class=Class%2011&subject=Physics'), [
    'Physics Unit 2',
    'Physics Unit 1',
  ]);
  eq(
    'class + batch + subject',
    await q('class=Class%2011&batch=JEE&subject=Physics'),
    ['Physics Unit 1'],
  );
  eq('results status', await q('results=declared'), [
    'Chemistry (Mock) 1',
    'Biology Old',
  ]);
  eq('declared this week', await q('declared=week'), ['Chemistry (Mock) 1']);
  eq(
    'date range',
    await q(
      `from=${addDays(todayKey(), -5)}&to=${addDays(todayKey(), -1)}&sort=oldest`,
    ),
    ['Chemistry (Mock) 1', 'Physics Unit 1', 'Physics Unit 2'],
  );
  eq(
    'name search, any case, regex characters taken literally',
    await q('q=%28mock'),
    ['Chemistry (Mock) 1'],
  );
  eq('sort by name', await q('sort=name'), [
    'Biology Old',
    'Chemistry (Mock) 1',
    'Maths Weekly',
    'Physics Unit 1',
    'Physics Unit 2',
  ]);
  const narrowed = await h.call(
    'GET',
    '/api/offline-results/admin/tests?class=Class%2012',
    p.admin,
  );
  eq(
    'counts follow class/batch/subject/teacher/name, not the status filters',
    narrowed.body.counts,
    { pending: 0, overdue: 0, declaredThisWeek: 0, upcoming: 1 },
  );

  const options = await h.call(
    'GET',
    '/api/offline-results/admin/options',
    p.admin,
  );
  eq('filter options: each class once', options.body.classes, [
    'Class 11',
    'Class 12',
  ]);
  eq(
    'teachers to assign (approved teachers, not admins or students)',
    options.body.teachers.map((t: any) => t.name),
    ['Kiran Creator', 'Meera Teacher', 'Nisha Narrow', 'Ravi Teacher'],
  );

  for (const [who, user] of [
    ['a teacher', p.ravi],
    ['a student', p.student],
  ] as const) {
    const refused = await h.call(
      'GET',
      '/api/offline-results/admin/tests',
      user,
    );
    eq(`${who} cannot read the admin list`, refused.status, 403);
  }
}

async function notes(
  h: Harness,
  p: People,
  t: Record<string, string>,
): Promise<void> {
  section('Notes');
  const before = sent.length;
  const saved = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/note`,
    p.admin,
    { text: '  Q4 answer key changed; use the revised key.  ' },
  );
  eq('an admin writes a note', saved.status, 200);
  eq(
    'trimmed, with who and when',
    [saved.body.note.text, saved.body.note.updatedByName],
    ['Q4 answer key changed; use the revised key.', 'Anita Admin'],
  );
  eq('a note notifies nobody', sent.length, before);
  const long = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/note`,
    p.admin,
    { text: 'x'.repeat(501) },
  );
  eq(
    'over 500 characters is refused',
    [long.status, long.body.code],
    [400, 'NOTE_TOO_LONG'],
  );
  const teacher = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/note`,
    p.creator,
    { text: 'mine' },
  );
  eq(
    'a teacher cannot write the note (even on their own test)',
    teacher.status,
    403,
  );
  const list = await h.call('GET', '/api/offline-results/admin/tests', p.admin);
  eq(
    'the note is on the list row',
    list.body.items.find((i: any) => i._id === t.unit1).note.text,
    'Q4 answer key changed; use the revised key.',
  );
  await h.call('PUT', `/api/offline-results/tests/${t.unit2}/note`, p.admin, {
    text: 'temporary',
  });
  const cleared = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit2}/note`,
    p.admin,
    { text: '' },
  );
  eq('empty text clears it', cleared.body.note, null);
}

async function checking(
  h: Harness,
  p: People,
  t: Record<string, string>,
): Promise<void> {
  section('Assigning checking, and who is told');
  const in30h = new Date(Date.now() + 30 * HOUR).toISOString();
  const past = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking`,
    p.admin,
    {
      teacherId: String(p.ravi._id),
      deadline: new Date(Date.now() - HOUR).toISOString(),
    },
  );
  eq(
    'a deadline in the past is refused',
    [past.status, past.body.code],
    [400, 'DEADLINE_PASSED'],
  );
  const notTeacher = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking`,
    p.admin,
    { teacherId: String(p.student._id), deadline: in30h },
  );
  eq(
    'only a teacher can be given checking',
    [notTeacher.status, notTeacher.body.code],
    [400, 'TEACHER_NOT_FOUND'],
  );
  const byTeacher = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking`,
    p.ravi,
    { teacherId: String(p.ravi._id), deadline: in30h },
  );
  eq('a teacher cannot assign', byTeacher.status, 403);

  let mark = sent.length;
  const assigned = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking`,
    p.admin,
    { teacherId: String(p.ravi._id), deadline: in30h },
  );
  eq(
    'an admin assigns Ravi',
    [
      assigned.status,
      assigned.body.checking.teacherName,
      assigned.body.checking.status,
    ],
    [200, 'Ravi Teacher', 'assigned'],
  );
  let told = staffNotices(mark);
  eq(
    'Ravi, and only Ravi, is told',
    told.map((n) => [n.to, n.title]),
    [[[String(p.ravi._id)], 'Paper checking assigned: Physics Unit 1']],
  );
  check(
    'with class/batch/subject, the deadline and the note',
    told[0].body.startsWith(
      'Class 11 · JEE · Physics. Please complete the checking by ',
    ) &&
      told[0].body.endsWith(
        'Note: Q4 answer key changed; use the revised key.',
      ),
  );

  mark = sent.length;
  const in40h = new Date(Date.now() + 40 * HOUR).toISOString();
  await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking`,
    p.admin,
    { teacherId: String(p.ravi._id), deadline: in40h },
  );
  told = staffNotices(mark);
  eq(
    'a new deadline: Ravi is told',
    told.map((n) => [n.to, n.title]),
    [[[String(p.ravi._id)], 'Checking deadline changed: Physics Unit 1']],
  );
  mark = sent.length;
  await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking`,
    p.admin,
    { teacherId: String(p.ravi._id), deadline: in40h },
  );
  eq(
    'the same teacher and deadline again: nobody is told',
    staffNotices(mark).length,
    0,
  );

  mark = sent.length;
  const moved = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking`,
    p.admin,
    { teacherId: String(p.meera._id), deadline: in40h },
  );
  told = staffNotices(mark);
  eq(
    'reassigned to Meera: Meera is given it, Ravi is told it was taken off him',
    told.map((n) => [n.to, n.title]),
    [
      [[String(p.meera._id)], 'Paper checking assigned: Physics Unit 1'],
      [[String(p.ravi._id)], 'Paper checking reassigned: Physics Unit 1'],
    ],
  );
  eq(
    'and the history says so, in order',
    moved.body.checkingHistory.map((e: any) => e.action),
    ['assigned', 'deadline_changed', 'reassigned'],
  );
  eq(
    'who did it, and from whom to whom',
    [
      moved.body.checkingHistory[2].byName,
      moved.body.checkingHistory[2].previousTeacherName,
      moved.body.checkingHistory[2].teacherName,
    ],
    ['Anita Admin', 'Ravi Teacher', 'Meera Teacher'],
  );

  section('Only the assigned teacher sees and changes the assignment');
  const raviMine = await h.call(
    'GET',
    '/api/offline-results/checking/mine',
    p.ravi,
  );
  eq('Ravi’s list no longer has it', raviMine.body.items.length, 0);
  const meeraMine = await h.call(
    'GET',
    '/api/offline-results/checking/mine',
    p.meera,
  );
  eq(
    'Meera’s list has it, with the note',
    [
      meeraMine.body.items.map((i: any) => i.testName),
      meeraMine.body.items[0].note.text,
    ],
    [['Physics Unit 1'], 'Q4 answer key changed; use the revised key.'],
  );
  const raviStatus = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking/status`,
    p.ravi,
    { status: 'checking' },
  );
  eq(
    'Ravi cannot update it',
    [raviStatus.status, raviStatus.body.code],
    [403, 'NOT_ASSIGNED_TEACHER'],
  );
  const raviOpen = await h.call(
    'GET',
    `/api/offline-results/tests/${t.unit1}`,
    p.ravi,
  );
  eq('Ravi cannot open the test', raviOpen.status, 403);
  const creatorOpen = await h.call(
    'GET',
    `/api/offline-results/tests/${t.unit1}`,
    p.creator,
  );
  eq(
    'its creator opens it, sees the note, but not Meera’s assignment or its history',
    [
      creatorOpen.status,
      !!creatorOpen.body.note,
      creatorOpen.body.checking,
      creatorOpen.body.checkingHistory,
    ],
    [200, true, null, []],
  );
  const creatorStatus = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking/status`,
    p.creator,
    { status: 'checked' },
  );
  eq('nor update its status', creatorStatus.status, 403);
  const studentMine = await h.call(
    'GET',
    '/api/offline-results/checking/mine',
    p.student,
  );
  eq('a student has no checking list', studentMine.status, 403);

  section('The assigned teacher works through the statuses');
  mark = sent.length;
  const checkingNow = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking/status`,
    p.meera,
    { status: 'checking' },
  );
  eq(
    'Meera: Checking (admins are not told)',
    [
      checkingNow.status,
      checkingNow.body.checking.status,
      staffNotices(mark).length,
    ],
    [200, 'checking', 0],
  );
  const bad = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking/status`,
    p.meera,
    { status: 'done' },
  );
  eq('an unknown status is refused', bad.status, 400);
  mark = sent.length;
  await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking/status`,
    p.meera,
    { status: 'checked' },
  );
  eq(
    'Checked: both admins are told',
    staffNotices(mark).map((n) => [n.to, n.title]),
    [
      [
        [String(p.admin._id), String(p.admin2._id)].sort(),
        'Papers checked: Physics Unit 1',
      ],
    ],
  );
  const early = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking/status`,
    p.meera,
    { status: 'marks_uploaded' },
  );
  eq(
    'Marks uploaded before any marks are saved is refused',
    [early.status, early.body.code],
    [409, 'MARKS_NOT_SAVED'],
  );

  const meeraOpen = await h.call(
    'GET',
    `/api/offline-results/tests/${t.unit1}`,
    p.meera,
  );
  eq(
    'Meera opens the test she did not create',
    [meeraOpen.status, meeraOpen.body.assignedToMe, meeraOpen.body.canManage],
    [200, true, false],
  );
  mark = sent.length;
  const marks = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/results`,
    p.meera,
    {
      studentResults: [
        {
          studentId: String(p.student._id),
          studentName: 'Asha Student',
          marksObtained: 40,
          percentage: 80,
          grade: 'A',
        },
      ],
    },
  );
  eq('and saves its marks', marks.status, 200);
  check(
    'saving releases them: the student is told',
    sent.slice(mark).some((s) => s.fn === 'sendStudentNotifications'),
  );
  const declared = rowsIn('TestResult').find((r) => String(r._id) === t.unit1);
  check('and the test is declared, with when', !!declared?.resultsDeclaredAt);
  const edit = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}`,
    p.meera,
    {
      testName: 'Renamed',
      testDate: addDays(todayKey(), -3),
      class: 'Class 11',
      subject: 'Physics',
      maxMarks: 50,
    },
  );
  eq('but cannot edit the test itself', edit.status, 403);
  const del = await h.call(
    'DELETE',
    `/api/offline-results/tests/${t.unit1}`,
    p.meera,
  );
  eq('or delete it', del.status, 403);

  mark = sent.length;
  const uploaded = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking/status`,
    p.meera,
    { status: 'marks_uploaded' },
  );
  eq('Marks uploaded', uploaded.body.checking.status, 'marks_uploaded');
  eq(
    'both admins are told',
    staffNotices(mark).map((n) => [n.to, n.title]),
    [
      [
        [String(p.admin._id), String(p.admin2._id)].sort(),
        'Marks uploaded: Physics Unit 1',
      ],
    ],
  );
  mark = sent.length;
  await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit1}/checking/status`,
    p.admin,
    { status: 'checked' },
  );
  eq(
    'an admin may change it too; the other admin is told, not the one who did it',
    staffNotices(mark).map((n) => n.to),
    [[String(p.admin2._id)]],
  );

  section('A teacher without results permissions, assigned to check');
  await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit2}/checking`,
    p.admin,
    { teacherId: String(p.narrow._id), deadline: in30h },
  );
  const narrowOpen = await h.call(
    'GET',
    `/api/offline-results/tests/${t.unit2}`,
    p.narrow,
  );
  eq('opens the test assigned to her', narrowOpen.status, 200);
  const narrowMarks = await h.call(
    'PUT',
    `/api/offline-results/tests/${t.unit2}/results`,
    p.narrow,
    {
      studentResults: [
        {
          studentId: 's2',
          studentName: 'Dev',
          marksObtained: 20,
          percentage: 40,
          grade: 'D',
        },
      ],
    },
  );
  eq('and saves its marks', narrowMarks.status, 200);
  const narrowOther = await h.call(
    'GET',
    `/api/offline-results/tests/${t.maths}`,
    p.narrow,
  );
  eq(
    'but no other test',
    [narrowOther.status, narrowOther.body.code],
    [403, 'PERMISSION_DENIED'],
  );

  section('A student left blank is saved as Absent');
  const studentTold = (from: number) =>
    sent
      .slice(from)
      .filter((s) => s.fn === 'sendStudentNotifications')
      .flatMap((s) => (s.args as [string[]])[0].map(String));
  const asha = String(p.student._id);
  const save = (results: unknown[]) =>
    h.call('PUT', `/api/offline-results/tests/${t.unit2}/results`, p.narrow, {
      studentResults: results,
    });
  const dev = {
    studentId: 's2',
    studentName: 'Dev',
    marksObtained: 0,
    percentage: 0,
    grade: 'F',
  };
  mark = sent.length;
  await save([
    dev,
    { studentId: asha, studentName: 'Asha Student', marksObtained: null },
  ]);
  const stored = () =>
    rowsIn('TestResult')
      .find((r) => String(r._id) === t.unit2)!
      .studentResults.map((r: any) => [
        r.studentName,
        r.marksObtained,
        r.grade,
        !!r.isAbsent,
      ]);
  eq('blank is Absent, the typed 0 is 0', stored(), [
    ['Dev', 0, 'F', false],
    ['Asha Student', 0, 'AB', true],
  ]);
  eq(
    'the absent student is told once',
    studentTold(mark).filter((id) => id === asha).length,
    1,
  );
  const mine = await h.call(
    'GET',
    '/api/offline-results/checking/mine',
    p.narrow,
  );
  const item = mine.body.items.find((i: any) => i._id === t.unit2);
  eq(
    'My checking counts her apart',
    [item.studentCount, item.absentCount],
    [2, 1],
  );
  mark = sent.length;
  await save([
    dev,
    { studentId: asha, studentName: 'Asha Student', marksObtained: null },
  ]);
  eq('saving again tells nobody', studentTold(mark), []);
  mark = sent.length;
  await save([
    dev,
    {
      studentId: asha,
      studentName: 'Asha Student',
      marksObtained: 33,
      percentage: 66,
      grade: 'B',
      isAbsent: false,
    },
  ]);
  eq('marks entered later replace Absent', stored()[1], [
    'Asha Student',
    33,
    'B',
    false,
  ]);
  eq('and only she is told her result', studentTold(mark), [asha]);
  const zero = {
    studentId: 's9',
    studentName: 'Zero',
    marksObtained: 0,
    percentage: 0,
    grade: 'F',
  };
  mark = sent.length;
  await save([dev, zero]);
  eq(
    'a 0 from an older app may be a blank: nobody is told',
    studentTold(mark),
    [],
  );
  mark = sent.length;
  await save([dev, { ...zero, isAbsent: false }]);
  eq('a typed 0 is a result: the student is told', studentTold(mark), ['s9']);
  mark = sent.length;
  await save([dev, { ...zero, isAbsent: false }]);
  eq('once', studentTold(mark), []);

  section('Admin list after the work');
  const list = await h.call('GET', '/api/offline-results/admin/tests', p.admin);
  const row = list.body.items.find((i: any) => i._id === t.unit1);
  eq(
    'the row shows the teacher, status and that it is not overdue',
    [
      row.checking.teacherName,
      row.checking.status,
      row.checking.overdue,
      row.resultsStatus,
    ],
    ['Meera Teacher', 'checked', false, 'declared'],
  );
  const byTeacher2 = await h.call(
    'GET',
    `/api/offline-results/admin/tests?teacher=${p.narrow._id}`,
    p.admin,
  );
  eq('filter by assigned teacher', ids(byTeacher2.body.items), [
    'Physics Unit 2',
  ]);
  const unassigned = await h.call(
    'GET',
    '/api/offline-results/admin/tests?checking=none&sort=name',
    p.admin,
  );
  eq('filter: no checking assigned', ids(unassigned.body.items), [
    'Biology Old',
    'Chemistry (Mock) 1',
    'Maths Weekly',
  ]);
  const byStatus = await h.call(
    'GET',
    '/api/offline-results/admin/tests?checking=checked',
    p.admin,
  );
  eq('filter by checking status', ids(byStatus.body.items), ['Physics Unit 1']);

  section('Removing the assignment');
  mark = sent.length;
  const removed = await h.call(
    'DELETE',
    `/api/offline-results/tests/${t.unit2}/checking`,
    p.admin,
  );
  eq(
    'it is gone, and the history keeps it',
    [removed.body.checking, removed.body.checkingHistory.at(-1).action],
    [null, 'removed'],
  );
  eq(
    'the teacher is told it was withdrawn',
    staffNotices(mark).map((n) => [n.to, n.title]),
    [[[String(p.narrow._id)], 'Paper checking withdrawn: Physics Unit 2']],
  );

  section('Create and edit with the note and checking in one form');
  mark = sent.length;
  const created = await h.call('POST', '/api/offline-results/tests', p.admin, {
    testName: 'Organic Quiz',
    testDate: addDays(todayKey(), -1),
    class: 'Class 12',
    batch: 'NEET',
    subject: 'Chemistry',
    maxMarks: 20,
    note: 'Two sections',
    checking: { teacherId: String(p.ravi._id), deadline: in30h },
  });
  eq(
    'an admin creates a test with a note and a checker',
    [created.status, created.body.note?.text, created.body.checking?.teacherId],
    [201, 'Two sections', String(p.ravi._id)],
  );
  eq(
    'the checker is told, once',
    staffNotices(mark).map((n) => n.title),
    ['Paper checking assigned: Organic Quiz'],
  );
  const refusedEdit = await h.call(
    'PUT',
    `/api/offline-results/tests/${created.body._id}`,
    p.admin,
    {
      testName: 'Organic Quiz',
      testDate: addDays(todayKey(), -1),
      class: 'Class 12',
      subject: 'Chemistry',
      maxMarks: 20,
      checking: {
        teacherId: String(p.ravi._id),
        deadline: new Date(Date.now() - HOUR).toISOString(),
      },
    },
  );
  eq(
    'an edit with a past deadline is refused as a whole',
    [refusedEdit.status, refusedEdit.body.code],
    [400, 'DEADLINE_PASSED'],
  );
  const teacherCreate = await h.call(
    'POST',
    '/api/offline-results/tests',
    p.creator,
    {
      testName: 'Own Quiz',
      testDate: todayKey(),
      class: 'Class 11',
      subject: 'Physics',
      maxMarks: 10,
      note: 'sneaky',
      checking: { teacherId: String(p.ravi._id), deadline: in30h },
    },
  );
  eq(
    'a teacher’s create ignores note and checking',
    [
      teacherCreate.status,
      teacherCreate.body.note ?? null,
      teacherCreate.body.checking ?? null,
    ],
    [201, null, null],
  );
}

async function readers(
  h: Harness,
  p: People,
  t: Record<string, string>,
): Promise<void> {
  section('Existing readers');
  const mine = await h.call('GET', '/api/offline-results/student', p.student);
  eq('the student’s results still read', mine.status, 200);
  check(
    'and carry no note or checking',
    mine.body.every((r: any) => !('note' in r) && !('checking' in r)),
  );
  const teacherList = await h.call('GET', '/api/offline-results/tests', p.ravi);
  eq(
    'a teacher’s test list: tests they created or are assigned to check',
    ids(teacherList.body).sort(),
    ['Organic Quiz'],
  );
  check(
    'marked as assigned to them, not theirs to edit',
    teacherList.body[0].assignedToMe === true &&
      teacherList.body[0].canManage === false,
  );
  const creatorList = await h.call(
    'GET',
    '/api/offline-results/tests',
    p.creator,
  );
  const unit1 = creatorList.body.find((r: any) => r._id === t.unit1);
  eq(
    'the creator’s list still has their tests, without others’ assignments',
    [unit1?.checking ?? null, unit1?.canManage],
    [null, true],
  );
  const board = await h.call(
    'GET',
    '/api/offline-results/leaderboard/Class%2011',
    p.student,
  );
  eq('the leaderboard still reads', board.status, 200);
}

/**
 * Reported 2026-12-26: marks that vanish on a second save, tests for one
 * student that carry others, and teachers who see every teacher's tests.
 */
async function marksAndAudience(h: Harness, p: People): Promise<void> {
  section('Saving marks never removes a student the request leaves out');
  const row = (studentId: string, marksObtained: number, isAbsent = false) => ({
    studentId,
    studentName: studentId,
    marksObtained,
    percentage: isAbsent ? 0 : marksObtained * 10,
    grade: isAbsent ? 'AB' : 'A',
    isAbsent,
  });
  const forClass = { assignmentType: 'class', assignedStudents: [] };
  const kept = (saved: any[], sentRows: any[], test: any) =>
    keepUnsentRows(saved, sentRows, test).map((r: any) => [
      r.studentId,
      r.isAbsent ? 'AB' : r.marksObtained,
    ]);
  eq(
    'sent rows win, unsent ones stay',
    kept([row('a', 7), row('b', 8), row('c', 0, true)], [row('a', 9)], forClass),
    [
      ['a', 9],
      ['b', 8],
      ['c', 'AB'],
    ],
  );
  eq(
    'a test for named students: an unsent Absent of anyone else is dropped, a mark is not',
    kept(
      [row('a', 7), row('b', 8), row('c', 0, true), row('d', 0, true)],
      [row('a', 9)],
      { assignmentType: 'students', assignedStudents: ['a', 'd'] },
    ),
    [
      ['a', 9],
      ['b', 8],
      ['d', 'AB'],
    ],
  );

  // A class of 60, marked, then saved again by an app that was sent 50.
  const klass = seed(
    'User',
    Array.from({ length: 60 }, (_, i) => ({
      name: `Pupil ${String(i + 1).padStart(2, '0')}`,
      email: `pupil${i + 1}@test.local`,
      role: 'student',
      status: 'approved',
      classLevel: 'Class 8',
      batch: i % 2 ? 'ICSE' : '',
    })),
  );
  const made = await h.call('POST', '/api/offline-results/tests', p.creator, {
    testName: 'Class 8 Weekly',
    testDate: addDays(todayKey(), -1),
    class: 'Class 8',
    subject: 'Maths',
    maxMarks: 10,
    assignmentType: 'class',
  });
  eq('the test is made', made.status, 201);
  const saveMarks = (rows: unknown[]) =>
    h.call(
      'PUT',
      `/api/offline-results/tests/${made.body._id}/results`,
      p.creator,
      { studentResults: rows },
    );
  await saveMarks(klass.map((s) => row(String(s._id), 7)));
  await saveMarks(klass.slice(0, 50).map((s) => row(String(s._id), 8)));
  const stored = rowsIn('TestResult').find(
    (r) => String(r._id) === made.body._id,
  )!.studentResults as any[];
  eq('all 60 are still there', stored.length, 60);
  eq(
    'the ten left out keep their marks',
    stored.slice(50).map((r) => r.marksObtained),
    Array(10).fill(7),
  );
  eq('the others have the new ones', stored[0].marksObtained, 8);

  section('A teacher asking for students gets all of them');
  const everyone = await h.call(
    'GET',
    '/api/teacher/students?classLevel=Class%208&status=approved',
    p.creator,
  );
  eq('no limit asked for: the whole class', everyone.body.students.length, 60);
  eq('and says so', [everyone.body.total, everyone.body.totalPages], [60, 1]);
  const paged = await h.call(
    'GET',
    '/api/teacher/students?classLevel=8&page=2&limit=25',
    p.creator,
  );
  eq(
    'asking for pages still pages',
    [paged.body.students.length, paged.body.page, paged.body.totalPages],
    [25, 2, 3],
  );

  section('A test for named students names only students of its class');
  const other = seedUser({
    name: 'Zoya Other',
    role: 'student',
    classLevel: 'Class 12',
  });
  const pupil = String(klass[0]._id);
  const pupil2 = String(klass[1]._id);
  const named = (ids: string[], extra: Record<string, unknown> = {}) => ({
    testName: 'Retest',
    testDate: addDays(todayKey(), 1),
    class: '8',
    subject: 'Maths',
    maxMarks: 10,
    assignmentType: 'students',
    assignedStudents: ids,
    ...extra,
  });
  const mark = sent.length;
  const retest = await h.call(
    'POST',
    '/api/offline-results/tests',
    p.creator,
    named([pupil, String(other._id)]),
  );
  eq('one picked in another class is left out', retest.body.assignedStudents, [
    pupil,
  ]);
  eq(
    'and is not told about it',
    sent
      .slice(mark)
      .filter((s) => s.fn === 'sendStudentNotifications')
      .flatMap((s) => (s.args as [string[]])[0].map(String)),
    [pupil],
  );
  const nobody = await h.call(
    'POST',
    '/api/offline-results/tests',
    p.creator,
    named([String(other._id)]),
  );
  eq('nobody from the class: refused', [nobody.status, nobody.body.code], [
    400,
    'NO_STUDENTS_IN_CLASS',
  ]);
  // A pupil who has since moved up keeps the test they were given.
  klass[0].classLevel = 'Class 9';
  const edited = await h.call(
    'PUT',
    `/api/offline-results/tests/${retest.body._id}`,
    p.creator,
    named([pupil, pupil2]),
  );
  eq('someone already named stays after changing class', edited.body.assignedStudents, [
    pupil,
    pupil2,
  ]);
  const moved = await h.call(
    'PUT',
    `/api/offline-results/tests/${retest.body._id}`,
    p.creator,
    named([pupil, pupil2], { class: 'Class 9' }),
  );
  eq('a test moved to another class keeps only that class', moved.body.assignedStudents, [
    pupil,
  ]);

  section('Offline Tests access is for the admin panel, not the teacher’s own list');
  const granted = seedUser({
    name: 'Gita Granted',
    role: 'teacher',
    adminFeatures: ['offlineTests'],
  });
  const own = await h.call('GET', '/api/offline-results/tests', granted);
  eq('her list: her own tests (none)', ids(own.body), []);
  const panel = await h.call('GET', '/api/offline-results/admin/tests', granted);
  check('the admin panel still lists every test', panel.body.items.length > 5);
  const all = await h.call('GET', '/api/offline-results/tests', p.admin);
  check('an admin account still lists every test', all.body.length > 5);
}

async function reminders(
  h: Harness,
  p: People,
  t: Record<string, string>,
): Promise<void> {
  section(
    'Reminders: once each, at the right time, never after Marks uploaded',
  );
  const deadline = new Date(Date.now() + 30 * HOUR);
  deadline.setUTCSeconds(0, 0);
  await h.call(
    'PUT',
    `/api/offline-results/tests/${t.maths}/checking`,
    p.admin,
    { teacherId: String(p.ravi._id), deadline: deadline.toISOString() },
  );
  const at = (ms: number) => new Date(deadline.getTime() + ms);
  // Other tests have open assignments too: look only at this one's notices.
  const aboutMaths = (from: number) =>
    staffNotices(from)
      .filter((n) => n.data?.testId === t.maths)
      .map((n) => [n.to, n.title]);
  const run = async (now: Date) => {
    const mark = sent.length;
    await runCheckingReminders(now);
    return { told: aboutMaths(mark) };
  };

  eq('25 hours before: nothing', (await run(at(-25 * HOUR))).told, []);
  eq('24 hours before: Ravi is reminded', (await run(at(-24 * HOUR))).told, [
    [[String(p.ravi._id)], 'Reminder: checking due in 24 hours'],
  ]);
  eq(
    'a minute later: not again',
    (await run(at(-24 * HOUR + 60_000))).told,
    [],
  );
  const both = sent.length;
  const [a, b] = await Promise.all([
    runCheckingReminders(at(-3 * HOUR)),
    runCheckingReminders(at(-3 * HOUR)),
  ]);
  eq(
    '3 hours before, two servers at once: sent exactly once',
    aboutMaths(both),
    [[[String(p.ravi._id)], 'Reminder: checking due in 3 hours']],
  );
  eq(
    'one run claimed it, the other found it taken',
    [...a.sent, ...b.sent].filter((x) => x.testId === t.maths).length,
    1,
  );
  eq(
    '1 hour before: Ravi is reminded for the last time',
    (await run(at(-HOUR))).told,
    [[[String(p.ravi._id)], 'Reminder: checking due in 1 hour']],
  );
  eq('and not again', (await run(at(-HOUR + 60_000))).told, []);
  const overdue = await run(at(0));
  eq(
    'at the deadline: Ravi and both admins are told it is overdue',
    overdue.told,
    [
      [[String(p.ravi._id)], 'Checking overdue: Maths Weekly'],
      [
        [String(p.admin._id), String(p.admin2._id)].sort(),
        'Checking overdue: Maths Weekly',
      ],
    ],
  );
  eq('and only once', (await run(at(HOUR))).told, []);

  section('Reminders stop at Marks uploaded');
  const d2 = new Date(Date.now() + 30 * HOUR);
  await h.call(
    'PUT',
    `/api/offline-results/tests/${t.chem}/checking`,
    p.admin,
    { teacherId: String(p.meera._id), deadline: d2.toISOString() },
  );
  await h.call(
    'PUT',
    `/api/offline-results/tests/${t.chem}/checking/status`,
    p.meera,
    { status: 'marks_uploaded' },
  );
  const later = async (ms: number) => {
    const mark = sent.length;
    await runCheckingReminders(new Date(d2.getTime() + ms));
    return staffNotices(mark).filter((n) => n.title.includes('Chemistry'));
  };
  eq('no 24-hour reminder', await later(-24 * HOUR), []);
  eq('no 3-hour reminder', await later(-3 * HOUR), []);
  eq('no 1-hour reminder', await later(-HOUR), []);
  eq('no overdue notice', await later(HOUR), []);

  section('A server down across the 24-hour mark');
  const d3 = new Date(Date.now() + 30 * HOUR);
  await h.call('PUT', `/api/offline-results/tests/${t.bio}/checking`, p.admin, {
    teacherId: String(p.meera._id),
    deadline: d3.toISOString(),
  });
  const mark = sent.length;
  await runCheckingReminders(new Date(d3.getTime() - 2 * HOUR));
  eq(
    'the first run, 2 hours before, sends only the 3-hour reminder',
    staffNotices(mark)
      .filter((n) => n.title.startsWith('Reminder'))
      .map((n) => n.title),
    ['Reminder: checking due in 3 hours'],
  );
  const mark2 = sent.length;
  await runCheckingReminders(new Date(d3.getTime() - HOUR));
  eq(
    'an hour before comes the 1-hour one, and the 24-hour one never follows',
    staffNotices(mark2)
      .filter((n) => n.title.startsWith('Reminder'))
      .map((n) => n.title),
    ['Reminder: checking due in 1 hour'],
  );

  section('A new deadline starts the reminders again');
  const d4 = new Date(Date.now() + 50 * HOUR);
  await h.call('PUT', `/api/offline-results/tests/${t.bio}/checking`, p.admin, {
    teacherId: String(p.meera._id),
    deadline: d4.toISOString(),
  });
  const mark3 = sent.length;
  await runCheckingReminders(new Date(d4.getTime() - 24 * HOUR));
  eq(
    'the 24-hour reminder comes again for the new deadline',
    staffNotices(mark3).map((n) => n.title),
    ['Reminder: checking due in 24 hours'],
  );
}

async function overdueInList(
  h: Harness,
  p: People,
  t: Record<string, string>,
): Promise<void> {
  section('Overdue in the admin list');
  // A deadline already passed (the API refuses to set one in the past).
  void t;
  const [over] = seed('TestResult', [
    {
      testName: 'Late Paper',
      testDate: addDays(todayKey(), -2),
      class: 'Class 11',
      batch: 'JEE',
      subject: 'Physics',
      maxMarks: 30,
      studentResults: [],
      createdBy: String(p.admin._id),
      createdAt: new Date(),
      checkingHistory: [],
      checking: {
        assignmentId: 'late-1',
        teacherId: String(p.ravi._id),
        teacherName: 'Ravi Teacher',
        deadline: new Date(Date.now() - 2 * HOUR),
        status: 'checking',
        assignedBy: String(p.admin._id),
        assignedByName: 'Anita Admin',
        assignedAt: new Date(Date.now() - 30 * HOUR),
        statusUpdatedAt: new Date(),
        statusUpdatedBy: String(p.ravi._id),
        reminders: {
          before24hAt: new Date(),
          before3hAt: new Date(),
          before1hAt: new Date(),
          overdueAt: null,
        },
      },
    },
  ]);
  const list = await h.call(
    'GET',
    '/api/offline-results/admin/tests?overdue=1',
    p.admin,
  );
  eq('overdue only', ids(list.body.items), ['Late Paper']);
  check(
    'flagged overdue on the row',
    list.body.items[0].checking.overdue === true,
  );
  eq('and counted', list.body.counts.overdue, 1);
  const raviMine = await h.call(
    'GET',
    '/api/offline-results/checking/mine',
    p.ravi,
  );
  eq(
    'first in Ravi’s list, flagged',
    [
      raviMine.body.items[0]._id,
      raviMine.body.items[0].checking.overdue,
      raviMine.body.counts.overdue,
    ],
    [String(over._id), true, 1],
  );
}

async function main(): Promise<void> {
  rules();
  absentRule();
  const people = seedPeople();
  const tests = seedTests(people);
  const h = await bootRoutes({
    '/api/offline-results': require('../../src/routes/api/offlineResultsRoutes')
      .default,
    '/api/teacher': require('../../src/routes/api/teacherRoutes').default,
  });
  try {
    await adminList(h, people);
    await notes(h, people, tests);
    await checking(h, people, tests);
    await readers(h, people, tests);
    await reminders(h, people, tests);
    await overdueInList(h, people, tests);
    await marksAndAudience(h, people);
  } finally {
    await h.close();
  }
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
