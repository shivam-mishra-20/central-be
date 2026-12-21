/**
 * AGAT builder redesign: papers from any bank / class collection / board,
 * attempts that remember where each question came from, results with ranks,
 * and the scholarship + admission offer an admin approves and sends.
 *
 * The pure rules first, then the REAL /api/scholarship router over a real
 * socket (scheduleRouteHarness: real auth, real RBAC, in-memory models — no
 * database, no network, no pipeline bank).
 *
 *   npm run safety:agat
 */

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import { check, finish, section, seedUser, type TestUser } from './scheduleRouteHarness'; // first: it blanks .env
import http from 'http';
import type { AddressInfo } from 'net';
import mongoose from 'mongoose';
import { rowsIn, seed } from './memoryModels';
import {
  PaperValidationError,
  browseStages,
  cleanBoards,
  eligibleQuestionFilter,
  isPaperEligibleQuestion,
  mixedQuestionCount,
  mixedSubjects,
  offerFigures,
  parseOffer,
  parsePaperDraft,
  poolClassesFor,
  publicOffer,
  rankAttempts,
  subjectDisplay,
  subjectFacet,
  subjectKey,
} from '../../src/services/agat/paperRules';

const express = require('express');

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

function throwsFields(label: string, fn: () => unknown, fields: string[]): void {
  try {
    fn();
    check(label, false, 'did not throw');
  } catch (err) {
    const got = err instanceof PaperValidationError ? Object.keys(err.errors).sort() : [String((err as Error)?.message)];
    eq(label, got, [...fields].sort());
  }
}

// ── Pure rules ──────────────────────────────────────────────────────────────

const opt = (text: string, isCorrect = false) => ({ _id: new mongoose.Types.ObjectId(), text, isCorrect });

function eligibility(): void {
  section('Which questions a paper may use');
  const good = { type: 'mcq', options: [opt('a', true), opt('b')], isActive: true };
  check('a single-answer MCQ with two options is eligible', isPaperEligibleQuestion(good));
  check('isActive absent still counts as active', isPaperEligibleQuestion({ type: 'MCQ', options: [opt('a'), opt('b', true)] }));
  check('two correct options are refused', !isPaperEligibleQuestion({ ...good, options: [opt('a', true), opt('b', true)] }));
  check('no correct option is refused', !isPaperEligibleQuestion({ ...good, options: [opt('a'), opt('b')] }));
  check('one option is refused', !isPaperEligibleQuestion({ ...good, options: [opt('a', true)] }));
  check('a written question is refused', !isPaperEligibleQuestion({ ...good, type: 'short' }));
  check('an inactive question is refused', !isPaperEligibleQuestion({ ...good, isActive: false }));
  check('nothing is refused', !isPaperEligibleQuestion(null));

  const f: any = eligibleQuestionFilter({ boards: ['CBSE'], subjects: ['Maths'] }, { exact: true });
  check('the exact filter tests "one correct option" in the database', JSON.stringify(f).includes('"$expr"'));
  check('the plain filter leaves it to the reader', !JSON.stringify(eligibleQuestionFilter({})).includes('$expr'));
  const subjectClause = f.$and.find((c: any) => c.subject)?.subject.$in.map(String) || [];
  check('a subject matches its aliases', ['maths', 'mathematics', 'math'].every((s) => subjectClause.some((r: string) => r.includes(s))));

  const stages: any[] = browseStages({ boards: ['CBSE'] }, 0, 5000, { text: 1 });
  const limit = stages[1].$facet.items.find((s: any) => s.$limit).$limit;
  eq('a page is never larger than 100', limit, 100);
}

