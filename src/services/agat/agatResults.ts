/* eslint-disable @typescript-eslint/no-explicit-any -- question documents from two banks of different shapes */
import { randomBytes } from 'crypto';
import { Types } from 'mongoose';
import ScholarshipAttempt from '../../models/ScholarshipAttempt';
import ScholarshipTest from '../../models/ScholarshipTest';
import { logAudit } from '../../utils/logger';
import { gradeScholarshipAttempt, isPastDeadline } from '../scholarshipService';
import { paperShortfalls } from '../agts/agtsService';
import { logLeadContact } from '../agts/leadService';
import { questionSourceOf } from '../questionBank/paperBank';
import {
  isMixedPaper,
  mixedQuestionCount,
  mixedSubjects,
  offerFigures,
  paperModeOf,
  parseOffer,
  percentOf,
  rankAttempts,
} from './paperRules';

/**
 * The AGAT builder's results screens and the scholarship offer.
 *
 * ── The offer (2026-12-21) ──────────────────────────────────────────────────
 * After a candidate submits, an admin reviews the result and MANUALLY decides
 * the scholarship (percentage and/or rupees on the tuition fee) and the
 * admission details (class, stream, batch, session, start date, timings,
 * valid-until, a note to the family). Nothing is decided automatically from
 * the score. Saving as a draft changes nothing a family can see. Approving:
 *   - publishes this one result (it gets its public result link), and
 *   - lets the admin send it: WhatsApp opens on the admin's device with the
 *     message filled in for the number the family registered; the admin
 *     presses Send there. Opening it is recorded (`sharedAt`, and the lead's
 *     contact log when the attempt has a lead).
 * The shared result page shows the approved offer (paperRules.publicOffer).
 *
 * Staff only: candidate data needs `enquiries.manage` (the routes say so).
 */

export class AgatError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AgatError';
  }
}

interface Actor {
  id?: string;
  name?: string;
}

const ATTEMPT_ID = /^[A-Z0-9-]{6,40}$/i;

function frontendBase(): string {
  const configured =
    process.env.FRONTEND_URL ||
    process.env.PUBLIC_FRONTEND_URL ||
    process.env.CLIENT_URL;
  const fallback =
    process.env.NODE_ENV === 'production'
      ? 'https://abhigyangurukul.com'
      : 'http://localhost:5173';
  return (configured || fallback).replace(/\/$/, '');
}

export const resultLinkFor = (token: string) =>
  `${frontendBase()}/agat/result?token=${encodeURIComponent(token)}`;

async function findTest(testId: string) {
  if (!Types.ObjectId.isValid(testId) || !/^[a-f0-9]{24}$/i.test(testId))
    throw new AgatError(404, 'AGAT_TEST_NOT_FOUND', 'Test not found');
  const test: any = await ScholarshipTest.findById(testId).lean();
  if (!test) throw new AgatError(404, 'AGAT_TEST_NOT_FOUND', 'Test not found');
  return test;
}

/** Attempts of a paper: by its id, or (records from before ids were stored) by its link. */
function attemptsOfTestFilter(test: any) {
  const or: Record<string, unknown>[] = [
    { scholarshipTestId: String(test._id) },
  ];
  if (test.shareLink)
    or.push({
      scholarshipShareLink: test.shareLink,
      scholarshipTestId: { $in: ['', null] },
    });
  return { $or: or };
}

function paperSummary(test: any) {
  const mixed = isMixedPaper(test);
  const subjects = mixed ? mixedSubjects(test) : test.subjects || [];
  return {
    _id: String(test._id),
    testName: test.testName || '',
    description: test.description || '',
    eligibleClasses: test.eligibleClasses || [],
    subjects,
    durationMins: test.durationMins || 60,
    questionCount: mixed
      ? mixedQuestionCount(test)
      : (test.questionsPerSubject || 15) * subjects.length,
    visibility: test.visibility === 'private' ? 'private' : 'public',
    paperMode: paperModeOf(test),
    questionSource: mixed ? null : questionSourceOf(test),
    pool:
      mixed && test.pool
        ? {
            banks: test.pool.banks || [],
            boards: test.pool.boards || [],
            classes: test.pool.classes || [],
          }
        : null,
    sections: mixed ? test.sections || [] : null,
    shuffleQuestions: test.shuffleQuestions !== false,
    banksUsed: mixed
      ? [
          ...new Set<string>(
            paperModeOf(test) === 'fixed'
              ? (test.fixedQuestions || []).map((q: any) => q.bank)
              : test.pool?.banks || [],
          ),
        ]
      : [questionSourceOf(test)],
    isActive: test.isActive !== false,
    createdAt: test.createdAt,
    createdByName: test.createdByName || '',
  };
}

