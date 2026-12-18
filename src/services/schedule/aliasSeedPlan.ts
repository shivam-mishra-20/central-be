/**
 * Which short names the labels of the daily sheet can be given without asking,
 * and which a person has to map. Pure: scripts/seed-schedule-aliases.ts reads
 * the data, prints this plan and, only with --apply, writes it.
 *
 * A label gets a short name only when exactly one batch, teacher, room or
 * subject fits it. Everything else is listed with what it might be.
 */

import {
  CURRICULUM_SUBJECT_ALIASES,
  CURRICULUM_SUBJECTS,
} from '../../config/subjects';
import { normalizeClassValue } from '../../config/studentBatchConfig';
import { compactLabel, normalizeLabel } from '../../utils/labels';
import { matchBatchName, type BatchNames } from '../batchConfigService';
import { parseRowLabel } from '../scheduleImageParsers';
import { suggestExistingBatches } from './scheduleBatchResolver';
import {
  matchRoomText,
  matchSubjectText,
  matchTeacherName,
  teacherKey,
  type RoomEntry,
  type SubjectEntry,
  type TeacherEntry,
} from './sheetLabels';

/** The labels seen on the sheet, as printed. */
export const SHEET_LABELS = {
  batch: [
    '7th Dr.amin',
    '8th Bright day',
    '9th Sanyam',
    '9th ICSE',
    '10th adv(GSEB)',
    '10th jee(CBSE)',
    '11th Comm CBSE',
    '11th comm GSEB',
    '11th Comm CBSE N',
    '11th jee even',
    '12th jee',
    '12th Bio ICSE',
  ],
  teacher: [
    'Govind sir',
    'Shivam sir',
    'Abhigyan sir',
    "Ayesha ma'am",
    'Archit sir',
    'Kamal sir',
    "Soniya ma'am",
    'Priyanshu sir',
    'Nitesh sir',
    'Chandan sir',
  ],
  room: [
    'P1',
    'P2',
    'P3',
    'P4',
    'P5',
    'P6',
    'P7',
    'staff room-P',
    '1',
    '3',
    '8',
    '9',
    '11',
  ],
} as const;

/** Subject labels and the subjects they mean, in order of preference. */
export const SHEET_SUBJECTS: Array<{ label: string; means: string[] }> = [
  { label: 'Bio', means: ['Biology'] },
  { label: 'SS', means: ['Social Science', 'Social Studies'] },
  { label: 'Chem', means: ['Chemistry'] },
  { label: 'English gra.', means: ['English Grammar'] },
  { label: 'Civics', means: ['Civics'] },
  { label: 'Science', means: ['Science'] },
];

export type LabelKind = 'batch' | 'teacher' | 'room' | 'subject';

export interface SeedBatch extends BatchNames {
  id: string;
  classLevels: string[];
}

export interface SeedInput {
  batches: SeedBatch[];
  teachers: TeacherEntry[];
  rooms: RoomEntry[];
  /** False while the organization is on the default room list, which has no saved row to add to. */
  roomsSaved: boolean;
  /** Saved subjects; empty while the organization is on the built-in list. */
  subjects: SubjectEntry[];
}

export interface SeedAddition {
  kind: LabelKind;
  label: string;
  alias: string;
  /** A batch, teacher or subject id, or a room's number. */
  targetId: string;
  targetName: string;
}

export interface SeedPlan {
  add: SeedAddition[];
  /** Labels that already resolve; nothing to do. */
  known: { kind: LabelKind; label: string; targetName: string }[];
  /** Labels for a person to map. */
  review: { kind: LabelKind; label: string; reason: string; maybe: string[] }[];
}

/** "comm" for "commerce", "adv" for "advanced": the same word, or three letters or more of it. */
const sameWord = (a: string, b: string): boolean =>
  a === b ||
  (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a)));

/** Word for word the same name, with no word left over on either side. */
function sameName(a: string, b: string): boolean {
  const left = a.split(' ').filter(Boolean);
  const rest = b.split(' ').filter(Boolean);
  if (!left.length || left.length !== rest.length) return false;
  // Whole words first, so "jee jeev" cannot pair its words the wrong way round.
  for (const pass of [(x: string, y: string) => x === y, sameWord]) {
    for (const word of [...left]) {
      const at = rest.findIndex((other) => pass(word, other));
      if (at < 0) continue;
      left.splice(left.indexOf(word), 1);
      rest.splice(at, 1);
    }
  }
  return !left.length;
}

const classOf = (value: string): string =>
  normalizeClassValue(value) || String(value || '').trim();

