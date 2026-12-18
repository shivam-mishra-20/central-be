/**
 * What one cell of the daily Excel sheet says (schedule-import phase 4).
 *
 *   "Govind sir   P2"                     teacher, room
 *   "Kamal sir/ Soniya ma'am"             teacher, co-teacher
 *   "Priyanshu sir ( 1:30-3:30) p5"       teacher, its own time, room
 *   "Nitesh sir (Vedant and Aranav B) 3"  teacher, note, room
 *   "Bio test   P1"                       a test in Biology, room
 *   "Science Prac./ Archit sir   3"       a Science practical, teacher, room
 *
 * Pure. Names are matched by sheetLabels.ts, so a name with no single answer is
 * returned as printed and never given to someone else. Text that fits none of
 * the rules is returned in `unparsedText`, so nothing typed on the sheet is
 * lost without an admin seeing it.
 *
 * The photo import reads its cells with `splitCellText`: text read off a photo
 * is uncertain, so that one guesses where this one can ask.
 */

import { normalizeLabel } from '../../utils/labels';
import { CELL_NOTE_KEYWORDS } from '../scheduleImageParsers';
import { isOffCell } from './scheduleExtractionContract';
import {
  looksLikeRoom,
  matchRoomText,
  matchSubjectText,
  matchTeacherName,
  teacherKey,
  type RoomEntry,
  type SubjectEntry,
  type TeacherEntry,
} from './sheetLabels';

export interface SheetCellLists {
  teachers: (TeacherEntry & { defaultSubjectId?: string | null })[];
  /** The rooms a class can be given. */
  rooms: RoomEntry[];
  subjects: SubjectEntry[];
}

export interface SheetCellTimes {
  startTimeSlot: string;
  endTimeSlot: string;
}

export interface ParsedSheetCell extends SheetCellTimes {
  roomNumber: number | null;
  /** The room as printed, when it is not on the list ("P9"). */
  roomText: string;
  /** In printed order. Someone who matches no account has no id, only the text. */
  teachers: { teacherId: string; teacherName: string }[];
  type: 'class' | 'exam';
  practical: boolean;
  /** As the institute names it, else as printed, else the teacher's default, else "". */
  subject: string;
  subjectId: string;
  note: string;
  /** What none of the rules could place. */
  unparsedText: string;
}

// ─── Nothing here ────────────────────────────────────────────────────────────

/** Blank, or a mark that there is no class: "No class", "OFF", "No Class." */
export function saysNoClass(text: string): boolean {
  const bare = String(text || '')
    .replace(/[\s.]+$/, '')
    .trim();
  return !bare || isOffCell(bare);
}

// ─── The cell's own time ─────────────────────────────────────────────────────

const TIME_RANGE =
  /(\d{1,2})(?:[:.](\d{2}))?\s*([ap]\.?\s*m\b\.?)?\s*(?:-|–|—|\bto\b)\s*(\d{1,2})(?:[:.](\d{2}))?\s*([ap]\.?\s*m\b\.?)?/i;

const HOUR = 60;
/** Classes happen between these hours, so "3:30" beside a 9:30 AM column is the afternoon. */
const DAY_START = 6 * HOUR;
const DAY_END = 23 * HOUR;
/** Longer than this is a mistyped time, not a class. */
const LONGEST_CLASS = 6 * HOUR;

const toMinutes = (slot: string): number | null =>
  /^\d{2}:\d{2}$/.test(slot)
    ? Number(slot.slice(0, 2)) * HOUR + Number(slot.slice(3))
    : null;
const toSlot = (minutes: number) =>
  `${String(Math.floor(minutes / HOUR)).padStart(2, '0')}:${String(minutes % HOUR).padStart(2, '0')}`;

