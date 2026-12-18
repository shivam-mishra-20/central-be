/**
 * Centralized schedule validation engine.
 *
 * This module owns HOW schedules are checked; schedulePolicy.ts owns WHICH
 * arrangements this institute allows. Nothing here hardcodes an institute
 * assumption — every judgement routes through the policy, so a different
 * workflow is a policy change, not a code change.
 *
 * All three entry points that can create or change a schedule evaluate the
 * SAME rules through this engine:
 *   - POST /api/schedule           (manual single entry)
 *   - PUT  /api/schedule/:id       (manual edit)
 *   - an import's draft, and publishing it  (dayChecks.ts)
 * They previously carried three separate copies of the logic, which is how they
 * came to disagree about what a conflict even is.
 *
 * The engine is pure and synchronous: callers fetch the candidate sessions they
 * care about (from the request, from Mongo, or both) and hand them in. That
 * keeps the rules unit-testable and keeps query shape out of the rule layer.
 */
import { normalizeClassValue } from '../../config/studentBatchConfig';
import { getSchedulePolicy, RuleSeverity, SchedulePolicy } from './schedulePolicy';
import { teacherKey } from './sheetLabels';

export interface ScheduleSession {
  /** Draft rows carry tempId; persisted rows carry _id. Either may be absent. */
  tempId?: string;
  id?: string;
  classLevel: string;
  /** Primary batch label. Kept for messages and single-batch rows. */
  batch?: string;
  /** Full batch list when a row covers several batches at once. */
  batches?: string[];
  startTimeSlot: string;
  endTimeSlot: string;
  /** Null when the class has no room: it is then compared with nobody's room. */
  roomNumber: number | null;
  /** A room was named, but it is not one this class can be booked into. */
  roomRejected?: boolean;
  /** The room's display name, for messages. Falls back to "Room <number>". */
  roomName?: string;
  teacherId?: string;
  teacherName?: string;
  /** Everyone else teaching it. As busy as the main teacher. */
  coTeachers?: { teacherId?: string; teacherName?: string }[];
  /** "exam" for a test, which needs no teacher. */
  type?: string;
  /** Set by the AI import when a field was uncertain. */
  needsReview?: boolean;
  /** The sheet cell it was read from. Rows from one merged cell share it. */
  sourceCell?: string;
  /**
   * A room the sheet names that is not on the list. Reported by the caller
   * (sheetRowChecks.ts), so it is not also called a missing room here.
   */
  roomText?: string;
}

export interface ValidationIssue {
  tempId?: string;
  field?: string;
  /** 'info' is never a problem: it blocks nothing and needs no review. */
  severity: 'error' | 'warning' | 'info';
  message: string;
  /** Stable identifier of the rule that produced this, for logs and UI. */
  rule: string;
}

function minutes(time: string): number {
  const [h, m] = String(time || '').split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return NaN;
  return h * 60 + m;
}

/** Proper overlap, not exact-start match — back-to-back slots (3:30-4:30, 4:30-5:30) never overlap. */
export function timeRangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const as = minutes(aStart), ae = minutes(aEnd), bs = minutes(bStart), be = minutes(bEnd);
  if ([as, ae, bs, be].some((n) => Number.isNaN(n))) return false;
  return as < be && bs < ae;
}

export function isValidTimeString(s: unknown): s is string {
  return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

/**
 * Room number, or null when it is not a room a class can be booked into.
 *
 * `bookable` is the organization's room list — its switched-on rooms, from
 * `core/config/scheduleRooms.ts` (`bookableRoomNumbers`). Every write path
 * passes it, so a room added on the Schedule page (12, 13, …) is accepted and a
 * switched-off one is not. The policy's numeric range is only the fallback for
 * a caller with no list to hand.
 */
export function clampRoomNumber(
  raw: unknown,
  bookable?: ReadonlySet<number> | null,
  policy: SchedulePolicy = getSchedulePolicy()
): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (bookable) return bookable.has(rounded) ? rounded : null;
  const { min, max } = policy.roomNumberRange;
  return rounded >= min && rounded <= max ? rounded : null;
}

