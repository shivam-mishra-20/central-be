import { Request, Response } from 'express';
import mongoose from 'mongoose';
import TestResult, { ITestResult, IStudentResult } from '../models/TestResult';
import { entryForStudent } from '../services/writtenTests';
import User from '../models/User';
import { sendStudentNotifications } from '../services/notificationService';
import { INSTITUTE_ACCOUNT_CLAUSE } from '../utils/instituteAudience';
import { staffHolds } from '../middlewares/requirePermission';
import {
  canManageTest,
  canWorkOnTest,
  forViewer,
  isAdminAccount,
  isOfflineTestsAdmin,
  isAssignedTeacher,
} from '../services/offlineTests/access';
import {
  CheckingError,
  applyAssignment,
  applyNote,
  deliver,
  findTeacher,
  parseDeadline,
  removeAssignment,
  type Outgoing,
} from '../services/offlineTests/checking';
import { hasResults, keepUnsentRows, resultsStatusOf, withBlanksAbsent } from '../services/offlineTests/rules';
import { deleteTestAndPaper, presentPaper } from '../services/offlineTests/questionPaper';
import { derivedId } from '../utils/derivedId';
import { actorOf, presentChecking } from './offlineChecksController';

/*
 * Which tests a user may open or change (services/offlineTests/access.ts):
 * a teacher changes only the tests they created, an admin account every test,
 * and the teacher assigned to check a test may also open it and save its marks.
 * The route guards (exams.update / results.publish / exams.delete) still apply
 * on top: these decide WHICH tests, they decide what kind of change.
 */

/**
 * An admin's note and checking assignment, sent with the test itself from the
 * one create/edit form: `note` (text, empty clears it) and `checking`
 * ({ teacherId, deadline }, or null to remove it). Ignored for anyone else.
 */
async function applyAdminExtras(req: Request, test: any): Promise<Outgoing[]> {
  const user = (req as any).user;
  if (!isOfflineTestsAdmin(user)) return [];
  const body = req.body ?? {};
  const actor = await actorOf(req);
  if (body.note !== undefined) applyNote(test, body.note, actor);
  if (body.checking === null) return removeAssignment(test, actor);
  if (body.checking && typeof body.checking === 'object') {
    const teacher = await findTeacher(body.checking.teacherId);
    return applyAssignment(test, teacher, parseDeadline(body.checking.deadline), actor);
  }
  return [];
}

function refusal(res: Response, error: unknown): boolean {
  if (error instanceof CheckingError) {
    res.status(error.status).json({ message: error.message, code: error.code });
    return true;
  }
  return false;
}

const NOT_YOUR_TEST = {
  message: 'You can only change offline tests you created. Ask an admin to change this one.',
  code: 'NOT_TEST_OWNER',
};

const NOT_YOUR_MARKS = {
  message: 'You can only enter marks for offline tests you created or are assigned to check.',
  code: 'NOT_TEST_OWNER',
};

// ── Assignment + notification helpers ────────────────────────────────────────
// These mirror the Homework module (homeworkRoutes.ts) so offline tests reuse
// the same class-normalization, student-resolution and notification fan-out.

const normalizeClassValue = (value: unknown): string =>
  typeof value === 'string' ? value.replace(/Class\s*/i, '').trim() : '';

const buildClassVariants = (values: unknown): string[] => {
  const list = Array.isArray(values) ? values : [values];
  const variants = new Set<string>();
  list.forEach((value) => {
    if (value === null || value === undefined) return;
    const raw = String(value).trim();
    if (!raw) return;
    const normalized = normalizeClassValue(raw);
    if (normalized) {
      variants.add(normalized);
      variants.add(`Class ${normalized}`);
    }
    variants.add(raw);
  });
  return Array.from(variants);
};

const normalizeBatchList = (values: unknown): string[] => {
  const list = Array.isArray(values)
    ? values
    : typeof values === 'string'
      ? values.split(',')
      : [];
  return list.map((v) => String(v || '').trim()).filter(Boolean);
};

