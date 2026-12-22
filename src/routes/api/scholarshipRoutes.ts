import { Router } from 'express';
import {
  createAttemptCtrl,
  getAttemptCtrl,
  saveAnswerCtrl,
  submitTestCtrl,
  getResultsCtrl,
  publishResultsCtrl,
  createTestCtrl,
  getTestsCtrl,
  getTestCtrl,
  deleteTestCtrl,
  getShareLinkCtrl,
  getTestPreviewCtrl,
  getAttemptReviewCtrl,
  updateAttemptReviewCtrl,
  updateAttemptBatchCtrl,
  getAttemptPublicResultLinkCtrl,
  getPublicResultByTokenCtrl,
  getBankAvailabilityCtrl,
  setTestQuestionSourceCtrl,
  setTestVisibilityCtrl,
} from '../../controllers/scholarshipController';
import {
  checkPoolCtrl,
  createPaperCtrl,
  listPapersCtrl,
  offerSharedCtrl,
  questionDetailCtrl,
  questionSourcesCtrl,
  saveOfferCtrl,
  searchQuestionsCtrl,
  testResultsCtrl,
} from '../../controllers/agatAdminController';
import { authMiddleware, optionalAuthMiddleware } from '../../middlewares/authMiddleware';
import {
  requireStaffAnyPermission,
  requireStaffPermission,
} from '../../middlewares/requirePermission';
import { agtsRegisterLimiter } from '../../middlewares/rateLimiter';

/**
 * The pre-AGTS scholarship routes.
 *
 * The public flow now lives at /api/agts; these stay for attempts already in
 * flight on old clients, result links already shared, and the admin test
 * builder. Two fixes over the original wiring:
 *
 *  - Every staff route names a permission. They used to require only a login,
 *    so a STUDENT token could list every candidate's name and phone number,
 *    read answer keys through the preview, and create or delete tests.
 *    Candidate data needs `enquiries.manage` (admins, front desk); building
 *    tests needs the exam permissions a teacher already holds.
 *  - Creating an attempt is rate limited; it selects questions and writes a row.
 */
const router = Router();

// `enquiries.manage`, or a teacher an admin gave AGAT Tests to (core/rbac/adminFeatures.ts).
const candidates = [
  authMiddleware,
  requireStaffAnyPermission('enquiries.manage', 'feature:agat'),
];

// Public routes (no authentication required)
router.post('/attempts', agtsRegisterLimiter, createAttemptCtrl);
router.get('/attempts/:attemptId', getAttemptCtrl);
router.post('/attempts/:attemptId/answer', saveAnswerCtrl);
router.post('/attempts/:attemptId/submit', submitTestCtrl);
router.get('/public/results/:token', getPublicResultByTokenCtrl);

// Admin routes (authentication required)
router.get('/results', ...candidates, getResultsCtrl);
router.post('/results/publish', ...candidates, publishResultsCtrl);
router.get('/results/:attemptId/detail', ...candidates, getAttemptReviewCtrl);
router.patch('/results/:attemptId/review', ...candidates, updateAttemptReviewCtrl);
router.patch('/results/:attemptId/batch', ...candidates, updateAttemptBatchCtrl);
router.get('/results/:attemptId/public-link', ...candidates, getAttemptPublicResultLinkCtrl);

// Test Management routes
router.post('/tests', authMiddleware, requireStaffPermission('exams.create'), createTestCtrl);
// Declared before /tests/:testId so "bank-availability" is never read as a test id.
router.get('/tests/bank-availability', authMiddleware, requireStaffPermission('exams.create'), getBankAvailabilityCtrl);
router.patch('/tests/:testId/question-source', authMiddleware, requireStaffPermission('exams.create'), setTestQuestionSourceCtrl);
router.patch('/tests/:testId/visibility', authMiddleware, requireStaffPermission('exams.create'), setTestVisibilityCtrl);
// Public reads; a signed-in staff member (the test builder) also sees private papers.
router.get('/tests', optionalAuthMiddleware, getTestsCtrl);
router.get('/tests/:testId', optionalAuthMiddleware, getTestCtrl);
router.delete('/tests/:testId', authMiddleware, requireStaffPermission('exams.delete'), deleteTestCtrl);
router.get('/tests/:testId/share-link', authMiddleware, requireStaffPermission('exams.create'), getShareLinkCtrl);
// The preview returns the answer key.
router.get('/tests/:testId/preview', authMiddleware, requireStaffPermission('exams.create'), getTestPreviewCtrl);

// ── The redesigned AGAT builder (2026-12-21) ────────────────────────────────
// Papers that pick their questions from any bank, class collection and board,
// and the results screen where an admin approves a scholarship and admission
// details and sends them on WhatsApp (services/agat).
//
// Building papers reads answer keys: `exams.create`. Results and offers are
// candidate data (names, phone numbers): `enquiries.manage`, as above.
router.get('/papers', authMiddleware, requireStaffPermission('exams.create'), listPapersCtrl);
router.post('/papers', authMiddleware, requireStaffPermission('exams.create'), createPaperCtrl);
router.get('/question-sources', authMiddleware, requireStaffPermission('exams.create'), questionSourcesCtrl);
router.get('/questions', authMiddleware, requireStaffPermission('exams.create'), searchQuestionsCtrl);
router.get('/questions/:bank/:classLevel/:id', authMiddleware, requireStaffPermission('exams.create'), questionDetailCtrl);
router.post('/question-pool/check', authMiddleware, requireStaffPermission('exams.create'), checkPoolCtrl);
router.get('/tests/:testId/results', ...candidates, testResultsCtrl);
router.put('/results/:attemptId/offer', ...candidates, saveOfferCtrl);
router.post('/results/:attemptId/offer/shared', ...candidates, offerSharedCtrl);

export default router;
