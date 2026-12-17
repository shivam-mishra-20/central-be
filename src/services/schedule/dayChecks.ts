/**
 * Everything that must hold before a date's rows can be published, and turning
 * the checked rows into classes.
 *
 * Run every time a draft is saved or read, so the review screen shows what is
 * open now, and once more when it is published. The rules themselves are in
 * scheduleValidator.ts (clashes, times, rooms), sheetRowChecks.ts (names the
 * Excel sheet uses), scheduleBatchResolver.ts (batches) and, here, the two that
 * need the whole day: a teacher's leave, and the same class twice.
 *
 * The rows are checked against each other only. Publishing replaces the date's
 * saved classes, and the weekly timetable does not run on a published date.
 */

import {
  bookableRoomNumbers,
  getScheduleRooms,
  roomLabel,
} from '../../core/config/scheduleRooms';
import { currentOrgId } from '../../core/tenancy/context';
import { formatDateKey, isDateKey } from '../../utils/istDate';
import {
  getStudentBatchConfigFromDatabase,
  matchBatchName,
} from '../batchConfigService';
import { resolveSubject } from '../subjectService';
import { unnamedSubject } from './dayMessages';
import { classKey, type DayRow } from './dayRows';
import { coTeachersFromInput, entryBatches, roomFromInput } from './rowInput';
import { checkEntryBatches } from './scheduleBatchResolver';
import { getSchedulePolicy } from './schedulePolicy';
import {
  hasBlockingIssue,
  isValidTimeString,
  sessionLabel,
  sessionTeachers,
  validateSessionSet,
  type ScheduleSession,
  type ValidationIssue,
} from './scheduleValidator';
import {
  checkSheetRows,
  unknownRoomText,
  type SheetRow,
} from './sheetRowChecks';
import { teachersOnLeave } from './teacherIdentity';

/** A row as the review screen sends it. Nothing about it is trusted. */
export type DayEntry = SheetRow & Record<string, unknown>;

export interface DayCheck {
  valid: boolean;
  issues: ValidationIssue[];
  /** The organization's batches by class; absent where there is no organization to ask. */
  batchRules?: Record<string, string[]>;
}

const time12 = (hhmm: string) => {
  const [hours, minutes] = hhmm.split(':').map(Number);
  return `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${hours >= 12 ? 'PM' : 'AM'}`;
};

/** The same batches at the same time twice: a day can only hold one of them. */
function sameClassTwice(
  dateKey: string,
  sessions: ScheduleSession[],
  issues: ValidationIssue[],
): ValidationIssue[] {
  // Rows still waiting for their batch are not yet a class at all.
  const unplaced = new Set(
    issues
      .filter((i) => i.severity === 'error' && i.field === 'batch')
      .map((i) => i.tempId),
  );
  const byKey = new Map<string, ScheduleSession[]>();
  for (const session of sessions) {
    if (!session.classLevel || !session.startTimeSlot) continue;
    if (unplaced.has(session.tempId)) continue;
    const key = classKey(dateKey, {
      classLevel: session.classLevel,
      batches: entryBatches(session),
      startTimeSlot: session.startTimeSlot,
    });
    byKey.set(key, [...(byKey.get(key) ?? []), session]);
  }
  return [...byKey.values()]
    .filter((rows) => rows.length > 1)
    .flat()
    .map((session) => ({
      tempId: session.tempId,
      field: 'startTimeSlot',
      severity: 'error' as const,
      rule: 'duplicateClass',
      message: `${sessionLabel(session)} has more than one class at ${time12(session.startTimeSlot)}. Keep one of them.`,
    }));
}

async function onLeave(
  dateKey: string,
  sessions: ScheduleSession[],
): Promise<ValidationIssue[]> {
  const severity = getSchedulePolicy().teacherOnApprovedLeave;
  if (severity === 'off') return [];
  const away = await teachersOnLeave(
    sessions.flatMap((session) => sessionTeachers(session).map((t) => t.id)),
    dateKey,
  );
  return sessions.flatMap((session) =>
    sessionTeachers(session)
      .filter((teacher) => away.has(teacher.id))
      .map((teacher) => ({
        tempId: session.tempId,
        field: 'teacherId',
        severity,
        rule: 'teacherOnLeave',
        message: `${teacher.name || 'This teacher'} is on approved leave on ${formatDateKey(dateKey)}.`,
      })),
  );
}

/**
 * Check a date's rows. Rows of the Excel import also go through sheetRowChecks:
 * unlike a photo, a sheet has no uncertain text, so a name it uses that matches
 * nothing is an error.
 */
