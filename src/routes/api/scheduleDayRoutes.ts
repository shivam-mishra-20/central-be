/**
 * One date of the daily schedule: its draft, publishing it, its versions.
 * Mounted at /api/schedule/days. The rules are in services/schedule/scheduleDays.ts.
 *
 *   GET    /?from=&to=            which dates are published or being drafted
 *   GET    /:dateKey              one date, with its draft and what is open on it
 *   PUT    /:dateKey/draft        save the draft
 *   DELETE /:dateKey/draft        throw the draft away
 *   POST   /:dateKey/preview      what publishing it would do ({ version }: restoring it)
 *   POST   /:dateKey/publish      publish the draft
 *   GET    /:dateKey/versions     what was published, newest first
 *   POST   /:dateKey/restore      publish an earlier version again
 *   POST   /:dateKey/unpublish    withdraw the date: the weekly timetable applies again
 *
 * Publishing and restoring are refused (409 CONFIRMATION_NEEDED) until each of
 * the preview's `confirmations` is named in `confirmed` (dayConfirmations.ts).
 *
 * All of it is for people who may change the timetable, reading included: a
 * draft is not the schedule yet. Everyone else reads the published classes
 * through /api/schedule.
 */

import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import {
  DayError,
  discardDraft,
  getDay,
  listDays,
  listVersions,
  previewDay,
  publishDay,
  restoreDay,
  saveDraft,
  unpublishDay,
  type DayOutcome,
} from '../../services/schedule/scheduleDays';
import { invalidateCacheOn } from '../../utils/cacheHelpers';
import { addDays, isDateKey } from '../../utils/istDate';

const router = Router();

// The same authority as every other change to the timetable (scheduleRoutes.ts).
const requireTimetableEditor = requireStaffPermission(
  'schedule.manage',
  'classes.manage',
);

/** Two months: a calendar page and the days around it. */
const MOST_DAYS = 62;

type SignedIn = Request & { user?: { id?: string } };
const userIdOf = (req: Request) => String((req as SignedIn).user?.id ?? '');

/** Run a handler for the date in the path, answering a refusal in its own words. */
function forDate(
  handle: (dateKey: string, req: Request, res: Response) => Promise<unknown>,
) {
  return async (req: Request, res: Response) => {
    const { dateKey } = req.params;
    if (!isDateKey(dateKey))
      return res
        .status(400)
        .json({ error: 'A valid date (YYYY-MM-DD) is required' });
    try {
      await handle(dateKey, req, res);
    } catch (error) {
      if (error instanceof DayError)
        return res
          .status(error.status)
          .json({ error: error.message, ...error.details });
      console.error(`[schedule/days] ${req.method} ${req.path}:`, error);
      res
        .status(500)
        .json({ error: 'Something went wrong. Please try again.' });
    }
  };
}

/** What a change to the day did, with who was told by name. */
const done = (
  { messages, ...outcome }: DayOutcome,
  message = `Published as version ${outcome.version}.`,
) => ({
  success: true,
  ...outcome,
  message: outcome.changed ? message : 'Nothing changed.',
  notified: {
    batches: messages.batches.map((message) => message.label),
    teachers: messages.teachers.map((message) => message.name),
  },
});

router.get(
  '/',
  authMiddleware,
  requireTimetableEditor,
  async (req: Request, res: Response) => {
    const { from, to } = req.query;
    if (!isDateKey(from) || !isDateKey(to))
      return res.status(400).json({ error: 'from and to must be YYYY-MM-DD' });
    if (to >= addDays(from, MOST_DAYS))
      return res
        .status(400)
        .json({ error: `Ask for at most ${MOST_DAYS} days at a time.` });
    try {
      res.json(await listDays(from, to));
    } catch (error) {
      console.error('[schedule/days] list:', error);
      res.status(500).json({ error: 'The schedule days could not be read.' });
    }
  },
);

router.get(
  '/:dateKey',
  authMiddleware,
  requireTimetableEditor,
  forDate(async (dateKey, _req, res) => {
    const day = await getDay(dateKey);
    res.json(
      day ?? {
        dateKey,
        status: null,
        publishedVersion: 0,
        publishedAt: null,
        publishedBy: '',
        draft: null,
      },
    );
  }),
);

router.put(
  '/:dateKey/draft',
  authMiddleware,
  requireTimetableEditor,
  forDate(async (dateKey, req, res) => {
    const { rows, source, review, baseUpdatedAt, replace } = req.body ?? {};
    res.json(
      await saveDraft({
        dateKey,
        rows,
        source,
        review,
        baseUpdatedAt,
        replace: replace === true,
        userId: userIdOf(req),
      }),
    );
  }),
);

router.delete(
  '/:dateKey/draft',
  authMiddleware,
  requireTimetableEditor,
  forDate(async (dateKey, req, res) => {
    const { updatedAt } = req.query;
    await discardDraft(
      dateKey,
      typeof updatedAt === 'string' ? updatedAt : undefined,
    );
    res.json({ success: true });
  }),
);

router.post(
  '/:dateKey/preview',
  authMiddleware,
  requireTimetableEditor,
  forDate(async (dateKey, req, res) => {
    res.json(await previewDay(dateKey, req.body?.version));
  }),
);

router.post(
  '/:dateKey/publish',
  authMiddleware,
  requireTimetableEditor,
  invalidateCacheOn(['schedule']),
  forDate(async (dateKey, req, res) => {
    const { draftUpdatedAt, fromVersion, confirmed } = req.body ?? {};
    res.json(
      done(
        await publishDay({
          dateKey,
          userId: userIdOf(req),
          draftUpdatedAt,
          fromVersion,
          confirmed,
        }),
      ),
    );
  }),
);

router.get(
  '/:dateKey/versions',
  authMiddleware,
  requireTimetableEditor,
  forDate(async (dateKey, _req, res) => {
    res.json(await listVersions(dateKey));
  }),
);

router.post(
  '/:dateKey/restore',
  authMiddleware,
  requireTimetableEditor,
  invalidateCacheOn(['schedule']),
  forDate(async (dateKey, req, res) => {
    const { version, fromVersion, confirmed } = req.body ?? {};
    res.json(
      done(
        await restoreDay({
          dateKey,
          userId: userIdOf(req),
          version,
          fromVersion,
          confirmed,
        }),
      ),
    );
  }),
);

router.post(
  '/:dateKey/unpublish',
  authMiddleware,
  requireTimetableEditor,
  invalidateCacheOn(['schedule']),
  forDate(async (dateKey, req, res) => {
    res.json(
      done(
        await unpublishDay({
          dateKey,
          userId: userIdOf(req),
          fromVersion: req.body?.fromVersion,
        }),
        'Unpublished. The weekly timetable applies to this date again.',
      ),
    );
  }),
);

export default router;
