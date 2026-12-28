/**
 * Offline tests for admins (the list, its filters, notes, checking) and the
 * teacher's own checking list. Rules: services/offlineTests/*.
 */

import { Request, Response } from 'express';
import mongoose from 'mongoose';
import TestResult from '../models/TestResult';
import User from '../models/User';
import {
  filterOptions,
  listTests,
  parseListParams,
} from '../services/offlineTests/adminList';
import {
  CheckingError,
  applyAssignment,
  applyNote,
  applyStatus,
  deliver,
  findTeacher,
  parseDeadline,
  removeAssignment,
  type Actor,
  type CheckableTest,
  type Outgoing,
} from '../services/offlineTests/checking';
import {
  isOfflineTestsAdmin,
  isAssignedTeacher,
} from '../services/offlineTests/access';
import {
  countStudents,
  isCheckingStatus,
  isOverdue,
  resultsStatusOf,
  type LeanTest,
} from '../services/offlineTests/rules';
import { presentPaper } from '../services/offlineTests/questionPaper';
import type { ITestChecking } from '../models/TestResult';
import { todayKey } from '../utils/istDate';

interface RequestUser {
  id?: string;
  role?: string;
  accountRole?: string;
  name?: string;
}
type AuthedRequest = Request & { user?: RequestUser };

function userOf(req: Request): RequestUser | undefined {
  return (req as AuthedRequest).user;
}

/** A Mongoose document or sub-document as plain fields. */
function plain<T>(value: T): T {
  const doc = value as unknown as { toObject?: () => T } | null | undefined;
  return doc && typeof doc.toObject === 'function' ? doc.toObject() : value;
}

/** The signed-in user, with their name for notes and history. */
export async function actorOf(req: Request): Promise<Actor> {
  const user = userOf(req);
  const id = String(user?.id ?? '');
  let name = String(user?.name ?? '');
  if (!name && mongoose.Types.ObjectId.isValid(id)) {
    const found = await User.findById(id)
      .select('name')
      .lean<{ name?: string } | null>();
    name = String(found?.name ?? '');
  }
  return { id, name };
}

export async function namesOf(ids: string[]): Promise<Record<string, string>> {
  const valid = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (!valid.length) return {};
  const users = await User.find({ _id: { $in: valid } })
    .select('_id name')
    .lean<{ _id: unknown; name?: string }[]>();
  return Object.fromEntries(
    users.map((u) => [String(u._id), String(u.name ?? '')]),
  );
}

function fail(res: Response, error: unknown, label: string) {
  if (error instanceof CheckingError) {
    return res
      .status(error.status)
      .json({ message: error.message, code: error.code });
  }
  console.error(`[offlineChecks] ${label}:`, error);
  return res
    .status(500)
    .json({ message: `Failed to ${label}`, error: (error as Error).message });
}

async function loadTest(req: Request, res: Response) {
  const id = String(req.params.id || '');
  const test = mongoose.Types.ObjectId.isValid(id)
    ? await TestResult.findById(id).select('+questionPaper')
    : null;
  if (!test) {
    res.status(404).json({ message: 'Test not found' });
    return null;
  }
  return test;
}

/** The checking part of a test as a reader sees it: overdue worked out, reminder stamps left out. */
export function presentChecking(
  checking: ITestChecking | null | undefined,
  now = new Date(),
) {
  if (!checking) return null;
  const fields: Partial<ITestChecking> = { ...plain(checking) };
  delete fields.reminders;
  return { ...fields, overdue: isOverdue(plain(checking), now) };
}

function presentTest(test: unknown, now = new Date()) {
  const fields = { ...(plain(test) as LeanTest) };
  const students = countStudents(fields);
  const resultsStatus = resultsStatusOf(fields, todayKey(now));
  delete fields.studentResults;
  return {
    ...fields,
    ...students,
    resultsStatus,
    checking: presentChecking(fields.checking, now),
    questionPaper: presentPaper(fields),
  };
}

// ── Admin ───────────────────────────────────────────────────────────────────

export const listAdminTests = async (req: Request, res: Response) => {
  try {
    res.json(
      await listTests(
        parseListParams(req.query as Record<string, unknown>),
        namesOf,
      ),
    );
  } catch (error) {
    fail(res, error, 'load the tests');
  }
};

