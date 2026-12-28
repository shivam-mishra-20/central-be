/**
 * The Community: the feed teachers and admins share. Mounted at /api/community.
 * The rules are in services/community/; students, parents and accounts still
 * waiting for approval are refused here, before any of them.
 */
import { Router, Request, Response } from 'express';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { messageLimiter } from '../../middlewares/rateLimiter';
import { announceChange, announceDeletion, announceNewPost } from '../../services/community/communityNotices';
import { communityStaff, isActiveStaff, type CommunityViewer } from '../../services/community/communityPeople';
import {
  CommunityRefused,
  createPost,
  deletePost,
  getPost,
  listFeed,
  markRead,
  setPinned,
  setTaskStatus,
  unreadCount,
  viewOf,
} from '../../services/community/communityService';

const router = Router();
const PAGE = 20;
const MAX_PAGE = 50;

type Handler = (viewer: CommunityViewer, req: Request, res: Response) => Promise<unknown>;

/** Run a handler as the signed-in person; a refusal is answered in its own words. */
const as =
  (handler: Handler) =>
  async (req: Request, res: Response): Promise<void> => {
    const user = (req as Request & { user?: Record<string, any> }).user;
    const id = String(user?._id ?? user?.id ?? '');
    try {
      if (!id || !(await isActiveStaff(id))) {
        res.status(403).json({ error: 'The Community is for teachers and admins.', code: 'STAFF_ONLY' });
        return;
      }
      // `role` is what the account may do, after any custom role narrowed it.
      await handler({ id, name: user?.name || 'Someone', admin: user?.role === 'admin' }, req, res);
    } catch (error) {
      if (error instanceof CommunityRefused) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      console.error(`[community] ${req.method} ${req.path}`, error);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  };

const textIn = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

router.use(authMiddleware);

// ── Reading ─────────────────────────────────────────────────────────────────

/** `type` update | message | task, `cursor` from the page before. `pinned` comes with the first page only. */
router.get(
  '/posts',
  as(async (viewer, req, res) => {
    const limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(req.query.limit)) || PAGE));
    res.json(await listFeed(viewer, { type: textIn(req.query.type), cursor: textIn(req.query.cursor), limit }));
  }),
);

router.get(
  '/unread-count',
  as(async (viewer, _req, res) => {
    res.json({ count: await unreadCount(viewer) });
  }),
);

/** The people a post can reach, for choosing assignees and showing who will get it. */
router.get(
  '/people',
  as(async (_viewer, _req, res) => {
    const people = await communityStaff();
    res.json({ people: people.map(({ id, name, role, image, admin }) => ({ id, name, role, image, admin })) });
  }),
);

router.get(
  '/posts/:id',
  as(async (viewer, req, res) => {
    res.json({ post: await getPost(viewer, req.params.id) });
  }),
);

/** `postIds`, or everything when it is left out. */
router.put(
  '/read',
  as(async (viewer, req, res) => {
    await markRead(viewer, req.body?.postIds);
    res.json({ count: await unreadCount(viewer) });
  }),
);

// ── Writing ─────────────────────────────────────────────────────────────────

router.post(
  '/posts',
  messageLimiter,
  as(async (viewer, req, res) => {
    const { post, created } = await createPost(viewer, req.body ?? {});
    // Also for a repeated one: the first try may have been cut off before it told anyone.
    void announceNewPost(post);
    res.status(created ? 201 : 200).json({ post: await viewOf(viewer, post) });
  }),
);

router.put(
  '/posts/:id/status',
  as(async (viewer, req, res) => {
    const post = await setTaskStatus(viewer, req.params.id, req.body?.status);
    void announceChange(post);
    res.json({ post: await viewOf(viewer, post) });
  }),
);

router.put(
  '/posts/:id/pin',
  as(async (viewer, req, res) => {
    const post = await setPinned(viewer, req.params.id, req.body?.pinned === true);
    void announceChange(post);
    res.json({ post: await viewOf(viewer, post) });
  }),
);

router.delete(
  '/posts/:id',
  as(async (viewer, req, res) => {
    void announceDeletion(await deletePost(viewer, req.params.id));
    res.json({ success: true });
  }),
);

export default router;