/** What to say about a room that is not on the list. Rooms may be named, so no "1 to 11". */
export const ROOM_REJECTED_MESSAGE =
  'Choose a room from the room list, or leave the room empty — this one is unknown or switched off.';

function normalizeBatchLabel(b: unknown): string {
  return String(b || '').trim().toLowerCase();
}

/** Every batch a session covers, normalized. Empty when the row has no batch. */
function batchSet(s: ScheduleSession): Set<string> {
  const all = [
    ...(Array.isArray(s.batches) ? s.batches : []),
    ...(s.batch ? [s.batch] : []),
  ]
    .map(normalizeBatchLabel)
    .filter(Boolean);
  return new Set(all);
}

export function sameClass(
  a: Pick<ScheduleSession, 'classLevel'>,
  b: Pick<ScheduleSession, 'classLevel'>,
): boolean {
  const an = normalizeClassValue(a.classLevel) || String(a.classLevel || '').trim();
  const bn = normalizeClassValue(b.classLevel) || String(b.classLevel || '').trim();
  return !!an && an === bn;
}

/** No batch in common — "different batches" in the policy's sense. */
function batchesAreDisjoint(a: ScheduleSession, b: ScheduleSession): boolean {
  const as = batchSet(a);
  const bs = batchSet(b);
  if (!as.size || !bs.size) return false; // an unbatched row is not "a different batch"
  for (const x of as) if (bs.has(x)) return false;
  return true;
}

/** Every teacher of a session who has an id, with a name for messages. */
export function sessionTeachers(
  s: Pick<ScheduleSession, 'teacherId' | 'teacherName' | 'coTeachers'>,
): { id: string; name?: string }[] {
  const byId = new Map<string, string | undefined>();
  for (const teacher of [
    { teacherId: s.teacherId, teacherName: s.teacherName },
    ...(s.coTeachers ?? []),
  ]) {
    const id = teacher.teacherId ? String(teacher.teacherId) : '';
    if (id && !byId.has(id)) byId.set(id, teacher.teacherName || undefined);
  }
  return Array.from(byId, ([id, name]) => ({ id, name }));
}

/** Names that mean "nobody yet". */
const NO_TEACHER = new Set(['', 'tba', 'tbd', 'n a', 'na', 'none']);

/**
 * Everyone teaching a session, as compared with another session's: by account,
 * and by name, because older rows hold a name only. Empty when nobody is named.
 */
function teacherKeys(s: ScheduleSession): string[][] {
  return [
    { teacherId: s.teacherId, teacherName: s.teacherName },
    ...(s.coTeachers ?? []),
  ]
    .map((teacher) => {
      const name = teacherKey(teacher.teacherName);
      return [
        ...(teacher.teacherId ? [`id:${teacher.teacherId}`] : []),
        ...(NO_TEACHER.has(name) ? [] : [`name:${name}`]),
      ];
    })
    .filter((keys) => keys.length > 0);
}

function shareTeacher(a: ScheduleSession, b: ScheduleSession): boolean {
  const known = new Set(teacherKeys(a).flat());
  return teacherKeys(b).some((keys) => keys.some((key) => known.has(key)));
}

export function sessionLabel(s: ScheduleSession): string {
  return `Class ${s.classLevel}${s.batch ? ' ' + s.batch : ''}`;
}

/**
 * The same real-world session seen twice: identical class, identical batch(es)
 * and an identical time range. Happens whenever an already-saved day is
 * re-imported or re-reviewed, and when a row is compared against its own
 * persisted copy. Never a conflict.
 */
export function isSameSession(a: ScheduleSession, b: ScheduleSession): boolean {
  if (!sameClass(a, b)) return false;
  const as = batchSet(a);
  const bs = batchSet(b);
  if (as.size !== bs.size) return false;
  for (const x of as) if (!bs.has(x)) return false;
  return a.startTimeSlot === b.startTimeSlot && a.endTimeSlot === b.endTimeSlot;
}

