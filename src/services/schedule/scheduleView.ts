/**
 * A day's classes as the apps receive them: for students, parents, teachers and
 * staff. The rules for which classes run are in classesForDate.ts, and for whose
 * they are in scheduleAudience.ts.
 *
 * ── About the day ───────────────────────────────────────────────────────────
 * `day` says what the classes come from, and `updatedAt` when a published day
 * was last changed. It is null on a first publish, also one after the date was
 * unpublished: there was nothing before it to update.
 *
 * ── Combined classes ────────────────────────────────────────────────────────
 * Two batches sitting together are two stored classes, so that each batch finds
 * its own. Their teacher teaches them once, and is shown one class with both
 * batches (`combineClasses`), by the same rule the import uses to tell a
 * combined class from a clash.
 *
 * ── Notes ───────────────────────────────────────────────────────────────────
 * A note can name students ("Vedant and Aranav B"). It goes to staff and to the
 * students the class is for, and their parents. Where a student can see other
 * batches' classes as well (/institute-view), those come without notes: which
 * ones name somebody cannot be told reliably from a nickname in a cell.
 */

// Stored classes are read without their type, as everywhere in the schedule code.
/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  getScheduleRooms,
  roomLabel,
  type ScheduleRoom,
} from '../../core/config/scheduleRooms';
import { sessionPhase, todayKey } from '../../utils/istDate';
import {
  customRowDateKey,
  getClassesForDate,
  loadLiveSchedule,
  type ClassesForDate,
  type DaySource,
} from './classesForDate';
import { unnamedSubject } from './dayMessages';
import {
  audienceOf,
  getScheduleBatches,
  isScheduleStaff,
  normalizeBatchName,
} from './scheduleAudience';
import { getSchedulePolicy } from './schedulePolicy';
import { isCombinedBatchSession } from './scheduleValidator';

// ─── One class ───────────────────────────────────────────────────────────────

/** The other teachers of a stored class, as clients receive them. */
export function coTeachersOf(
  schedule: any,
): { teacherId: string; teacherName: string }[] {
  return (Array.isArray(schedule?.coTeachers) ? schedule.coTeachers : []).map(
    (teacher: any) => ({
      teacherId: String(teacher?.teacherId || ''),
      teacherName: String(teacher?.teacherName || ''),
    }),
  );
}

export interface FormatContext {
  /** The IST date being viewed; weekly rows are placed on it. */
  dateKey?: string;
  now?: Date;
}

/** "Class 9 · Sanyam, ICSE", or "Class 9 · Sanyam + Class 10 · ICSE" for a class of both. */
function classLabelOf(
  parts: { classLevel: unknown; batches: string[] }[],
): string {
  const byClass = new Map<string, Set<string>>();
  for (const { classLevel, batches } of parts) {
    const level = String(classLevel ?? '')
      .replace(/^Class\s*/i, '')
      .trim();
    const known = byClass.get(level) ?? new Set<string>();
    batches.forEach((batch) => known.add(batch));
    byClass.set(level, known);
  }
  return Array.from(byClass, ([level, batches]) =>
    [level ? `Class ${level}` : '', Array.from(batches).join(', ')]
      .filter(Boolean)
      .join(' · '),
  ).join(' + ');
}