export async function checkDay(
  dateKey: unknown,
  entries: unknown,
  /** 'excel': the rows came from the daily sheet. */
  source?: unknown,
): Promise<DayCheck> {
  const issues: ValidationIssue[] = [];
  const day = typeof dateKey === 'string' ? dateKey.trim() : '';
  if (!isDateKey(day)) {
    issues.push({
      severity: 'error',
      rule: 'dateRequired',
      message: 'A valid schedule date (YYYY-MM-DD) is required.',
    });
  }
  const fromSheet = source === 'excel';
  // A sheet can say there is no class all day. Nothing read from a photo means
  // it could not be read.
  if (!Array.isArray(entries) || (entries.length === 0 && !fromSheet)) {
    issues.push({
      severity: 'error',
      rule: 'entriesRequired',
      message: 'At least one schedule entry is required.',
    });
    return { valid: false, issues };
  }

  const rows: DayEntry[] = entries.map((entry) => (entry ?? {}) as DayEntry);
  // The institute's switched-on rooms, and their names: "Hall A is already used…".
  const roomList = (await getScheduleRooms()).rooms;
  const rooms = bookableRoomNumbers(roomList);

  const sessions: ScheduleSession[] = rows.map((entry) => {
    const room = roomFromInput(entry.roomNumber, rooms);
    return {
      tempId: entry.tempId,
      classLevel: String(entry.classLevel ?? ''),
      batch: String(entry.batch ?? ''),
      batches: Array.isArray(entry.batches) ? entry.batches : undefined,
      startTimeSlot: isValidTimeString(entry.startTimeSlot)
        ? entry.startTimeSlot
        : '',
      endTimeSlot: isValidTimeString(entry.endTimeSlot)
        ? entry.endTimeSlot
        : '',
      roomNumber: room === 'rejected' ? null : room,
      // A room that is not on the list is not the same as no room at all.
      roomRejected: room === 'rejected',
      roomName: roomLabel(roomList, entry.roomNumber),
      teacherId: entry.teacherId ? String(entry.teacherId) : undefined,
      teacherName: entry.teacherName ? String(entry.teacherName) : undefined,
      coTeachers: coTeachersFromInput(entry.coTeachers, entry.teacherId),
      type: entry.type === 'exam' ? 'exam' : 'class',
      needsReview: !fromSheet && Boolean(entry.needsReview),
      ...(fromSheet
        ? {
            sourceCell:
              typeof entry.sourceCell === 'string'
                ? entry.sourceCell
                : undefined,
            roomText: unknownRoomText(entry),
          }
        : {}),
    };
  });

  const sheetIssues = fromSheet ? checkSheetRows(rows) : [];
  issues.push(
    // "Kept as free text" is true of the other imports; a sheet row's batch is
    // settled before it can be published.
    ...validateSessionSet(sessions).filter(
      (i) => !(fromSheet && i.rule === 'missingBatch'),
    ),
    ...sheetIssues,
  );

  // ── Batch identity, checked against the organization's own records ───────
  // The review screen refuses to submit an unresolved entry, but a client
  // check is a convenience, not a control: the API accepts whatever JSON it is
  // sent. This is what makes "the sheet is not the batch master" true: a name
  // that is not one of the organization's existing batches for that class
  // cannot be published, whatever the caller sends.
  //
  // Skipped without an organization context, where there is no authoritative
  // list to check against; the tenancy layer already refuses the write itself.
  // The Excel import always has that list: it refuses to run where it has none.
  let batchRules: Record<string, string[]> | undefined;
  if (currentOrgId() || fromSheet) {
    ({ batchRules } = await getStudentBatchConfigFromDatabase());
    // Already said for these rows, in the sheet's own words.
    const said = new Set(
      sheetIssues.filter((i) => i.rule === 'unknownBatch').map((i) => i.tempId),
    );
    issues.push(
      ...checkEntryBatches(rows, batchRules).filter(
        (i) => !(i.rule === 'batchSelectionRequired' && said.has(i.tempId)),
      ),
    );
  }

  if (isDateKey(day)) {
    issues.push(...sameClassTwice(day, sessions, issues));
    issues.push(...(await onLeave(day, sessions)));
  }
  return { valid: !hasBlockingIssue(issues), issues, batchRules };
}

/** Checked rows as the classes they become. */
export async function dayRowsFrom(
  entries: DayEntry[],
  options: {
    source: 'excel' | 'photo' | 'manual';
    batchRules?: Record<string, string[]>;
  },
): Promise<DayRow[]> {
  const rooms = bookableRoomNumbers((await getScheduleRooms()).rooms);
  // Only subjects this organization has; a link to anything else is dropped,
  // the subject's text is kept either way.
  const subjectIds = new Set<string>();
  for (const id of new Set(
    entries.map((entry) => String(entry.subjectId || '')).filter(Boolean),
  )) {
    if (await resolveSubject(id)) subjectIds.add(id);
  }

  return entries.map((entry) => {
    const classLevel = String(entry.classLevel ?? '').trim();
    // As the organization spells them: a class saved under any other spelling
    // is one its students would never be shown.
    const allowed = options.batchRules?.[classLevel] ?? [];
    const batches = Array.from(
      new Set(
        entryBatches(entry).map(
          (name) => matchBatchName(name, allowed) ?? name,
        ),
      ),
    );
    const room = roomFromInput(entry.roomNumber, rooms);
    const teacherId = String(entry.teacherId ?? '').trim() || undefined;
    return {
      // A test is an exam; everything else on the sheet is a class.
      type: entry.type === 'exam' ? 'exam' : 'class',
      subject:
        String(entry.subject ?? '').trim() ||
        unnamedSubject(classLevel, batches[0] ?? ''),
      subjectId: subjectIds.has(String(entry.subjectId))
        ? String(entry.subjectId)
        : undefined,
      classLevel,
      // `batches` is the real audience; `batch` is its first element, because
      // a great deal of existing code still queries the single field.
      batch: batches[0] ?? '',
      batches,
      startTimeSlot: String(entry.startTimeSlot),
      endTimeSlot: String(entry.endTimeSlot),
      // A room that is named but is not on the list was refused by the check.
      roomNumber: room === 'rejected' ? null : room,
      teacherId,
      teacherName: String(entry.teacherName ?? '').trim() || undefined,
      coTeachers: coTeachersFromInput(entry.coTeachers, teacherId) ?? [],
      notes:
        String(entry.notes ?? entry.note ?? '')
          .trim()
          .slice(0, 500) || undefined,
      students: [],
      source: options.source,
      sourceCell:
        typeof entry.sourceCell === 'string'
          ? entry.sourceCell.slice(0, 80)
          : undefined,
    };
  });
}