function subjectsAndBoards(): void {
  section('Subjects and boards');
  eq('Maths and Mathematics are one subject', [subjectKey('Maths'), subjectKey(' mathematics ')], ['mathematics', 'mathematics']);
  eq('shown as Mathematics', subjectDisplay('maths'), 'Mathematics');
  eq('other subjects keep their name', subjectDisplay('Physics'), 'Physics');
  eq('boards are cleaned and de-duplicated', cleanBoards(['CBSE', ' cbse ', 'ICSE', '', 42]), ['CBSE', 'ICSE', '42']);
  eq(
    'the subject facet merges aliases',
    subjectFacet([
      { _id: 'Maths', n: 3 },
      { _id: 'Mathematics', n: 2 },
      { _id: 'Science', n: 4 },
    ]),
    [
      { value: 'Mathematics', count: 5 },
      { value: 'Science', count: 4 },
    ],
  );
}

const ID = () => String(new mongoose.Types.ObjectId());

function draftRules(): void {
  section('Reading a paper from the builder');
  const base = { testName: 'Class 9 scholarship', eligibleClasses: [9], durationMins: 60, visibility: 'private' };
  throwsFields('everything missing is named', () => parsePaperDraft({}, { pipelineEnabled: true }), [
    'testName',
    'eligibleClasses',
    'durationMins',
    'visibility',
    'paperMode',
  ]);
  throwsFields('a fixed paper needs questions', () => parsePaperDraft({ ...base, paperMode: 'fixed', questions: [] }, { pipelineEnabled: true }), [
    'questions',
  ]);
  throwsFields(
    'a garbled question reference is refused',
    () => parsePaperDraft({ ...base, paperMode: 'fixed', questions: [{ id: 'x', bank: 'legacy', classLevel: 9 }] }, { pipelineEnabled: true }),
    ['questions'],
  );
  throwsFields(
    'pipeline questions are refused where that bank is off',
    () => parsePaperDraft({ ...base, paperMode: 'fixed', questions: [{ id: ID(), bank: 'pipeline', classLevel: 9 }] }, { pipelineEnabled: false }),
    ['questions'],
  );
  const id = ID();
  const fixed = parsePaperDraft(
    {
      ...base,
      eligibleClasses: [10, 9, 9, 13, '11'],
      paperMode: 'fixed',
      questions: [
        { id, bank: 'legacy', classLevel: 9 },
        { id, bank: 'legacy', classLevel: 9 },
      ],
      score: 100,
      orgId: 'other',
    },
    { pipelineEnabled: false },
  );
  eq('classes are cleaned and sorted; 13 is dropped', fixed.eligibleClasses, [9, 10, 11]);
  eq('a repeated question counts once', fixed.questions.length, 1);
  check('unknown fields set nothing', !('score' in fixed) && !('orgId' in fixed));
  eq('shuffling is on unless turned off', fixed.shuffleQuestions, true);

  throwsFields('a random paper needs subjects and a bank', () => parsePaperDraft({ ...base, paperMode: 'random' }, { pipelineEnabled: true }), [
    'sections',
    'pool',
  ]);
  throwsFields(
    'the same subject twice (by alias) is refused',
    () =>
      parsePaperDraft(
        { ...base, paperMode: 'random', sections: [{ subject: 'Maths', count: 5 }, { subject: 'Mathematics', count: 5 }], pool: { banks: ['legacy'] } },
        { pipelineEnabled: true },
      ),
    ['sections'],
  );
  const random = parsePaperDraft(
    {
      ...base,
      paperMode: 'random',
      sections: [{ subject: 'maths', count: '10' }],
      pool: { banks: ['legacy', 'legacy', 'nope'], boards: ['CBSE', 'cbse'], classes: [8, 9, 5] },
    },
    { pipelineEnabled: true },
  );
  eq('a random paper reads cleanly', [random.sections, random.pool], [[{ subject: 'Mathematics', count: 10 }], { banks: ['legacy'], boards: ['CBSE'], classes: [8, 9] }]);
  eq('a pool without classes uses the candidate class', poolClassesFor({ banks: ['legacy'], boards: [], classes: [] }, 9), [9]);
  eq('a pool with classes uses them', poolClassesFor({ banks: ['legacy'], boards: [], classes: [9, 8, 8] }, 11), [8, 9]);
  eq('question count and subjects of a fixed paper', [
    mixedQuestionCount({ paperMode: 'fixed', fixedQuestions: [{ subject: 'Maths' }, { subject: 'Science' }, { subject: 'Mathematics' }] }),
    mixedSubjects({ paperMode: 'fixed', fixedQuestions: [{ subject: 'Maths' }, { subject: 'Science' }, { subject: 'Mathematics' }] }),
  ], [3, ['Mathematics', 'Science']]);
}

