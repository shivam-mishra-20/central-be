/**
 * How a teacher's students did in that teacher's own online exams: everyone in
 * one list (`performanceOf`), and one student in detail (`studentReport`).
 *
 * An answer is right when the grader or the teacher gave it marks. A question
 * nobody answered is skipped, not wrong, and a written answer still waiting for
 * a teacher is neither. Accuracy is therefore right ÷ (right + wrong).
 */

import type { Types } from 'mongoose';
import Attempt from '../models/Attempt';
import Exam from '../models/Exam';
import User from '../models/User';
import { findExamQuestions } from '../utils/questionSource';
import { questionSubject, subjectsForExams } from './examSubjects';

const FINISHED = ['submitted', 'auto-submitted', 'graded'];

interface AnswerRow {
  questionId?: unknown;
  chosenOptionId?: unknown;
  textAnswer?: string;
  isCorrect?: boolean;
  scoreAwarded?: number;
}

interface AttemptRow {
  _id: unknown;
  examId?: unknown;
  userId?: unknown;
  totalScore?: number;
  maxScore?: number;
  percentage?: number;
  startedAt?: Date;
  submittedAt?: Date;
  createdAt?: Date;
  answers?: AnswerRow[];
}

const isRight = (a: AnswerRow) => a.isCorrect === true || (typeof a.scoreAwarded === 'number' && a.scoreAwarded > 0);
const isAnswered = (a: AnswerRow) => Boolean(a.chosenOptionId) || Boolean(a.textAnswer?.trim());
const isWrong = (a: AnswerRow) =>
  isAnswered(a) && !isRight(a) && (a.isCorrect === false || typeof a.scoreAwarded === 'number');

export function countAnswers(answers: AnswerRow[] = []): { right: number; wrong: number; answered: number } {
  return {
    right: answers.filter(isRight).length,
    wrong: answers.filter(isWrong).length,
    answered: answers.filter(isAnswered).length,
  };
}

/** 0 to 100: what the student was shown, or worked out the same way for an old attempt without it. */
export function percentOf(a: Pick<AttemptRow, 'percentage' | 'totalScore' | 'maxScore'>): number {
  if (typeof a.percentage === 'number') return a.percentage;
  return a.maxScore ? Math.max(0, ((a.totalScore || 0) / a.maxScore) * 100) : 0;
}

const accuracy = (right: number, wrong: number) => (right + wrong > 0 ? (right / (right + wrong)) * 100 : 0);
const average = (values: number[]) => (values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : 0);

function secondsTaken(a: AttemptRow): number {
  if (!a.submittedAt || !a.startedAt) return 0;
  return Math.max(0, Math.round((new Date(a.submittedAt).getTime() - new Date(a.startedAt).getTime()) / 1000));
}

export interface PerformanceQuery {
  teacherId: Types.ObjectId;
  batch?: string;
  examId?: string;
  page: number;
  limit: number;
}

export async function performanceOf({ teacherId, batch, examId, page, limit }: PerformanceQuery) {
  const own: unknown[] = await Exam.distinct('_id', { createdBy: teacherId });
  // Asking for one exam narrows the teacher's own; it never opens someone else's.
  const examIds = examId ? own.filter((id) => String(id) === examId) : own;
  const attempts: AttemptRow[] = examIds.length
    ? await Attempt.find({ examId: { $in: examIds }, status: { $in: FINISHED } } as never)
        .select('userId totalScore maxScore percentage answers.isCorrect answers.scoreAwarded answers.chosenOptionId answers.textAnswer')
        .lean<AttemptRow[]>()
    : [];

  const byStudent = new Map<string, AttemptRow[]>();
  for (const a of attempts) {
    const id = String(a.userId);
    const list = byStudent.get(id);
    if (list) list.push(a);
    else byStudent.set(id, [a]);
  }
  const students = byStudent.size
    ? await User.find({ _id: { $in: attempts.map((a) => a.userId) } } as never)
        .select('name email batch classLevel profileImage')
        .lean<Array<Record<string, unknown> & { _id: unknown; batch?: string }>>()
    : [];

  const rows = students.map((s) => {
    const theirs = byStudent.get(String(s._id)) ?? [];
    const scores = theirs.map(percentOf);
    const counts = theirs.map((a) => countAnswers(a.answers));
    const totalCorrect = counts.reduce((sum, c) => sum + c.right, 0);
    const totalWrong = counts.reduce((sum, c) => sum + c.wrong, 0);
    return {
      _id: s._id,
      studentName: s.name,
      studentEmail: s.email,
      studentBatch: s.batch,
      studentClass: s.classLevel,
      studentImage: s.profileImage,
      totalAttempts: theirs.length,
      avgScore: average(scores),
      maxScore: Math.max(...scores),
      totalCorrect,
      totalWrong,
      totalQuestions: totalCorrect + totalWrong,
      accuracy: accuracy(totalCorrect, totalWrong),
    };
  });

  const byBatch = new Map<string, { scores: number[]; students: number }>();
  for (const s of students) {
    const key = s.batch ?? '';
    const group = byBatch.get(key) ?? { scores: [], students: 0 };
    group.scores.push(...(byStudent.get(String(s._id)) ?? []).map(percentOf));
    group.students += 1;
    byBatch.set(key, group);
  }

  const shown = rows
    .filter((r) => !batch || r.studentBatch === batch)
    .sort((a, b) => b.avgScore - a.avgScore || String(a.studentName).localeCompare(String(b.studentName)));
  return {
    performance: shown.slice((page - 1) * limit, page * limit),
    total: shown.length,
    batchStats: [...byBatch.entries()]
      .map(([name, g]) => ({
        _id: name || null,
        batch: name || null,
        avgScore: Math.round(average(g.scores) * 10) / 10,
        totalAttempts: g.scores.length,
        studentCount: g.students,
      }))
      .sort((a, b) => b.avgScore - a.avgScore),
    page,
  };
}