export function planAliasSeed(input: SeedInput): SeedPlan {
  const plan: SeedPlan = { add: [], known: [], review: [] };

  // ── Batches ───────────────────────────────────────────────────────────────
  for (const label of SHEET_LABELS.batch) {
    const row = parseRowLabel(label);
    const inClass = input.batches.filter((batch) =>
      batch.classLevels.some((level) => classOf(level) === row.classLevel),
    );
    const known =
      matchBatchName(label, inClass) ?? matchBatchName(row.batch, inClass);
    if (known) {
      plan.known.push({ kind: 'batch', label, targetName: known });
      continue;
    }
    const alias = normalizeLabel(label);
    const classWord = new RegExp(
      `\\b(?:(?:class|std) )?0*${row.classLevel}(?:st|nd|rd|th)?\\b`,
      'g',
    );
    const fits = inClass.filter((batch) =>
      sameName(
        normalizeLabel(row.batch),
        normalizeLabel(batch.name)
          .replace(classWord, ' ')
          .replace(/ +/g, ' ')
          .trim(),
      ),
    );
    const taken = input.batches.find(
      (batch) =>
        normalizeLabel(batch.name) === alias ||
        (batch.aliases ?? []).includes(alias),
    );
    if (fits.length === 1 && !taken) {
      plan.add.push({
        kind: 'batch',
        label,
        alias,
        targetId: fits[0].id,
        targetName: fits[0].name,
      });
      continue;
    }
    plan.review.push({
      kind: 'batch',
      label,
      reason: taken
        ? `"${alias}" already means "${taken.name}", which is not a class ${row.classLevel} batch`
        : fits.length
          ? 'several batches fit'
          : inClass.length
            ? `no class ${row.classLevel} batch has this name`
            : `class ${row.classLevel} has no batches`,
      maybe: fits.length
        ? fits.map((batch) => batch.name)
        : suggestExistingBatches(
            row.batch,
            inClass.map((batch) => batch.name),
          ),
    });
  }

  // ── Teachers ──────────────────────────────────────────────────────────────
  for (const label of SHEET_LABELS.teacher) {
    const alias = teacherKey(label);
    const match = matchTeacherName(label, input.teachers);
    const teacher = input.teachers.find((entry) => entry.id === match.id);
    if (!teacher) {
      const close = input.teachers.filter((entry) =>
        teacherKey(entry.name)
          .split(' ')
          .some(
            (word) =>
              word.length >= 3 && word.slice(0, 3) === alias.slice(0, 3),
          ),
      );
      plan.review.push({
        kind: 'teacher',
        label,
        reason: match.ambiguous
          ? 'several teachers have this name'
          : 'no teacher has this first name',
        maybe: close.map((entry) => entry.name),
      });
    } else if (
      teacherKey(teacher.name) === alias ||
      (teacher.aliases ?? []).includes(alias)
    ) {
      plan.known.push({ kind: 'teacher', label, targetName: teacher.name });
    } else {
      plan.add.push({
        kind: 'teacher',
        label,
        alias,
        targetId: teacher.id,
        targetName: teacher.name,
      });
    }
  }

  // ── Rooms ─────────────────────────────────────────────────────────────────
  const withoutRoom = (name: string): string =>
    compactLabel(normalizeLabel(name).replace(/\b(?:room|no)\b/g, ' '));
  for (const label of SHEET_LABELS.room) {
    const number = matchRoomText(label, input.rooms);
    if (number !== null) {
      plan.known.push({
        kind: 'room',
        label,
        targetName:
          input.rooms.find((room) => room.number === number)?.name ??
          `Room ${number}`,
      });
      continue;
    }
    // "P2" for "Room P2". Never for room number 2: its name does not say P.
    const fits = input.rooms.filter(
      (room) => withoutRoom(room.name) === withoutRoom(label),
    );
    if (fits.length === 1 && input.roomsSaved) {
      plan.add.push({
        kind: 'room',
        label,
        alias: normalizeLabel(label),
        targetId: String(fits[0].number),
        targetName: fits[0].name,
      });
      continue;
    }
    plan.review.push({
      kind: 'room',
      label,
      reason:
        fits.length > 1
          ? 'several rooms fit'
          : 'no room is called this — add it in Manage Rooms, or add it as a short name of the room it is',
      maybe: fits.map((room) => room.name),
    });
  }

  // ── Subjects ──────────────────────────────────────────────────────────────
  const onBuiltInList = !input.subjects.length;
  const subjects: SubjectEntry[] = onBuiltInList
    ? CURRICULUM_SUBJECTS.map((name) => ({
        id: '',
        name,
        aliases: CURRICULUM_SUBJECT_ALIASES[name] ?? [],
      }))
    : input.subjects;
  for (const { label, means } of SHEET_SUBJECTS) {
    const known = matchSubjectText(label, subjects);
    if (known) {
      plan.known.push({ kind: 'subject', label, targetName: known.name });
      continue;
    }
    const target = onBuiltInList
      ? undefined
      : means
          .map((name) =>
            subjects.find(
              (subject) =>
                normalizeLabel(subject.name) === normalizeLabel(name),
            ),
          )
          .find(Boolean);
    if (target) {
      plan.add.push({
        kind: 'subject',
        label,
        alias: normalizeLabel(label),
        targetId: target.id,
        targetName: target.name,
      });
    } else {
      plan.review.push({
        kind: 'subject',
        label,
        reason: `there is no subject called ${means.join(' or ')}`,
        maybe: subjects
          .filter(
            (subject) =>
              normalizeLabel(subject.name).split(' ')[0] ===
              normalizeLabel(label).split(' ')[0],
          )
          .map((subject) => subject.name),
      });
    }
  }
  return plan;
}
