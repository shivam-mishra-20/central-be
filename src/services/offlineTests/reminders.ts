/**
 * Paper-checking reminders, for the organization in context (the cron runs it
 * once per organization through forEachOrg).
 *
 *   24 hours before the deadline   the teacher is reminded
 *   3 hours before                 the teacher is reminded again
 *   1 hour before                  and once more, also when the papers were given that late
 *   at the deadline                the teacher and the admins are told it is overdue
 *
 * Each notice goes out once, and never once the status is Marks uploaded.
 *
 * ── Once, across servers ────────────────────────────────────────────────────
 * Several server instances may run this at the same moment. A notice is sent
 * only by the run whose single `findOneAndUpdate` stamps it: the filter asks
 * that the notice is still unstamped, the assignment is the same one (its
 * `assignmentId`) and the status is still open. One run wins; the others match
 * nothing and send nothing. The stamp is written before the notice is sent, so
 * a crash in between loses a reminder rather than repeating it.
 */

import TestResult from '../../models/TestResult';
import { notices } from './messages';
import { deliver, type Outgoing } from './checking';
import {
  OPEN_CHECKING_STATUSES,
  REMINDER_24H_MS,
  dueReminder,
  reminderField,
  type LeanTest,
  type ReminderKey,
} from './rules';

/** What each reminder calls the time that is left. */
const LEFT = { before24h: '24h', before3h: '3h', before1h: '1h' } as const;

export interface ReminderRun {
  examined: number;
  sent: { testId: string; reminder: ReminderKey }[];
}

export async function runCheckingReminders(
  now: Date = new Date(),
): Promise<ReminderRun> {
  const candidates = await TestResult.find({
    'checking.status': { $in: OPEN_CHECKING_STATUSES },
    'checking.deadline': { $lte: new Date(now.getTime() + REMINDER_24H_MS) },
  })
    .select('_id testName class batch subject note checking')
    .lean<LeanTest[]>();

  const run: ReminderRun = { examined: candidates.length, sent: [] };

  for (const test of candidates) {
    const due = dueReminder(test.checking, now);
    if (!due || !test.checking) continue;

    const stamp: Record<string, Date> = {};
    for (const key of [due.send, ...due.close])
      stamp[`checking.reminders.${reminderField(key)}`] = now;

    const claimed = await TestResult.findOneAndUpdate(
      {
        _id: test._id,
        'checking.assignmentId': test.checking.assignmentId,
        'checking.status': { $in: OPEN_CHECKING_STATUSES },
        [`checking.reminders.${reminderField(due.send)}`]: null,
      },
      { $set: stamp },
      { new: true },
    ).lean<LeanTest | null>();
    if (!claimed?.checking) continue;

    const { teacherId, teacherName, deadline, status } = claimed.checking;
    const outgoing: Outgoing[] =
      due.send === 'overdue'
        ? [
            {
              to: 'teacher',
              teacherId,
              notice: notices.overdue(claimed, new Date(deadline), status),
            },
            {
              to: 'admins',
              notice: notices.overdueForAdmins(
                claimed,
                teacherName,
                new Date(deadline),
                status,
              ),
            },
          ]
        : [
            {
              to: 'teacher',
              teacherId,
              notice: notices.reminder(
                claimed,
                LEFT[due.send],
                new Date(deadline),
                status,
              ),
            },
          ];
    await deliver(outgoing);
    run.sent.push({ testId: String(claimed._id), reminder: due.send });
  }
  return run;
}