export function formatScheduleResponse(
  schedule: any,
  rooms: ScheduleRoom[] = [],
  context: FormatContext = {},
) {
  // Handle casing for startTimeSlot/startTimeslot
  const startTime = schedule.startTimeSlot || schedule.startTimeslot || '00:00';
  const endTime = schedule.endTimeSlot || schedule.endTimeslot || '23:59';

  // The IST day this occurrence is on: a dated row's own day, or the day being
  // viewed for a weekly row. With neither (a plain listing of the weekly
  // timetable), status is read against today, as it always was.
  const rowDateKey =
    schedule.scheduleType === 'custom' ? customRowDateKey(schedule) : null;
  const occurrenceKey = rowDateKey || context.dateKey || null;
  const phase = sessionPhase(
    occurrenceKey || todayKey(context.now),
    startTime,
    endTime,
    context.now,
  );
  // 'past' | 'ongoing' | 'upcoming', by the IST clock.
  const status =
    phase === 'completed'
      ? 'past'
      : phase === 'ongoing'
        ? 'ongoing'
        : 'upcoming';

  const batches = getScheduleBatches(schedule);

  return {
    _id: schedule._id,
    title: schedule.title,
    type: schedule.type,
    subject: schedule.subject,
    subjectId: schedule.subjectId || undefined,
    scheduleType: schedule.scheduleType,
    startTimeSlot: startTime,
    endTimeSlot: endTime,
    // Null for a class with no room; `roomName` then reads "No room".
    roomNumber: schedule.roomNumber ?? null,
    // The room's current name ("Physics Lab", or "Room 4" by default). Clients
    // should show this rather than building "Room <number>" themselves, so a
    // renamed room reads the same everywhere.
    roomName: roomLabel(rooms, schedule.roomNumber),
    classLevel: schedule.classLevel,
    batch: normalizeBatchName(schedule.batch),
    batches,
    batchLabel: batches.length > 0 ? batches.join(', ') : 'No Batch',
    // Everyone it is for, in words. Read this rather than joining the fields
    // above: a combined class can be for batches of two classes.
    classLabel: classLabelOf([{ classLevel: schedule.classLevel, batches }]),
    teacherName: schedule.teacherName || 'TBA',
    teacherId: schedule.teacherId,
    coTeachers: coTeachersOf(schedule),
    notes: schedule.notes || '',
    source: schedule.source || undefined,
    sourceCell: schedule.sourceCell || undefined,
    students: schedule.students || [],
    dayOfWeek: schedule.dayOfWeek,
    date: schedule.date,
    // IST "YYYY-MM-DD": a dated row's own day, or the day being viewed.
    dateKey: occurrenceKey || undefined,
    status, // 'past', 'ongoing', 'upcoming'
  };
}

export type ScheduleView = ReturnType<typeof formatScheduleResponse> & {
  /** A combined class: the stored classes it stands for, `_id` first. */
  ids?: string[];
};

/** `formatScheduleResponse` bound to this organization's room names, for `.map()`. */
export async function scheduleFormatter(
  context: FormatContext = {},
): Promise<(schedule: any) => ScheduleView> {
  const { rooms } = await getScheduleRooms();
  return (schedule: any) => formatScheduleResponse(schedule, rooms, context);
}

// ─── Combined classes ────────────────────────────────────────────────────────

const distinct = <T>(values: T[]) => Array.from(new Set(values));
const joined = (values: unknown[], separator: string) =>
  distinct(values.map((value) => String(value ?? '').trim()))
    .filter(Boolean)
    .join(separator);

/** The subject, unless it only repeats the batch because nobody wrote one. */
function writtenSubject(row: ScheduleView): string {
  const repeats = ['', ...row.batches].some(
    (batch) => row.subject === unnamedSubject(row.classLevel, batch),
  );
  return repeats ? '' : row.subject;
}

function asOneClass(rows: ScheduleView[]): ScheduleView {
  const [first] = rows;
  if (rows.length === 1) return first;
  const batches = distinct(rows.flatMap((row) => row.batches));
  const teachers = new Map<string, ScheduleView['coTeachers'][number]>();
  for (const row of rows)
    for (const teacher of [row, ...row.coTeachers]) {
      const key = String(teacher.teacherId || teacher.teacherName);
      if (key && key !== 'TBA' && !teachers.has(key))
        teachers.set(key, {
          teacherId: String(teacher.teacherId || ''),
          teacherName: teacher.teacherName,
        });
    }
  const main = String(first.teacherId || first.teacherName);
  teachers.delete(main);
  return {
    ...first,
    ids: rows.map((row) => String(row._id)),
    subject: joined(rows.map(writtenSubject), ' / ') || 'Class',
    title: joined(
      rows.map((row) => row.title),
      ' / ',
    ),
    // Joined as well, for apps that still put these together themselves.
    classLevel: joined(
      rows.map((row) => row.classLevel),
      ', ',
    ),
    batch: batches.join(', '),
    batches,
    batchLabel: batches.join(', ') || first.batchLabel,
    classLabel: classLabelOf(rows),
    coTeachers: Array.from(teachers.values()),
    notes: joined(
      rows.map((row) => row.notes),
      '; ',
    ),
    students: distinct(rows.flatMap((row) => row.students)),
  };
}

/**
 * Each combined class once, with all its batches; other classes as they are. A
 * test and a class are never one entry, even in the same room with one teacher.
 */
