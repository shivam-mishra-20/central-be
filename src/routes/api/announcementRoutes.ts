import { staffHolds } from '../../middlewares/requirePermission';
import { Router, Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import Announcement from '../../models/Announcement';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { buildClassVariants } from '../../utils/audienceTargeting';

const router = Router();

/** What a client may set. Who wrote it and its organization never come from the body. */
const EDITABLE = ['title', 'content', 'priority', 'target', 'targetClass', 'targetBatch', 'isPublished', 'expiresAt'] as const;

function editable(body: unknown): Record<string, unknown> {
  const given = (body ?? {}) as Record<string, unknown>;
  return Object.fromEntries(EDITABLE.filter((key) => given[key] !== undefined).map((key) => [key, given[key]]));
}

const RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
/** Read before sorting by priority: the words do not sort in order of importance in the database. */
const NEWEST = 200;

const refuse = (res: Response, status: number, message: string) => res.status(status).json({ error: message, message });
const NOT_ALLOWED = 'You are not allowed to manage announcements.';

// Get announcements for current user: the ones meant for them, and the ones they wrote.
router.get('/', authMiddleware, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const limit = Math.min(NEWEST, Math.max(1, Math.floor(Number(req.query.limit)) || 20));

    const targetFilters: any[] = [{ target: 'all' }];
    if (user.role === 'student') {
      targetFilters.push({ target: 'students' });
      if (user.classLevel) {
        // Stored as "11" or "Class 11", whichever the writer's screen used.
        targetFilters.push({ target: 'class', targetClass: { $in: buildClassVariants(user.classLevel) } });
      }
      if (user.batch) {
        targetFilters.push({ target: 'batch', targetBatch: user.batch });
      }
    } else if (['teacher', 'admin'].includes(user.role)) {
      targetFilters.push({ target: 'teachers' }, { createdBy: user._id });
    }

    const announcements = await Announcement.find({
      isPublished: true,
      $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: new Date() } }],
      $and: [{ $or: targetFilters }],
    })
      .populate('createdBy', 'name')
      .sort({ createdAt: -1 })
      .limit(NEWEST)
      .lean();

    // Most important first, newest first within that (the sort is stable).
    const rank = (a: { priority?: string }) => RANK[a.priority ?? 'normal'] ?? RANK.normal;
    res.json([...announcements].sort((a, b) => rank(a) - rank(b)).slice(0, limit));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create announcement
router.post('/', authMiddleware, async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'announcements.manage'))) return refuse(res, 403, NOT_ALLOWED);
    const announcement = new Announcement({ ...editable(req.body), createdBy: (req as any).user._id });
    await announcement.save();
    return res.status(201).json(announcement);
  } catch (error: any) {
    if (error?.name === 'ValidationError') return refuse(res, 400, 'Write a title and a message, and choose who it is for.');
    return res.status(500).json({ error: error.message });
  }
});

/** The announcement, if this person may change it: their own, or any of them for an administrator. */
async function changeable(req: Request, res: Response) {
  if (!(await staffHolds(req, 'announcements.manage'))) {
    refuse(res, 403, NOT_ALLOWED);
    return null;
  }
  const { announcementId } = req.params;
  const announcement = isValidObjectId(announcementId) ? await Announcement.findOne({ _id: announcementId }) : null;
  if (!announcement) {
    refuse(res, 404, 'Announcement not found.');
    return null;
  }
  const user = (req as any).user;
  if (user.role !== 'admin' && String(announcement.createdBy) !== String(user._id)) {
    refuse(res, 403, 'Only the person who wrote it, or an administrator, can change this announcement.');
    return null;
  }
  return announcement;
}

// Update announcement
router.put('/:announcementId', authMiddleware, async (req: Request, res: Response) => {
  try {
    const announcement = await changeable(req, res);
    if (!announcement) return;
    announcement.set(editable(req.body));
    await announcement.save();
    res.json(announcement);
  } catch (error: any) {
    if (error?.name === 'ValidationError') {
      refuse(res, 400, 'Write a title and a message, and choose who it is for.');
      return;
    }
    res.status(500).json({ error: error.message });
  }
});

// Delete announcement
router.delete('/:announcementId', authMiddleware, async (req: Request, res: Response) => {
  try {
    const announcement = await changeable(req, res);
    if (!announcement) return;
    await Announcement.deleteOne({ _id: announcement._id });
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