// Resolve the set of student User _ids a test targets — kept consistent with
// the visibility query (buildStudentTestMatch). A test targets students whose
// CLASS matches and, when the test specifies a BATCH (its `batch` field or
// `assignedBatches`), whose batch matches too. 'students' assignment targets
// the named students directly.
async function resolveTestStudentIds(test: any): Promise<string[]> {
  const assignmentType = test.assignmentType || 'class';

  if (assignmentType === 'students') {
    return (test.assignedStudents || []).map((id: any) => id.toString());
  }

  const classSource = test.assignedClasses?.length ? test.assignedClasses : [test.class];
  const classScope = buildClassVariants(classSource);
  if (classScope.length === 0) return [];

  const query: any = { role: 'student', ...INSTITUTE_ACCOUNT_CLAUSE, classLevel: { $in: classScope } };

  // Batch restriction = assignedBatches ∪ the test's own `batch`, ignoring
  // empty / "all" / "All Batches" wildcards. When present, only those batches
  // are targeted — so notifications match exactly who can see the test.
  const batchScope = normalizeBatchList([...(test.assignedBatches || []), test.batch]).filter(
    (b) => !['all', 'all batches'].includes(b.toLowerCase()),
  );
  if (batchScope.length > 0) {
    query.batch = { $in: batchScope };
  }

  const students = await User.find(query).select('_id').lean();
  return students.map((s: any) => s._id.toString());
}

const isFutureTestDate = (testDate: string): boolean => {
  const today = new Date().toISOString().split('T')[0];
  return typeof testDate === 'string' && testDate >= today;
};

const formatTestDate = (testDate: string): string => {
  const parsed = new Date(testDate);
  if (Number.isNaN(parsed.getTime())) return testDate;
  return parsed.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
};

// Sanitize incoming assignment fields from the request body onto a test doc.
function applyAssignmentFields(test: any, body: any): void {
  if (body.assignmentType) {
    test.assignmentType = body.assignmentType;
  }
  if (Array.isArray(body.assignedClasses)) {
    test.assignedClasses = body.assignedClasses.map((c: any) => String(c).trim()).filter(Boolean);
  }
  if (Array.isArray(body.assignedBatches)) {
    test.assignedBatches = body.assignedBatches.map((b: any) => String(b).trim()).filter(Boolean);
  }
  if (Array.isArray(body.assignedStudents)) {
    test.assignedStudents = body.assignedStudents
      .filter((id: any) => mongoose.Types.ObjectId.isValid(id))
      .map((id: any) => new mongoose.Types.ObjectId(id));
  }
}

/**
 * A test for named students names students of its class.
 *
 * Picking students and then changing the class left the first ones selected and
 * out of sight, so they were saved with the test, told about it and shown it.
 * Students already named (`before`) stay: someone who has moved up since keeps
 * the test they sat.
 */
async function dropStudentsOfOtherClasses(test: any, before: ReadonlySet<string>): Promise<void> {
  if (test.assignmentType !== 'students' || !test.assignedStudents?.length) return;
  const added = test.assignedStudents.filter((id: any) => !before.has(String(id)));
  if (added.length === 0) return;
  const inClass = await User.find({
    _id: { $in: added },
    role: 'student',
    ...INSTITUTE_ACCOUNT_CLAUSE,
    classLevel: { $in: buildClassVariants(test.class) },
  })
    .select('_id')
    .lean();
  const allowed = new Set([...before, ...inClass.map((s: any) => String(s._id))]);
  const named = test.assignedStudents.filter((id: any) => allowed.has(String(id)));
  if (named.length === 0) {
    throw new CheckingError(400, 'NO_STUDENTS_IN_CLASS', `Pick at least one student from ${test.class}.`);
  }
  test.assignedStudents = named;
}

// Send the "New Upcoming Test" notification once per test (guarded by
// notifiedUpcoming) when the test is dated today or in the future.
async function notifyUpcomingTest(test: any): Promise<void> {
  if (test.notifiedUpcoming) return;
  if (!isFutureTestDate(test.testDate)) return;

  const studentIds = await resolveTestStudentIds(test);
  if (studentIds.length === 0) return;

  const teacher = await User.findById(test.createdBy).select('name').lean().catch(() => null);
  const assignedBy = (teacher as any)?.name ? ` • By ${(teacher as any).name}` : '';

  // Fire-and-forget the push fan-out (matches the Homework module) so the
  // create/update response isn't blocked on Expo delivery.
  sendStudentNotifications(
    studentIds,
    'New Upcoming Test',
    `${test.testName} — ${test.subject} on ${formatTestDate(test.testDate)}${assignedBy}`,
    { type: 'offline_test', testId: String(test._id), screen: '/(student)/modules/results' },
    'exam'
  ).catch((err) => console.error('[TestResults] Upcoming push error:', err));

  test.notifiedUpcoming = true;
  await test.save();
}

