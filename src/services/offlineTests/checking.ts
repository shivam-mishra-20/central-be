/**
 * Notes and paper-checking assignments on an offline test.
 *
 * Each change is made on the test document in memory and returns the notices
 * it calls for; the caller saves the test FIRST and only then sends them
 * (`deliver`), so nobody is told about a change that was not stored.
 *
 * Who may do what is decided by the caller (the controller): admins write the
 * note and assign; the assigned teacher (or an admin) updates the status.
 */

import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import User from '../../models/User';
import type {
  CheckingStatus,
  ICheckingHistoryEntry,
  ITestChecking,
} from '../../models/TestResult';
import { sendStaffNotifications } from '../notificationService';
import { notices, type CheckingTest, type StaffNotice } from './messages';
import { NOTE_MAX_LENGTH, freshReminders, hasResults } from './rules';

export interface Actor {
  id: string;
  name: string;
}

export class CheckingError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** A notice and who gets it: one teacher, or every admin except `except`. */
export type Outgoing =
  | { to: 'teacher'; teacherId: string; notice: StaffNotice }
  | { to: 'admins'; except?: string; notice: StaffNotice };

/** The fields of a TestResult document these functions read and change. */
export interface CheckableTest extends CheckingTest {
  testDate?: string;
  studentResults?: unknown[];
  note?: {
    text: string;
    updatedBy: string;
    updatedByName: string;
    updatedAt: Date;
  } | null;
  checking?: ITestChecking | null;
  checkingHistory?: ICheckingHistoryEntry[];
}

const HISTORY_LIMIT = 100;

/** A Mongoose sub-document as plain fields (spreading one copies its internals). */
function plain<T>(value: T): T {
  const doc = value as unknown as { toObject?: () => T } | null | undefined;
  return doc && typeof doc.toObject === 'function' ? doc.toObject() : value;
}

function record(test: CheckableTest, entry: ICheckingHistoryEntry): void {
  const history = [...(test.checkingHistory ?? []).map(plain), entry];
  test.checkingHistory = history.slice(-HISTORY_LIMIT);
}

// ── Note ────────────────────────────────────────────────────────────────────

/** Write, edit or clear (empty text) the test's note. Notifies nobody. */
export function applyNote(
  test: CheckableTest,
  rawText: unknown,
  actor: Actor,
  now = new Date(),
): void {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (
    rawText !== null &&
    rawText !== undefined &&
    typeof rawText !== 'string'
  ) {
    throw new CheckingError(400, 'NOTE_INVALID', 'The note must be text.');
  }
  if (text.length > NOTE_MAX_LENGTH) {
    throw new CheckingError(
      400,
      'NOTE_TOO_LONG',
      `Keep the note to ${NOTE_MAX_LENGTH} characters (it has ${text.length}).`,
    );
  }
  if (!text) {
    test.note = null;
    return;
  }
  if (test.note?.text === text) return;
  test.note = {
    text,
    updatedBy: actor.id,
    updatedByName: actor.name,
    updatedAt: now,
  };
}

// ── Teacher ─────────────────────────────────────────────────────────────────

/** An approved, current teacher of this organization (the tenant plugin scopes the read). */
export async function findTeacher(
  teacherId: unknown,
): Promise<{ id: string; name: string }> {
  const id = String(teacherId ?? '').trim();
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new CheckingError(
      400,
      'TEACHER_REQUIRED',
      'Choose the teacher who will check the papers.',
    );
  }
  const teacher = await User.findOne({
    _id: id,
    role: 'teacher',
    status: 'approved',
    archivedAt: null,
  })
    .select('_id name')
    .lean<{ _id: unknown; name?: string } | null>();
  if (!teacher) {
    throw new CheckingError(
      400,
      'TEACHER_NOT_FOUND',
      'That teacher was not found. Choose another teacher.',
    );
  }
  return { id: String(teacher._id), name: String(teacher.name || '') };
}

/** A deadline from the request: an ISO instant (the clients send IST, "+05:30"). */
export function parseDeadline(value: unknown): Date {
  const date =
    typeof value === 'string' || value instanceof Date
      ? new Date(value)
      : new Date(NaN);
  if (Number.isNaN(date.getTime())) {
    throw new CheckingError(
      400,
      'DEADLINE_REQUIRED',
      'Set a deadline date and time for the checking.',
    );
  }
  return date;
}

// ── Assign, reassign, change the deadline ───────────────────────────────────

/**
 * Give the checking to `teacher` by `deadline`: a first assignment, a
 * reassignment, a new deadline, or both. A change of teacher starts again at
 * Assigned. Whenever the teacher or the deadline changes the deadline must lie
 * ahead, and the reminders start again from it.
 */
