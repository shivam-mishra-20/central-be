/**
 * The classes of one date as plain rows: what identifies a class from one
 * version of the day to the next, and what differs between two versions.
 * Pure; used to publish, restore and edit a day (scheduleDays.ts).
 */

import { normalizeClassValue } from '../../config/studentBatchConfig';
import type { ScheduleSource } from '../../models/Schedule';

export interface DayTeacher {
  teacherId?: string;
  teacherName?: string;
}

/** A class of one day, without what belongs to the stored row (its id, its date). */
export interface DayRow {
  type: 'class' | 'exam' | 'event' | 'holiday';
  title?: string;
  description?: string;
  subject: string;
  subjectId?: string;
  classLevel: string;
  /** The first of `batches`, for the queries that still read the single field. */
  batch: string;
  batches: string[];
  startTimeSlot: string;
  endTimeSlot: string;
  roomNumber: number | null;
  teacherId?: string;
  teacherName?: string;
  coTeachers: DayTeacher[];
  notes?: string;
  students: string[];
  source?: ScheduleSource;
  sourceCell?: string;
}

/**
 * Any id a teacher is stored under → the one id they are compared by. A
 * teacher can be named by their account id on one row and by their Firebase
 * uid on another.
 */
export type People = ReadonlyMap<string, string>;
const NOBODY: People = new Map();

type Stored = Record<string, unknown>;

const text = (value: unknown) =>
  value === null || value === undefined ? '' : String(value).trim();
const optional = (value: unknown) => text(value) || undefined;
const list = (value: unknown) => (Array.isArray(value) ? value : []);

/** A stored `Schedule` row, or a version's, as a DayRow. */
export function dayRowOf(stored: unknown): DayRow {
  const row = (stored ?? {}) as Stored;
  const batches = Array.from(
    new Set(list(row.batches).map(text).filter(Boolean)),
  );
  if (!batches.length && text(row.batch)) batches.push(text(row.batch));
  const room = row.roomNumber;
  return {
    type: (optional(row.type) ?? 'class') as DayRow['type'],
    title: optional(row.title),
    description: optional(row.description),
    subject: text(row.subject),
    subjectId: optional(row.subjectId),
    classLevel: text(row.classLevel),
    batch: batches[0] ?? '',
    batches,
    startTimeSlot: text(row.startTimeSlot),
    endTimeSlot: text(row.endTimeSlot),
    roomNumber: room === null || room === undefined ? null : Number(room),
    teacherId: optional(row.teacherId),
    teacherName: optional(row.teacherName),
    coTeachers: list(row.coTeachers).map((teacher: Stored) => ({
      teacherId: optional(teacher?.teacherId),
      teacherName: optional(teacher?.teacherName),
    })),
    notes: optional(row.notes),
    students: list(row.students).map(text).filter(Boolean),
    source: optional(row.source) as ScheduleSource | undefined,
    sourceCell: optional(row.sourceCell),
  };
}

// ─── Who a class is for ─────────────────────────────────────────────────────

/** One batch of one class; `batch` is "" for a row meant for the whole class. */
export interface DayAudience {
  key: string;
  classLevel: string;
  batch: string;
}

/**
 * The batches a row is for. A batch is named with its class: "JEE" and
 * "Commerce GSEB" are batches of both class 11 and class 12, and the two have
 * their own rows on the sheet.
 */
export function audiencesOf(
  row: Pick<DayRow, 'classLevel' | 'batches'>,
): DayAudience[] {
  const classLevel =
    normalizeClassValue(row.classLevel) || text(row.classLevel);
  return (row.batches.length ? row.batches : ['']).map((batch) => ({
    key: `${classLevel}|${batch.toLowerCase()}`,
    classLevel,
    batch,
  }));
}

/**
 * What makes two rows the same class of a day: the date, the batches it is for
 * and when it starts. Everything else about it may change.
 */