/** The test this person already created with this request, if any. */
async function createdBefore(id: mongoose.Types.ObjectId | undefined, userId: unknown) {
  return id ? TestResult.findOne({ _id: id, createdBy: String(userId) }).lean() : null;
}

// Create a new test
//
// `clientId` (optional) names this request: sent again after a lost answer it
// gives back the test already created, with `alreadyCreated: true`.
export const createTest = async (req: Request, res: Response) => {
  const authUser = (req as any).user;
  const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.slice(0, 100) : '';
  const ownId = clientId ? derivedId('offline-test', String(authUser.id), clientId) : undefined;
  try {
    const { testName, testDate, class: className, batch, subject, maxMarks, studentResults } = req.body;

    if (!testName || !testDate || !className || !subject || !maxMarks) {
      return res.status(400).json({ message: 'Missing required fields' });
    }

    const newTest = new TestResult({
      ...(ownId ? { _id: ownId } : {}),
      testName,
      testDate,
      class: className,
      batch,
      subject,
      maxMarks,
      studentResults: withBlanksAbsent(studentResults || []),
      createdBy: authUser.id,
    });

    applyAssignmentFields(newTest, req.body);
    await dropStudentsOfOtherClasses(newTest, new Set());
    if (hasResults(newTest)) newTest.resultsDeclaredAt = new Date();
    const outgoing = await applyAdminExtras(req, newTest);

    await newTest.save();
    console.log(`[TestResults] Created test: ${testName} for ${className}`);
    await deliver(outgoing);

    // Notify assigned students if the test is dated today/in the future.
    await notifyUpcomingTest(newTest).catch((err) =>
      console.error('[TestResults] Upcoming notification error:', err)
    );

    res.status(201).json(newTest);
  } catch (error: any) {
    if (refusal(res, error)) return;
    if (error?.code === 11000) {
      const existing = await createdBefore(ownId, authUser.id);
      if (existing) return res.json({ ...existing, alreadyCreated: true });
    }
    console.error('[TestResults] Create error:', error);
    res.status(500).json({ message: 'Failed to create test', error: error.message });
  }
};

// Get all tests (with optional filters)
export const getAllTests = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const { class: className, batch, subject, search } = req.query;

    const query: any = {};
    // Staff only (route guard). A teacher lists the tests they created and the
    // ones they are assigned to check; an admin account lists all. That holds
    // for a teacher given Offline Tests too: this is the teacher's own list (the
    // app's Offline Results), and the full one is the admin panel's
    // GET /admin/tests. Here everyone's tests looked like their own.
    if (!isAdminAccount(authUser)) {
      query.$or = [{ createdBy: String(authUser.id) }, { 'checking.teacherId': String(authUser.id) }];
    }
    if (className) query.class = className;
    if (batch) query.batch = batch;
    if (subject) query.subject = subject;
    if (search) query.testName = { $regex: search, $options: 'i' };

    const tests = await TestResult.find(query)
      .select('+questionPaper')
      .sort({ testDate: -1, createdAt: -1 })
      .lean();

    // Enrich with creator name — convert string IDs to ObjectId for the lookup
    const creatorIdStrings = [...new Set(tests.map((t: any) => t.createdBy).filter(Boolean))];
    const creatorObjectIds = creatorIdStrings
      .filter(id => mongoose.Types.ObjectId.isValid(id))
      .map(id => new mongoose.Types.ObjectId(id));
    const creators = await User.find({ _id: { $in: creatorObjectIds } }, 'name role').lean();
    const creatorMap: Record<string, { name: string; role: string }> = {};
    creators.forEach((c: any) => { creatorMap[String(c._id)] = { name: c.name, role: c.role }; });

    const now = new Date();
    const enriched = tests.map((t: any) => ({
      ...forViewer(authUser, t),
      checking: presentChecking(forViewer(authUser, t).checking, now),
      questionPaper: presentPaper(t),
      resultsStatus: resultsStatusOf(t),
      canManage: canManageTest(authUser, t),
      assignedToMe: isAssignedTeacher(authUser, t),
      createdByName: creatorMap[t.createdBy]?.name || 'Unknown',
      createdByRole: creatorMap[t.createdBy]?.role || 'teacher',
      studentCount: Array.isArray(t.studentResults) ? t.studentResults.length : 0,
      classAverage: (() => {
        const results = (t.studentResults || []).filter((r: any) => !r.isAbsent);
        if (!results.length || !t.maxMarks) return 0;
        const avg = results.reduce((s: number, r: any) => s + (r.marksObtained || 0), 0) / results.length;
        return Math.round((avg / t.maxMarks) * 100);
      })(),
      passCount: (() => {
        const results = (t.studentResults || []).filter((r: any) => !r.isAbsent);
        return results.filter((r: any) => (r.percentage || 0) >= 40).length;
      })(),
    }));

    res.json(enriched);
  } catch (error: any) {
    console.error('[TestResults] Get all error:', error);
    res.status(500).json({ message: 'Failed to fetch tests', error: error.message });
  }
};

