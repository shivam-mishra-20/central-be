/**
 * Matching the timetable's printed text to the institute's own teachers, rooms
 * and subjects. (Batches: `matchBatchName` in batchConfigService.ts.)
 *
 * Pure. Every function returns a match only when there is exactly one answer.
 * Anything else comes back unresolved for a person to decide: a class given to
 * the wrong teacher or room is worse than one the admin has to finish by hand.
 */

import { compactLabel, normalizeLabel } from '../../utils/labels';

// ─── Teachers ────────────────────────────────────────────────────────────────

export interface TeacherEntry {
  id: string;
  name: string;
  /** Short names an admin saved for this teacher, in `teacherKey` form. */
  aliases?: string[];
}

export interface TeacherMatch {
  id: string | null;
  /** The teacher's full name, or the printed text when unresolved. */
  name: string;
  /** Unresolved because several teachers fit, not because none does. */
  ambiguous: boolean;
}

const HONORIFICS = /\b(?:sir|ma['’‘`´]?\s?am|mam|madam|miss|mrs|mr|ms)\b/giu;

/** A teacher's name as compared: no honorific, no punctuation. "Soniya Ma'am" → "soniya". */
export function teacherKey(value: unknown): string {
  return normalizeLabel(String(value ?? '').replace(HONORIFICS, ' '));
}

/**
 * One printed name → one teacher.
 *
 * In order: a saved short name, the full name, then the first name when exactly
 * one teacher has it. Never a surname or any other shared word: "Thakur sir"
 * stays unresolved until an admin saves it as someone's short name.
 */
export function matchTeacherName(
  raw: string | undefined,
  teachers: TeacherEntry[],
): TeacherMatch {
  const printed = String(raw || '').trim();
  const needle = teacherKey(printed);
  const unresolved = (ambiguous: boolean): TeacherMatch => ({
    id: null,
    name: printed,
    ambiguous,
  });
  if (!needle) return unresolved(false);

  const known = teachers
    .map((teacher) => ({
      teacher,
      words: teacherKey(teacher.name).split(' '),
      aliases: (teacher.aliases ?? []).map(teacherKey),
    }))
    .filter(({ words, aliases }) => words[0] || aliases.length);

  const steps: Array<(entry: (typeof known)[number]) => boolean> = [
    ({ aliases }) => aliases.includes(needle),
    ({ words }) => words.join(' ') === needle,
    ({ words }) => words[0] === needle,
  ];
  for (const fits of steps) {
    const found = known.filter(fits);
    if (found.length === 1)
      return {
        id: found[0].teacher.id,
        name: found[0].teacher.name,
        ambiguous: false,
      };
    if (found.length > 1) return unresolved(true);
  }

  // Not a match. Says only whether the text could mean several people.
  const words = needle.split(' ');
  return unresolved(
    known.filter((entry) => words.some((word) => entry.words.includes(word)))
      .length > 1,
  );
}

/** "Kamal sir/ Soniya ma'am" → its parts. */
const BETWEEN_TEACHERS = /\s*(?:[/&+,;]|\band\b)\s*/i;

export interface TeacherListMatch {
  /** Resolved teachers, in printed order, each once. */
  teachers: { id: string; name: string }[];
  /** Parts that named no one teacher, as printed. */
  unresolved: { text: string; ambiguous: boolean; honorific: boolean }[];
}

/** A cell's teacher text, which may name several people. */
export function matchTeacherText(
  raw: string | undefined,
  teachers: TeacherEntry[],
): TeacherListMatch {
  const result: TeacherListMatch = { teachers: [], unresolved: [] };
  for (const part of String(raw || '').split(BETWEEN_TEACHERS)) {
    const text = part.trim();
    if (!text) continue;
    const match = matchTeacherName(text, teachers);
    if (!match.id) {
      result.unresolved.push({
        text,
        ambiguous: match.ambiguous,
        honorific: normalizeLabel(text) !== teacherKey(text),
      });
    } else if (!result.teachers.some((teacher) => teacher.id === match.id)) {
      result.teachers.push({ id: match.id, name: match.name });
    }
  }
  return result;
}

// ─── Rooms ───────────────────────────────────────────────────────────────────

export interface RoomEntry {
  number: number;
  name: string;
  aliases?: string[];
}

/** The room whose name or short name this text is, or null. Never by number. */
export function matchRoomName(
  text: unknown,
  rooms: RoomEntry[],
): number | null {
  const needle = compactLabel(text);
  if (!needle) return null;
  const found = rooms.filter((room) =>
    [room.name, ...(room.aliases ?? [])].some(
      (name) => compactLabel(name) === needle,
    ),
  );
  return found.length === 1 ? found[0].number : null;
}

/**
 * Room text → a room's permanent number, or null.
 *
 * Names and short names first, ignoring case, spaces and punctuation ("P2",
 * "p 2", "staff room-P"). A plain number ("3", "Room 3", "R-3") is also a
 * room's own number. "P2" is a name like any other: it is never room 2, unless
 * that room is called P2.
 */
export function matchRoomText(
  text: unknown,
  rooms: RoomEntry[],
): number | null {
  const label = normalizeLabel(text);
  if (/^\d+$/.test(label)) {
    // Its number, its name or a short name. When two rooms answer to the same
    // digits (room 5 is named "9", and there is a room 9), neither is picked.
    const found = new Set(
      rooms
        .filter(
          (room) =>
            room.number === Number(label) ||
            [room.name, ...(room.aliases ?? [])].some(
              (name) => compactLabel(name) === label,
            ),
        )
        .map((room) => room.number),
    );
    return found.size === 1 ? [...found][0] : null;
  }
  const named = matchRoomName(label, rooms);
  if (named !== null) return named;
  const labelled = label.match(/^(?:room|rm|r)(?: no)? ?(\d+)$/);
  return labelled
    ? (rooms.find((room) => room.number === Number(labelled[1]))?.number ??
        null)
    : null;
}

/** Text that names a room even when no room answers to it: "P2", "p 5", "staff room-P". */
export function looksLikeRoom(text: unknown): boolean {
  const label = normalizeLabel(text);
  return /^[a-z]{1,2} ?\d{1,2}$/.test(label) || /\broom\b/.test(label);
}

// ─── Subjects ────────────────────────────────────────────────────────────────

export interface SubjectEntry {
  id: string;
  name: string;
  aliases?: string[];
}

/** What is being done in the subject, not part of its name: "Bio test", "SS writing prac.". */
const ACTIVITY =
  /(?:^| )(?:tests?|exams?|prac|practicals?|practice|writing|viva|revision|class)$/;

/** "Bio test" → Biology. Name, then short name; null unless exactly one subject fits. */
export function matchSubjectText(
  text: unknown,
  subjects: SubjectEntry[],
): SubjectEntry | null {
  let label = normalizeLabel(text);
  while (label) {
    const byName = subjects.filter(
      (subject) => normalizeLabel(subject.name) === label,
    );
    if (byName.length === 1) return byName[0];
    const byAlias = subjects.filter((subject) =>
      (subject.aliases ?? []).some((a) => normalizeLabel(a) === label),
    );
    if (byAlias.length === 1) return byAlias[0];
    const shorter = label.replace(ACTIVITY, '');
    if (shorter === label) return null;
    label = shorter;
  }
  return null;
}

/** A cell that says a test is being held: "Bio test", "Chemistry exam". */
export function isTestText(text: unknown): boolean {
  return /\b(?:tests?|exams?)\b/.test(normalizeLabel(text));
}
