import { requireStaffPermission, staffHolds } from '../../middlewares/requirePermission';
import { Router, Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import User, { IUser } from '../../models/User';
import Exam from '../../models/Exam';
import Attempt from '../../models/Attempt';
import Doubt from '../../models/Doubt';
import Lecture from '../../models/Lecture';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { uploadAiContent } from '../../middlewares/uploadAiContent';
import { aiLimiter } from '../../middlewares/rateLimiter';
import { requireModule } from '../../middlewares/requireModule';
import { meterRequest } from '../../core/subscriptions/usage';
import { buildClassVariants } from '../../utils/audienceTargeting';
import { INSTITUTE_ACCOUNT_CLAUSE } from '../../utils/instituteAudience';
import { tenantScope } from '../../core/tenancy';
import { serviceRealm } from '../../core/realm/realm';
import { accountFields } from '../../core/accounts/projection';
import { performanceOf, studentReport } from '../../services/teacherReports';
import {
  generate as aiContentGenerate,
  listHistory as aiContentListHistory,
  getHistory as aiContentGetHistory,
  deleteHistory as aiContentDeleteHistory,
  regenerate as aiContentRegenerate,
  cancel as aiContentCancel,
  exportPdf as aiContentExportPdf,
  approveBlueprint as aiContentApproveBlueprint,
  saveBlueprintTemplate as aiSaveBlueprintTemplate,
  listBlueprintTemplates as aiListBlueprintTemplates,
  deleteBlueprintTemplate as aiDeleteBlueprintTemplate,
} from '../../controllers/aiContentController';

interface AuthRequest extends Request {
  user?: IUser & { _id: any };
}

const router = Router();

/**
 * May this person see students here?
 *
 * On the platform the permission decides, so an institute's custom role can
 * take the roster away from a teacher — or give it to someone who is not one.
 * In the existing system it is the role, as it always was.
 */
async function mayReadStudents(req: AuthRequest, ...also: string[]): Promise<boolean> {
  if (serviceRealm() === 'platform') return staffHolds(req, 'students.read', ...also);
  return req.user?.role === 'teacher' || req.user?.role === 'admin';
}

/** `page` and `limit` as numbers; on the platform, within bounds (at most 200 rows). */
function paging(query: Request['query']): { page: number; limit: number } {
  const page = Number(query.page ?? 1);
  const limit = Number(query.limit ?? 50);
  if (serviceRealm() !== 'platform') return { page, limit };
  return { page: Math.max(1, Math.floor(page) || 1), limit: Math.min(200, Math.max(1, Math.floor(limit) || 50)) };
}

// ── AI Content Generator (PPT / Question Paper / future tools) ──────────────
// Unified endpoint; an optional uploaded file (PDF/PPTX/DOCX/image) routes
// through the Vision/extraction pipeline. Teachers & admins only.
// Starting AI work needs the `ai` module and counts one generation against the
// plan (core/subscriptions/usage; refunded if it fails). Reading, exporting,
// cancelling or deleting what was already generated needs neither: an
// organization that downgrades keeps its own content.
const aiGuards = [authMiddleware, requireModule('ai'), requireStaffPermission('ai.generate'), aiLimiter, meterRequest('aiGenerationsMonthly')];
// Multer errors (unsupported type, >25MB) otherwise fall through to Express's
// default HTML error page — the app can't parse that. Convert to clean 400 JSON
// so the teacher sees the actual reason instead of a generic "Generation failed".
const aiUpload = (req: Request, res: Response, next: (err?: any) => void) => {
  uploadAiContent.single('file')(req as any, res as any, (err: any) => {
    if (err) {
      return res.status(400).json({ success: false, message: err?.message || 'File upload was rejected.' });
    }
    next();
  });
};
router.post('/ai/generate', ...aiGuards, aiUpload, aiContentGenerate);
router.get('/ai/history', authMiddleware, requireStaffPermission('ai.read'), aiContentListHistory);
router.get('/ai/history/:id', authMiddleware, requireStaffPermission('ai.read'), aiContentGetHistory);
router.delete('/ai/history/:id', authMiddleware, requireStaffPermission('ai.generate'), aiContentDeleteHistory);
router.post('/ai/history/:id/regenerate', ...aiGuards, aiContentRegenerate);
router.post('/ai/history/:id/cancel', authMiddleware, requireStaffPermission('ai.generate'), aiContentCancel);
router.post('/ai/history/:id/export-pdf', authMiddleware, requireStaffPermission('ai.read'), aiContentExportPdf);
// Two-phase ppt: approve the (edited) Lecture Blueprint → phase-2 generation.
// NOT behind aiLimiter — approving doesn't start a fresh AI planning run.
// Phase 2 of a generation already counted at /ai/generate: the module, not a second unit.
router.post('/ai/history/:id/blueprint/approve', authMiddleware, requireModule('ai'), requireStaffPermission('ai.generate'), aiContentApproveBlueprint);
// Reusable lecture-structure templates.
router.get('/ai/blueprint-templates', authMiddleware, requireStaffPermission('exams.read'), aiListBlueprintTemplates);
router.post('/ai/blueprint-templates', authMiddleware, requireStaffPermission('exams.create'), aiSaveBlueprintTemplate);
router.delete('/ai/blueprint-templates/:id', authMiddleware, requireStaffPermission('exams.delete'), aiDeleteBlueprintTemplate);

// GET - Teacher profile (read-only)
router.get('/profile', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    if (req.user?.role !== 'teacher') {
      return res.status(403).json({ error: 'Access denied' });
    }

    const teacher = await User.findById(req.user._id)
      .select(`${accountFields()} -passwordResetToken -passwordResetExpires`)
      .lean();

    return res.json(teacher);
  } catch (error) {
    console.error('Error fetching teacher profile:', error);
    return res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// GET - Batches assigned to teacher with student counts
router.get('/batches', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    if (!(await mayReadStudents(req))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Get batches from exams created by this teacher
    const examBatches = await Exam.distinct('batch', { createdBy: req.user._id });

    // Also include batches that actually exist on students, so pickers work
    // even before the teacher has created any batch-scoped exam.
    //
    // Scoped by organization explicitly: the tenancy plugin filters reads only
    // under `enforce`, and a `distinct` over every student in a shared database
    // returns other institutes' batch names straight into this teacher's
    // picker. No-op where there is no context.
    const studentBatches = await User.distinct('batch', {
      role: 'student',
      status: 'approved',
      ...tenantScope(),
      ...INSTITUTE_ACCOUNT_CLAUSE,
    });

    // Also include the teacher's own batch if assigned.
    // 'All Batches' is a placeholder, never a real batch.
    const teacherBatch = req.user.batch;
    const allBatches = [
      ...new Set([...examBatches, ...studentBatches, teacherBatch]
        .filter((b) => b && b !== 'All Batches')),
    ];

    // Get student counts per batch
    const batchData = await Promise.all(
      allBatches.map(async (batch) => {
        const studentCount = await User.countDocuments({
          role: 'student',
          batch,
          status: 'approved',
          ...tenantScope(),
          ...INSTITUTE_ACCOUNT_CLAUSE,
        });
        
        const examCount = await Exam.countDocuments({ 
          createdBy: req.user!._id, 
          batch 
        });

        return {
          name: batch,
          studentCount,
          examCount
        };
      })
    );

    return res.json({ batches: batchData });
  } catch (error) {
    console.error('Error fetching batches:', error);
    return res.status(500).json({ error: 'Failed to fetch batches' });
  }
});

// GET - Students in assigned batches (read-only)
router.get('/students', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    if (!(await mayReadStudents(req))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const { batch, classLevel, search } = req.query;
    // A caller that asks for no page gets everyone. The 50 it used to get
    // looked like the whole class: students past it could not be picked for a
    // test or given marks. (The platform keeps its bounded pages.)
    const everyone =
      serviceRealm() !== 'platform' && req.query.limit === undefined && req.query.page === undefined;
    const { page, limit } = everyone ? { page: 1, limit: 0 } : paging(req.query);

    const filter: any = {
      role: 'student',
      status: 'approved',
      ...INSTITUTE_ACCOUNT_CLAUSE,
    };

    // Note: students are intentionally NOT restricted to batches derived from
    // the teacher's exams — creating one batch-scoped exam must not hide the
    // rest of the roster from rosters/marks/assignment screens.

    // Apply additional filters
    // If batch param is provided, filter by that specific batch
    if (batch) {
      filter.batch = batch;
    }
    // Match every stored representation: callers send the bare digit ("11")
    // while User.classLevel holds the label form ("Class 11"). An exact match
    // silently returned zero students.
    if (classLevel) filter.classLevel = { $in: buildClassVariants(classLevel) };
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } }
      ];
    }

    const skip = (page - 1) * limit;

    const [students, total] = await Promise.all([
      User.find(filter)
        .select('name email classLevel batch phone createdAt profileImage')
        .sort({ name: 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      User.countDocuments(filter)
    ]);

    return res.json({
      students,
      total,
      page,
      totalPages: everyone ? 1 : Math.ceil(total / limit)
    });
  } catch (error) {
    console.error('Error fetching students:', error);
    return res.status(500).json({ error: 'Failed to fetch students' });
  }
});