// Get a specific test by ID
export const getTestById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const test = await TestResult.findById(id).select('+questionPaper').lean();

    if (!test) {
      return res.status(404).json({ message: 'Test not found' });
    }
    // A test carries every student's marks: only its creator, the teacher
    // assigned to check it, or an admin reads it.
    const viewer = (req as any).user;
    if (!canWorkOnTest(viewer, test as any)) {
      return res.status(403).json({ message: 'You can only open offline tests you created or are assigned to check.', code: 'NOT_TEST_OWNER' });
    }

    const visible: any = forViewer(viewer, test as any);
    res.json({
      ...visible,
      checking: presentChecking(visible.checking),
      questionPaper: presentPaper(test),
      resultsStatus: resultsStatusOf(test),
      canManage: canManageTest(viewer, test as any),
      assignedToMe: isAssignedTeacher(viewer, test as any),
      studentResults: await withStudentImages(test.studentResults as any[]),
    });
  } catch (error: any) {
    console.error('[TestResults] Get by ID error:', error);
    res.status(500).json({ message: 'Failed to fetch test', error: error.message });
  }
};

/**
 * Attach each student's profile image to their result row.
 *
 * ── Why a join and not a stored field ────────────────────────────────────────
 * TestResult denormalises `studentName` at entry time, which is right for a
 * name (it is the name as recorded when the test was marked). An IMAGE is not
 * like that: a student who updates their photo should be recognisable in every
 * result immediately, and a copy taken at entry time would go stale and, worse,
 * would keep showing a face that no longer belongs to that person's account.
 *
 * ── Why it cannot mismatch ───────────────────────────────────────────────────
 * The lookup is keyed on `studentId` and written back onto the same row object.
 * A student whose account no longer exists simply gets no image — the row keeps
 * its stored name and marks rather than disappearing or inheriting a neighbour's
 * face.
 *
 * One query per test, regardless of class size.
 */
async function withStudentImages<T extends { studentId?: string }>(rows: T[]): Promise<T[]> {
  const list = Array.isArray(rows) ? rows : [];
  const ids = Array.from(
    new Set(
      list
        .map((r) => String(r?.studentId || ''))
        .filter((id) => mongoose.Types.ObjectId.isValid(id)),
    ),
  );
  if (ids.length === 0) return list;

  const users = await User.find({ _id: { $in: ids } })
    .select('_id profileImage')
    .lean();
  const imageById = new Map(users.map((u: any) => [String(u._id), u.profileImage]));

  return list.map((row) => ({
    ...row,
    profileImage: imageById.get(String(row?.studentId || '')) || undefined,
  }));
}