export function classKey(
  dateKey: string,
  row: Pick<DayRow, 'classLevel' | 'batches' | 'startTimeSlot'>,
): string {
  const batches = audiencesOf(row)
    .map((audience) => audience.key)
    .sort()
    .join('+');
  return `${dateKey} ${batches} ${row.startTimeSlot}`;
}

// ─── What differs ───────────────────────────────────────────────────────────

/** Everyone teaching a row, the main teacher first. */
export function teachersOf(
  row: Pick<DayRow, 'teacherId' | 'teacherName' | 'coTeachers'>,
  people: People = NOBODY,
): { key: string; id?: string; name: string }[] {
  const found = new Map<string, { key: string; id?: string; name: string }>();
  for (const teacher of [
    { teacherId: row.teacherId, teacherName: row.teacherName },
    ...row.coTeachers,
  ]) {
    const id = teacher.teacherId
      ? (people.get(teacher.teacherId) ?? teacher.teacherId)
      : undefined;
    const name = text(teacher.teacherName);
    const key = id ?? (name && `name:${name.toLowerCase()}`);
    if (key && !found.has(key)) found.set(key, { key, id, name });
  }
  return [...found.values()];
}

/** The parts of a row people are shown. A change to any of them is worth a message. */
function shown(row: DayRow, people: People): string {
  return JSON.stringify([
    row.type,
    row.title ?? '',
    row.subject,
    row.endTimeSlot,
    row.roomNumber,
    teachersOf(row, people)
      .map((teacher) => teacher.key)
      .sort(),
    row.notes ?? '',
  ]);
}

/** Every stored part of a row, except where on the sheet it was read from. */
function stored(row: DayRow, people: People): string {
  return JSON.stringify([
    shown(row, people),
    row.description ?? '',
    row.subjectId ?? '',
    row.batches,
    teachersOf(row, people).map((teacher) => [teacher.key, teacher.name]),
    [...row.students].sort(),
  ]);
}

export interface DayDiff<C extends DayRow> {
  added: DayRow[];
  /** `visible` is false when only something nobody is shown differs (the subject's link). */
  changed: { from: C; to: DayRow; visible: boolean }[];
  removed: C[];
  unchanged: number;
}

/**
 * What turns `current` into `next`, class by class. Two current rows can be the
 * same class (a sheet imported twice): the one nearest to the new row stays,
 * the other is removed.
 */
export function diffRows<C extends DayRow>(
  dateKey: string,
  current: C[],
  next: DayRow[],
  people: People = NOBODY,
): DayDiff<C> {
  const waiting = new Map<string, C[]>();
  for (const row of current) {
    const key = classKey(dateKey, row);
    waiting.set(key, [...(waiting.get(key) ?? []), row]);
  }
  const diff: DayDiff<C> = {
    added: [],
    changed: [],
    removed: [],
    unchanged: 0,
  };

  const take = (row: DayRow, like: (candidate: C) => boolean): C | null => {
    const rows = waiting.get(classKey(dateKey, row)) ?? [];
    const index = rows.findIndex(like);
    return index < 0 ? null : rows.splice(index, 1)[0];
  };
  // Identical rows first, so that a twin never takes another row's match.
  const unmatched = next.filter((row) => {
    const same = take(row, (c) => stored(c, people) === stored(row, people));
    if (same) diff.unchanged += 1;
    return !same;
  });
  const different = unmatched.filter((row) => {
    const alike = take(row, (c) => shown(c, people) === shown(row, people));
    if (alike) diff.changed.push({ from: alike, to: row, visible: false });
    return !alike;
  });
  for (const row of different) {
    const from = take(row, () => true);
    if (from) diff.changed.push({ from, to: row, visible: true });
    else diff.added.push(row);
  }
  diff.removed = [...waiting.values()].flat();
  return diff;
}

export function isEmptyDiff(diff: DayDiff<DayRow>): boolean {
  return !diff.added.length && !diff.changed.length && !diff.removed.length;
}
