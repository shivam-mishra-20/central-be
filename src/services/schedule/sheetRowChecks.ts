/**
 * What is still open on a row of the Excel import (schedule-import phase 4):
 * the checks the daily sheet needs on top of scheduleValidator.ts.
 *
 * Read from the row as the review screen last sent it, not from the file, so a
 * flag goes away when the admin settles it. Run on every save of the draft and
 * again when it is published (dayChecks.ts), so a row with an error cannot be.
 *
 * Pure. Clashes, times and missing rooms are scheduleValidator's.
 */

import type { ValidationIssue } from './scheduleValidator';

/** The parts of a review row these checks read. All of it comes from a request body. */
export interface SheetRow {
  tempId?: string;
  classLevel?: unknown;
  batch?: unknown;
  batches?: unknown;
  batchStatus?: unknown;
  teacherId?: unknown;
  teacherName?: unknown;
  coTeachers?: unknown;
  roomNumber?: unknown;
  roomText?: unknown;
  subject?: unknown;
  unparsedText?: unknown;
  source?: { rowLabel?: unknown } | null;
}

const text = (value: unknown) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';

const hasBatch = (row: SheetRow) =>
  Boolean(text(row.batch)) ||
  (Array.isArray(row.batches) && row.batches.some((name) => text(name)));

/** The room the sheet names, when it is not on the list and no other was chosen. */
export function unknownRoomText(row: SheetRow): string {
  const chosen =
    row.roomNumber !== null &&
    row.roomNumber !== undefined &&
    row.roomNumber !== '';
  return chosen ? '' : text(row.roomText);
}

function checkRow(row: SheetRow): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const tempId = row.tempId;
  const add = (
    rule: string,
    field: string,
    message: string,
    severity: 'error' | 'warning' = 'error',
  ) => issues.push({ tempId, field, rule, severity, message });

  // ── Batch ─────────────────────────────────────────────────────────────────
  // 'no-batches' is the admin saying the class is for everyone in it, or a label
  // ("7th") of a class that has none.
  if (!hasBatch(row) && row.batchStatus !== 'no-batches') {
    const label = text(row.source?.rowLabel);
    if (label)
      add(
        'unknownBatch',
        'batch',
        `“${label}” is not one of your batches or their short names. Choose the batch.`,
      );
  }

  // ── Teachers ──────────────────────────────────────────────────────────────
  const teachers = [
    { teacherId: row.teacherId, teacherName: row.teacherName },
    ...(Array.isArray(row.coTeachers)
      ? (row.coTeachers as { teacherId?: unknown; teacherName?: unknown }[])
      : []),
  ];
  for (const teacher of teachers) {
    const name = text(teacher?.teacherName);
    if (name && !teacher?.teacherId)
      add(
        'unknownTeacher',
        'teacherName',
        `“${name}” matches no teacher. Choose who it is.`,
      );
  }

  // ── Room ──────────────────────────────────────────────────────────────────
  const room = unknownRoomText(row);
  if (room)
    add(
      'unknownRoom',
      'roomNumber',
      `“${room}” is not on the room list. Choose the room, or “No room”.`,
    );

  // ── Text no rule could place ──────────────────────────────────────────────
  const unparsed = text(row.unparsedText);
  if (unparsed)
    add(
      'unparsedText',
      'unparsedText',
      `“${unparsed}” could not be read. Keep it as a note, or remove it.`,
    );

  if (!text(row.subject))
    add('subjectMissing', 'subject', 'Subject missing.', 'warning');

  return issues;
}

export function checkSheetRows(rows: SheetRow[]): ValidationIssue[] {
  return rows.flatMap(checkRow);
}