// Update test results (marks for students)
export const updateTestResults = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!Array.isArray(req.body?.studentResults)) {
      return res.status(400).json({ message: 'Invalid student results data' });
    }
    // No entry means absent; a typed 0 stays 0.
    const studentResults = withBlanksAbsent<IStudentResult>(req.body.studentResults);

    const test = await TestResult.findById(id);
    if (!test) {
      return res.status(404).json({ message: 'Test not found' });
    }
    if (!canWorkOnTest((req as any).user, test)) {
      return res.status(403).json(NOT_YOUR_MARKS);
    }

    // Track which students already had a graded result so we only notify each
    // student the first time their result becomes available.
    const isGraded = (r: any) => (Number(r?.marksObtained) || 0) > 0 || !!r?.isAbsent;
    // A 0 is a mark too. App versions from before "no entry means absent" send
    // a 0 for a blank, but only the current clients say `isAbsent: false` with it.
    const isResult = (r: any) => isGraded(r) || r?.isAbsent === false;
    const previouslyGraded = new Set(
      (test.studentResults || []).filter(isGraded).map((r: any) => String(r.studentId))
    );
    // ...or when marks replace an Absent they were already told about, which
    // is what happens when a test is saved half-way and finished later.
    const wasAbsent = new Set(
      (test.studentResults || []).filter((r: any) => r?.isAbsent).map((r: any) => String(r.studentId))
    );

    test.studentResults = keepUnsentRows(
      (test.toObject().studentResults || []) as IStudentResult[],
      studentResults,
      test,
    );
    // Saving marks declares the results (they are visible from now on); the
    // first save stamps when, for the admins' "declared this week".
    if (!hasResults(test)) test.resultsDeclaredAt = null;
    else if (!test.resultsDeclaredAt) test.resultsDeclaredAt = new Date();
    await test.save();

    // "New Result Available" notification for students newly graded.
    const alreadyNotified = new Set((test.resultsNotifiedStudentIds || []).map(String));
    const newlyGraded = (studentResults as any[])
      .filter(
        (r) =>
          (!r.isAbsent && wasAbsent.has(String(r.studentId))) ||
          (isResult(r) &&
            !previouslyGraded.has(String(r.studentId)) &&
            !alreadyNotified.has(String(r.studentId)))
      )
      .map((r) => String(r.studentId));

    if (newlyGraded.length > 0) {
      sendStudentNotifications(
        newlyGraded,
        'New Result Available',
        `Your result for ${test.testName} (${test.subject}) is now available`,
        { type: 'offline_result', testId: String(test._id), screen: '/(student)/modules/results' },
        'exam'
      );
      test.resultsNotifiedStudentIds = [...new Set([...alreadyNotified, ...newlyGraded])];
      await test.save();
    }

    console.log(`[TestResults] Updated results for test: ${test.testName}`);
    res.json(test);
  } catch (error: any) {
    console.error('[TestResults] Update results error:', error);
    res.status(500).json({ message: 'Failed to update results', error: error.message });
  }
};

// Update test properties (name, date, maxMarks, class, subject)
export const updateTestProperties = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { testName, testDate, class: className, batch, subject, maxMarks } = req.body;

    if (!testName || !testDate || !className || !subject || !maxMarks) {
      return res.status(400).json({ message: 'Missing required fields' });
    }

    const test = await TestResult.findById(id);
    if (!test) {
      return res.status(404).json({ message: 'Test not found' });
    }
    if (!canManageTest((req as any).user, test)) {
      return res.status(403).json(NOT_YOUR_TEST);
    }

    // If maxMarks changed, we should recalculate percentages for existing students
    const maxMarksChanged = test.maxMarks !== maxMarks;
    const alreadyNamed = new Set(
      normalizeClassValue(test.class) === normalizeClassValue(className)
        ? (test.assignedStudents || []).map(String)
        : [],
    );

    test.testName = testName;
    test.testDate = testDate;
    test.class = className;
    test.batch = batch;
    test.subject = subject;
    test.maxMarks = maxMarks;

    applyAssignmentFields(test, req.body);
    await dropStudentsOfOtherClasses(test, alreadyNamed);
    const outgoing = await applyAdminExtras(req, test);

    if (maxMarksChanged && test.studentResults && test.studentResults.length > 0) {
      test.studentResults = test.studentResults.map((result) => {
        if (result.isAbsent) {
          return { ...result, marksObtained: 0, percentage: 0, grade: 'AB' };
        }
        const percentage = Math.round((result.marksObtained / maxMarks) * 100);
        let grade = 'F';
        if (percentage >= 90) grade = 'A+';
        else if (percentage >= 80) grade = 'A';
        else if (percentage >= 70) grade = 'B+';
        else if (percentage >= 60) grade = 'B';
        else if (percentage >= 50) grade = 'C';
        else if (percentage >= 40) grade = 'D';

        return {
          ...result,
          percentage,
          grade
        };
      });
    }

    await test.save();
    await deliver(outgoing);

    // Notify assigned students if this is (still) an upcoming test and they
    // weren't notified yet.
    await notifyUpcomingTest(test).catch((err) =>
      console.error('[TestResults] Upcoming notification error:', err)
    );

    console.log(`[TestResults] Updated properties for test: ${test.testName}`);
    res.json(test);
  } catch (error: any) {
    if (refusal(res, error)) return;
    console.error('[TestResults] Update properties error:', error);
    res.status(500).json({ message: 'Failed to update test properties', error: error.message });
  }
};