export const getAdminOptions = async (_req: Request, res: Response) => {
  try {
    const [options, teachers] = await Promise.all([
      filterOptions(),
      User.find({ role: 'teacher', status: 'approved', archivedAt: null })
        .select('_id name')
        .sort({ name: 1 })
        .lean<{ _id: unknown; name?: string }[]>(),
    ]);
    res.json({
      ...options,
      teachers: teachers.map((t) => ({
        _id: String(t._id),
        name: String(t.name ?? ''),
      })),
    });
  } catch (error) {
    fail(res, error, 'load the filter options');
  }
};

export const setTestNote = async (req: Request, res: Response) => {
  try {
    const test = await loadTest(req, res);
    if (!test) return;
    applyNote(
      test as unknown as CheckableTest,
      req.body?.text,
      await actorOf(req),
    );
    await test.save();
    res.json(presentTest(test));
  } catch (error) {
    fail(res, error, 'save the note');
  }
};

/** Assign, reassign or change the deadline: { teacherId, deadline }. */
export const setTestChecking = async (req: Request, res: Response) => {
  try {
    const test = await loadTest(req, res);
    if (!test) return;
    const teacher = await findTeacher(req.body?.teacherId);
    const deadline = parseDeadline(req.body?.deadline);
    const outgoing = applyAssignment(
      test as unknown as CheckableTest,
      teacher,
      deadline,
      await actorOf(req),
    );
    await test.save();
    await deliver(outgoing);
    res.json(presentTest(test));
  } catch (error) {
    fail(res, error, 'save the checking assignment');
  }
};

export const removeTestChecking = async (req: Request, res: Response) => {
  try {
    const test = await loadTest(req, res);
    if (!test) return;
    const outgoing = removeAssignment(
      test as unknown as CheckableTest,
      await actorOf(req),
    );
    await test.save();
    await deliver(outgoing);
    res.json(presentTest(test));
  } catch (error) {
    fail(res, error, 'remove the checking assignment');
  }
};

// ── The assigned teacher (or an admin) ──────────────────────────────────────

export const setCheckingStatus = async (req: Request, res: Response) => {
  try {
    const user = userOf(req);
    const test = await loadTest(req, res);
    if (!test) return;
    const checkable = test as unknown as CheckableTest;
    if (!isOfflineTestsAdmin(user) && !isAssignedTeacher(user, checkable)) {
      return res.status(403).json({
        message:
          'Only the teacher assigned to check this test, or an admin, can update its status.',
        code: 'NOT_ASSIGNED_TEACHER',
      });
    }
    const status = req.body?.status;
    if (!isCheckingStatus(status)) {
      return res.status(400).json({
        message:
          'Status must be one of: assigned, checking, checked, marks_uploaded.',
        code: 'STATUS_INVALID',
      });
    }
    const outgoing: Outgoing[] = applyStatus(
      checkable,
      status,
      await actorOf(req),
    );
    await test.save();
    await deliver(outgoing);
    res.json(presentTest(test));
  } catch (error) {
    fail(res, error, 'update the checking status');
  }
};

/**
 * The signed-in teacher's checking: open assignments first (overdue, then the
 * soonest deadline), then the ones with marks uploaded (latest first, 30 at most).
 */
export const getMyChecking = async (req: Request, res: Response) => {
  try {
    const me = String(userOf(req)?.id ?? '');
    const now = new Date();
    const tests = await TestResult.find({ 'checking.teacherId': me })
      .select(
        '_id testName testDate class batch subject maxMarks studentResults note checking createdAt +questionPaper',
      )
      .sort({ 'checking.deadline': 1 })
      .lean<LeanTest[]>();
    const items = tests.map((t) => presentTest(t, now));
    const isDone = (t: (typeof items)[number]) =>
      t.checking?.status === 'marks_uploaded';
    const updatedAt = (t: (typeof items)[number]) =>
      new Date(t.checking?.statusUpdatedAt ?? 0).getTime();
    const open = items.filter((t) => !isDone(t));
    const done = items
      .filter(isDone)
      .sort((a, b) => updatedAt(b) - updatedAt(a))
      .slice(0, 30);
    // Stable: overdue first, each part still soonest deadline first.
    open.sort(
      (a, b) => Number(b.checking?.overdue) - Number(a.checking?.overdue),
    );
    res.json({
      items: [...open, ...done],
      counts: {
        open: open.length,
        overdue: open.filter((t) => t.checking?.overdue).length,
      },
    });
  } catch (error) {
    fail(res, error, 'load your checking list');
  }
};
