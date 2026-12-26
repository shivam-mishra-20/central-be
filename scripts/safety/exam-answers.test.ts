/**
 * An exam answer the student gave is never lost to the server's own trouble.
 *
 * Reported 2026-12-26: every failed save was answered with a 400, so apps took
 * a database hiccup for a refusal and dropped the answer; and answers sent
 * when the clock reached zero were turned away.
 *
 * The REAL /api/attempts router over a real socket, in-memory models.
 *
 *   npm run safety:exam-answers
 */

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import {
  bootRoutes,
  check,
  finish,
  section,
  seedUser,
  type Harness,
  type TestUser,
} from './scheduleRouteHarness'; // first: it blanks .env
import './fakeBucket';
import mongoose from 'mongoose';
import { rowsIn, seed } from './memoryModels';

const id = () => new mongoose.Types.ObjectId();
const MIN = 60_000;

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

const q1 = id();
const q2 = id();
const optA = String(id());
const optB = String(id());

function seedAttempt(student: TestUser, startedMinsAgo: number, extra = {}, examExtra = {}): string {
  const [exam] = seed('Exam', [
    {
      title: 'Unit Test',
      classLevel: '11',
      createdBy: id(),
      sections: [{ _id: id(), title: 'A', questionIds: [q1, q2] }],
      totalDurationMins: 60,
      mode: 'live',
      isPublished: true,
      ...examExtra,
    },
  ]);
  const [attempt] = seed('Attempt', [
    {
      examId: exam._id,
      userId: student._id,
      mode: 'live',
      status: 'in-progress',
      startedAt: new Date(Date.now() - startedMinsAgo * MIN),
      snapshot: { sectionOrder: [], questionOrderBySection: { s: [q1, q2] } },
      answers: [],
      ...extra,
    },
  ]);
  return String(attempt._id);
}

const stored = (attemptId: string) =>
  rowsIn('Attempt').find((a) => String(a._id) === attemptId)!;
const answersOf = (attemptId: string) =>
  stored(attemptId).answers.map((a: any) => [
    String(a.questionId) === String(q1) ? 'q1' : 'q2',
    a.chosenOptionId ? (String(a.chosenOptionId) === optA ? 'A' : 'B') : (a.textAnswer ?? null),
  ]);