/** The times of day "1:30" can be: both halves unless AM/PM or the hour says which. */
function readings(
  hour: number,
  minute: number,
  half: string | undefined,
): number[] {
  if (hour > 23 || minute > 59) return [];
  if (half) {
    if (hour < 1 || hour > 12) return [];
    return [((hour % 12) + (/^p/i.test(half) ? 12 : 0)) * HOUR + minute];
  }
  if (hour > 12 || hour === 0) return [hour * HOUR + minute];
  return [0, 12].map((add) => ((hour % 12) + add) * HOUR + minute);
}

const nearest = (options: number[], to: number): number =>
  options.reduce((best, option) =>
    Math.abs(option - to) < Math.abs(best - to) ? option : best,
  );

/**
 * A time range in brackets, with AM/PM taken from the column when it is missing:
 * "1:30-3:30" under "1:10 PM - 2:10 PM" is 13:30–15:30.
 *
 * Null when the text is not a time range. A range that runs backwards is
 * returned as it is written, for the time check to refuse.
 */
export function parseCellTime(
  text: string,
  column: SheetCellTimes,
): (SheetCellTimes & { rest: string }) | null {
  const found = text.match(TIME_RANGE);
  if (!found) return null;
  const rest = text.replace(found[0], ' ').replace(/\s+/g, ' ').trim();
  // "(3-4 students)" is not a time; "(3-4)" and "(1:30-3:30 extra)" are.
  if (rest && !found[2] && !found[3] && !found[5] && !found[6]) return null;

  const inHours = (options: number[]) => {
    const likely = options.filter((at) => at >= DAY_START && at <= DAY_END);
    return likely.length ? likely : options;
  };
  const starts = inHours(
    readings(Number(found[1]), Number(found[2] ?? 0), found[3]),
  );
  const ends = inHours(
    readings(Number(found[4]), Number(found[5] ?? 0), found[6]),
  );
  if (!starts.length || !ends.length) return null;

  const columnStart = toMinutes(column.startTimeSlot) ?? 15 * HOUR;
  // When only the end says AM or PM, the start is before it.
  const beforeEnd = found[6]
    ? starts.filter((at) => at < ends[0] && ends[0] - at <= LONGEST_CLASS)
    : [];
  const start = nearest(beforeEnd.length ? beforeEnd : starts, columnStart);
  const afterStart = ends.filter(
    (at) => at > start && at - start <= LONGEST_CLASS,
  );
  const end = nearest(afterStart.length ? afterStart : ends, start);
  return { startTimeSlot: toSlot(start), endTimeSlot: toSlot(end), rest };
}

// ─── Pieces of text ──────────────────────────────────────────────────────────

const AFTER_NAME = "sir|ma['’‘`´]?\\s?am|mam|madam";
/** "Govind sir3", "Dhara ma'amP2": the room typed against the name. */
const GLUED_ROOM = new RegExp(`\\b(${AFTER_NAME})(?=p?\\d)`, 'giu');
/** "Nitish sir ss": whatever follows "sir" is not part of the name. */
const NAME_THEN_MORE = new RegExp(
  `\\b(${AFTER_NAME})\\b\\.?(?=\\s+[\\p{L}\\p{N}])`,
  'giu',
);
const BETWEEN = /\s*(?:[/&+,;|]|\band\b)\s*|\s+[-–—]\s+/i;
const ACTIVITY =
  /^(.*?)\b(tests?|exams?|prac(?:s|tical|ticals|tice)?)\b\.?\s*(.*)$/i;

const tidy = (text: string) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:/\-–—]+|[\s,;:/\-–—]+$/g, '')
    .trim();

const hasHonorific = (text: string) =>
  normalizeLabel(text) !== teacherKey(text);

/** A letter or two and a number: "P9", "p 9", "L-2". Never "ss 11". */
const ROOM_CODE = /^(?:[a-z]{1,2}-?\d{1,2}|[a-z][\s-]\d{1,2})$/i;