interface ExamRow {
  _id: unknown;
  title?: string;
  classLevel?: string;
  mode?: string;
  sections?: Array<{ title?: string; questionIds?: unknown[] }>;
}

interface QuestionRow {
  _id: unknown;
  subject?: unknown;
  chapter?: unknown;
  tags?: { subject?: unknown; topic?: unknown };
  metadata?: { chapter?: unknown };
}

/** The chapter and subject of every question in these exams, one read per class bank. */
async function questionPlaces(exams: ExamRow[]): Promise<Map<string, { chapter: string; subject: string }>> {
  const idsByClass = new Map<string, Set<string>>();
  for (const exam of exams) {
    const key = (exam.classLevel ?? '').trim();
    const ids = idsByClass.get(key) ?? new Set<string>();
    for (const s of exam.sections ?? []) for (const id of s.questionIds ?? []) ids.add(String(id));
    idsByClass.set(key, ids);
  }
  const places = new Map<string, { chapter: string; subject: string }>();
  for (const [classLevel, ids] of idsByClass) {
    let questions: QuestionRow[] = [];
    try {
      questions = await findExamQuestions(classLevel || null, [...ids], {
        select: 'subject chapter tags.subject metadata.chapter',
        lean: true,
      });
    } catch (error) {
      // The report still has its scores; only the chapters of this class are missing.
      console.warn('[teacherReports] question lookup failed:', (error as Error)?.message ?? error);
    }
    for (const q of questions) {
      const chapter = [q.chapter, q.metadata?.chapter].find((c): c is string => typeof c === 'string' && c.trim() !== '');
      if (chapter) places.set(String(q._id), { chapter: chapter.trim(), subject: questionSubject(q as never) ?? 'Unknown' });
    }
  }
  return places;
}

export async function studentReport(teacherId: Types.ObjectId, studentId: string) {
  const exams = await Exam.find({ createdBy: teacherId } as never)
    .select('title classLevel mode subject meta sections')
    .lean<ExamRow[]>();
  const attempts = await Attempt.find({
    userId: studentId,
    examId: { $in: exams.map((e) => e._id) },
    status: { $in: FINISHED },
  } as never)
    .select('-snapshot -activityLogs')
    .sort({ submittedAt: -1 })
    .lean<AttemptRow[]>();

  const taken = new Set(attempts.map((a) => String(a.examId)));
  const sat = new Map(exams.filter((e) => taken.has(String(e._id))).map((e) => [String(e._id), e]));
  const [subjects, places] = await Promise.all([
    subjectsForExams([...sat.values()] as never),
    questionPlaces([...sat.values()]),
  ]);
  const subjectOf = (a: AttemptRow) => subjects.get(String(a.examId)) ?? 'Unknown';

  const scores = attempts.map(percentOf);
  const counts = attempts.map((a) => countAnswers(a.answers));
  const right = counts.reduce((sum, c) => sum + c.right, 0);
  const wrong = counts.reduce((sum, c) => sum + c.wrong, 0);

  const recentAttempts = attempts.slice(0, 10).map((a, i) => {
    const exam = sat.get(String(a.examId));
    // An adaptive exam asks each student only some of its questions.
    const asked = (exam?.sections ?? []).reduce((sum, s) => sum + (s.questionIds?.length ?? 0), 0);
    const total = exam?.mode === 'adaptive' || !asked ? (a.answers?.length ?? 0) : asked;
    return {
      _id: a._id,
      examTitle: exam?.title || 'Unknown',
      examSubject: subjectOf(a),
      score: Math.round(scores[i]),
      totalQuestions: total,
      correctAnswers: counts[i].right,
      wrongAnswers: counts[i].wrong,
      skipped: Math.max(0, total - counts[i].answered),
      timeTaken: secondsTaken(a),
      submittedAt: a.submittedAt || a.createdAt,
    };
  });

  const bySubject = new Map<string, number[]>();
  attempts.forEach((a, i) => {
    const list = bySubject.get(subjectOf(a));
    if (list) list.push(scores[i]);
    else bySubject.set(subjectOf(a), [scores[i]]);
  });

  const byChapter = new Map<string, { chapter: string; subject: string; right: number; wrong: number }>();
  for (const a of attempts) {
    for (const answer of a.answers ?? []) {
      const place = places.get(String(answer.questionId));
      if (!place || (!isRight(answer) && !isWrong(answer))) continue;
      const key = JSON.stringify([place.subject.toLowerCase(), place.chapter.toLowerCase()]);
      const row = byChapter.get(key) ?? { ...place, right: 0, wrong: 0 };
      if (isRight(answer)) row.right += 1;
      else row.wrong += 1;
      byChapter.set(key, row);
    }
  }

  return {
    overallStats: {
      totalAttempts: attempts.length,
      avgScore: average(scores),
      bestScore: attempts.length ? Math.round(Math.max(...scores)) : 0,
      totalTimeSpent: attempts.reduce((sum, a) => sum + secondsTaken(a), 0),
      overallAccuracy: accuracy(right, wrong),
    },
    recentAttempts,
    chapterWiseAccuracy: [...byChapter.values()]
      .map((c) => ({
        chapter: c.chapter,
        subject: c.subject,
        totalQuestions: c.right + c.wrong,
        correctAnswers: c.right,
        accuracy: accuracy(c.right, c.wrong),
      }))
      .sort((a, b) => b.accuracy - a.accuracy),
    subjectWiseStats: [...bySubject.entries()].map(([subject, list]) => ({
      subject,
      avgScore: average(list),
      attempts: list.length,
    })),
  };
}