function offerRules(): void {
  section('The scholarship and admission offer');
  throwsFields('approving an empty offer is refused', () => parseOffer({ decision: 'approved' }), ['decision']);
  throwsFields(
    'bad numbers and dates are named',
    () => parseOffer({ scholarshipPercent: 120, tuitionFee: -5, admissionClass: 4, session: '2027', classStartDate: '2027-02-30', validUntil: 'soon' }),
    ['scholarshipPercent', 'tuitionFee', 'admissionClass', 'session', 'classStartDate', 'validUntil'],
  );
  throwsFields('a scholarship above the fee is refused', () => parseOffer({ scholarshipAmount: 90000, tuitionFee: 80000 }), ['scholarshipAmount']);
  const offer = parseOffer({
    scholarshipPercent: '25',
    tuitionFee: '1,20,000',
    admissionClass: '10',
    session: '2027-28',
    classStartDate: '2027-04-01',
    familyNote: 'Line one\r\n\r\n\r\nLine two\u0000',
    decision: 'approved',
    approvedBy: 'someone-else',
  });
  eq('money with commas reads as rupees', offer.tuitionFee, 120000);
  eq('the family note keeps its lines', offer.familyNote, 'Line one\n\nLine two');
  check('who approved is never read from the request', !('approvedBy' in offer));
  eq('the amount follows the percentage of the fee', offerFigures(offer), { percent: 25, fee: 120000, amount: 30000, payable: 90000 });
  eq('a typed amount wins over the percentage', offerFigures({ ...offer, scholarshipAmount: 20000 }).amount, 20000);
  eq('a draft is never shown to the family', publicOffer({ ...offer, status: 'draft' }), null);
  const shown: any = publicOffer({ ...offer, status: 'approved', staffNote: 'internal' });
  check('the family sees the approved offer, without staff notes', shown?.scholarshipAmount === 30000 && !('staffNote' in shown));
}

function ranking(): void {
  section('Ranks');
  const ranks = rankAttempts([
    { attemptId: 'a', classLevel: 9, submitted: true, percentage: 80, score: 8 },
    { attemptId: 'b', classLevel: 9, submitted: true, percentage: 90, score: 9 },
    { attemptId: 'c', classLevel: 10, submitted: true, percentage: 80, score: 8 },
    { attemptId: 'd', classLevel: 9, submitted: true, percentage: 70, score: 7 },
    { attemptId: 'e', classLevel: 9, submitted: false, percentage: 0, score: 0 },
  ]);
  eq('ties share a rank and the next rank skips', ['b', 'a', 'c', 'd'].map((id) => ranks.get(id)?.rank), [1, 2, 2, 4]);
  eq('class ranks are within the class', ['b', 'a', 'd', 'c'].map((id) => ranks.get(id)?.classRank), [1, 2, 3, 1]);
  check('an unfinished attempt has no rank', !ranks.has('e'));
  eq('out of the submitted only', ranks.get('a')?.of, 4);
}

// ── Routes ──────────────────────────────────────────────────────────────────

interface Reply {
  status: number;
  body: any;
}