/** The room at the end of the text. Longest first, so "staff room P" is not room "P". */
function roomAtEnd(
  text: string,
  rooms: RoomEntry[],
): { before: string; roomNumber: number | null; roomText: string } | null {
  const words = [...text.matchAll(/[^\s,\-–—]+/g)].slice(-4);
  for (const word of words) {
    const from = word.index as number;
    const tail = text.slice(from);
    const roomNumber = matchRoomText(tail, rooms);
    if (roomNumber !== null || ROOM_CODE.test(tail) || /^\d{1,3}$/.test(tail)) {
      return {
        before: tidy(text.slice(0, from)),
        roomNumber,
        roomText: roomNumber === null ? tail : '',
      };
    }
  }
  return null;
}

/** The subject some words name, and whether they say nothing else. */
function findSubject(
  words: string,
  subjects: SubjectEntry[],
): { subject: SubjectEntry; exact: boolean } | null {
  const label = normalizeLabel(words);
  const whole = matchSubjectText(words, subjects);
  if (whole) {
    const names = [whole.name, ...(whole.aliases ?? [])].map(normalizeLabel);
    return { subject: whole, exact: names.includes(label) };
  }
  // "English gra.", "Organic chemistry": the subject with a word beside it.
  const list = label.split(' ');
  for (let n = list.length - 1; n > 0; n -= 1) {
    const subject =
      matchSubjectText(list.slice(0, n).join(' '), subjects) ??
      matchSubjectText(list.slice(-n).join(' '), subjects);
    if (subject) return { subject, exact: false };
  }
  return null;
}

// ─── The cell ────────────────────────────────────────────────────────────────

/**
 * Read one cell. `times` are its column's. Null when the cell says there is no
 * class, which is not a problem and is never reported as one.
 */