export function applyAssignment(
  test: CheckableTest,
  teacher: { id: string; name: string },
  deadline: Date,
  actor: Actor,
  now = new Date(),
): Outgoing[] {
  const current = plain(test.checking ?? null);
  const sameTeacher = !!current && current.teacherId === teacher.id;
  const sameDeadline =
    !!current && new Date(current.deadline).getTime() === deadline.getTime();
  if (sameTeacher && sameDeadline) return [];

  if (deadline.getTime() <= now.getTime()) {
    throw new CheckingError(
      400,
      'DEADLINE_PASSED',
      'The deadline must be later than now.',
    );
  }

  const fresh = {
    assignmentId: randomUUID(),
    deadline,
    reminders: freshReminders(deadline, now),
  };

  if (!current) {
    test.checking = {
      ...fresh,
      teacherId: teacher.id,
      teacherName: teacher.name,
      status: 'assigned',
      assignedBy: actor.id,
      assignedByName: actor.name,
      assignedAt: now,
      statusUpdatedAt: now,
      statusUpdatedBy: actor.id,
    };
    record(test, {
      at: now,
      action: 'assigned',
      byId: actor.id,
      byName: actor.name,
      teacherId: teacher.id,
      teacherName: teacher.name,
      deadline,
      status: 'assigned',
    });
    return [
      {
        to: 'teacher',
        teacherId: teacher.id,
        notice: notices.assigned(test, deadline),
      },
    ];
  }

  if (!sameTeacher) {
    const previous = { id: current.teacherId, name: current.teacherName };
    test.checking = {
      ...fresh,
      teacherId: teacher.id,
      teacherName: teacher.name,
      status: 'assigned',
      assignedBy: actor.id,
      assignedByName: actor.name,
      assignedAt: now,
      statusUpdatedAt: now,
      statusUpdatedBy: actor.id,
    };
    record(test, {
      at: now,
      action: 'reassigned',
      byId: actor.id,
      byName: actor.name,
      teacherId: teacher.id,
      teacherName: teacher.name,
      previousTeacherId: previous.id,
      previousTeacherName: previous.name,
      deadline,
      ...(sameDeadline ? {} : { previousDeadline: new Date(current.deadline) }),
      status: 'assigned',
      previousStatus: current.status,
    });
    return [
      {
        to: 'teacher',
        teacherId: teacher.id,
        notice: notices.assigned(test, deadline),
      },
      {
        to: 'teacher',
        teacherId: previous.id,
        notice: notices.takenOff(test, teacher.name),
      },
    ];
  }

  const previousDeadline = new Date(current.deadline);
  test.checking = { ...current, ...fresh };
  record(test, {
    at: now,
    action: 'deadline_changed',
    byId: actor.id,
    byName: actor.name,
    teacherId: current.teacherId,
    teacherName: current.teacherName,
    deadline,
    previousDeadline,
  });
  return [
    {
      to: 'teacher',
      teacherId: current.teacherId,
      notice: notices.deadlineChanged(test, deadline, previousDeadline),
    },
  ];
}

/** Take the checking off the test. The teacher is told it was withdrawn. */
export function removeAssignment(
  test: CheckableTest,
  actor: Actor,
  now = new Date(),
): Outgoing[] {
  const current = plain(test.checking ?? null);
  if (!current) return [];
  test.checking = null;
  record(test, {
    at: now,
    action: 'removed',
    byId: actor.id,
    byName: actor.name,
    previousTeacherId: current.teacherId,
    previousTeacherName: current.teacherName,
    previousDeadline: new Date(current.deadline),
    previousStatus: current.status,
  });
  return [
    {
      to: 'teacher',
      teacherId: current.teacherId,
      notice: notices.removed(test),
    },
  ];
}

/**
 * Move the checking to `status`. Marks uploaded needs marks saved on the test:
 * otherwise the list would show "Marks uploaded" beside "Results pending".
 * Checked and Marks uploaded tell the admins (all but the one who set it).
 */
export function applyStatus(
  test: CheckableTest,
  status: CheckingStatus,
  actor: Actor,
  now = new Date(),
): Outgoing[] {
  const current = plain(test.checking ?? null);
  if (!current) {
    throw new CheckingError(
      409,
      'NOT_ASSIGNED',
      'This test has no checking assignment.',
    );
  }
  if (current.status === status) return [];
  if (status === 'marks_uploaded' && !hasResults(test)) {
    throw new CheckingError(
      409,
      'MARKS_NOT_SAVED',
      'Save the marks first, then mark them as uploaded.',
    );
  }
  const previousStatus = current.status;
  test.checking = {
    ...current,
    status,
    statusUpdatedAt: now,
    statusUpdatedBy: actor.id,
  };
  record(test, {
    at: now,
    action: 'status_changed',
    byId: actor.id,
    byName: actor.name,
    teacherId: current.teacherId,
    teacherName: current.teacherName,
    status,
    previousStatus,
  });
  if (status === 'checked' || status === 'marks_uploaded') {
    return [
      {
        to: 'admins',
        except: actor.id,
        notice: notices.progress(test, current.teacherName, status),
      },
    ];
  }
  return [];
}

// ── Sending ─────────────────────────────────────────────────────────────────

/** Approved, current admins of this organization (the tenant plugin scopes the read). */
export async function adminIds(): Promise<string[]> {
  const admins = await User.find({
    role: 'admin',
    status: 'approved',
    archivedAt: null,
  })
    .select('_id')
    .lean<{ _id: unknown }[]>();
  return admins.map((a) => String(a._id));
}

/** Send what a change called for. Never throws: the change is already saved. */
export async function deliver(outgoing: Outgoing[]): Promise<void> {
  if (outgoing.length === 0) return;
  let admins: string[] | null = null;
  for (const item of outgoing) {
    try {
      if (item.to === 'teacher') {
        await sendStaffNotifications([item.teacherId], item.notice);
      } else {
        admins ??= await adminIds();
        const to = admins.filter((id) => id !== item.except);
        if (to.length) await sendStaffNotifications(to, item.notice);
      }
    } catch (error) {
      console.error(
        '[offlineTests] notification error:',
        (error as Error).message,
      );
    }
  }
}
