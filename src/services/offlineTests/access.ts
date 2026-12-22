/**
 * Who may do what with an offline test.
 *
 *   admin account      everything, on every test of the organization (and a
 *                      teacher an admin gave Offline Tests to: see
 *                      core/rbac/adminFeatures.ts)
 *   the creator        read, edit, enter marks, delete (as before)
 *   assigned teacher   read the test and enter marks on it, and update the
 *                      checking status, even without results.read /
 *                      results.publish (saving marks releases them, as for
 *                      anyone who saves marks)
 *
 * A teacher sees a checking assignment only if it is theirs: another teacher's
 * assignment (and its history) is removed from whatever they read.
 */

import type { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import TestResult from '../../models/TestResult';
import { holds, isStaffAccount } from '../../middlewares/requirePermission';
import { hasAdminFeature } from '../../core/rbac/adminFeatures';

interface RequestUser {
  id?: string;
  role?: string;
  accountRole?: string;
  adminFeatures?: unknown;
}

export function isAdminAccount(user: RequestUser | undefined): boolean {
  return String(user?.accountRole ?? user?.role ?? '') === 'admin';
}

/**
 * Runs the offline tests as an admin does: an admin account, or a teacher an
 * admin gave the Offline Tests feature to. Everything below that an admin may
 * do, they may do.
 */
export function isOfflineTestsAdmin(user: RequestUser | undefined): boolean {
  return isAdminAccount(user) || hasAdminFeature(user, 'offlineTests');
}

export function isAssignedTeacher(
  user: RequestUser | undefined,
  test: { checking?: { teacherId?: unknown } | null } | null | undefined,
): boolean {
  const teacherId = test?.checking?.teacherId;
  return !!teacherId && !!user?.id && String(teacherId) === String(user.id);
}

export function isCreator(
  user: RequestUser | undefined,
  test: { createdBy?: unknown } | null | undefined,
): boolean {
  return (
    !!test?.createdBy &&
    !!user?.id &&
    String(test.createdBy) === String(user.id)
  );
}

/** Edit, re-mark or delete: the creator or an admin (unchanged). */
export function canManageTest(
  user: RequestUser | undefined,
  test: { createdBy?: unknown },
): boolean {
  return isOfflineTestsAdmin(user) || isCreator(user, test);
}

/** Open the test and save its marks: also the teacher assigned to check it. */
export function canWorkOnTest(
  user: RequestUser | undefined,
  test: { createdBy?: unknown; checking?: { teacherId?: unknown } | null },
): boolean {
  return canManageTest(user, test) || isAssignedTeacher(user, test);
}

/**
 * The test as this user may read it: another teacher's checking assignment and
 * its history are left out. The note stays: every staff member sees it.
 */
export function forViewer<T extends object>(
  user: RequestUser | undefined,
  test: T,
): T {
  const assigned = test as { checking?: { teacherId?: unknown } | null };
  if (isOfflineTestsAdmin(user) || isAssignedTeacher(user, assigned))
    return test;
  return { ...test, checking: null, checkingHistory: [] };
}

/**
 * The route guard for a test's own page and marks: `permission`, or being the
 * teacher assigned to check this test. Staff accounts only, either way.
 */
export function requirePermissionOrAssigned(permission: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as Request & { user?: RequestUser }).user;
    if (!user) return res.status(401).json({ message: 'Unauthorized' });
    const denied = () =>
      res.status(403).json({
        message: 'You do not have permission to do this.',
        code: 'PERMISSION_DENIED',
        required: [permission],
      });
    if (!isStaffAccount(user)) return denied();
    try {
      if (await holds(req, permission)) return next();
      const id = String(req.params.id || '');
      if (mongoose.Types.ObjectId.isValid(id)) {
        const test = await TestResult.findById(id).select('checking').lean();
        if (test && isAssignedTeacher(user, test as never)) return next();
      }
      return denied();
    } catch (error) {
      console.error(
        '[offlineTests] permission check failed:',
        (error as Error).message,
      );
      return res.status(403).json({
        message: 'Authorization could not be verified.',
        code: 'PERMISSION_UNRESOLVED',
      });
    }
  };
}

/** Admins (and teachers given Offline Tests), on top of the route's permission guard. */
export function requireAdminAccount(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const user = (req as Request & { user?: RequestUser }).user;
  if (!isOfflineTestsAdmin(user)) {
    return res
      .status(403)
      .json({ message: 'Only an admin can do this.', code: 'ADMIN_ONLY' });
  }
  return next();
}
