/**
 * The daily schedule workbook → rows for the review screen (schedule-import
 * phase 4). Reads only: nothing is saved here.
 *
 * Same shape as the photo import's answer (scheduleExtractionService.ts), so both
 * use one review screen. Three things differ, because the sheet's text is exact:
 *
 *   - a label is a batch only when it IS one. The photo import gives a class's
 *     only batch to any label of that class; here "9th Nayan" is never 9th
 *     Sanyam just because Sanyam is the only batch class 9 has;
 *   - a class with no subject written takes the teacher's default subject;
 *   - rows are not "uncertain". What is open on a row is listed by the same
 *     checks that guard saving (sheetRowChecks.ts, scheduleValidator.ts).
 */

import { normalizeClassValue } from '../../config/studentBatchConfig';
import { getScheduleRooms } from '../../core/config/scheduleRooms';
import { requireTenantScope } from '../../core/tenancy/queryScope';
import {
  getBatchMatchData,
  matchBatchName,
  withAliases,
} from '../batchConfigService';
import { parseRowLabel } from '../scheduleImageParsers';
import { listSubjects } from '../subjectService';
import {
  batchResolved,
  resolveBatchForClass,
  suggestExistingBatches,
  type BatchResolution,
  type BatchResolutionStatus,
  type BatchRules,
} from './scheduleBatchResolver';
import {
  readScheduleWorkbook,
  type SheetDocument,
  type SheetTabSummary,
  type SheetView,
} from './scheduleExcelReader';
import type { ExtractionSummary } from './scheduleExtractionContract';
import { parseSheetCell, type SheetCellLists } from './sheetCell';
import { loadTimetableTeachers } from './teacherProfiles';

/** `unknown-batch`: the label names no batch of its class, or no class at all. */
export type SheetBatchStatus = BatchResolutionStatus | 'unknown-batch';

export interface SheetEntry {
  tempId: string;
  classLevel: string;
  classLevelRaw: string;
  /** An existing batch name, or "". */
  batch: string;
  batches: string[];
  batchHint: string;
  batchStatus: SheetBatchStatus;
  availableBatches: string[];
  batchSuggestions: string[];
  startTimeSlot: string;
  endTimeSlot: string;
  roomNumber: number | null;
  roomText?: string;
  teacherId: string;
  teacherName: string;
  coTeachers: { teacherId: string; teacherName: string }[];
  note: string;
  type: 'class' | 'exam';
  practical?: true;
  subject: string;
  subjectId?: string;
  /** Text on the cell that no rule could place. */
  unparsedText?: string;
  sourceCell: string;
  confidence: 'high';
  needsReview: false;
  uncertainFields: string[];
  source: {
    rowLabel: string;
    columnLabel: string;
    rawText: string;
  };
}

export interface SheetImportLists extends SheetCellLists {
  batchRules: BatchRules;
  batchAliases: Record<string, string[]>;
}

/** What was found, as the photo import counts it; what is still open is counted by the route. */
export type SheetSummary = Omit<
  ExtractionSummary,
  'needsReview' | 'resolved'
> & {
  hiddenRows: number;
  hiddenColumns: number;
};

export interface SheetImport {
  status: 'ready';
  source: 'excel';
  scheduleDate: string;
  entries: SheetEntry[];
  warnings: string[];
  summary: SheetSummary;
  /** The tab the rows came from, and what it looks like. */
  tab: string;
  sheet: SheetView;
  batchesByClass: BatchRules;
  /** Teacher id → the subject a class of theirs is given when none is written. */
  defaultSubjects: Record<string, { subject: string; subjectId: string }>;
}

export interface SheetTabChoice {
  status: 'choose-tab';
  source: 'excel';
  scheduleDate: string;
  reason: 'no-match' | 'several-match' | 'mixed-dates';
  tabs: SheetTabSummary[];
}

/**
 * The one batch, of any class, that answers to the whole label. For a label with
 * no class in it ("Crash course"), and for a short name an admin has saved for
 * another class's batch. A batch of two classes does not say which, so it is no
 * answer.
 */
function batchOfAnyClass(
  label: string,
  {
    batchRules,
    batchAliases,
  }: Pick<SheetImportLists, 'batchRules' | 'batchAliases'>,
): { classLevel: string; batch: string } | null {
  const found = Object.entries(batchRules).flatMap(([classLevel, names]) => {
    const batch = matchBatchName(label, withAliases(names, batchAliases));
    return batch ? [{ classLevel, batch }] : [];
  });
  return found.length === 1 ? found[0] : null;
}

/** The batch a label names. Strict: text left over that matches nothing is a question. */
function resolveSheetBatch(
  label: string,
  lists: Pick<SheetImportLists, 'batchRules' | 'batchAliases'>,
): {
  classLevel: string;
  resolution: Omit<BatchResolution, 'status'> & { status: SheetBatchStatus };
} {
  const parsed = parseRowLabel(label);
  const classLevel =
    normalizeClassValue(parsed.classLevel) || parsed.classLevel;
  const resolution = resolveBatchForClass({
    classLevel,
    hint: parsed.batch,
    label,
    batchRules: lists.batchRules,
    batchAliases: lists.batchAliases,
  });
  const guessed =
    Boolean(resolution.hint) &&
    (resolution.status === 'resolved-single' ||
      resolution.status === 'no-batches');
  if (batchResolved(resolution.status) && !guessed)
    return { classLevel, resolution };
  const elsewhere = batchOfAnyClass(label, lists);
  if (elsewhere) {
    return {
      classLevel: elsewhere.classLevel,
      resolution: {
        status: 'resolved-hint',
        batch: elsewhere.batch,
        availableBatches: lists.batchRules[elsewhere.classLevel],
        hint: resolution.hint,
        suggestions: [],
      },
    };
  }
  return {
    classLevel,
    resolution: {
      ...resolution,
      status: 'unknown-batch',
      batch: '',
      suggestions: suggestExistingBatches(
        resolution.hint,
        resolution.availableBatches,
      ),
    },
  };
}