export function parseSheetCell(
  rawText: string,
  times: SheetCellTimes,
  lists: SheetCellLists,
): ParsedSheetCell | null {
  if (saysNoClass(rawText)) return null;

  const cell: ParsedSheetCell = {
    startTimeSlot: times.startTimeSlot,
    endTimeSlot: times.endTimeSlot,
    roomNumber: null,
    roomText: '',
    teachers: [],
    type: 'class',
    practical: false,
    subject: '',
    subjectId: '',
    note: '',
    unparsedText: '',
  };
  const notes: string[] = [];
  const unparsed: string[] = [];
  let hasOwnTime = false;
  const hasRoom = () => cell.roomNumber !== null || cell.roomText !== '';

  const addTeacher = (teacherId: string, teacherName: string) => {
    const known = cell.teachers.some((t) =>
      teacherId
        ? t.teacherId === teacherId
        : !t.teacherId && t.teacherName === teacherName,
    );
    if (!known) cell.teachers.push({ teacherId, teacherName });
  };
  const setSubject = (name: string, id = ''): boolean => {
    if (cell.subject) return false;
    cell.subject = name;
    cell.subjectId = id;
    return true;
  };

  // ── Brackets: the cell's own time, a room, or a note ──────────────────────
  const readBracket = (content: string): void => {
    const text = tidy(content);
    if (!text) return;
    const time = hasOwnTime ? null : parseCellTime(text, times);
    if (time) {
      hasOwnTime = true;
      cell.startTimeSlot = time.startTimeSlot;
      cell.endTimeSlot = time.endTimeSlot;
      readBracket(time.rest);
      return;
    }
    const roomNumber = hasRoom() ? null : matchRoomText(text, lists.rooms);
    if (roomNumber !== null) cell.roomNumber = roomNumber;
    else if (!hasRoom() && looksLikeRoom(text)) cell.roomText = text;
    else notes.push(text);
  };
  let text = rawText
    .replace(/\s+/g, ' ')
    .replace(/[([{]([^()[\]{}]*)[)\]}]?/g, (_whole, content: string) => {
      readBracket(content);
      return ' ';
    })
    .replace(/[)\]}]/g, ' ')
    .replace(GLUED_ROOM, '$1 ');
  text = tidy(text);

  // ── The room: the last word, or words ─────────────────────────────────────
  const end = roomAtEnd(text, lists.rooms);
  if (end) {
    if (!hasRoom()) {
      cell.roomNumber = end.roomNumber;
      cell.roomText = end.roomText;
    } else if (end.roomNumber === null || end.roomNumber !== cell.roomNumber) {
      // Two different rooms: the admin decides.
      unparsed.push(text.slice(end.before.length).trim());
    }
    text = end.before;
  }

  // ── Teachers, subject, test or practical ──────────────────────────────────
  const readPart = (raw: string): void => {
    const part = tidy(raw);
    if (!part) return;

    const activity = part.match(ACTIVITY);
    if (activity) {
      const [, before, keyword, after] = activity.map((s) => tidy(s ?? ''));
      const isTest = /^(?:test|exam)/i.test(keyword);
      if (isTest) cell.type = 'exam';
      else cell.practical = true;
      const asPrinted = tidy(`${before} ${part.slice(activity[1].length)}`);
      const printed = after
        ? tidy(asPrinted.slice(0, asPrinted.length - after.length))
        : asPrinted;

      const found = before ? findSubject(before, lists.subjects) : null;
      const subjectSet = before
        ? setSubject(found?.subject.name ?? before, found?.subject.id)
        : false;
      if (before && !subjectSet) unparsed.push(printed);
      else if (!isTest || (found && !found.exact)) notes.push(printed);

      if (!after) return;
      // "Test B.ST": the subject can also follow.
      const subjectAfter =
        !before && !hasHonorific(after)
          ? findSubject(after, lists.subjects)
          : null;
      if (subjectAfter) {
        setSubject(subjectAfter.subject.name, subjectAfter.subject.id);
        if (!subjectAfter.exact) notes.push(after);
      } else readPart(after);
      return;
    }

    if (!hasHonorific(part)) {
      const subject = matchSubjectText(part, lists.subjects);
      if (subject) {
        const found = findSubject(part, lists.subjects);
        if (!setSubject(subject.name, subject.id)) unparsed.push(part);
        else if (!found?.exact) notes.push(part);
        return;
      }
    }
    const teacher = matchTeacherName(part, lists.teachers);
    if (teacher.id) {
      addTeacher(teacher.id, teacher.name);
      return;
    }
    if (hasHonorific(part)) {
      // "Maths Govind sir": a subject, then someone we know.
      const words = part.split(' ');
      for (let i = 1; i < words.length; i += 1) {
        const subject = matchSubjectText(
          words.slice(0, i).join(' '),
          lists.subjects,
        );
        const named = matchTeacherName(
          words.slice(i).join(' '),
          lists.teachers,
        );
        if (subject && named.id && setSubject(subject.name, subject.id)) {
          addTeacher(named.id, named.name);
          return;
        }
      }
      addTeacher('', part);
      return;
    }
    if (!hasRoom() && looksLikeRoom(part)) {
      cell.roomNumber = matchRoomText(part, lists.rooms);
      if (cell.roomNumber === null) cell.roomText = part;
      return;
    }
    // "extra class", "doubt class": the photo import's notes.
    if (CELL_NOTE_KEYWORDS.some((note) => !tidy(part.replace(note, ''))))
      notes.push(part);
    else unparsed.push(part);
  };

  // A subject can have "and" in its name, so the whole text is tried first.
  if (!hasHonorific(text) && matchSubjectText(text, lists.subjects))
    readPart(text);
  else
    text
      .replace(NAME_THEN_MORE, '$1 /')
      .split(BETWEEN)
      .forEach((part) => readPart(part ?? ''));

  // ── A class with no subject written is the teacher's own subject ──────────
  if (!cell.subject && cell.teachers[0]?.teacherId) {
    const main = lists.teachers.find(
      (teacher) => teacher.id === cell.teachers[0].teacherId,
    );
    const subject = lists.subjects.find(
      (entry) => entry.id === main?.defaultSubjectId,
    );
    if (subject) setSubject(subject.name, subject.id);
  }

  cell.note = notes.join('; ');
  cell.unparsedText = unparsed.join('; ');
  return cell;
}