/**
 * Every active paper for the builder's list, with how many candidates started,
 * submitted, were approved and were sent their result, and whether it can
 * start now.
 */
export async function listPapersForAdmin() {
  const tests: any[] = await ScholarshipTest.find({ isActive: true })
    .sort({ createdAt: -1 })
    .limit(300)
    .lean();
  const ids = tests.map((t) => String(t._id));
  const links = tests.map((t) => t.shareLink).filter(Boolean);
  const attempts: any[] = ids.length
    ? await ScholarshipAttempt.find({
        $or: [
          { scholarshipTestId: { $in: ids } },
          { scholarshipShareLink: { $in: links } },
        ],
      })
        .select(
          'scholarshipTestId scholarshipShareLink status startedAt durationMins scholarshipOffer.status scholarshipOffer.sharedAt',
        )
        .lean()
    : [];
  const byLink = new Map(
    tests.filter((t) => t.shareLink).map((t) => [t.shareLink, String(t._id)]),
  );
  const counts = new Map<
    string,
    { started: number; submitted: number; approved: number; shared: number }
  >();
  for (const a of attempts) {
    const id = a.scholarshipTestId || byLink.get(a.scholarshipShareLink) || '';
    if (!id) continue;
    const c = counts.get(id) || {
      started: 0,
      submitted: 0,
      approved: 0,
      shared: 0,
    };
    c.started++;
    if (a.status === 'submitted' || isPastDeadline(a)) c.submitted++;
    if (a.scholarshipOffer?.status === 'approved') c.approved++;
    if (a.scholarshipOffer?.sharedAt) c.shared++;
    counts.set(id, c);
  }
  const out = [];
  for (const test of tests) {
    const reasons = await paperShortfalls(test).catch(() => [
      'Could not check the question bank',
    ]);
    const c = counts.get(String(test._id)) || {
      started: 0,
      submitted: 0,
      approved: 0,
      shared: 0,
    };
    out.push({
      ...paperSummary(test),
      counts: { ...c, toReview: Math.max(0, c.submitted - c.approved) },
      canStart: reasons.length === 0,
      problems: reasons,
    });
  }
  return { tests: out };
}

function offerView(offer: any) {
  if (!offer) return null;
  const f = offerFigures(offer);
  return {
    status: offer.status === 'approved' ? 'approved' : 'draft',
    scholarshipPercent: f.percent,
    scholarshipAmount:
      typeof offer.scholarshipAmount === 'number'
        ? offer.scholarshipAmount
        : null,
    tuitionFee: f.fee,
    computedAmount: f.amount,
    payable: f.payable,
    admissionClass:
      typeof offer.admissionClass === 'number' ? offer.admissionClass : null,
    stream: offer.stream || '',
    batch: offer.batch || '',
    session: offer.session || '',
    classStartDate: offer.classStartDate || '',
    classTimings: offer.classTimings || '',
    validUntil: offer.validUntil || '',
    familyNote: offer.familyNote || '',
    staffNote: offer.staffNote || '',
    updatedByName: offer.updatedByName || '',
    updatedAt: offer.updatedAt || null,
    approvedByName: offer.approvedByName || '',
    approvedAt: offer.approvedAt || null,
    sharedAt: offer.sharedAt || null,
    sharedByName: offer.sharedByName || '',
    shareCount: Number(offer.shareCount) || 0,
  };
}

const RESULT_FIELDS =
  'attemptId name phone phoneNormalized classLevel status startedAt submittedAt durationMins totalScore maxScore ' +
  'resultPublished resultPublicToken scoring submitReason autoSubmitted leadId scholarshipOffer batch program answers.isCorrect answers.chosenOptionId answers.textAnswer questions';

/** Grade, once, a submitted attempt that was never graded (older clients submitted without grading). */
async function gradeIfNeeded(rows: any[]) {
  const ungraded = rows
    .filter((a) => a.status === 'submitted' && !(Number(a.maxScore) > 0))
    .slice(0, 100);
  for (const a of ungraded) {
    try {
      const g = await gradeScholarshipAttempt(a.attemptId);
      a.totalScore = g.totalScore;
      a.maxScore = g.maxScore;
    } catch (err) {
      console.warn(
        '[agat] grading failed for',
        a.attemptId,
        (err as Error)?.message,
      );
    }
  }
}

