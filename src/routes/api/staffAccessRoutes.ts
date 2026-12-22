/**
 * Staff access: which admin features each teacher may use.
 *
 *   GET /api/staff-access/features       the features that can be granted
 *   GET /api/staff-access/teachers       every teacher and what they hold
 *   PUT /api/staff-access/teachers/:id   { features: [...] } — replaces the grant
 *
 * ── Who may use this ────────────────────────────────────────────────────────
 * Reading needs `roles.read`, changing needs `roles.update`. A legacy admin
 * holds both; a teacher holds neither, and no admin feature carries them
 * (core/rbac/adminFeatures.ts), so a teacher can never change anyone's access —
 * their own included — however much they have been granted.
 *
 * ── What a grant does ───────────────────────────────────────────────────────
 * The stored keys are read on every request (authMiddleware loads them with the
 * user), so a change applies at once: there is no token to reissue and nothing
 * to sign out. Only teachers can be given features; the target is looked up as
 * a teacher of the caller's organization, and anything else is "not found".
 */

import { Router, type Request, type Response } from 'express';
import mongoose from 'mongoose';
import User from '../../models/User';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import { requireTenantScope } from '../../core/tenancy';
import {
  ADMIN_FEATURES,
  sanitizeAdminFeatures,
} from '../../core/rbac/adminFeatures';
import { logAudit } from '../../utils/logger';

const router = Router();

const readers = [authMiddleware, requireStaffPermission('roles.read')];
const writers = [authMiddleware, requireStaffPermission('roles.update')];

const TEACHER_FIELDS = 'name email empCode status adminFeatures';

interface TeacherRow {
  _id: unknown;
  name?: string;
  email?: string;
  empCode?: string;
  status?: string;
  adminFeatures?: unknown;
}

function teacherView(row: TeacherRow) {
  return {
    _id: String(row._id),
    name: row.name || '',
    email: row.email || '',
    empCode: row.empCode || '',
    status: row.status || '',
    adminFeatures: sanitizeAdminFeatures(row.adminFeatures),
  };
}

function fail(res: Response, error: unknown, message: string) {
  console.error(
    `[staff-access] ${message}:`,
    (error as Error)?.message || error,
  );
  return res.status(500).json({ message });
}

router.get('/features', ...readers, (_req: Request, res: Response) => {
  res.json({
    features: ADMIN_FEATURES.map(({ key, label, description, group }) => ({
      key,
      label,
      description,
      group,
    })),
  });
});

router.get('/teachers', ...readers, async (_req: Request, res: Response) => {
  try {
    const rows = (await User.find({
      ...requireTenantScope('staff-access:teachers'),
      role: 'teacher',
    })
      .select(TEACHER_FIELDS)
      .sort({ name: 1 })
      .lean()) as TeacherRow[];
    res.json({ teachers: rows.map(teacherView) });
  } catch (error) {
    fail(res, error, 'Could not load the teachers');
  }
});

router.put('/teachers/:id', ...writers, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '');
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid teacher id' });
    }
    const asked = (req.body as { features?: unknown } | undefined)?.features;
    if (!Array.isArray(asked)) {
      return res.status(400).json({
        message:
          'Send features as a list of feature keys (an empty list removes every grant).',
      });
    }
    const features = sanitizeAdminFeatures(asked);
    const ignored = asked
      .filter((key) => !features.includes(key as string))
      .map(String);

    const scope = requireTenantScope('staff-access:update');
    const before = (await User.findOne({ _id: id, ...scope, role: 'teacher' })
      .select(TEACHER_FIELDS)
      .lean()) as TeacherRow | null;
    if (!before) return res.status(404).json({ message: 'Teacher not found' });

    const after = (await User.findOneAndUpdate(
      { _id: id, ...scope, role: 'teacher' },
      { $set: { adminFeatures: features } },
      { new: true },
    )
      .select(TEACHER_FIELDS)
      .lean()) as TeacherRow | null;
    if (!after) return res.status(404).json({ message: 'Teacher not found' });

    const previous = sanitizeAdminFeatures(before.adminFeatures);
    const user = (req as Request & { user?: { id?: string } }).user;
    await logAudit(user?.id, 'staff-access.update', id, {
      teacher: before.name,
      added: features.filter((key) => !previous.includes(key)),
      removed: previous.filter((key) => !features.includes(key)),
      features,
    });

    res.json({ teacher: teacherView(after), ignored });
  } catch (error) {
    fail(res, error, 'Could not save the access');
  }
});

export default router;
