/**
 * An institute's students, and its academic years.
 *
 *   GET    /students                 students.read      a page of the list
 *   GET    /students/export          students.export    the list as CSV or Excel
 *   POST   /students                 students.create
 *   POST   /students/bulk            students.update    move, archive, restore, invite
 *   GET    /students/:id             students.read
 *   PATCH  /students/:id             students.update
 *   POST   /students/:id/archive     students.update
 *   POST   /students/:id/restore     students.update
 *   DELETE /students/:id             students.delete    only someone with nothing on record
 *   GET    /academic-years           classes.read
 *   POST   /academic-years           classes.manage
 *   PATCH  /academic-years/:id       classes.manage
 *   POST   /academic-years/:id/make-current   classes.manage
 *
 * Platform only (mounted behind requirePlatformDeployment): the existing system
 * has none of these and answers 404. The rules are in core/students; here is who
 * may call them, what is written to the audit log, and how a refusal is sent.
 */

import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { accountKeyProbeLimiter, studentExportLimiter } from '../../middlewares/rateLimiter';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import { auditRefusal, sendUsageError } from '../../core/subscriptions/usage';
import { currentTenantOrgId } from '../../core/tenancy';
import { logAudit } from '../../utils/logger';
import { createYear, listYears, makeYearCurrent, updateYear } from '../../core/students/academicYears';
import { StudentError } from '../../core/students/errors';
import { prepareExport } from '../../core/students/export';
import * as input from '../../core/students/input';
import * as students from '../../core/students/students';

const actorOf = (req: Request) => String((req as Request & { user?: { id?: string } }).user?.id ?? '');

async function refuse(req: Request, res: Response, error: unknown): Promise<void> {
  // The file had begun: its connection is already broken off.
  if (res.headersSent) return void console.error('[students] export stopped:', (error as Error)?.message);
  res.removeHeader('Content-Disposition');
  if (error instanceof StudentError) {
    // Counted by accountKeyProbeLimiter: see accounts/uniqueness.
    if (error.code === 'EMAIL_UNAVAILABLE' || error.code === 'CODE_TAKEN') res.locals.accountKeyRefused = true;
    return void res.status(error.status).json(error.body());
  }
  if (sendUsageError(res, error)) return auditRefusal(currentTenantOrgId(), actorOf(req), error);
  console.error(`[students] ${req.method} failed:`, (error as Error)?.message);
  res.status(500).json({ code: 'SERVER_ERROR', message: 'Something went wrong. Please try again.' });
}

const handle =
  (work: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  async (req, res) => {
    try {
      await work(req, res);
    } catch (error) {
      await refuse(req, res, error);
    }
  };

function guarded(): Router {
  const router = Router();
  router.use(authMiddleware, (req: Request, res: Response, next: NextFunction) => {
    // Children's details and sign-in links: no browser or proxy keeps a copy.
    res.setHeader('Cache-Control', 'no-store');
    try {
      input.refuseTenantFields(req.query, req.body);
    } catch (error) {
      return void refuse(req, res, error);
    }
    return next();
  });
  return router;
}

/** Ids, counts and field names only. What was typed about a person stays out of the log. */
const audit = (req: Request, action: string, id: string | undefined, details: Record<string, unknown> = {}) =>
  logAudit(actorOf(req), action, id, details);

/* ── Students ────────────────────────────────────────────────────────────── */

export const studentRoutes = guarded();

studentRoutes.get(
  '/',
  requireStaffPermission('students.read'),
  handle(async (req, res) => res.json(await students.listStudents(input.readPage(req.query)))),
);

// Before /:id, which would take "export" for an id.
studentRoutes.get(
  '/export',
  requireStaffPermission('students.export'),
  studentExportLimiter,
  handle(async (req, res) => {
    const { filters, format } = input.readExport(req.query);
    const { rows, send } = await prepareExport(filters, format);
    // Before it is sent: a download that is broken off has still left with names in it.
    await audit(req, 'students.export', undefined, { format, rows, filters: Object.keys(filters) });
    await send(res);
  }),
);

studentRoutes.post(
  '/',
  requireStaffPermission('students.create'),
  accountKeyProbeLimiter,
  handle(async (req, res) => {
    const { student, access } = input.readNewStudent(req.body);
    const created = await students.createStudent(student, access, actorOf(req));
    await audit(req, 'students.create', created.student.id, { access });
    res.status(201).json(created);
  }),
);

studentRoutes.post(
  '/bulk',
  requireStaffPermission('students.update'),
  handle(async (req, res) => {
    const request = input.readBulk(req.body);
    const result = await students.bulkStudents(request, actorOf(req));
    const skipped = new Set(result.skipped.map(({ id }) => id));
    await audit(req, `students.bulk.${request.action}`, undefined, {
      updated: result.updated,
      skipped: result.skipped.length,
      ids: request.ids.filter((id) => !skipped.has(id)),
      ...(request.reason ? { reason: request.reason } : {}),
    });
    res.json(result);
  }),
);

studentRoutes.get(
  '/:id',
  requireStaffPermission('students.read'),
  handle(async (req, res) => res.json(await students.getStudent(input.studentId(req.params.id)))),
);

studentRoutes.patch(
  '/:id',
  requireStaffPermission('students.update'),
  accountKeyProbeLimiter,
  handle(async (req, res) => {
    const id = input.studentId(req.params.id);
    const changes = input.readStudentChanges(req.body);
    const student = await students.updateStudent(id, changes);
    await audit(req, 'students.update', id, { fields: Object.keys(changes) });
    res.json(student);
  }),
);

studentRoutes.post(
  '/:id/archive',
  requireStaffPermission('students.update'),
  handle(async (req, res) => {
    const id = input.studentId(req.params.id);
    const student = await students.archiveStudent(id, actorOf(req), input.readReason(req.body));
    await audit(req, 'students.archive', id, { reason: student.status });
    res.json(student);
  }),
);

studentRoutes.post(
  '/:id/restore',
  requireStaffPermission('students.update'),
  handle(async (req, res) => {
    const id = input.studentId(req.params.id);
    const student = await students.restoreStudent(id);
    await audit(req, 'students.restore', id);
    res.json(student);
  }),
);

studentRoutes.delete(
  '/:id',
  requireStaffPermission('students.delete'),
  handle(async (req, res) => {
    const id = input.studentId(req.params.id);
    await students.deleteStudent(id);
    await audit(req, 'students.delete', id);
    res.status(204).end();
  }),
);

/* ── Academic years ──────────────────────────────────────────────────────── */

export const academicYearRoutes = guarded();
const manage = requireStaffPermission('classes.manage');

academicYearRoutes.get(
  '/',
  requireStaffPermission('classes.read'),
  handle(async (_req, res) => res.json({ items: await listYears() })),
);

academicYearRoutes.post(
  '/',
  manage,
  handle(async (req, res) => {
    const year = await createYear(input.readNewYear(req.body));
    await audit(req, 'academic-years.create', year.id, { key: year.key });
    res.status(201).json(year);
  }),
);

academicYearRoutes.patch(
  '/:id',
  manage,
  handle(async (req, res) => {
    const id = input.yearId(req.params.id);
    const changes = input.readYearChanges(req.body);
    const year = await updateYear(id, changes);
    await audit(req, 'academic-years.update', id, { fields: Object.keys(changes) });
    res.json(year);
  }),
);

academicYearRoutes.post(
  '/:id/make-current',
  manage,
  handle(async (req, res) => {
    const year = await makeYearCurrent(input.yearId(req.params.id));
    await audit(req, 'academic-years.make-current', year.id, { key: year.key });
    res.json(year);
  }),
);
