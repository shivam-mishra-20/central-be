/**
 * Institute scheduling policy — the single source of truth for WHICH schedule
 * arrangements this institute considers legal.
 *
 * Everything here is a business decision, not a technical one. The validation
 * engine (scheduleValidator.ts) contains no institute-specific assumptions of
 * its own; it only asks this policy. To support a different institute or a
 * changed workflow, flip a value here (or set the env var) — never edit the
 * rule engine or a route.
 */

function bool(v: string | undefined, fallback: boolean): boolean {
  const s = (v ?? '').trim().toLowerCase();
  if (!s) return fallback;
  return s === 'true' || s === '1' || s === 'yes' || s === 'on';
}
function int(v: string | undefined, fallback: number): number {
  const n = parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Severity a rule reports at. 'off' disables the rule entirely; 'info' is worth
 * saying but is not a problem (a combined class) and never asks for a review.
 */
export type RuleSeverity = 'error' | 'warning' | 'info' | 'off';

export interface SchedulePolicy {
  /**
   * THE institute-specific rule this engine was built for. Batches taught by
   * the SAME teacher in the SAME room at the SAME time sit together: 9th Sanyam
   * and 9th ICSE, both "Priyanshu sir P3". Generic school-scheduling logic calls
   * that a double-booking; here it is one combined class and entirely valid,
   * whichever classes the batches belong to.
   */
  allowCombinedBatchSessions: boolean;

  /**
   * Whether a combined session is also allowed to share one teacher. True here:
   * a combined session IS one teacher taking both batches together, so flagging
   * the shared teacher would reject the very arrangement above.
   */
  combinedSessionSharesTeacher: boolean;

  /**
   * Whether the batches must be in the SAME room to count as combined. Keep
   * true: it is what makes the rule safe. One teacher listed against two
   * batches in two DIFFERENT rooms is not a combined session — that teacher
   * would have to be in two places at once, and stays a real conflict.
   */
  combinedSessionRequiresSameRoom: boolean;

  /** A combined class, said on each of its rows. */
  combinedClass: RuleSeverity;

  /**
   * A combined class whose batches are of different classes (9 and 10 ICSE).
   * It happens, but it is also what one wrong cell looks like, so the admin is
   * asked to confirm it (dayConfirmations.ts).
   */
  combinedAcrossClasses: RuleSeverity;

  /** Two different teachers in one room at overlapping times. */
  roomDoubleBooking: RuleSeverity;

  /**
   * Two classes in one room at overlapping times when one of them names no
   * teacher (two tests in one hall). Nothing says two people need the room.
   */
  roomSharedWithoutTeacher: RuleSeverity;

  /** One teacher in two rooms at overlapping times. */
  teacherDoubleBooking: RuleSeverity;

  /**
   * One teacher in two classes at overlapping times when at least one has no
   * room. They may be sitting together, so nothing says it is two places.
   */
  teacherSharedWithoutRoom: RuleSeverity;

  /** Booking a teacher who has an approved (non half-day) leave that day. */
  teacherOnApprovedLeave: RuleSeverity;

  /**
   * Fallback only. The rooms a class can be booked into are the institute's
   * own room list (core/config/scheduleRooms.ts, edited on the Schedule page),
   * which every write path passes to `clampRoomNumber`. This range applies only
   * to a caller that has no list to hand.
   */
  roomNumberRange: { min: number; max: number };

  /** A row with neither teacherId nor teacherName — saved as TBA. */
  missingTeacher: RuleSeverity;

  /** A row with no room at all. (A room that is not on the list is always an error.) */
  missingRoom: RuleSeverity;

  /** A row whose batch text matched no configured batch — kept as free text. */
  missingBatch: RuleSeverity;

  /** A row the AI import flagged as uncertain. */
  aiFlaggedRow: RuleSeverity;
}

export const schedulePolicy: SchedulePolicy = {
  allowCombinedBatchSessions: bool(process.env.SCHEDULE_ALLOW_COMBINED_BATCHES, true),
  combinedSessionSharesTeacher: bool(process.env.SCHEDULE_COMBINED_SHARES_TEACHER, true),
  combinedSessionRequiresSameRoom: bool(process.env.SCHEDULE_COMBINED_REQUIRES_SAME_ROOM, true),

  combinedClass: 'info',
  combinedAcrossClasses: 'warning',
  roomDoubleBooking: bool(process.env.SCHEDULE_BLOCK_ROOM_DOUBLE_BOOKING, true) ? 'error' : 'off',
  roomSharedWithoutTeacher: bool(
    process.env.SCHEDULE_BLOCK_ROOM_DOUBLE_BOOKING,
    true,
  )
    ? 'warning'
    : 'off',
  teacherDoubleBooking: bool(process.env.SCHEDULE_BLOCK_TEACHER_DOUBLE_BOOKING, true) ? 'error' : 'off',
  teacherSharedWithoutRoom: bool(
    process.env.SCHEDULE_BLOCK_TEACHER_DOUBLE_BOOKING,
    true,
  )
    ? 'warning'
    : 'off',
  teacherOnApprovedLeave: bool(process.env.SCHEDULE_BLOCK_TEACHER_ON_LEAVE, true) ? 'error' : 'off',

  roomNumberRange: {
    min: int(process.env.SCHEDULE_ROOM_MIN, 1),
    max: int(process.env.SCHEDULE_ROOM_MAX, 11),
  },

  missingTeacher: 'warning',
  missingRoom: 'warning',
  missingBatch: 'warning',
  aiFlaggedRow: 'warning',
};

/** Read the active policy. A function (not a bare export) so callers can never
 *  capture a stale copy, and so a future DB-backed policy is a drop-in here. */
export function getSchedulePolicy(): SchedulePolicy {
  return schedulePolicy;
}
