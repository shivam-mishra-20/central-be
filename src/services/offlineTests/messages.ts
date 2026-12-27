/**
 * What staff are told about paper checking, word for word. Pure.
 *
 * Every notice names the test, who it is for (class · batch · subject) and the
 * deadline in IST, and says what is expected next. Each carries:
 *   - `data` for the app: a tap opens the teacher's checking list on this test
 *     (abhigyan-gurukul-app lib/notificationRoutes.ts, type 'offline_checking');
 *   - `actionUrl` for the main site, which has no notification inbox: the page
 *     that opens this assignment there.
 */

import type { CheckingStatus } from '../../models/TestResult';
import { CHECKING_LABELS, formatDeadline, testContext } from './rules';

export interface CheckingTest {
  _id: unknown;
  testName: string;
  class?: unknown;
  batch?: unknown;
  subject?: unknown;
  note?: { text?: string } | null;
}

export type CheckingEvent =
  | 'assigned'
  | 'taken_off'
  | 'removed'
  | 'deadline_changed'
  | 'reminder_24h'
  | 'reminder_3h'
  | 'reminder_1h'
  | 'overdue'
  | 'overdue_admin'
  | 'checked'
  | 'marks_uploaded';

export interface StaffNotice {
  title: string;
  body: string;
  data: Record<string, string>;
  actionUrl: string;
}

export const TEACHER_SCREEN = '/(teacher)/more/my-checking';
export const ADMIN_SCREEN = '/(teacher)/more/offline-results';

export function teacherLink(testId: unknown): string {
  return `/student-dashboard/my-checking?test=${encodeURIComponent(String(testId))}`;
}

export function adminLink(testId: unknown): string {
  return `/student-dashboard/admin/offline-tests?test=${encodeURIComponent(String(testId))}`;
}

function noteLine(test: CheckingTest): string {
  const text = String(test.note?.text ?? '').trim();
  if (!text) return '';
  return ` Note: ${text.length > 160 ? `${text.slice(0, 157)}…` : text}`;
}

function forTeacher(
  test: CheckingTest,
  event: CheckingEvent,
  title: string,
  body: string,
): StaffNotice {
  return {
    title,
    body,
    data: {
      type: 'offline_checking',
      event,
      role: 'teacher',
      testId: String(test._id),
      screen: TEACHER_SCREEN,
    },
    actionUrl: teacherLink(test._id),
  };
}

function forAdmin(
  test: CheckingTest,
  event: CheckingEvent,
  title: string,
  body: string,
): StaffNotice {
  return {
    title,
    body,
    data: {
      type: 'offline_checking',
      event,
      role: 'admin',
      testId: String(test._id),
      screen: ADMIN_SCREEN,
    },
    actionUrl: adminLink(test._id),
  };
}

export const notices = {
  /** To the teacher, on assignment and on reassignment to them. */
  assigned(test: CheckingTest, deadline: Date): StaffNotice {
    return forTeacher(
      test,
      'assigned',
      `Paper checking assigned: ${test.testName}`,
      `${testContext(test)}. Please complete the checking by ${formatDeadline(deadline)} and keep the status updated.${noteLine(test)}`,
    );
  },

  /** To the teacher the checking was moved away from. */
  takenOff(test: CheckingTest, newTeacherName: string): StaffNotice {
    return forTeacher(
      test,
      'taken_off',
      `Paper checking reassigned: ${test.testName}`,
      `${testContext(test)}. This checking has been reassigned to ${newTeacherName || 'another teacher'}. No further action is needed from you.`,
    );
  },

  /** To the teacher, when an admin removes the assignment. */
  removed(test: CheckingTest): StaffNotice {
    return forTeacher(
      test,
      'removed',
      `Paper checking withdrawn: ${test.testName}`,
      `${testContext(test)}. This checking assignment has been withdrawn. No further action is needed from you.`,
    );
  },

  deadlineChanged(
    test: CheckingTest,
    deadline: Date,
    previous: Date,
  ): StaffNotice {
    return forTeacher(
      test,
      'deadline_changed',
      `Checking deadline changed: ${test.testName}`,
      `${testContext(test)}. The new deadline is ${formatDeadline(deadline)} (previously ${formatDeadline(previous)}).`,
    );
  },

  reminder(
    test: CheckingTest,
    which: '24h' | '3h' | '1h',
    deadline: Date,
    status: CheckingStatus,
  ): StaffNotice {
    const left = { '24h': '24 hours', '3h': '3 hours', '1h': '1 hour' }[which];
    return forTeacher(
      test,
      `reminder_${which}`,
      `Reminder: checking due in ${left}`,
      `${test.testName} (${testContext(test)}) is due by ${formatDeadline(deadline)}. Current status: ${CHECKING_LABELS[status]}. Please update the status.`,
    );
  },

  overdue(
    test: CheckingTest,
    deadline: Date,
    status: CheckingStatus,
  ): StaffNotice {
    return forTeacher(
      test,
      'overdue',
      `Checking overdue: ${test.testName}`,
      `${testContext(test)}. The deadline of ${formatDeadline(deadline)} has passed and the status is ${CHECKING_LABELS[status]}. Please complete the checking and update the status.`,
    );
  },

  overdueForAdmins(
    test: CheckingTest,
    teacherName: string,
    deadline: Date,
    status: CheckingStatus,
  ): StaffNotice {
    return forAdmin(
      test,
      'overdue_admin',
      `Checking overdue: ${test.testName}`,
      `${teacherName || 'The assigned teacher'} has not completed checking for ${testContext(test)}. Deadline: ${formatDeadline(deadline)}. Status: ${CHECKING_LABELS[status]}.`,
    );
  },

  /** To the admins, when the teacher sets Checked or Marks uploaded. */
  progress(
    test: CheckingTest,
    teacherName: string,
    status: 'checked' | 'marks_uploaded',
  ): StaffNotice {
    const who = teacherName || 'The assigned teacher';
    return status === 'checked'
      ? forAdmin(
          test,
          'checked',
          `Papers checked: ${test.testName}`,
          `${who} has finished checking ${testContext(test)}. Marks are not uploaded yet.`,
        )
      : forAdmin(
          test,
          'marks_uploaded',
          `Marks uploaded: ${test.testName}`,
          `${who} has uploaded the marks for ${testContext(test)}.`,
        );
  },
};