async function boot() {
  const router = require('../../src/routes/api/scholarshipRoutes').default;
  const app = express();
  app.use(express.json());
  app.use('/api/scholarship', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    async call(method: string, path: string, user: TestUser | null, body?: unknown): Promise<Reply> {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(user ? { authorization: `Bearer ${user.token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const raw = await res.text();
      let parsed: any = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        /* keep the text */
      }
      return { status: res.status, body: parsed };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function question(subject: string, board: string, extra: Record<string, unknown> = {}) {
  const right = opt('right', true);
  return {
    text: `${subject} question`,
    type: 'mcq',
    options: [right, opt('wrong 1'), opt('wrong 2'), opt('wrong 3')],
    subject,
    board,
    chapter: `${subject} chapter ${Math.ceil(Math.random() * 3)}`,
    difficulty: 'medium',
    marks: 1,
    isActive: true,
    createdBy: new mongoose.Types.ObjectId(),
    ...extra,
  };
}

const rightOf = (q: any) => String(q.options.find((o: any) => o.isCorrect)._id);
const wrongOf = (q: any) => String(q.options.find((o: any) => !o.isCorrect)._id);

async function routes(): Promise<void> {
  const service = require('../../src/services/scholarshipService');
  const agts = require('../../src/services/agts/agtsService');
  const { getClassQuestionModel } = require('../../src/models/ClassQuestion');
  getClassQuestionModel('Class 8');
  getClassQuestionModel('Class 9');

  const nine = seed('ClassQuestion_class_9', [
    question('Mathematics', 'CBSE'), // 0
    question('Mathematics', 'CBSE'), // 1
    question('Mathematics', 'CBSE'), // 2
    question('Mathematics', 'CBSE'), // 3
    question('Maths', 'cbse'), // 4: alias + board case
    question('Mathematics', 'Scholarship'), // 5: other board
    question('Mathematics', 'CBSE', { options: [opt('a', true), opt('b', true)] }), // 6: two correct
    question('Mathematics', 'CBSE', { type: 'short' }), // 7: written
    question('Science', 'CBSE'), // 8
    question('Science', 'CBSE', { isActive: false }), // 9: inactive
  ]);
  const eight = seed('ClassQuestion_class_8', [question('Science', 'CBSE')]);

  const admin = seedUser({ name: 'AGAT Admin', role: 'admin' });
  const teacher = seedUser({ name: 'AGAT Teacher', role: 'teacher' });
  const student = seedUser({ name: 'AGAT Student', role: 'student' });
  const api = await boot();
  const ref = (q: any, classLevel: number) => ({ id: String(q._id), bank: 'legacy', classLevel });
  const base = { eligibleClasses: [9], durationMins: 45, visibility: 'public' };

  section('Creating papers');
  let r = await api.call('POST', '/api/scholarship/papers', student, { ...base, testName: 'Nope', paperMode: 'fixed', questions: [ref(nine[0], 9)] });
  eq('a student cannot create a paper', r.status, 403);
  r = await api.call('POST', '/api/scholarship/papers', null, { ...base, testName: 'Nope', paperMode: 'fixed', questions: [ref(nine[0], 9)] });
  eq('nobody signed in cannot either', r.status, 401);
  r = await api.call('POST', '/api/scholarship/papers', admin, {
    ...base,
    testName: 'Fixed with a bad one',
    paperMode: 'fixed',
    questions: [ref(nine[0], 9), ref(nine[6], 9)],
  });
  check('a two-answer question is refused on a fixed paper', r.status === 400 && /1 of the picked questions/.test(r.body?.errors?.questions || ''), JSON.stringify(r.body));
  r = await api.call('POST', '/api/scholarship/papers', admin, {
    ...base,
    testName: 'Fixed wrong collection',
    paperMode: 'fixed',
    questions: [ref(nine[0], 8)],
  });
  eq('a question named in the wrong class collection is refused', r.status, 400);

  r = await api.call('POST', '/api/scholarship/papers', teacher, {
    ...base,
    testName: 'Class 9 Scholarship Paper',
    description: 'Fixed paper',
    paperMode: 'fixed',
    shuffleQuestions: false,
    questions: [ref(nine[0], 9), ref(nine[8], 9), ref(eight[0], 8)],
  });
  eq('a teacher (exams.create) creates a fixed paper from two class collections', r.status, 201);
  const fixed = r.body;
  eq('its subjects come from the bank', fixed.subjects, ['Mathematics', 'Science']);
  eq('its size', [fixed.questionCount, fixed.paperMode, fixed.fixedQuestions?.map((q: any) => q.classLevel)], [3, 'fixed', [9, 9, 8]]);
  check('a public paper gets a readable link', /^class-9-scholarship-paper-class-9/.test(fixed.shareLink || ''));

  r = await api.call('POST', '/api/scholarship/papers', admin, {
    ...base,
    testName: 'Random too big',
    paperMode: 'random',
    sections: [{ subject: 'Mathematics', count: 6 }],
    pool: { banks: ['legacy'], boards: ['CBSE'] },
  });
  check('a random paper the pool cannot fill is refused, with the numbers', r.status === 400 && /Class 9 Mathematics: 5 of 6/.test(r.body?.errors?.sections || ''), JSON.stringify(r.body));

  r = await api.call('POST', '/api/scholarship/question-pool/check', admin, {
    eligibleClasses: [9],
    sections: [{ subject: 'Mathematics', count: 5 }, { subject: 'Science', count: 2 }],
    pool: { banks: ['legacy'], boards: ['CBSE'] },
  });
  eq(
    'the pool check counts per class and subject',
    r.body?.rows?.[0]?.cells?.map((c: any) => [c.subject, c.available, c.enough]),
    [
      ['Mathematics', 5, true],
      ['Science', 1, false],
    ],
  );
  r = await api.call('POST', '/api/scholarship/question-pool/check', admin, {
    eligibleClasses: [9],
    sections: [{ subject: 'Science', count: 2 }],
    pool: { banks: ['legacy'], boards: [], classes: [8, 9] },
  });
  eq('naming class collections widens the pool', [r.body?.ok, r.body?.rows?.[0]?.cells?.[0]?.available], [true, 2]);

  r = await api.call('POST', '/api/scholarship/papers', admin, {
    ...base,
    testName: 'Random CBSE maths',
    visibility: 'private',
    paperMode: 'random',
    sections: [{ subject: 'Mathematics', count: 5 }],
    pool: { banks: ['legacy'], boards: ['CBSE'] },
  });
  eq('a random paper is created', r.status, 201);
  const random = r.body;
  check('a private paper gets a secret link', /-[a-f0-9]{20}$/.test(random.shareLink || ''));

  section('Attempts remember where each question came from');
  const a1 = await service.createScholarshipAttempt('Asha Rao', '9876543210', 9, String(fixed._id));
  const att1 = rowsIn('ScholarshipAttempt').find((x: any) => x.attemptId === a1.attemptId);
  eq('a fixed paper keeps the admin order when shuffling is off', att1.questions, [String(nine[0]._id), String(nine[8]._id), String(eight[0]._id)]);
  eq('each question records its bank and collection', att1.questionRefs.map((q: any) => [q.bank, q.classLevel]), [
    ['legacy', 9],
    ['legacy', 9],
    ['legacy', 8],
  ]);
  const paper = await service.loadAttemptPaper(att1);
  eq('the paper loads from both collections, in order', paper.docs.map((d: any) => String(d._id)), att1.questions);

  const allowed = new Set([0, 1, 2, 3, 4].map((i) => String(nine[i]._id)));
  let onlyAllowed = true;
  for (let i = 0; i < 6; i++) {
    const a = await service.createScholarshipAttempt(`Ravi ${i}`, `98765000${10 + i}`, 9, String(random._id), { linkVerified: true });
    const row = rowsIn('ScholarshipAttempt').find((x: any) => x.attemptId === a.attemptId);
    if (row.questions.length !== 5 || row.questions.some((id: string) => !allowed.has(id))) onlyAllowed = false;
  }
  check('random draws take only eligible CBSE Mathematics questions (alias and board case included)', onlyAllowed);

  section('Answers, submission, results');
  await service.saveScholarshipAnswer(a1.attemptId, String(nine[0]._id), { chosenOptionId: rightOf(nine[0]) }, a1.attemptAccessKey);
  await service.saveScholarshipAnswer(a1.attemptId, String(eight[0]._id), { chosenOptionId: rightOf(eight[0]) }, a1.attemptAccessKey);
  let refused = false;
  try {
    await service.saveScholarshipAnswer(a1.attemptId, String(nine[8]._id), { chosenOptionId: rightOf(eight[0]) }, a1.attemptAccessKey);
  } catch {
    refused = true;
  }
  check("an option of another question is refused (checked in that question's own collection)", refused);
  await service.saveScholarshipAnswer(a1.attemptId, String(nine[8]._id), { chosenOptionId: wrongOf(nine[8]) }, a1.attemptAccessKey);
  await service.submitScholarshipTest(a1.attemptId, {}, a1.attemptAccessKey);

  const a2 = await service.createScholarshipAttempt('Bina Shah', '9123456780', 9, String(fixed._id));
  for (const q of [nine[0], nine[8], eight[0]]) {
    await service.saveScholarshipAnswer(a2.attemptId, String(q._id), { chosenOptionId: rightOf(q) }, a2.attemptAccessKey);
  }
  await service.submitScholarshipTest(a2.attemptId, {}, a2.attemptAccessKey);
  const a3 = await service.createScholarshipAttempt('Chetan Das', '9000000001', 9, String(fixed._id));

  r = await api.call('GET', `/api/scholarship/tests/${fixed._id}/results`, teacher);
  eq('a teacher without enquiries.manage cannot see candidates', r.status, 403);
  r = await api.call('GET', `/api/scholarship/tests/${fixed._id}/results`, admin);
  eq('the admin sees the results', r.status, 200);
  const byId = new Map((r.body?.attempts || []).map((a: any) => [a.attemptId, a]));
  const s1: any = byId.get(a1.attemptId);
  const s2: any = byId.get(a2.attemptId);
  const s3: any = byId.get(a3.attemptId);
  eq('ungraded submissions are graded on the way', [s1?.score, s1?.maxScore, s1?.percentage], [2, 3, 66.7]);
  eq('ranked', [s2?.rank, s1?.rank, s1?.of], [1, 2, 2]);
  eq('the one still writing is listed without a rank', [s3?.status, s3?.rank], ['in-progress', null]);
  eq('the stats', [r.body?.stats?.started, r.body?.stats?.submitted, r.body?.stats?.toReview, r.body?.stats?.highestPercent], [3, 2, 2, 100]);
  eq('the WhatsApp number is the 10 digits the family gave', s1?.phone, '9876543210');

  section('Approving and sending the scholarship');
  r = await api.call('PUT', `/api/scholarship/results/${a3.attemptId}/offer`, admin, { scholarshipPercent: 10, decision: 'approved' });
  eq('an unfinished attempt cannot get an offer', r.status, 409);
  r = await api.call('PUT', `/api/scholarship/results/${a1.attemptId}/offer`, teacher, { scholarshipPercent: 10 });
  eq('a teacher cannot set an offer', r.status, 403);
  r = await api.call('POST', `/api/scholarship/results/${a1.attemptId}/offer/shared`, admin);
  eq('nothing can be sent before approval', r.status, 409);

  r = await api.call('PUT', `/api/scholarship/results/${a1.attemptId}/offer`, admin, {
    scholarshipPercent: 25,
    tuitionFee: 100000,
    admissionClass: 10,
    batch: 'Foundation A',
    session: '2027-28',
    staffNote: 'Strong in maths',
    decision: 'draft',
  });
  eq('a draft is saved', [r.status, r.body?.offer?.status, r.body?.resultPublished], [200, 'draft', false]);
  r = await api.call('PUT', `/api/scholarship/results/${a1.attemptId}/offer`, admin, {
    scholarshipPercent: 25,
    tuitionFee: 100000,
    admissionClass: 10,
    batch: 'Foundation A',
    session: '2027-28',
    classStartDate: '2027-04-01',
    validUntil: '2027-01-15',
    familyNote: 'Please visit with documents.',
    staffNote: 'Strong in maths',
    decision: 'approved',
  });
  eq('approved', [r.status, r.body?.offer?.status, r.body?.offer?.computedAmount, r.body?.offer?.payable], [200, 'approved', 25000, 75000]);
  check('approving publishes this result with its link', r.body?.resultPublished === true && /\/agat\/result\?token=[a-f0-9]{40}$/.test(r.body?.resultLink || ''));
  const stored = rowsIn('ScholarshipAttempt').find((x: any) => x.attemptId === a1.attemptId);
  eq('who approved is recorded; the batch follows', [stored.scholarshipOffer.approvedByName, stored.batch], ['AGAT Admin', 'Foundation A']);
  const other = rowsIn('ScholarshipAttempt').find((x: any) => x.attemptId === a2.attemptId);
  check('only that result is published', !other.resultPublished);

  r = await api.call('POST', `/api/scholarship/results/${a1.attemptId}/offer/shared`, admin);
  eq('sending is recorded', [r.status, r.body?.shareCount], [200, 1]);
  r = await api.call('POST', `/api/scholarship/results/${a1.attemptId}/offer/shared`, admin);
  eq('a second send counts again', r.body?.shareCount, 2);

  const token = stored.resultPublicToken;
  const shared = await agts.getSharedResult(token);
  eq('the shared result page carries the approved offer', [shared.offer?.scholarshipPercent, shared.offer?.scholarshipAmount, shared.offer?.payable, shared.offer?.admissionClass], [25, 25000, 75000, 10]);
  check('and never the staff note or the phone number', !('staffNote' in (shared.offer || {})) && !JSON.stringify(shared).includes('9876543210'));

  section('The list, the preview, the old switches');
  r = await api.call('GET', '/api/scholarship/papers', admin);
  const listed = (r.body?.tests || []).find((t: any) => t._id === String(fixed._id));
  eq('the list counts candidates', listed?.counts, { started: 3, submitted: 2, approved: 1, shared: 1, toReview: 1 });
  eq('and says it can start', [listed?.canStart, listed?.paperMode], [true, 'fixed']);
  r = await api.call('GET', `/api/scholarship/tests/${fixed._id}/preview?classLevel=9`, admin);
  eq('the preview shows a fixed paper by subject', r.body?.bySubject?.map((b: any) => [b.subject, b.selected]), [
    ['Mathematics', 1],
    ['Science', 2],
  ]);
  r = await api.call('PATCH', `/api/scholarship/tests/${fixed._id}/question-source`, admin, { questionSource: 'legacy' });
  eq('a redesigned paper has no single bank to switch', r.status, 400);

  // A question leaves the bank: the fixed paper stops being offered.
  const Q9: any = getClassQuestionModel('Class 9');
  await Q9.updateOne({ _id: nine[8]._id }, { $set: { isActive: false } });
  const freshFixed = await require('../../src/models/ScholarshipTest').default.findById(fixed._id).lean();
  const reasons = await agts.paperShortfalls({ ...freshFixed, updatedAt: new Date() });
  check('a fixed paper whose question left the bank cannot start', /1 of the 3 questions/.test(reasons.join(' ')), reasons.join(' | '));

  await api.close();
}

async function main() {
  eligibility();
  subjectsAndBoards();
  draftRules();
  offerRules();
  ranking();
  await routes();
  finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
