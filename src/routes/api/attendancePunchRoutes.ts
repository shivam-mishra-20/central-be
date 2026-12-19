import { Router } from 'express';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import { TeacherPunchController as controller } from '../../controllers/TeacherPunchController';

/**
 * Mounted at /api/attendance/punches. See TeacherPunchController for who may
 * see what: `me` is always the caller's own, `all` is checked against the
 * people the attendance settings name.
 */
const router = Router();
const manage = requireStaffPermission('attendance.manage');

router.get('/me', authMiddleware, controller.getMine);
router.get('/access', authMiddleware, controller.getAccess);
router.get('/all', authMiddleware, controller.getAll);

router.get('/admin/days', authMiddleware, manage, controller.getDays);
router.get('/admin/day', authMiddleware, manage, controller.getDay);
router.post(
  '/admin/corrections',
  authMiddleware,
  manage,
  controller.postCorrection,
);
router.post(
  '/admin/recalculate',
  authMiddleware,
  manage,
  controller.postRecalculate,
);
router.get('/admin/monthly', authMiddleware, manage, controller.getMonthly);
router.get('/admin/runs', authMiddleware, manage, controller.getRuns);
router.get('/admin/policy', authMiddleware, manage, controller.getPolicy);
router.put('/admin/policy', authMiddleware, manage, controller.putPolicy);
router.put(
  '/admin/lunch-rule',
  authMiddleware,
  manage,
  controller.putLunchRule,
);

export default router;
