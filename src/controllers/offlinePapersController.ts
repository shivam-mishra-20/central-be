/** Question papers of offline tests: upload, remove, open, and the list of tests that have one. */

import type { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import multer, { MulterError } from 'multer';
import { preservingTenantContextOn } from '../core/tenancy/requestContext';
import { isStaffAccount } from '../middlewares/requirePermission';
import TestResult from '../models/TestResult';
import { isActiveStaff } from '../services/community/communityPeople';
import { canManageTest } from '../services/offlineTests/access';
import { listPapers, parseListParams } from '../services/offlineTests/adminList';
import { CheckingError } from '../services/offlineTests/checking';
import {
  PAPER_MAX_BYTES,
  paperLink,
  paperTestNotFound,
  removePaper,
  savePaper,
} from '../services/offlineTests/questionPaper';
import { pdfFileFilter } from '../utils/uploadFileTypes';
import { actorOf, namesOf } from './offlineChecksController';

type StaffRequest = Request & {
  user?: { id?: string; role?: string };
  file?: Express.Multer.File;
};

const upload = preservingTenantContextOn(
  multer({
    storage: multer.memoryStorage(),
    // multer refuses a file that reaches its limit, so a paper of exactly the
    // allowed size needs one byte more.
    limits: { fileSize: PAPER_MAX_BYTES + 1, files: 1 },
    fileFilter: pdfFileFilter,
    // Names in Hindi arrive whole. Newer than the type definitions.
    ...{ defParamCharset: 'utf8' },
  }),
);

function testIdOf(req: Request): string {
  const id = String(req.params.id || '');
  if (!mongoose.isValidObjectId(id)) throw paperTestNotFound();
  return id;
}

function answer(
  what: string,
  work: (req: StaffRequest, res: Response) => Promise<unknown>,
) {
  return async (req: Request, res: Response) => {
    try {
      await work(req as StaffRequest, res);
    } catch (error) {
      if (error instanceof CheckingError) {
        res
          .status(error.status)
          .json({ message: error.message, code: error.code });
        return;
      }
      console.error(`[offlinePapers] could not ${what}:`, error);
      res.status(500).json({ message: `Could not ${what}. Please try again.` });
    }
  };
}

/** A route guard: goes on, or answers with what `check` throws. */
function guard(check: (req: StaffRequest) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) =>
    answer('check your access', async (staffReq) => {
      await check(staffReq);
      next();
    })(req, res);
}

/** Every active teacher and admin of the organization, and nobody else. */
export const requireActiveStaff = guard(async ({ user }) => {
  if (isStaffAccount(user) && (await isActiveStaff(String(user?.id)))) return;
  throw new CheckingError(
    403,
    'PERMISSION_DENIED',
    'You do not have permission to do this.',
  );
});

/** Whoever may edit the test may change its paper. Asked before the file is read. */
export const requireOwnTest = guard(async (req) => {
  const id = testIdOf(req);
  const test = await TestResult.findById(id).select('createdBy').lean();
  if (!test) throw paperTestNotFound();
  if (!canManageTest(req.user, test)) {
    throw new CheckingError(
      403,
      'NOT_TEST_OWNER',
      'Only the teacher who created this test, or an admin, can change its question paper.',
    );
  }
});

/** The PDF of an upload, with a clear answer when it is too large or of another kind. */
export function onePdf(req: Request, res: Response, next: NextFunction) {
  upload.single('file')(req, res, (error: unknown) => {
    if (!error) return next();
    if (error instanceof MulterError && error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        message: 'This PDF is over 20 MB. Please choose a smaller one.',
        code: 'FILE_TOO_LARGE',
      });
    }
    if (error instanceof MulterError || !/PDF/.test(String(error))) {
      return res.status(400).json({
        message: 'The file did not arrive. Please try again.',
        code: 'BAD_UPLOAD',
      });
    }
    return res.status(422).json({
      message: 'This file is not a PDF. Please choose a PDF file.',
      code: 'NOT_A_PDF',
    });
  });
}

export const putPaper = answer(
  'save the question paper',
  async (req, res) => {
    if (!req.file) {
      throw new CheckingError(400, 'NO_FILE', 'Please choose a PDF file.');
    }
    const questionPaper = await savePaper(
      req.params.id,
      req.file,
      await actorOf(req),
    );
    res.json({ questionPaper });
  },
);

export const deletePaper = answer(
  'remove the question paper',
  async (req, res) => {
    await removePaper(req.params.id);
    res.json({ questionPaper: null });
  },
);

/** `?save=1` answers with a link that saves the file instead of showing it. */
export const getPaperLink = answer(
  'open the question paper',
  async (req, res) => {
    const link = await paperLink(testIdOf(req), req.query.save === '1');
    res.setHeader('Cache-Control', 'no-store');
    res.json(link);
  },
);

export const getPapers = answer('load the question papers', async (req, res) => {
  res.json(
    await listPapers(
      parseListParams(req.query as Record<string, unknown>),
      namesOf,
    ),
  );
});
