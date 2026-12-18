/**
 * Who is told what when a date's daily schedule goes from one version to the
 * next: one message for each batch and each teacher whose own classes differ,
 * and none for anyone else. Pure; sent by scheduleDays.ts and shown to the
 * admin before they publish.
 *
 * It compares what each batch and each teacher HAS before and after, not the
 * rows: when 9 Sanyam's class becomes a combined one with 9 ICSE, the row is
 * another row but nothing has changed for 9 Sanyam.
 *
 *   had nothing, now has classes → "Schedule for Wed, 16 Dec": all of them
 *   had classes                  → "Schedule updated: Wed, 16 Dec": what changed
 *
 * When the date is unpublished, everyone who had classes on it hears only that
 * (`withdrawnMessages`).
 */

import { formatDateKey } from '../../utils/istDate';
import {
  audiencesOf,
  teachersOf,
  type DayAudience,
  type DayRow,
  type People,
} from './dayRows';

export interface DayMessage {
  title: string;
  lines: string[];
}

export interface BatchMessage extends DayMessage {
  classLevel: string;
  /** "" when the classes are for the whole class. */
  batch: string;
  /** "Class 9 Sanyam" */
  label: string;
}

export interface TeacherMessage extends DayMessage {
  teacherId: string;
  name: string;
}

export interface DayMessages {
  batches: BatchMessage[];
  teachers: TeacherMessage[];
}

/** A notification is cut short by the phone anyway; the timetable has the rest. */
const MOST_LINES = 10;

/** One class as one batch, or one teacher, sees it. */
interface Item {
  start: string;
  end: string;
  what: string;
  room: string;
  notes: string;
  /** For a batch: everyone teaching it. For a teacher: the others. */
  teachers: { key: string; name: string }[];
  /** For a teacher: the batches. Combined batches are one item. */
  who: string[];
}

/** "5:30 PM" */
export const clockTime = (hhmm: string) => {
  const [hours, minutes] = hhmm.split(':');
  const hour = Number(hours);
  return `${hour % 12 || 12}:${minutes} ${hour >= 12 ? 'PM' : 'AM'}`;
};

export const audienceLabel = ({ classLevel, batch }: DayAudience) =>
  `Class ${classLevel}${batch ? ` ${batch}` : ''}`;

/**
 * The subject saved for a class whose cell names none (`Schedule.subject` is
 * required). Not worth reading out: it only repeats the batch.
 */
export function unnamedSubject(classLevel: string, batch: string): string {
  return `Class ${classLevel}${batch ? ` · ${batch}` : ''}`;
}

/** "Physics", "Test: Biology", "Class" when nobody wrote the subject. */
function whatOf(row: DayRow): string {
  const named =
    row.subject &&
    !row.batches
      .concat('')
      .some((batch) => row.subject === unnamedSubject(row.classLevel, batch));
  const subject = row.title || (named ? row.subject : '');
  if (row.type === 'exam') return subject ? `Test: ${subject}` : 'Test';
  return subject || 'Class';
}

const roomText = (room: string) =>
  !room ? '' : /room/i.test(room) ? room : `room ${room}`;
const names = (teachers: { name: string }[]) =>
  teachers.map((teacher) => teacher.name || 'a teacher').join(' & ');

/** "5:30 PM Maths, Nitesh Thakur, room P5 (Extra class)" */
function describe(item: Item): string {
  const what = item.who.length && item.what === 'Class' ? [] : [item.what];
  return (
    `${clockTime(item.start)} ` +
    [
      ...(item.who.length ? [item.who.join(' + ')] : []),
      ...what,
      ...(item.teachers.length
        ? [`${item.who.length ? 'with ' : ''}${names(item.teachers)}`]
        : []),
      ...(item.room ? [roomText(item.room)] : []),
    ].join(', ') +
    (item.notes ? ` (${item.notes})` : '')
  );
}

/** "5:30 PM: Nitesh Thakur → Garima Shah, room P5" */
function describeChange(from: Item, to: Item): string {
  const parts: string[] = [];
  if (from.what !== to.what) parts.push(`${from.what} → ${to.what}`);
  if (keysOf(from) !== keysOf(to)) {
    if (to.who.length)
      parts.push(
        to.teachers.length
          ? `with ${names(to.teachers)}`
          : `no longer with ${names(from.teachers)}`,
      );
    else
      parts.push(
        `${names(from.teachers) || 'no teacher'} → ${names(to.teachers) || 'no teacher'}`,
      );
  }
  if (from.room !== to.room) parts.push(roomText(to.room) || 'no room');
  if (from.end !== to.end) parts.push(`until ${clockTime(to.end)}`);
  if (from.notes !== to.notes)
    parts.push(to.notes ? `note: ${to.notes}` : 'note removed');
  if (from.who.join() !== to.who.join())
    parts.push(`now ${to.who.join(' + ')}`);
  const which = from.who.length ? ` ${from.who.join(' + ')}` : '';
  return `${clockTime(to.start)}${which}: ${parts.join(', ')}`;
}

const keysOf = (item: Item) =>
  item.teachers
    .map((teacher) => teacher.key)
    .sort()
    .join('|');

const alike = (a: Item, b: Item) =>
  a.start === b.start &&
  a.end === b.end &&
  a.what === b.what &&
  a.room === b.room &&
  a.notes === b.notes &&
  keysOf(a) === keysOf(b);