// Delete a test
export const deleteTest = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const test = await TestResult.findById(id);

    if (!test) {
      return res.status(404).json({ message: 'Test not found' });
    }
    if (!canManageTest((req as any).user, test)) {
      return res.status(403).json(NOT_YOUR_TEST);
    }
    await deleteTestAndPaper(test._id);

    console.log(`[TestResults] Deleted test: ${test.testName}`);
    res.json({ message: 'Test deleted successfully' });
  } catch (error: any) {
    console.error('[TestResults] Delete error:', error);
    res.status(500).json({ message: 'Failed to delete test', error: error.message });
  }
};

// Get results for a specific student
export const getStudentResults = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const { studentId } = req.params;

    // A student sees only their own results; staff with results.read see any.
    // (This checked only the 'student' role, so a parent or public-learner
    // account could read any student's marks by id.)
    if (String(authUser.id) !== String(studentId) && !(await staffHolds(req, 'results.read'))) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const user = await User.findById(studentId);
    if (!user) {
      return res.status(404).json({ message: 'Student not found' });
    }

    // Find all tests for the student's class
    const tests = await TestResult.find({
      class: user.classLevel,
      $or: [{ batch: user.batch }, { batch: null }, { batch: '' }],
    })
      .sort({ testDate: -1 })
      .lean();

    // Extract only this student's results from each test
    const studentResults = tests.map((test: any) => {
      const studentResult = entryForStudent(
        test.studentResults as IStudentResult[],
        {
          id: studentId,
          firebaseUid: (user as any).firebaseUid,
          name: user.name,
        },
      );

      return {
        testId: test._id,
        testName: test.testName,
        testDate: test.testDate,
        subject: test.subject,
        maxMarks: test.maxMarks,
        ...studentResult,
      };
    }).filter((r: any) => r.studentId || r.studentName); // Only include tests where student has results

    res.json(studentResults);
  } catch (error: any) {
    console.error('[TestResults] Get student results error:', error);
    res.status(500).json({ message: 'Failed to fetch student results', error: error.message });
  }
};

// Get leaderboard for a class
export const getLeaderboard = async (req: Request, res: Response) => {
  try {
    const { classLevel } = req.params;
    const { subject, limit } = req.query;

    const query: any = { class: classLevel };
    if (subject) query.subject = subject;

    const tests = await TestResult.find(query)
      .sort({ testDate: -1 })
      .lean();

    if (tests.length === 0) {
      return res.json([]);
    }

    // Aggregate student performance across all tests
    const studentPerformance: any = {};

    tests.forEach((test: any) => {
      test.studentResults.forEach((result: IStudentResult) => {
        // Absent students are not counted in the leaderboard
        if (result.isAbsent) return;
        const studentId = result.studentId;
        if (!studentPerformance[studentId]) {
          studentPerformance[studentId] = {
            studentId,
            studentName: result.studentName,
            totalMarks: 0,
            totalMaxMarks: 0,
            testsCount: 0,
            grades: [],
          };
        }

        studentPerformance[studentId].totalMarks += result.marksObtained || 0;
        studentPerformance[studentId].totalMaxMarks += test.maxMarks;
        studentPerformance[studentId].testsCount += 1;
        studentPerformance[studentId].grades.push(result.grade);
      });
    });

    // Convert to array and calculate averages
    const leaderboard = Object.values(studentPerformance).map((student: any) => ({
      ...student,
      averagePercentage: (student.totalMarks / student.totalMaxMarks) * 100,
      averageMarks: student.totalMarks / student.testsCount,
    }));

    // Sort by average percentage (descending)
    leaderboard.sort((a: any, b: any) => b.averagePercentage - a.averagePercentage);

    // Add rank
    leaderboard.forEach((student: any, index) => {
      student.rank = index + 1;
    });

    // Apply limit if specified. Images are attached AFTER slicing, so a class
    // of 300 costs one lookup of the ten rows actually returned.
    const limitNum = limit ? parseInt(limit as string) : leaderboard.length;
    res.json(await withStudentImages(leaderboard.slice(0, limitNum)));
  } catch (error: any) {
    console.error('[TestResults] Get leaderboard error:', error);
    res.status(500).json({ message: 'Failed to fetch leaderboard', error: error.message });
  }
};