/** One paper's candidates, ranked, with each one's offer. */
export async function resultsForTest(testId: string) {
  const test = await findTest(testId);
  const rows: any[] = await ScholarshipAttempt.find(attemptsOfTestFilter(test))
    .select(RESULT_FIELDS)
    .sort({ submittedAt: -1, startedAt: -1 })
    .limit(2000)
    .lean();
  await gradeIfNeeded(rows);

  const shaped = rows.map((a) => {
    const finished = a.status === 'submitted';
    const expired = !finished && isPastDeadline(a);
    const max = Number(a.maxScore) || 0;
    const score = Number(a.totalScore) || 0;
    const answers = Array.isArray(a.answers) ? a.answers : [];
    const answered = answers.filter(
      (x: any) => x?.chosenOptionId || String(x?.textAnswer || '').trim(),
    ).length;
    const correct =
      a.scoring?.correct ??
      answers.filter((x: any) => x?.isCorrect === true).length;
    const total = Array.isArray(a.questions) ? a.questions.length : 0;
    return {
      attemptId: a.attemptId,
      name: a.name || '',
      phone:
        a.phoneNormalized ||
        String(a.phone || '')
          .replace(/\D/g, '')
          .slice(-10),
      classLevel: a.classLevel,
      status: finished ? 'submitted' : expired ? 'expired' : 'in-progress',
      startedAt: a.startedAt || null,
      submittedAt: a.submittedAt || null,
      score,
      maxScore: max,
      percentage: finished
        ? typeof a.scoring?.percentage === 'number'
          ? Math.round(a.scoring.percentage * 10) / 10
          : percentOf(score, max)
        : null,
      correct: finished ? correct : null,
      incorrect: finished
        ? (a.scoring?.incorrect ?? Math.max(0, answered - correct))
        : null,
      skipped: finished
        ? (a.scoring?.skipped ?? Math.max(0, total - answered))
        : null,
      questionCount: total,
      timeTakenSec:
        a.scoring?.timeTakenSec ??
        (finished && a.startedAt && a.submittedAt
          ? Math.max(
              0,
              Math.round(
                (new Date(a.submittedAt).getTime() -
                  new Date(a.startedAt).getTime()) /
                  1000,
              ),
            )
          : null),
      autoSubmitted: Boolean(a.autoSubmitted),
      submitReason: a.submitReason || '',
      resultPublished: Boolean(a.resultPublished),
      resultLink:
        a.resultPublished && a.resultPublicToken
          ? resultLinkFor(a.resultPublicToken)
          : '',
      hasLead: Boolean(a.leadId),
      offer: offerView(a.scholarshipOffer),
    };
  });

  const ranks = rankAttempts(
    shaped.map((r) => ({
      attemptId: r.attemptId,
      classLevel: r.classLevel,
      submitted: r.status === 'submitted',
      percentage: r.percentage ?? 0,
      score: r.score,
    })),
  );
  const attempts = shaped.map((r) => ({
    ...r,
    ...(ranks.get(r.attemptId) || {
      rank: null,
      of: null,
      classRank: null,
      classOf: null,
    }),
  }));

  const submitted = attempts.filter((a) => a.status === 'submitted');
  const pcts = submitted.map((a) => a.percentage || 0);
  const stats = {
    started: attempts.length,
    submitted: submitted.length,
    inProgress: attempts.filter((a) => a.status === 'in-progress').length,
    notFinished: attempts.filter((a) => a.status === 'expired').length,
    averagePercent: pcts.length
      ? Math.round((pcts.reduce((s, p) => s + p, 0) / pcts.length) * 10) / 10
      : null,
    highestPercent: pcts.length ? Math.max(...pcts) : null,
    approved: submitted.filter((a) => a.offer?.status === 'approved').length,
    shared: submitted.filter((a) => a.offer?.sharedAt).length,
    toReview: submitted.filter((a) => a.offer?.status !== 'approved').length,
  };
  return {
    test: { ...paperSummary(test), shareLink: test.shareLink || '' },
    stats,
    attempts,
  };
}

async function loadAttempt(attemptId: string) {
  const id = String(attemptId || '').slice(0, 40);
  if (!ATTEMPT_ID.test(id))
    throw new AgatError(404, 'AGAT_ATTEMPT_NOT_FOUND', 'Attempt not found');
  const attempt = await ScholarshipAttempt.findOne({ attemptId: id });
  if (!attempt)
    throw new AgatError(404, 'AGAT_ATTEMPT_NOT_FOUND', 'Attempt not found');
  return attempt;
}