/**
 * INSTITUTE RULE (policy.allowCombinedBatchSessions): batches taught by the same
 * teacher in the same room at one time are one combined class, not a clash.
 *
 *   9th Sanyam  4:30-5:30  Priyanshu sir  P3
 *   9th ICSE    4:30-5:30  Priyanshu sir  P3   -> one combined class
 *
 *   9th Sanyam  5:30-6:30  Govind sir     P3
 *   9th ICSE    5:30-6:30  Chandan sir    P3   -> a clash: two teachers, one room
 *
 * The batches may be of different classes; that the admin is asked to confirm
 * (rule `combinedAcrossClasses`). Requires the SAME room by default:
 * the same teacher against two batches in two DIFFERENT rooms is one person in
 * two places, and stays a conflict.
 *
 * When one of the rows names no teacher, two batches of ONE class sharing a room
 * are still combined (a test both batches sit): nothing says two people need it.
 * So are two rows read from one merged cell, whatever the cell says.
 */
export function isCombinedBatchSession(
  a: ScheduleSession,
  b: ScheduleSession,
  policy: SchedulePolicy = getSchedulePolicy()
): boolean {
  if (!policy.allowCombinedBatchSessions) return false;
  const oneClass = sameClass(a, b);
  // One batch cannot be combined with itself.
  if (oneClass && !batchesAreDisjoint(a, b)) return false;
  const shared = shareTeacher(a, b);
  const bothTaught = teacherKeys(a).length > 0 && teacherKeys(b).length > 0;
  if (bothTaught && !shared) return false;

  const oneCell = Boolean(a.sourceCell) && a.sourceCell === b.sourceCell;
  const oneRoom = a.roomNumber !== null && a.roomNumber === b.roomNumber;
  if (policy.combinedSessionRequiresSameRoom && !oneRoom) {
    // A merged cell with no room is still one class; with two rooms it is not.
    if (!oneCell || a.roomNumber !== b.roomNumber) return false;
  }
  return shared || oneCell || (oneClass && oneRoom);
}

function push(
  issues: ValidationIssue[],
  severity: RuleSeverity,
  issue: Omit<ValidationIssue, 'severity'>
): void {
  if (severity === 'off') return;
  issues.push({ ...issue, severity });
}

/**
 * Resource conflicts between one session and the sessions it might compete
 * with. `others` must already exclude the session itself.
 *
 * `siblings`: the others are rows of the same draft, not classes already saved,
 * so a row for the same batch and time is a second class and not a saved copy.
 */
export function findSessionConflicts(
  entry: ScheduleSession,
  others: ScheduleSession[],
  policy: SchedulePolicy = getSchedulePolicy(),
  siblings = false,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const room = entry.roomName || `Room ${entry.roomNumber}`;

  for (const other of others) {
    if (!timeRangesOverlap(entry.startTimeSlot, entry.endTimeSlot, other.startTimeSlot, other.endTimeSlot)) {
      continue;
    }
    if (!siblings && isSameSession(entry, other)) continue;

    const combined = isCombinedBatchSession(entry, other, policy);
    const when = `at an overlapping time (${other.startTimeSlot}-${other.endTimeSlot})`;

    // A combined session shares its room by definition — that is the whole
    // arrangement — so the room rule does not apply to this pair.
    if (combined) {
      const oneClass = sameClass(entry, other);
      push(
        issues,
        oneClass ? policy.combinedClass : policy.combinedAcrossClasses,
        {
          tempId: entry.tempId,
          rule: oneClass ? 'combinedClass' : 'combinedAcrossClasses',
          message: `Combined ${oneClass ? 'class' : 'across classes'} with ${sessionLabel(other)} (${other.startTimeSlot}-${other.endTimeSlot}).`,
        },
      );
    } else if (
      entry.roomNumber !== null &&
      entry.roomNumber === other.roomNumber
    ) {
      const bothTaught =
        teacherKeys(entry).length > 0 && teacherKeys(other).length > 0;
      push(
        issues,
        bothTaught ? policy.roomDoubleBooking : policy.roomSharedWithoutTeacher,
        {
          tempId: entry.tempId,
          field: 'roomNumber',
          rule: bothTaught ? 'roomDoubleBooking' : 'roomSharedWithoutTeacher',
          message: `${room} is already used by ${sessionLabel(other)}${other.teacherName ? ` (${other.teacherName})` : ''} ${when}.`,
        },
      );
    }

    if (combined && policy.combinedSessionSharesTeacher) continue;
    const roomsKnown = entry.roomNumber !== null && other.roomNumber !== null;
    const busy = new Set(sessionTeachers(other).map((teacher) => teacher.id));
    for (const teacher of sessionTeachers(entry)) {
      if (!busy.has(teacher.id)) continue;
      push(
        issues,
        roomsKnown
          ? policy.teacherDoubleBooking
          : policy.teacherSharedWithoutRoom,
        {
          tempId: entry.tempId,
          field: 'teacherId',
          rule: roomsKnown
            ? 'teacherDoubleBooking'
            : 'teacherSharedWithoutRoom',
          message: `${teacher.name || 'This teacher'} is already assigned to ${sessionLabel(other)} ${when}.${
            roomsKnown ? '' : ' If they sit together, give both the same room.'
          }`,
        },
      );
    }
  }

  return issues;
}

