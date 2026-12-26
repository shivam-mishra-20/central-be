/**
 * What a teacher sees of their students' online results, and announcements.
 *
 * Found 2026-12-26: Performance asked the database for fields that do not
 * exist, so it was always empty; a report counted skipped and unmarked answers
 * as wrong and its chapters never filled; a teacher could not see what they
 * had announced, and "high" sorted below "low".
 *
 * REAL routers over a real socket, in-memory models.
 *
 *   npm run safety:teacher-reports
 */

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import { bootRoutes, check, finish, section, seedUser, type TestUser } from './scheduleRouteHarness'; // first: it blanks .env
import './fakeBucket';
import mongoose from 'mongoose';
import { rowsIn, seed } from './memoryModels';
import { getClassQuestionModel } from '../../src/models/ClassQuestion';

const id = () => new mongoose.Types.ObjectId();

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

const router = (name: string) => require(`../../src/routes/api/${name}`).default;

async function main() {
  const h = await bootRoutes({
    '/api/teacher': router('teacherRoutes'),
    '/api/announcements': router('announcementRoutes'),
  });
  const rao = seedUser({ name: 'Rao', role: 'teacher' });
  const iyer = seedUser({ name: 'Iyer', role: 'teacher' });
  const admin = seedUser({ name: 'Admin', role: 'admin' });
  const asha = seedUser({ name: 'Asha', role: 'student', classLevel: 'Class 11', batch: 'Lakshya' });
  const bina = seedUser({ name: 'Bina', role: 'student', classLevel: 'Class 11', batch: 'Aadharshilla' });

  const bank = getClassQuestionModel('11').modelName;
  const question = (chapter: string | undefined) => ({ text: 'q', type: 'mcq', subject: 'Physics', chapter, createdBy: rao._id });
  const [q1, q2, q3, q4] = seed(bank, [question('Motion'), question('Motion'), question('Heat'), question(undefined)]).map((q: any) => q._id);
  const exam = (title: string, by: TestUser, extra = {}) => ({
    title, createdBy: by._id, classLevel: '11', mode: 'live', isPublished: true,
    sections: [{ _id: id(), title: 'Section 1', questionIds: [q1, q2, q3, q4] }], ...extra,
  });
  const [unit, weekly, theirs] = seed('Exam', [exam('Unit test', rao), exam('Weekly test', rao), exam('Not mine', iyer)]);
  const option = id();
  const answer = (questionId: unknown, given: Record<string, unknown>) => ({ questionId, ...given });
  const right = { chosenOptionId: option, isCorrect: true, scoreAwarded: 4 };
  const wrong = { chosenOptionId: option, isCorrect: false, scoreAwarded: -1 };
  const at = (day: number, mins: number) => new Date(Date.UTC(2026, 11, day, 5, mins));
  seed('Attempt', [
    { examId: unit._id, userId: asha._id, status: 'graded', totalScore: 7, maxScore: 16, percentage: 43.75, startedAt: at(1, 0), submittedAt: at(1, 30), answers: [answer(q1, right), answer(q2, right), answer(q3, wrong)] },
    // Handed in when the clock ran out; one answer only marked to look at again, one still to be marked.
    { examId: weekly._id, userId: asha._id, status: 'auto-submitted', totalScore: 4, maxScore: 16, percentage: 25, startedAt: at(8, 0), submittedAt: at(8, 10), answers: [answer(q1, right), answer(q2, { isMarkedForReview: true }), answer(q4, { textAnswer: 'Because heat flows' })] },
    { examId: unit._id, userId: bina._id, status: 'submitted', totalScore: 16, maxScore: 16, startedAt: at(1, 0), submittedAt: at(1, 20), answers: [q1, q2, q3, q4].map((q) => answer(q, right)) },
    { examId: unit._id, userId: bina._id, status: 'in-progress', totalScore: 0, maxScore: 16, answers: [] },
    { examId: theirs._id, userId: asha._id, status: 'submitted', totalScore: 16, maxScore: 16, percentage: 100, answers: [] },
  ]);

  section('Performance');
  const all = await h.call('GET', '/api/teacher/performance', rao);
  eq('everyone who sat an exam of this teacher, best first', all.body.performance.map((p: any) => [p.studentName, p.totalAttempts, Math.round(p.avgScore), Math.round(p.maxScore)]), [['Bina', 1, 100, 100], ['Asha', 2, 34, 44]]);
  eq('right, wrong and the share that was right', all.body.performance.map((p: any) => [p.totalCorrect, p.totalWrong, Math.round(p.accuracy)]), [[4, 0, 100], [3, 1, 75]]);
  eq('each batch', all.body.batchStats.map((b: any) => [b.batch, b.avgScore, b.totalAttempts, b.studentCount]), [['Aadharshilla', 100, 1, 1], ['Lakshya', 34.4, 2, 1]]);
  eq('one batch', (await h.call('GET', '/api/teacher/performance?batch=Lakshya', rao)).body.performance.map((p: any) => p.studentName), ['Asha']);
  eq('one exam', (await h.call('GET', `/api/teacher/performance?examId=${weekly._id}`, rao)).body.performance.map((p: any) => [p.studentName, p.avgScore]), [['Asha', 25]]);
  eq("a colleague's exam stays closed", (await h.call('GET', `/api/teacher/performance?examId=${theirs._id}`, rao)).body.performance, []);
  eq('in pages', (await h.call('GET', '/api/teacher/performance?limit=1&page=2', rao)).body.performance.map((p: any) => p.studentName), ['Asha']);
  eq('not for a student', (await h.call('GET', '/api/teacher/performance', asha)).status, 403);

  section('One student');
  const report = (await h.call('GET', `/api/teacher/student-report/${asha._id}`, rao)).body;
  eq('who', [report.student.name, report.student.batch], ['Asha', 'Lakshya']);
  eq('overall', [report.overallStats.totalAttempts, Math.round(report.overallStats.avgScore), report.overallStats.bestScore, report.overallStats.totalTimeSpent, report.overallStats.overallAccuracy], [2, 34, 44, 2400, 75]);
  eq('newest first: right, wrong, skipped, questions, subject', report.recentAttempts.map((a: any) => [a.examTitle, a.score, a.correctAnswers, a.wrongAnswers, a.skipped, a.totalQuestions, a.examSubject]), [['Weekly test', 25, 1, 0, 2, 4, 'Physics'], ['Unit test', 44, 2, 1, 1, 4, 'Physics']]);
  eq('chapters come from the questions', report.chapterWiseAccuracy.map((c: any) => [c.chapter, c.correctAnswers, c.totalQuestions, c.accuracy]), [['Motion', 3, 3, 100], ['Heat', 0, 1, 0]]);
  eq('subjects', report.subjectWiseStats.map((s: any) => [s.subject, s.attempts]), [['Physics', 2]]);
  eq('a student with nothing yet', (await h.call('GET', `/api/teacher/student-report/${bina._id}`, iyer)).body.overallStats, { totalAttempts: 0, avgScore: 0, bestScore: 0, totalTimeSpent: 0, overallAccuracy: 0 });
  eq("an account that is not a student's, and a bad id", [
    (await h.call('GET', `/api/teacher/student-report/${admin._id}`, rao)).status,
    (await h.call('GET', '/api/teacher/student-report/nobody', rao)).status,
  ], [404, 404]);

  section('Announcements');
  const post = (user: TestUser, body: unknown) => h.call('POST', '/api/announcements', user, body);
  const titles = async (user: TestUser, query = '') => (await h.call('GET', `/api/announcements${query}`, user)).body.map((a: any) => a.title);
  const mine = await post(rao, { title: 'Bring your books', content: 'x', priority: 'low', target: 'batch', targetBatch: 'Lakshya', createdBy: String(admin._id), orgId: String(id()) });
  eq('the writer is whoever is signed in', [mine.status, String(rowsIn('Announcement')[0].createdBy), 'orgId' in mine.body && mine.body.orgId ? 'org taken' : 'org ignored'], [201, String(rao._id), 'org ignored']);
  await post(rao, { title: 'Test on Friday', content: 'x', priority: 'high', target: 'class', targetClass: '11' });
  await post(admin, { title: 'Holiday', content: 'x', priority: 'urgent', target: 'all' });
  await post(admin, { title: 'Staff meeting', content: 'x', target: 'teachers' });
  await post(admin, { title: 'Over', content: 'x', target: 'all', expiresAt: '2026-01-01' });
  eq('a student: theirs, most important first', await titles(asha), ['Holiday', 'Test on Friday', 'Bring your books']);
  eq('another batch does not see it', await titles(bina), ['Holiday', 'Test on Friday']);
  eq('at most as many as asked for', await titles(asha, '?limit=1'), ['Holiday']);
  eq('the writer sees their own', await titles(rao), ['Holiday', 'Test on Friday', 'Staff meeting', 'Bring your books']);
  eq('a colleague does not', await titles(iyer), ['Holiday', 'Staff meeting']);
  eq('nothing written is refused in words', [(await post(rao, { title: '', content: '' })).status, (await post(rao, { title: '', content: '' })).body.message], [400, 'Write a title and a message, and choose who it is for.']);
  eq('a student cannot write one', (await post(asha, { title: 'x', content: 'x' })).status, 403);
  const path = `/api/announcements/${mine.body._id}`;
  eq("a colleague cannot change or delete it", [(await h.call('PUT', path, iyer, { title: 'z' })).status, (await h.call('DELETE', path, iyer)).status], [403, 403]);
  eq('the writer changes it, not its author', [(await h.call('PUT', path, rao, { title: 'Bring both books', createdBy: String(iyer._id) })).body.title, String(rowsIn('Announcement')[0].createdBy)], ['Bring both books', String(rao._id)]);
  eq('an administrator deletes it', [(await h.call('DELETE', path, admin)).status, (await h.call('DELETE', path, admin)).status], [200, 404]);

  await h.close();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
