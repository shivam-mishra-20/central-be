/**
 * The question paper of an offline test: one private PDF, staff only.
 *
 * ── The file and the record never disagree for long ─────────────────────────
 * A new file is stored first, then the test is pointed at it, and only then is
 * the old file deleted. If the test cannot be updated (it was deleted
 * meanwhile, the database refused), the new file is deleted again. Each change
 * of the record answers with the paper it replaced, so two people replacing at
 * once each clean up exactly one file.
 *
 * ── Links ───────────────────────────────────────────────────────────────────
 * Nobody is given the storage path. A reader asks for a link, which works for
 * ten minutes and names the file after the test.
 *
 * Who may do what is decided by the routes (offlineResultsRoutes.ts).
 */

import type { IQuestionPaper } from '../../models/TestResult';
import TestResult from '../../models/TestResult';
import {
  deleteTenantFile,
  putTenantFile,
  signedUrlForTenantPath,
} from '../../core/storage/storageService';
import { CheckingError, type Actor } from './checking';
import type { LeanTest } from './rules';

export const PAPER_MAX_BYTES = 20 * 1024 * 1024;
const LINK_MS = 10 * 60 * 1000;
const PDF = 'application/pdf';

type PaperHolder = { questionPaper?: IQuestionPaper | null };

/** What staff may know about a paper. The storage path is not part of it. */
export interface PresentedPaper {
  fileName: string;
  size: number;
  uploadedByName: string;
  uploadedAt: Date;
}

export function presentPaper(test: PaperHolder): PresentedPaper | null {
  const paper = test.questionPaper;
  if (!paper?.storagePath) return null;
  return {
    fileName: paper.fileName,
    size: paper.size,
    uploadedByName: paper.uploadedByName || '',
    uploadedAt: paper.uploadedAt,
  };
}

/**
 * Is this really a PDF? The header may follow a few stray bytes (readers allow
 * it in the first 1024), and every complete PDF has an end-of-file marker, so
 * a renamed file and a half-sent one are both refused.
 */
export function isPdf(bytes: Buffer): boolean {
  return (
    /%PDF-\d/.test(bytes.subarray(0, 1024).toString('latin1')) &&
    (bytes.includes('%%EOF') || bytes.includes('startxref'))
  );
}

/** The name the person knows the file by. React Native sends it percent-encoded, a browser does not. */
export function originalName(sent: string): string {
  let name = String(sent ?? '');
  try {
    name = decodeURIComponent(name);
  } catch {
    // A plain "50% test.pdf".
  }
  name = (name.split(/[\\/]/).pop() ?? '')
    .replace(/\p{C}/gu, '')
    .trim()
    .slice(-200);
  return name || 'Question paper.pdf';
}

/** "Class10_Physics_UnitTest3_2026-12-28.pdf" */
export function downloadName(
  test: Pick<LeanTest, 'class' | 'subject' | 'testName' | 'testDate'>,
): string {
  const word = (value: unknown) =>
    String(value ?? '').replace(/[^\p{L}\p{M}\p{N}-]+/gu, '');
  const bare = word(test.class);
  const parts = [
    /^\d/.test(bare) ? `Class${bare}` : bare,
    word(test.subject),
    word(test.testName).slice(0, 60),
    word(test.testDate),
  ].filter(Boolean);
  return `${parts.join('_') || 'QuestionPaper'}.pdf`;
}

function contentDisposition(kind: 'inline' | 'attachment', name: string) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * Delete a file nothing points at any more. The test is already right by now,
 * so a failure is not the caller's: it is logged with the path to clean up.
 */
export async function discardFile(storagePath: string | undefined) {
  if (!storagePath) return;
  for (let attempt = 1; ; attempt++) {
    try {
      await deleteTenantFile(storagePath);
      return;
    } catch (error) {
      if (attempt < 3) continue;
      console.error(
        `[offline-tests] left behind in storage: ${storagePath}`,
        (error as Error).message,
      );
      return;
    }
  }
}

export const paperTestNotFound = () =>
  new CheckingError(404, 'TEST_NOT_FOUND', 'Test not found');

/** Add the paper, or replace the one there is. */
export async function savePaper(
  testId: string,
  file: { buffer: Buffer; originalname: string },
  by: Actor,
): Promise<PresentedPaper> {
  if (!isPdf(file.buffer)) {
    throw new CheckingError(
      422,
      'NOT_A_PDF',
      'This file is not a PDF. Please choose a PDF file.',
    );
  }
  const fileName = originalName(file.originalname);
  const stored = await putTenantFile({
    buffer: file.buffer,
    fileName,
    contentType: PDF,
    module: 'offline-tests',
    entityId: testId,
  });
  const questionPaper: IQuestionPaper = {
    storagePath: stored.storagePath,
    fileName,
    size: stored.size,
    uploadedBy: by.id,
    uploadedByName: by.name,
    uploadedAt: new Date(),
  };

  let before: PaperHolder | null;
  try {
    before = await TestResult.findOneAndUpdate(
      { _id: testId },
      { $set: { questionPaper } },
    )
      .select('+questionPaper')
      .lean<PaperHolder | null>();
    if (!before) throw paperTestNotFound();
  } catch (error) {
    await discardFile(stored.storagePath);
    throw error;
  }
  await discardFile(before.questionPaper?.storagePath);
  return presentPaper({ questionPaper }) as PresentedPaper;
}

export async function removePaper(testId: string): Promise<void> {
  const before = await TestResult.findOneAndUpdate(
    { _id: testId },
    { $unset: { questionPaper: 1 } },
  )
    .select('+questionPaper')
    .lean<PaperHolder | null>();
  if (!before) throw paperTestNotFound();
  await discardFile(before.questionPaper?.storagePath);
}

/** Delete a test and the file it had. */
export async function deleteTestAndPaper(testId: unknown): Promise<void> {
  const gone = await TestResult.findOneAndDelete({ _id: testId })
    .select('+questionPaper')
    .lean<PaperHolder | null>();
  await discardFile(gone?.questionPaper?.storagePath);
}

export interface PaperLink {
  url: string;
  fileName: string;
  size: number;
  expiresAt: Date;
}

/** A link that shows the paper, or saves it with `save`. */
export async function paperLink(
  testId: string,
  save: boolean,
): Promise<PaperLink> {
  const test = await TestResult.findById(testId)
    .select('testName testDate class subject +questionPaper')
    .lean<(LeanTest & PaperHolder) | null>();
  if (!test) throw paperTestNotFound();
  const paper = test.questionPaper;
  if (!paper?.storagePath) {
    throw new CheckingError(
      404,
      'NO_QUESTION_PAPER',
      'This test has no question paper.',
    );
  }
  const fileName = downloadName(test);
  const expiresAt = new Date(Date.now() + LINK_MS);
  const url = await signedUrlForTenantPath(paper.storagePath, {
    ttlMs: LINK_MS,
    serveAs: {
      disposition: contentDisposition(save ? 'attachment' : 'inline', fileName),
      contentType: PDF,
    },
  });
  return { url, fileName, size: paper.size, expiresAt };
}
