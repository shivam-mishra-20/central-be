/**
 * Everything that refers to a student, and what deleting one does about it.
 *
 * A student who has done anything is archived, not deleted: their marks are
 * part of a class's results and their messages are half of a conversation.
 * Deleting is for an account made by mistake.
 *
 * scripts/safety/student-wave2.test.ts fails when a model gains a reference to a
 * student that is in none of these lists.
 */

import type { Model, Types } from 'mongoose';
import Attempt from '../../models/Attempt';
import Attendance from '../../models/Attendance';
import AttendanceRule from '../../models/AttendanceRule';
import Bookmark from '../../models/Bookmark';
import ChatBlock from '../../models/ChatBlock';
import ChatMember from '../../models/ChatMember';
import ChatMessage from '../../models/ChatMessage';
import CourseProgress from '../../models/CourseProgress';
import Doubt from '../../models/Doubt';
import GuardianLink from '../../models/GuardianLink';
import MaterialComment from '../../models/MaterialComment';
import Notification from '../../models/Notification';
import OfflineResult from '../../models/OfflineResult';
import ParentSummary from '../../models/ParentSummary';
import PracticeTest from '../../models/PracticeTest';
import PushDevice from '../../models/PushDevice';
import StudentProgress from '../../models/StudentProgress';
import TestResult from '../../models/TestResult';
import { requireTenantScope } from '../tenancy';

interface StudentReference {
  model: Model<any>;
  path: string;
}

/** Any of these and the student stays. The key is what the refusal calls it. */
export const STUDENT_RECORDS: (StudentReference & { key: string; where?: Record<string, unknown> })[] = [
  { key: 'attempts', model: Attempt, path: 'userId' },
  { key: 'practiceTests', model: PracticeTest, path: 'userId' },
  { key: 'testResults', model: TestResult, path: 'studentResults.studentId' },
  // Kept by NAME. Someone else's of the same name also counts: better a student
  // who cannot be deleted than results that belong to nobody.
  { key: 'offlineResults', model: OfflineResult, path: 'name' },
  { key: 'attendance', model: Attendance, path: 'studentId' },
  { key: 'progress', model: StudentProgress, path: 'student' },
  { key: 'courses', model: CourseProgress, path: 'studentId' },
  { key: 'doubts', model: Doubt, path: 'student' },
  { key: 'chats', model: ChatMessage, path: 'sender' },
  { key: 'comments', model: MaterialComment, path: 'author' },
  // A parent who is still waiting counts too: their request has to be answered.
  { key: 'parents', model: GuardianLink, path: 'studentId', where: { status: { $ne: 'revoked' } } },
  { key: 'parentSummaries', model: ParentSummary, path: 'studentId' },
];

/** Of no use to anyone else: deleted with the student. */
export const STUDENT_BELONGINGS: StudentReference[] = [
  { model: PushDevice, path: 'userId' },
  { model: Notification, path: 'userId' },
  { model: Bookmark, path: 'studentId' },
  { model: AttendanceRule, path: 'userId' },
  { model: ChatMember, path: 'user' },
  { model: ChatBlock, path: 'user' },
  { model: ChatBlock, path: 'blocked' },
];

/** Left as they are, with the reason. */
export const STUDENT_LEFT_BEHIND: Record<string, string> = {
  // Taking the last name off such a list would not empty its audience: an exam
  // with no named students is an exam for the whole class.
  'Exam.assignedTo.users': 'an id that matches nobody reaches nobody',
  'Homework.assignedStudents': 'an id that matches nobody reaches nobody',
  'Material.assignedStudents': 'an id that matches nobody reaches nobody',
  'TestResult.assignedStudents': 'an id that matches nobody reaches nobody',
  'TestResult.resultsNotifiedStudentIds': 'who was told, as it happened',
  'ExamEvaluation.resultsNotifiedUserIds': 'who was told, as it happened',
  'Course.enrolledStudents': 'an id that matches nobody reaches nobody',
  'Schedule.students': 'an id that matches nobody reaches nobody',
  'ScheduleDayVersion.rows.students': 'the day as it was published',
  'ClassRequest.studentIds': 'the request as it was made',
  'RoomAllocation.assignments.studentId': 'a printed seating plan',
  'RoomAllocation.lastPublishedRooms.studentId': 'a printed seating plan',
  'Lead.enrolment.studentUserId': 'which account an enquiry became',
  'ReviewAuditLog.studentId': 'exists only with an attempt, which keeps the student',
  'DoubtTutorDraft.studentId': 'exists only with a doubt, which keeps the student',
  'Doubt.messages.sender': 'exists only with a doubt, which keeps the student',
  'ChatMessage.reactions.user': 'on someone else’s message, which stays',
  'ChatConversation.lastMessage.sender': 'exists only with a message, which keeps the student',
  'ChatReport.reporter': 'a report keeps the names it was made with',
  'ChatReport.reported': 'a report keeps the names it was made with',
  'Doubt.messages.reactions.user': 'exists only with a doubt, which keeps the student',
  'AttendancePunch.teacherId': 'only teachers’ punches are stored',
  'AttendancePunch.machineUserId': 'only teachers’ punches are stored',
  'AttendanceCorrection.teacherId': 'only teachers’ punches are corrected',
  'CommunityPost.author': 'only staff have the Community',
  'CommunityPost.actor': 'only staff have the Community',
  'CommunityPost.task.assignees': 'only staff have the Community',
  'CommunityPost.task.completedBy': 'only staff have the Community',
  'CommunityPost.readBy': 'only staff have the Community',
  'CommunityPost.pinnedBy': 'only staff have the Community',
  'CommunityPost.deletedBy': 'only staff have the Community',
  'AuditLog.userId': 'an audit log',
  'AiUsageEvent.userId': 'a usage log',
};

const references = (student: { _id: Types.ObjectId; name: string }, path: string) => ({
  ...requireTenantScope('students:records'),
  [path]: path === 'name' ? student.name : student._id,
});

/** How much of each kind the student has. Empty when they can be deleted. */
export async function recordsOf(student: { _id: Types.ObjectId; name: string }): Promise<Record<string, number>> {
  const counts = await Promise.all(
    STUDENT_RECORDS.map(async ({ key, model, path, where }) => [key, await model.countDocuments({ ...references(student, path), ...where })] as const),
  );
  return Object.fromEntries(counts.filter(([, count]) => count > 0));
}

export async function deleteBelongings(student: { _id: Types.ObjectId; name: string }): Promise<void> {
  await Promise.all(STUDENT_BELONGINGS.map(({ model, path }) => model.deleteMany(references(student, path))));
}