/** Per-row field checks (shape, not conflicts). Severities come from policy. */
export function validateSessionFields(
  entry: ScheduleSession,
  policy: SchedulePolicy = getSchedulePolicy()
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const tempId = entry.tempId;

  if (!entry.classLevel) {
    push(issues, 'error', { tempId, field: 'classLevel', rule: 'classRequired', message: 'Class is required.' });
  }

  const validStart = isValidTimeString(entry.startTimeSlot);
  const validEnd = isValidTimeString(entry.endTimeSlot);
  if (!validStart || !validEnd) {
    push(issues, 'error', {
      tempId, field: 'startTimeSlot', rule: 'timeRequired',
      message: 'A valid start and end time are required.',
    });
  } else if (minutes(entry.endTimeSlot) <= minutes(entry.startTimeSlot)) {
    push(issues, 'error', {
      tempId, field: 'endTimeSlot', rule: 'timeOrder',
      message: 'End time must be after start time.',
    });
  }

  if (entry.roomNumber === null && !entry.roomRejected) {
    if (!entry.roomText) {
      push(issues, policy.missingRoom, {
        tempId,
        field: 'roomNumber',
        rule: 'missingRoom',
        message: 'Room missing — it will be saved without a room.',
      });
    }
  } else if (entry.roomNumber === null) {
    push(issues, 'error', {
      tempId, field: 'roomNumber', rule: 'roomRange',
      // Not "between 1 and 11" any more: the rooms are the institute's own
      // list (Schedule page → Manage Rooms), and may be named rather than numbered.
      message: ROOM_REJECTED_MESSAGE,
    });
  }

  // A test needs nobody to teach it.
  if (!entry.teacherId && !entry.teacherName && entry.type !== 'exam') {
    push(issues, policy.missingTeacher, {
      tempId, field: 'teacherName', rule: 'missingTeacher',
      message: 'No teacher assigned — will be saved as TBA.',
    });
  }
  if (!entry.batch && !(entry.batches && entry.batches.length)) {
    push(issues, policy.missingBatch, {
      tempId, field: 'batch', rule: 'missingBatch',
      message: 'No batch matched — kept as free text.',
    });
  }
  if (entry.needsReview) {
    push(issues, policy.aiFlaggedRow, {
      tempId, rule: 'aiFlaggedRow',
      message: 'This row still has AI-flagged fields worth double-checking.',
    });
  }

  return issues;
}

/**
 * Validate a whole draft set: each row's fields, each row against its
 * siblings, and each row against what is already saved.
 */
export function validateSessionSet(
  entries: ScheduleSession[],
  existing: ScheduleSession[] = [],
  policy: SchedulePolicy = getSchedulePolicy()
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  entries.forEach((entry, idx) => {
    issues.push(...validateSessionFields(entry, policy));

    if (!isValidTimeString(entry.startTimeSlot) || !isValidTimeString(entry.endTimeSlot)) return;

    const siblings = entries.filter((_, i) => i !== idx);
    issues.push(...findSessionConflicts(entry, siblings, policy, true));
    if (existing.length) {
      issues.push(...findSessionConflicts(entry, existing, policy));
    }
  });

  return issues;
}

export function hasBlockingIssue(issues: ValidationIssue[]): boolean {
  return issues.some((i) => i.severity === 'error');
}