const identical = (a: Item, b: Item) =>
  alike(a, b) && a.who.join() === b.who.join();

/** "Wed 16 Dec" */
export const dayName = (dateKey: string) =>
  formatDateKey(dateKey, 'en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });

/** Null when nothing differs for them. */
function messageFor(
  day: string,
  before: Item[],
  after: Item[],
): DayMessage | null {
  const inOrder = (a: Item, b: Item) => a.start.localeCompare(b.start);
  const gone = [...before].sort(inOrder);
  const come = [...after].sort(inOrder).filter((item) => {
    const same = gone.findIndex((old) => identical(old, item));
    if (same >= 0) gone.splice(same, 1);
    return same < 0;
  });
  if (!gone.length && !come.length) return null;
  if (!before.length)
    return { title: `Schedule for ${day}`, lines: come.map(describe) };

  const lines: { start: string; text: string }[] = [];
  for (const item of come) {
    // The same slot: for a teacher, only if one of the batches is still there.
    const index = gone.findIndex(
      (old) =>
        old.start === item.start &&
        (!item.who.length || old.who.some((who) => item.who.includes(who))),
    );
    const old = index < 0 ? null : gone.splice(index, 1)[0];
    lines.push({
      start: item.start,
      text: old ? describeChange(old, item) : `Added: ${describe(item)}`,
    });
  }
  for (const item of gone)
    lines.push({
      start: item.start,
      text: `${item.who.length ? 'Removed' : 'Cancelled'}: ${describe(item)}`,
    });
  return {
    title: `Schedule updated: ${day}`,
    lines: lines
      .sort((a, b) => a.start.localeCompare(b.start))
      .map((line) => line.text),
  };
}

export function messagesFor(input: {
  dateKey: string;
  before: DayRow[];
  after: DayRow[];
  people: People;
  /** A room's name, or "" for no room. */
  roomName: (room: number | null) => string;
}): DayMessages {
  const { people, roomName } = input;
  const day = dayName(input.dateKey);

  const batches = new Map<
    string,
    { audience: DayAudience; before: Item[]; after: Item[] }
  >();
  const teachers = new Map<
    string,
    { name: string; before: Item[]; after: Item[] }
  >();

  for (const when of ['before', 'after'] as const) {
    for (const row of input[when]) {
      const everyone = teachersOf(row, people);
      const item = {
        start: row.startTimeSlot,
        end: row.endTimeSlot,
        what: whatOf(row),
        room: roomName(row.roomNumber),
        notes: row.notes ?? '',
      };
      const audiences = audiencesOf(row);
      for (const audience of audiences) {
        const entry = batches.get(audience.key) ?? {
          audience,
          before: [],
          after: [],
        };
        batches.set(audience.key, entry);
        entry[when].push({ ...item, teachers: everyone, who: [] });
      }
      // Someone known only by name has no account to write to.
      for (const { id, name } of everyone) {
        if (!id) continue;
        const entry = teachers.get(id) ?? { name, before: [], after: [] };
        teachers.set(id, entry);
        const mine: Item = {
          ...item,
          teachers: everyone.filter((other) => other.key !== id),
          who: audiences.map(audienceLabel).sort(),
        };
        // Batches sitting together are one class to the person teaching it.
        const combined = entry[when].find((other) => alike(other, mine));
        if (combined) combined.who = [...combined.who, ...mine.who].sort();
        else entry[when].push(mine);
      }
    }
  }

  return {
    batches: [...batches.values()].flatMap(({ audience, ...items }) => {
      const message = messageFor(day, items.before, items.after);
      return message
        ? [
            {
              classLevel: audience.classLevel,
              batch: audience.batch,
              label: audienceLabel(audience),
              ...message,
            },
          ]
        : [];
    }),
    teachers: [...teachers].flatMap(([teacherId, { name, ...items }]) => {
      const message = messageFor(day, items.before, items.after);
      return message ? [{ teacherId, name, ...message }] : [];
    }),
  };
}

/** For every batch and teacher of these classes: the date's schedule is taken back. */
export function withdrawnMessages(input: {
  dateKey: string;
  rows: DayRow[];
  people: People;
}): DayMessages {
  const day = dayName(input.dateKey);
  const message: DayMessage = {
    title: `Schedule withdrawn: ${day}`,
    lines: [`The schedule for ${day} was withdrawn.`],
  };
  const batches = new Map<string, BatchMessage>();
  const teachers = new Map<string, TeacherMessage>();
  for (const row of input.rows) {
    for (const audience of audiencesOf(row))
      batches.set(audience.key, {
        classLevel: audience.classLevel,
        batch: audience.batch,
        label: audienceLabel(audience),
        ...message,
      });
    for (const { id, name } of teachersOf(row, input.people))
      if (id) teachers.set(id, { teacherId: id, name, ...message });
  }
  return { batches: [...batches.values()], teachers: [...teachers.values()] };
}

/** The message as it is sent. */
export function bodyOf({ lines }: DayMessage): string {
  const more = lines.length - MOST_LINES;
  return [
    ...lines.slice(0, MOST_LINES),
    ...(more > 0 ? [`and ${more} more`] : []),
  ].join('\n');
}
