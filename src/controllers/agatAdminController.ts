/* eslint-disable @typescript-eslint/no-explicit-any -- question documents from two banks of different shapes */
import { Request, Response } from 'express';
import { createMixedPaper } from '../services/scholarshipService';
import {
  PaperValidationError,
  parsePaperDraft,
  readQuestionFilters,
} from '../services/agat/paperRules';
import {
  checkRandomPool,
  questionDetail,
  searchQuestions,
  sourcesOverview,
} from '../services/agat/questionPool';
import {
  AgatError,
  listPapersForAdmin,
  recordOfferShared,
  resultsForTest,
  saveOffer,
} from '../services/agat/agatResults';
import { pipelineBankEnabled } from '../services/questionBank/pipelineBank';

/**
 * The redesigned AGAT builder (website: /admin/scholarship-tests). Mounted in
 * scholarshipRoutes; every route names its permission there.
 */

const actorOf = (req: Request) => {
  const user = (
    req as Request & { user?: { id?: string; _id?: unknown; name?: string } }
  ).user;
  return {
    id: user?.id ? String(user.id) : user?._id ? String(user._id) : undefined,
    name: user?.name,
  };
};

function fail(res: Response, err: unknown, fallback: string) {
  if (err instanceof PaperValidationError) {
    return res.status(400).json({
      message: err.message,
      code: 'AGAT_VALIDATION',
      errors: err.errors,
    });
  }
  if (err instanceof AgatError)
    return res
      .status(err.status)
      .json({ message: err.message, code: err.code });
  const e = err as { status?: number; code?: string; message?: string };
  const status =
    Number(e?.status) >= 400 && Number(e?.status) < 600
      ? Number(e.status)
      : 500;
  if (status >= 500) console.error(`[agat] ${fallback}:`, e?.message || err);
  return res.status(status).json({
    message: status >= 500 && !e?.status ? fallback : e?.message || fallback,
    ...(e?.code ? { code: e.code } : {}),
  });
}

const noStore = (res: Response) => res.set('Cache-Control', 'no-store');

/** GET /papers — every active paper with its counts and whether it can start. */
export async function listPapersCtrl(_req: Request, res: Response) {
  try {
    noStore(res);
    res.json(await listPapersForAdmin());
  } catch (err) {
    fail(res, err, 'Failed to load the tests');
  }
}

/** POST /papers — create a paper from the redesigned builder. */
export async function createPaperCtrl(req: Request, res: Response) {
  try {
    const test = await createMixedPaper(req.body, actorOf(req));
    res.status(201).json(test);
  } catch (err) {
    fail(res, err, 'Failed to create the test');
  }
}

/** GET /question-sources — what each bank holds per class collection (boards, subjects). */
export async function questionSourcesCtrl(_req: Request, res: Response) {
  try {
    res.json(await sourcesOverview());
  } catch (err) {
    fail(res, err, 'Failed to read the question banks');
  }
}

/** GET /questions?bank=&classLevel=&board=&subject=&chapter=&difficulty=&q=&page=&limit= */
export async function searchQuestionsCtrl(req: Request, res: Response) {
  try {
    const query = req.query as Record<string, unknown>;
    res.json(
      await searchQuestions(
        query.bank,
        query.classLevel,
        readQuestionFilters(query),
        query.page,
        query.limit,
      ),
    );
  } catch (err) {
    fail(res, err, 'Failed to search the questions');
  }
}

/** GET /questions/:bank/:classLevel/:id — one question in full, figure included. */
export async function questionDetailCtrl(req: Request, res: Response) {
  try {
    res.json(
      await questionDetail(
        req.params.bank,
        req.params.classLevel,
        req.params.id,
      ),
    );
  } catch (err) {
    fail(res, err, 'Failed to load the question');
  }
}

/** POST /question-pool/check — can this random paper be filled, per class? */
export async function checkPoolCtrl(req: Request, res: Response) {
  try {
    // Read through the same rules as creation, so "fits" here means "can be created".
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const parsed = parsePaperDraft(
      {
        testName: 'check',
        durationMins: 60,
        visibility: 'private',
        eligibleClasses: body.eligibleClasses,
        sections: body.sections,
        pool: body.pool,
        paperMode: 'random',
      },
      { pipelineEnabled: pipelineBankEnabled() },
    );
    res.json(
      await checkRandomPool({
        pool: parsed.pool,
        sections: parsed.sections,
        eligibleClasses: parsed.eligibleClasses,
      }),
    );
  } catch (err) {
    fail(res, err, 'Failed to check the question pool');
  }
}

/** GET /tests/:testId/results — the candidates, ranked, with their offers. */
export async function testResultsCtrl(req: Request, res: Response) {
  try {
    noStore(res);
    res.json(await resultsForTest(String(req.params.testId || '')));
  } catch (err) {
    fail(res, err, 'Failed to load the results');
  }
}

/** PUT /results/:attemptId/offer — save the scholarship and admission details (draft or approved). */
export async function saveOfferCtrl(req: Request, res: Response) {
  try {
    noStore(res);
    res.json(
      await saveOffer(
        String(req.params.attemptId || ''),
        req.body,
        actorOf(req),
      ),
    );
  } catch (err) {
    fail(res, err, 'Failed to save the scholarship details');
  }
}

/** POST /results/:attemptId/offer/shared — WhatsApp was opened with this result. */
export async function offerSharedCtrl(req: Request, res: Response) {
  try {
    noStore(res);
    res.json(
      await recordOfferShared(String(req.params.attemptId || ''), actorOf(req)),
    );
  } catch (err) {
    fail(res, err, 'Failed to record the message');
  }
}