async function run(h: Harness): Promise<void> {
  const asha = seedUser({ name: 'Asha', role: 'student', classLevel: 'Class 11' });
  const dev = seedUser({ name: 'Dev', role: 'student', classLevel: 'Class 11' });
  const save = (attempt: string, body: object, who = asha) =>
    h.call('POST', `/api/attempts/${attempt}/answer`, who, body);
  const Attempt = mongoose.model('Attempt') as any;

  section('Refused for good: 400 with the reason');
  const open = seedAttempt(asha, 5);
  const done = seedAttempt(asha, 5, { status: 'submitted' });
  const answer = { questionId: String(q1), chosenOptionId: optA, clientSeq: 1 };
  const refusal = async (r: Promise<any>) => {
    const { status, body } = await r;
    return [status, body.code];
  };
  eq('a finished attempt', await refusal(save(done, answer)), [400, 'NOT_EDITABLE']);
  eq('somebody else’s attempt', await refusal(save(open, answer, dev)), [400, 'FORBIDDEN']);
  eq('an attempt that is not there', await refusal(save(String(id()), answer)), [400, 'NOT_FOUND']);
  eq('a question id that is not one', await refusal(save(open, { questionId: 'x' })), [
    400,
    'INVALID_ANSWER',
  ]);

  section('Our own trouble: 500, so the answer is kept and sent again');
  const realFind = Attempt.findById;
  Attempt.findById = () => {
    throw new Error('connection to 10.0.0.7:27017 timed out');
  };
  const down = await save(open, answer);
  const downBatch = await h.call('POST', `/api/attempts/${open}/answers/batch`, asha, { answers: [answer] });
  const downSubmit = await h.call('POST', `/api/attempts/${open}/submit`, asha, { auto: true });
  Attempt.findById = realFind;
  eq('a save, a batch and a submit', [down.status, downBatch.status, downSubmit.status], [500, 500, 500]);
  check('without the internals in the message', !JSON.stringify(down.body).includes('10.0.0.7'));
  eq('the same answer then saves', (await save(open, answer)).status, 200);
  eq('and is stored', answersOf(open), [['q1', 'A']]);

  section('Two saves at once');
  const realSave = Attempt.prototype.save;
  let clashes = 1;
  Attempt.prototype.save = async function (...args: unknown[]) {
    if (clashes-- > 0) {
      throw Object.assign(new Error('No matching document found'), { name: 'VersionError' });
    }
    return realSave.apply(this, args);
  };
  const clash = await save(open, { ...answer, chosenOptionId: optB, clientSeq: 2 });
  Attempt.prototype.save = realSave;
  eq('the one that lost runs again', [clash.status, answersOf(open)], [200, [['q1', 'B']]]);

  section('Deselecting an answer');
  await save(open, { questionId: String(q2), textAnswer: '42', clientSeq: 3 });
  await save(open, { questionId: String(q2), clear: true, clientSeq: 4 });
  eq('the question reads not attempted', answersOf(open), [['q1', 'B']]);
  await save(open, { questionId: String(q1), clear: true, clientSeq: 1 });
  eq('an older clear arriving late changes nothing', answersOf(open), [['q1', 'B']]);
  await h.call('POST', `/api/attempts/${open}/mark`, asha, { questionId: String(q1), marked: true });
  await save(open, { questionId: String(q1), clear: true });
  eq(
    'mark for review stays',
    [answersOf(open), stored(open).answers[0].isMarkedForReview],
    [[['q1', null]], true],
  );

  section('When the clock reaches zero');
  const justOver = seedAttempt(asha, 60 + 5 / 60); // 5 seconds past
  const late1 = await save(justOver, answer);
  const late2 = await save(justOver, { questionId: String(q2), textAnswer: '7', clientSeq: 2 });
  eq('answers sent at zero are all taken', [late1.body.applied, late2.body.applied, answersOf(justOver)], [
    true,
    true,
    [
      ['q1', 'A'],
      ['q2', '7'],
    ],
  ]);
  eq('and the attempt waits for the submit', stored(justOver).status, 'in-progress');

  section('Marks: blank is not wrong');
  const options = (right: string) => [
    { _id: optA, text: 'A', isCorrect: right === 'A' },
    { _id: optB, text: 'B', isCorrect: right === 'B' },
  ];
  seed('Question', [
    { _id: q1, text: 'One', type: 'mcq', options: options('A'), createdBy: id() },
    { _id: q2, text: 'Many', type: 'mcq-multi', options: options('B'), createdBy: id() },
  ]);
  const marksOf = async (one: object | null, two: object | null) => {
    const attempt = seedAttempt(asha, 50, {}, { markingScheme: { correct: 4, incorrect: -1, unattempted: 0 } });
    if (one) await save(attempt, { questionId: String(q1), ...one });
    if (two) await save(attempt, { questionId: String(q2), ...two });
    await h.call('POST', `/api/attempts/${attempt}/mark`, asha, { questionId: String(q1), marked: true });
    const { status } = await h.call('POST', `/api/attempts/${attempt}/submit`, asha, {});
    return [status, stored(attempt).totalScore, stored(attempt).maxScore];
  };
  eq('right and right', await marksOf({ chosenOptionId: optA }, { textAnswer: JSON.stringify([optB]) }), [200, 8, 8]);
  eq('right and wrong', await marksOf({ chosenOptionId: optA }, { textAnswer: JSON.stringify([optA]) }), [200, 3, 8]);
  eq('only marked for review', await marksOf(null, null), [200, 0, 8]);
  eq('every choice taken back', await marksOf({ chosenOptionId: optA }, { textAnswer: '[]' }), [200, 4, 8]);

  section('Practice in the list of my tests');
  // The memory models do not follow links, so the row holds what the link gives.
  const practice = { _id: id(), title: 'Practice: Motion', filters: { subjects: ['Physics', 'Chemistry'] } };
  seed('Attempt', [{ _id: id(), userId: asha._id, practiceTestId: practice, status: 'in-progress', answers: [] }]);
  const list = (await h.call('GET', '/api/attempts/mine', asha)).body as any[];
  const row = list.find((x) => x.isPracticeTest);
  eq('it says its subjects', [row?.examTitle, row?.subject], ['Practice: Motion', 'Physics, Chemistry']);
}

async function main(): Promise<void> {
  const h = await bootRoutes({
    '/api/attempts': require('../../src/routes/api/attemptRoutes').default,
  });
  try {
    await run(h);
  } finally {
    await h.close();
  }
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