/**
 * Save the scholarship and admission details for one result — as a draft, or
 * approved. Approving publishes this result (and only this one).
 */
export async function saveOffer(
  attemptId: string,
  body: unknown,
  actor: Actor,
) {
  const attempt: any = await loadAttempt(attemptId);
  if (attempt.status !== 'submitted') {
    throw new AgatError(
      409,
      'AGAT_NOT_SUBMITTED',
      'This student has not submitted the test yet.',
    );
  }
  const input = parseOffer(body);
  const now = new Date();
  const before =
    attempt.scholarshipOffer?.toObject?.() ?? attempt.scholarshipOffer ?? {};
  const approving = input.decision === 'approved';

  if (approving && !(Number(attempt.maxScore) > 0)) {
    await gradeScholarshipAttempt(attempt.attemptId);
  }

  const { decision, ...fields } = input;
  const offer = {
    ...fields,
    status: decision,
    updatedBy: actor.id ? String(actor.id) : '',
    updatedByName: actor.name || '',
    updatedAt: now,
    approvedBy: approving ? (actor.id ? String(actor.id) : '') : '',
    approvedByName: approving ? actor.name || '' : '',
    approvedAt: approving
      ? before.status === 'approved' && before.approvedAt
        ? before.approvedAt
        : now
      : null,
    sharedAt: before.sharedAt || null,
    sharedBy: before.sharedBy || '',
    sharedByName: before.sharedByName || '',
    shareCount: Number(before.shareCount) || 0,
  };

  const set: Record<string, unknown> = { scholarshipOffer: offer };
  // The batch is also the attempt's own batch (the AGAT Results page shows it).
  if (fields.batch && fields.batch !== attempt.batch) {
    set.batch = fields.batch;
    set.batchAssignedAt = now;
    set.batchAssignedBy = actor.name || 'admin';
  }
  if (approving) {
    set.resultPublished = true;
    if (!attempt.resultPublicToken)
      set.resultPublicToken = randomBytes(20).toString('hex');
  }
  await ScholarshipAttempt.updateOne({ _id: attempt._id }, { $set: set });
  await logAudit(
    actor.id,
    approving ? 'agat.offer.approve' : 'agat.offer.save',
    attempt.attemptId,
    {
      scholarshipPercent: fields.scholarshipPercent,
      scholarshipAmount: fields.scholarshipAmount,
      admissionClass: fields.admissionClass,
    },
  );

  const token =
    (set.resultPublicToken as string) || attempt.resultPublicToken || '';
  const published = approving || Boolean(attempt.resultPublished);
  return {
    attemptId: attempt.attemptId,
    offer: offerView(offer),
    resultPublished: published,
    resultLink: published && token ? resultLinkFor(token) : '',
  };
}

/**
 * Record that the admin opened WhatsApp with this result for the family.
 * Only an approved offer can be sent.
 */
export async function recordOfferShared(attemptId: string, actor: Actor) {
  const attempt: any = await loadAttempt(attemptId);
  if (attempt.scholarshipOffer?.status !== 'approved') {
    throw new AgatError(
      409,
      'AGAT_OFFER_NOT_APPROVED',
      'Approve the scholarship and admission details before sending them.',
    );
  }
  const now = new Date();
  await ScholarshipAttempt.updateOne(
    { _id: attempt._id },
    {
      $set: {
        'scholarshipOffer.sharedAt': now,
        'scholarshipOffer.sharedBy': actor.id ? String(actor.id) : '',
        'scholarshipOffer.sharedByName': actor.name || '',
      },
      $inc: { 'scholarshipOffer.shareCount': 1 },
    },
  );
  if (attempt.leadId) {
    // The admissions desk sees it in the family's contact history.
    await logLeadContact(
      String(attempt.leadId),
      'whatsapp',
      actor,
      'AGAT result & scholarship',
    ).catch((err) =>
      console.warn(
        '[agat] could not log the contact on the lead:',
        err?.message,
      ),
    );
  }
  await logAudit(actor.id, 'agat.offer.shared', attempt.attemptId, {
    channel: 'whatsapp',
  });
  return {
    attemptId: attempt.attemptId,
    sharedAt: now,
    shareCount: (Number(attempt.scholarshipOffer?.shareCount) || 0) + 1,
  };
}