// GET - Dashboard stats for teacher
router.get('/dashboard-stats', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    if (req.user?.role !== 'teacher') {
      return res.status(403).json({ error: 'Access denied' });
    }

    const teacherId = req.user._id;
    const teacherBatch = req.user.batch;

    // Parallel fetch all stats
    const [
      totalExams,
      publishedExams,
      totalLectures,
      publishedLectures,
      pendingDoubts,
      resolvedDoubts,
      studentCount,
      recentAttempts
    ] = await Promise.all([
      Exam.countDocuments({ createdBy: teacherId }),
      Exam.countDocuments({ createdBy: teacherId, isPublished: true }),
      Lecture.countDocuments({ instructor: teacherId }),
      Lecture.countDocuments({ instructor: teacherId, status: 'published' }),
      Doubt.countDocuments({ $or: [{ teacher: teacherId }, { batch: teacherBatch }], status: 'pending' }),
      Doubt.countDocuments({ teacher: teacherId, status: 'resolved' }),
      User.countDocuments({ role: 'student', batch: teacherBatch, status: 'approved', ...INSTITUTE_ACCOUNT_CLAUSE }),
      Attempt.find({ /* we'd need exam filter */ })
        .sort({ createdAt: -1 })
        .limit(5)
        .populate('userId', 'name profileImage')
        .populate('examId', 'title')
        .lean()
    ]);

    return res.json({
      exams: { total: totalExams, published: publishedExams },
      lectures: { total: totalLectures, published: publishedLectures },
      doubts: { pending: pendingDoubts, resolved: resolvedDoubts },
      studentCount,
      recentAttempts
    });
  } catch (error) {
    console.error('Error fetching dashboard stats:', error);
    return res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// GET - Performance reports for teacher's students
router.get('/performance', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    if (!(await mayReadStudents(req, 'results.read'))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const { batch, examId } = req.query;
    return res.json(
      await performanceOf({
        teacherId: req.user!._id,
        batch: typeof batch === 'string' && batch ? batch : undefined,
        examId: typeof examId === 'string' && examId ? examId : undefined,
        ...paging(req.query),
      }),
    );
  } catch (error) {
    console.error('Error fetching performance:', error);
    return res.status(500).json({ error: 'Failed to fetch performance data' });
  }
});

// GET - Detailed student report with chapter-wise accuracy
router.get('/student-report/:studentId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    if (!(await mayReadStudents(req, 'results.read'))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const { studentId } = req.params;
    // A report about a STUDENT: another account's id is not found here.
    const student = isValidObjectId(studentId)
      ? await User.findOne({ _id: studentId, role: 'student' })
          .select('name email phone classLevel batch profileImage')
          .lean()
      : null;
    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }
    return res.json({ student, ...(await studentReport(req.user!._id, studentId)) });
  } catch (error) {
    console.error('Error fetching student report:', error);
    return res.status(500).json({ error: 'Failed to fetch student report' });
  }
});

export default router;