export function combineClasses(rows: ScheduleView[]): ScheduleView[] {
  const policy = getSchedulePolicy();
  const sittingTogether = (a: ScheduleView, b: ScheduleView) =>
    a.type === b.type &&
    a.startTimeSlot === b.startTimeSlot &&
    a.endTimeSlot === b.endTimeSlot &&
    isCombinedBatchSession(a, b, policy);

  const groups: ScheduleView[][] = [];
  for (const row of rows) {
    const group = groups.find((members) =>
      members.every((member) => sittingTogether(member, row)),
    );
    if (group) group.push(row);
    else groups.push([row]);
  }
  return groups.map(asOneClass);
}

// ─── A day ───────────────────────────────────────────────────────────────────

export interface DayInfo {
  /** "YYYY-MM-DD" in IST. */
  dateKey: string;
  dayOfWeek: number;
  /** 'daily': the date's own schedule. 'weekly': the weekly timetable, as a fallback. */
  source: DaySource;
  /** Null for the weekly timetable, and for classes from before versions were kept. */
  publishedVersion: number | null;
  publishedAt: string | null;
  /** When the day was last published again, or null if it has not been. */
  updatedAt: string | null;
}

export function dayInfoOf(day: ClassesForDate<unknown>): DayInfo {
  const version = day.published?.version ?? null;
  const publishedAt = day.published?.publishedAt?.toISOString() ?? null;
  return {
    dateKey: day.dateKey,
    dayOfWeek: day.weekday,
    source: day.source,
    publishedVersion: version,
    publishedAt,
    updatedAt: day.published?.updated ? publishedAt : null,
  };
}

export interface DayView {
  day: DayInfo;
  classes: ScheduleView[];
}

/**
 * A person's own classes on a date: a student's class and batch, a teacher's
 * own, and the whole institute for an admin.
 */
export async function loadDayView(
  user: any,
  dateKey: string,
  options: { orgId?: string } = {},
): Promise<DayView> {
  const day = await getClassesForDate({
    ...options,
    dateKey,
    ...audienceOf(user),
  });
  const classes = day.classes.map(await scheduleFormatter({ dateKey }));
  return {
    day: dayInfoOf(day),
    classes: user.role === 'teacher' ? combineClasses(classes) : classes,
  };
}

/** Today's `loadDayView`, with the class on now and the next one. */
export async function loadLiveView(user: any, now = new Date()) {
  const live = await loadLiveSchedule({ now, ...audienceOf(user) });
  const format = await scheduleFormatter({ dateKey: live.dateKey, now });
  const formatted = live.classes.map(format);
  const classes =
    user.role === 'teacher' ? combineClasses(formatted) : formatted;
  const shown = (row: any): ScheduleView | null => {
    if (!row) return null;
    const id = String(row._id);
    return (
      classes.find((entry) =>
        (entry.ids ?? [String(entry._id)]).includes(id),
      ) ?? format(row)
    );
  };
  return {
    day: dayInfoOf(live),
    classes,
    currentClass: shown(live.currentClass),
    nextClass: shown(live.nextClass),
  };
}

/** Ordered by start time, then class, then batch, numbers compared as numbers. Stable. */
function byClassWithinSlot<T extends Record<string, any>>(rows: T[]): T[] {
  const text = (value: unknown) => String(value ?? '');
  const compare = (a: T, b: T, field: string) =>
    text(a[field]).localeCompare(text(b[field]), 'en', { numeric: true });
  return [...rows].sort(
    (a, b) =>
      compare(a, b, 'startTimeSlot') ||
      compare(a, b, 'classLevel') ||
      compare(a, b, 'batch'),
  );
}

/**
 * Every class in the institute on a date, for any signed-in user. Within one
 * time they are ordered by class and batch ("9" before "10"). A student gets
 * the notes of their own classes only (see the header).
 */
export async function loadInstituteView(
  user: any,
  dateKey: string,
): Promise<DayView> {
  const day = await getClassesForDate({ dateKey });
  const classes = byClassWithinSlot(day.classes).map(
    await scheduleFormatter({ dateKey }),
  );
  if (isScheduleStaff(user)) return { day: dayInfoOf(day), classes };

  const own = await getClassesForDate({
    dateKey,
    source: day.source,
    ...audienceOf(user),
    select: '_id',
  });
  const ownIds = new Set(own.classes.map((row) => String(row._id)));
  return {
    day: dayInfoOf(day),
    classes: classes.map((row) =>
      ownIds.has(String(row._id)) ? row : { ...row, notes: '', students: [] },
    ),
  };
}