/** Pure: a tab's grid and the institute's own lists → review rows. */
export function buildSheetEntries(
  document: SheetDocument,
  lists: SheetImportLists,
): {
  entries: SheetEntry[];
  summary: SheetSummary;
} {
  const entries: SheetEntry[] = [];
  let populatedCells = 0;
  let offCells = 0;
  const labels = new Map<string, ReturnType<typeof resolveSheetBatch>>();

  for (const section of document.sections) {
    for (const cell of section.cells) {
      populatedCells += 1;
      const parsed = parseSheetCell(cell.rawText, cell, lists);
      if (!parsed) {
        offCells += 1;
        continue;
      }
      const known = labels.get(cell.row) ?? resolveSheetBatch(cell.row, lists);
      labels.set(cell.row, known);
      const { classLevel, resolution } = known;
      const [main, ...coTeachers] = parsed.teachers;

      entries.push({
        tempId: `excel-${entries.length}`,
        classLevel,
        classLevelRaw: cell.row,
        batch: resolution.batch,
        batches: resolution.batch ? [resolution.batch] : [],
        batchHint: resolution.hint,
        batchStatus: resolution.status,
        availableBatches: resolution.availableBatches,
        batchSuggestions: resolution.suggestions,
        startTimeSlot: parsed.startTimeSlot,
        endTimeSlot: parsed.endTimeSlot,
        roomNumber: parsed.roomNumber,
        ...(parsed.roomText ? { roomText: parsed.roomText } : {}),
        teacherId: main?.teacherId ?? '',
        teacherName: main?.teacherName ?? '',
        coTeachers,
        note: parsed.note,
        type: parsed.type,
        ...(parsed.practical ? { practical: true as const } : {}),
        subject: parsed.subject,
        ...(parsed.subjectId ? { subjectId: parsed.subjectId } : {}),
        ...(parsed.unparsedText ? { unparsedText: parsed.unparsedText } : {}),
        sourceCell: cell.sourceCell,
        confidence: 'high',
        needsReview: false,
        uncertainFields: [],
        source: {
          rowLabel: cell.row,
          columnLabel: cell.column,
          rawText: cell.rawText,
        },
      });
    }
  }

  const distinct = (pick: 'rows' | 'columns') =>
    new Set(
      document.sections.flatMap((section) =>
        section[pick].map((label) => label.toLowerCase()),
      ),
    ).size;
  return {
    entries,
    summary: {
      sections: document.sections.length,
      rowLabels: distinct('rows'),
      timeColumns: distinct('columns'),
      populatedCells,
      offCells,
      rejectedCells: 0,
      entries: entries.length,
      needsBatchSelection: entries.filter(
        (entry) => entry.batchStatus === 'unknown-batch',
      ).length,
      hiddenRows: document.hidden.rows,
      hiddenColumns: document.hidden.columns,
    },
  };
}

/** Read the day's workbook for the review screen. Throws SheetReadError for a file it cannot use. */
export async function importScheduleWorkbook(input: {
  buffer: Buffer;
  /** The day being imported, "YYYY-MM-DD" in IST. */
  dateKey: string;
  /** The tab the admin picked, when they had to. */
  tab?: string;
}): Promise<SheetTabChoice | SheetImport> {
  // Batch, teacher and room names are the institute's own. On a deployment that
  // holds several, refuse rather than match against everyone's.
  requireTenantScope('schedule Excel import');

  const reading = await readScheduleWorkbook(input.buffer, input);
  if (reading.status === 'choose-tab') {
    return {
      status: 'choose-tab',
      source: 'excel',
      scheduleDate: input.dateKey,
      reason: reading.reason,
      tabs: reading.tabs,
    };
  }
  const { document } = reading;

  const [batchData, teachers, roomList, { subjects }] = await Promise.all([
    getBatchMatchData(),
    loadTimetableTeachers(),
    getScheduleRooms(),
    listSubjects(),
  ]);
  const { entries, summary } = buildSheetEntries(document, {
    ...batchData,
    teachers,
    rooms: roomList.rooms.filter((room) => room.active),
    subjects,
  });

  const subjectNames = new Map(subjects.map((s) => [s.id, s.name]));
  const defaultSubjects: SheetImport['defaultSubjects'] = {};
  for (const { id, defaultSubjectId } of teachers) {
    const subject = defaultSubjectId && subjectNames.get(defaultSubjectId);
    if (subject)
      defaultSubjects[id] = { subject, subjectId: defaultSubjectId as string };
  }

  return {
    status: 'ready',
    source: 'excel',
    scheduleDate: input.dateKey,
    entries,
    warnings: document.warnings,
    summary,
    tab: document.tab,
    sheet: document.view,
    batchesByClass: batchData.batchRules,
    defaultSubjects,
  };
}
