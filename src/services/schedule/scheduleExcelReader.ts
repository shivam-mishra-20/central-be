/**
 * The institute's daily schedule workbook (.xlsx) → the grid the photo import's
 * vision step returns (scheduleExtractionContract.ts), with the cell each text
 * came from.
 *
 * ── What the workbook looks like ────────────────────────────────────────────
 * Many tabs, often an old day typed over. A tab holds a title row and one or
 * more blocks. A block starts with a header row — a date, then time ranges —
 * and each row under it is a batch. It runs until the next header row or the
 * end of the data.
 *
 * This module reads exactly what is written. What a cell MEANS is sheetCell.ts;
 * whose batch, teacher or room it is, scheduleExcelImport.ts.
 *
 * Nothing on the sheet is dropped in silence: hidden rows and columns, and text
 * that sits outside the batch × time grid, come back as warnings.
 */

import ExcelJS from 'exceljs';
import { parseTimeRangeLabel } from '../scheduleImageParsers';
import type { ExtractedDocument } from './scheduleExtractionContract';

// ─── Output ──────────────────────────────────────────────────────────────────

export interface SheetGridCell {
  /** The batch label and time header, as `sections[].rows` / `columns` hold them. */
  row: string;
  column: string;
  rawText: string;
  /** Where it is: "sheet 2!C7", or "sheet 2!C7:D7" for a merged cell. */
  sourceCell: string;
  /**
   * "HH:MM" from the time header, or "" when it could not be read. A cell merged
   * across slots runs from the first slot's start to the last slot's end.
   */
  startTimeSlot: string;
  endTimeSlot: string;
}

export interface SheetSection {
  columns: string[];
  rows: string[];
  cells: SheetGridCell[];
}

/** One cell of the read-only picture of the tab. */
export interface SheetViewCell {
  /** "C7" or "C7:D7" — `sourceCell` without the tab. */
  ref: string;
  text: string;
  colSpan?: number;
  rowSpan?: number;
  /** A date, a time header or a batch label. */
  head?: true;
}

export interface SheetView {
  tab: string;
  /** Column letters, hidden ones left out. */
  columns: string[];
  rows: { number: number; cells: SheetViewCell[] }[];
}

export interface SheetDocument extends ExtractedDocument {
  scheduleDate: string;
  sections: SheetSection[];
  warnings: string[];
  tab: string;
  hidden: { rows: number; columns: number };
  view: SheetView;
}

/** A tab the admin can pick. */
export interface SheetTabSummary {
  name: string;
  /** Every date its header rows carry, "YYYY-MM-DD". */
  dates: string[];
  /** The first few batch labels, to recognise it by. */
  batchLabels: string[];
}

export type SheetReading =
  | { status: 'ready'; document: SheetDocument }
  | {
      status: 'choose-tab';
      /** Why the tab could not be chosen for the admin. */
      reason: 'no-match' | 'several-match' | 'mixed-dates';
      tabs: SheetTabSummary[];
    };

/** The file cannot be read as a daily schedule. The message is for the admin. */
export class SheetReadError extends Error {
  constructor(
    readonly code:
      | 'NOT_XLSX'
      | 'FILE_UNREADABLE'
      | 'NO_SCHEDULE_FOUND'
      | 'TAB_NOT_FOUND',
    message: string,
  ) {
    super(message);
  }
}

// ─── Is it an .xlsx? ─────────────────────────────────────────────────────────

/** A workbook this large unpacked is not a day's timetable. */
const MAX_UNPACKED_BYTES = 150 * 1024 * 1024;

const SAVE_AS_XLSX =
  'Open it in Excel and save it as "Excel Workbook (.xlsx)", then upload that file.';

/** Every file in a zip with its unpacked size, from the zip's own directory. Null when it is no zip. */
function zipEntries(buffer: Buffer): { name: string; size: number }[] | null {
  const END = 0x06054b50;
  const ENTRY = 0x02014b50;
  let end = -1;
  for (
    let at = buffer.length - 22;
    at >= Math.max(0, buffer.length - 22 - 0xffff);
    at -= 1
  ) {
    if (buffer.readUInt32LE(at) === END) {
      end = at;
      break;
    }
  }
  if (end < 0) return null;
  const entries: { name: string; size: number }[] = [];
  let at = buffer.readUInt32LE(end + 16);
  const count = buffer.readUInt16LE(end + 10);
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== ENTRY)
      return null;
    const nameLength = buffer.readUInt16LE(at + 28);
    entries.push({
      name: buffer.toString('utf8', at + 46, at + 46 + nameLength),
      size: buffer.readUInt32LE(at + 24),
    });
    at +=
      46 +
      nameLength +
      buffer.readUInt16LE(at + 30) +
      buffer.readUInt16LE(at + 32);
  }
  return entries;
}

/** Refuse anything whose content is not an .xlsx workbook, whatever its name says. */
export function assertXlsxContent(buffer: Buffer): void {
  // The old .xls format, and any workbook saved with a password.
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0xd0cf11e0) {
    throw new SheetReadError(
      'NOT_XLSX',
      `This is an older .xls file, or a workbook with a password. ${SAVE_AS_XLSX}`,
    );
  }
  const isZip = buffer.length >= 22 && buffer.readUInt32BE(0) === 0x504b0304;
  const entries = isZip ? zipEntries(buffer) : null;
  if (!entries?.some((entry) => entry.name === 'xl/workbook.xml')) {
    throw new SheetReadError(
      'NOT_XLSX',
      `This file is not an Excel workbook. ${SAVE_AS_XLSX}`,
    );
  }
  if (entries.some((entry) => /vbaProject\.bin$/i.test(entry.name))) {
    throw new SheetReadError(
      'NOT_XLSX',
      `This workbook has macros. ${SAVE_AS_XLSX}`,
    );
  }
  const unpacked = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (unpacked > MAX_UNPACKED_BYTES) {
    throw new SheetReadError(
      'FILE_UNREADABLE',
      'This workbook is too large to read. Copy the day’s tab into a new workbook and upload that.',
    );
  }
}

// ─── Cell text ───────────────────────────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Excel keeps a time of day as a date in 1899/1900. Read in UTC, as exceljs writes it. */
const isTimeValue = (date: Date) => date.getUTCFullYear() <= 1900;

const toKey = (y: number, m: number, d: number): string | null => {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d
    ? `${y}-${pad2(m)}-${pad2(d)}`
    : null;
};

/** A cell's value with formulas and links replaced by what they show. */
function shownValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || value instanceof Date)
    return value;
  const cell = value as Record<string, unknown>;
  if (Array.isArray(cell.richText))
    return (cell.richText as { text?: string }[])
      .map((run) => run.text ?? '')
      .join('');
  if ('formula' in cell || 'sharedFormula' in cell)
    return shownValue(cell.result);
  if ('text' in cell) return shownValue(cell.text);
  if ('error' in cell) return cell.error;
  return null;
}

/** What the cell reads, on one line. */
export function cellText(value: unknown): string {
  const shown = shownValue(value);
  if (shown === null || shown === undefined) return '';
  if (shown instanceof Date) {
    if (Number.isNaN(shown.getTime())) return '';
    if (isTimeValue(shown)) {
      // To the nearest minute: 9:30 is stored as a fraction of a day.
      const at = new Date(Math.round(shown.getTime() / 60_000) * 60_000);
      return `${pad2(at.getUTCHours())}:${pad2(at.getUTCMinutes())}`;
    }
    return `${pad2(shown.getUTCDate())}-${pad2(shown.getUTCMonth() + 1)}-${shown.getUTCFullYear()}`;
  }
  return String(shown)
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const WEEKDAY = /\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/gi;
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

/**
 * A date cell → "YYYY-MM-DD"; null when the cell is not just a date.
 *
 * Day first, as the institute writes it: 16-12-2026, 16.12.2026, 16/12/26,
 * "16 Dec 2026", with or without the weekday.
 */
export function sheetDateKey(value: unknown): string | null {
  const shown = shownValue(value);
  if (shown instanceof Date) {
    return Number.isNaN(shown.getTime()) || isTimeValue(shown)
      ? null
      : shown.toISOString().slice(0, 10);
  }
  const text = cellText(shown)
    .replace(WEEKDAY, ' ')
    .replace(/[(),]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const year = (digits: string) =>
    Number(digits) + (digits.length === 2 ? 2000 : 0);

  const numeric = text.match(
    /^(\d{1,2}) ?[-./] ?(\d{1,2}) ?[-./] ?(\d{4}|\d{2})$/,
  );
  if (numeric)
    return toKey(year(numeric[3]), Number(numeric[2]), Number(numeric[1]));
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return toKey(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const named = text.match(
    /^(\d{1,2})(?:st|nd|rd|th)?[-./ ]*([a-z]{3})[a-z]*[-./ ]*(\d{4}|\d{2})$/i,
  );
  const month = named ? MONTHS.indexOf(named[2].toLowerCase()) + 1 : 0;
  return named && month ? toKey(year(named[3]), month, Number(named[1])) : null;
}

// ─── A tab as a plain grid ───────────────────────────────────────────────────

interface Merge {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

const columnNumber = (letters: string) =>
  [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);

function columnLetter(column: number): string {
  let letters = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26))
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
}

/** A worksheet read once: values by position, with merged areas resolved. */
class TabGrid {
  readonly name: string;
  /** Rows and columns that hold any text, in order. Everything else is blank. */
  readonly rows: number[];
  readonly columns: number[];
  private readonly values = new Map<string, unknown>();
  private readonly mergeAt = new Map<string, Merge>();
  private readonly hiddenRows = new Set<number>();
  private readonly hiddenColumns = new Set<number>();

  constructor(sheet: ExcelJS.Worksheet) {
    this.name = sheet.name;
    const rows = new Set<number>();
    const columns = new Set<number>();
    sheet.eachRow({ includeEmpty: false }, (row, r) => {
      if (row.hidden) this.hiddenRows.add(r);
      row.eachCell({ includeEmpty: false }, (cell, c) => {
        if (cell.isMerged && cell.master !== cell) return;
        if (!cellText(cell.value)) return;
        this.values.set(`${r}:${c}`, cell.value);
        rows.add(r);
        columns.add(c);
      });
    });
    const highest = (values: Set<number>) =>
      [...values].reduce((high, value) => Math.max(high, value), 0);
    const lastRow = highest(rows);
    const lastColumn = highest(columns);

    for (const range of (sheet.model as { merges?: string[] }).merges ?? []) {
      const at = range.match(/^\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)$/);
      if (!at) continue;
      const merge: Merge = {
        left: columnNumber(at[1]),
        top: Number(at[2]),
        right: columnNumber(at[3]),
        bottom: Number(at[4]),
      };
      if (!this.values.has(`${merge.top}:${merge.left}`)) continue;
      // A merge can run to the last row Excel has; only the part beside other
      // text (a batch label, a time) means anything.
      for (let r = merge.top; r <= Math.min(merge.bottom, lastRow); r += 1) {
        rows.add(r);
        for (let c = merge.left; c <= Math.min(merge.right, lastColumn); c += 1)
          this.mergeAt.set(`${r}:${c}`, merge);
      }
    }
    const ascending = (a: number, b: number) => a - b;
    this.rows = [...rows].sort(ascending);
    this.columns = [...columns].sort(ascending);
    for (const c of this.columns)
      if (sheet.getColumn(c).hidden) this.hiddenColumns.add(c);
  }

  merge(row: number, column: number): Merge | undefined {
    return this.mergeAt.get(`${row}:${column}`);
  }

  /** The value shown at a position: a merged area shows its first cell's everywhere. */
  value(row: number, column: number): unknown {
    const merge = this.merge(row, column);
    return this.values.get(
      merge ? `${merge.top}:${merge.left}` : `${row}:${column}`,
    );
  }

  text(row: number, column: number): string {
    return cellText(this.value(row, column));
  }

  /** "C7", or "C7:D7" for a merged area. */
  ref(row: number, column: number): string {
    const merge = this.merge(row, column);
    return merge
      ? `${columnLetter(merge.left)}${merge.top}:${columnLetter(merge.right)}${merge.bottom}`
      : `${columnLetter(column)}${row}`;
  }

  rowHidden(row: number): boolean {
    return this.hiddenRows.has(row);
  }

  columnHidden(column: number): boolean {
    return this.hiddenColumns.has(column);
  }
}

// ─── Blocks ──────────────────────────────────────────────────────────────────

interface Slot {
  column: number;
  label: string;
  start: string;
  end: string;
}

interface Block {
  dateKey: string;
  headerRow: number;
  labelColumn: number;
  /** Visible time columns, left to right. */
  slots: Slot[];
  /** The rows with text under it, down to the next header. */
  rows: number[];
}

/** One time alone ("09:30", "9:30 AM") → "09:30"; "" when it is not one. */
function singleTime(label: string): string {
  const at = label.match(/^(\d{1,2})[:.](\d{2})\s*(?:([ap])\.?\s*m\.?)?$/i);
  if (!at) return '';
  const hour = Number(at[1]);
  const half = at[3]?.toLowerCase();
  if (Number(at[2]) > 59 || hour > (half ? 12 : 23)) return '';
  return `${pad2(half ? (hour % 12) + (half === 'p' ? 12 : 0) : hour)}:${at[2]}`;
}

/** A header that is about time, even when the range cannot be read ("9:30 onwards"). */
const MENTIONS_TIME = /\d{1,2}\s*(?:[:.]\s*\d{2}|[ap]\.?\s*m\b)/i;

const isTimeHeader = (text: string) =>
  !sheetDateKey(text) &&
  (Boolean(parseTimeRangeLabel(text)) || MENTIONS_TIME.test(text));

const minutesOf = (slot: string) =>
  Number(slot.slice(0, 2)) * 60 + Number(slot.slice(3));

const to12Hour = (slot: string) => {
  const hour = Number(slot.slice(0, 2));
  return `${hour % 12 || 12}:${slot.slice(3)} ${hour < 12 ? 'AM' : 'PM'}`;
};

type BlockHeader = Omit<Block, 'rows' | 'slots'>;

/** The header at this row, or null when the row is not one. */
function headerAt(grid: TabGrid, row: number): BlockHeader | null {
  const labelColumn = grid.columns.find((c) => grid.text(row, c));
  if (labelColumn === undefined) return null;
  const dateKey = sheetDateKey(grid.value(row, labelColumn));
  if (!dateKey) return null;
  return grid.columns.some(
    (c) => c > labelColumn && isTimeHeader(grid.text(row, c)),
  )
    ? { dateKey, headerRow: row, labelColumn }
    : null;
}

function readSlots(
  grid: TabGrid,
  header: BlockHeader,
  warnings: string[],
): Slot[] {
  const slots: Slot[] = [];
  for (const c of grid.columns) {
    const label = grid.text(header.headerRow, c);
    if (c <= header.labelColumn || grid.columnHidden(c)) continue;
    if (!isTimeHeader(label)) continue;
    const at = `${columnLetter(c)}${header.headerRow}`;
    const range = parseTimeRangeLabel(label);
    if (range?.assumedMeridiem) {
      warnings.push(
        `The time "${label}" (${at}) has no AM or PM. It was read as ${to12Hour(range.startTimeSlot)} – ${to12Hour(range.endTimeSlot)}.`,
      );
    }
    slots.push({
      column: c,
      label,
      start: range?.startTimeSlot ?? singleTime(label),
      end: range?.endTimeSlot ?? '',
    });
  }
  // A header with a start and no end ("09:30") ends where the next slot starts.
  slots.forEach((slot, i) => {
    if (slot.end) return;
    const next = slots[i + 1]?.start ?? '';
    const length =
      slot.start && next ? minutesOf(next) - minutesOf(slot.start) : 0;
    const usable = length > 0 && length <= 180;
    if (usable) slot.end = next;
    warnings.push(
      `The time "${slot.label}" (${columnLetter(slot.column)}${header.headerRow}) is not a range.` +
        (usable
          ? ` It was read as ending at ${to12Hour(next)}, when the next one starts.`
          : ' Fill in the times of its classes below.'),
    );
  });
  return slots;
}

/** The sheet's own title, which is printed above each block. */
const TITLE = /daily\s+schedule/i;

/** Is this row one line across the grid, or the title, rather than a batch? */
function isBanner(grid: TabGrid, block: Block, row: number): boolean {
  if (TITLE.test(grid.text(row, block.labelColumn))) return true;
  const merge = grid.merge(row, block.labelColumn);
  return Boolean(
    merge && block.slots.some((slot) => slot.column <= merge.right),
  );
}

interface TabReading {
  grid: TabGrid;
  blocks: Block[];
  /** Said about the headers; kept only if this tab is the one used. */
  warnings: string[];
}

function readTab(grid: TabGrid): TabReading {
  const headers = grid.rows
    .map((row) => headerAt(grid, row))
    .filter((header): header is BlockHeader => header !== null);
  const warnings: string[] = [];
  const blocks = headers
    .map((header, i) => ({
      ...header,
      rows: grid.rows.filter(
        (row) =>
          row > header.headerRow &&
          row < (headers[i + 1]?.headerRow ?? Infinity),
      ),
    }))
    // A day kept on the tab but hidden row by row is not on the sheet.
    .filter((block) =>
      [block.headerRow, ...block.rows].some((row) => !grid.rowHidden(row)),
    )
    .map((block) => ({ ...block, slots: readSlots(grid, block, warnings) }));
  return { grid, blocks, warnings };
}

// ─── Choosing the tab ────────────────────────────────────────────────────────

const datesOf = (tab: TabReading) =>
  Array.from(new Set(tab.blocks.map((block) => block.dateKey)));

function summarize(tab: TabReading): SheetTabSummary {
  const labels: string[] = [];
  for (const block of tab.blocks) {
    for (const row of block.rows) {
      const label = tab.grid.text(row, block.labelColumn);
      if (
        label &&
        !tab.grid.rowHidden(row) &&
        !isBanner(tab.grid, block, row) &&
        !labels.includes(label)
      )
        labels.push(label);
    }
  }
  return {
    name: tab.grid.name,
    dates: datesOf(tab),
    batchLabels: labels.slice(0, 5),
  };
}

// ─── Reading the chosen tab ──────────────────────────────────────────────────

const displayDate = (key: string) => key.split('-').reverse().join('-');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function readDocument(tab: TabReading, dateKey: string): SheetDocument {
  const { grid, blocks } = tab;
  const warnings: string[] = [];
  const hiddenRows = new Set<number>();
  const hiddenColumns = new Set<number>();
  const outside: string[] = [];

  for (const block of blocks) {
    if (block.dateKey !== dateKey) {
      warnings.push(
        `The header in row ${block.headerRow} says ${displayDate(block.dateKey)}, not ${displayDate(dateKey)}. Its classes are included below — check that they are for this day.`,
      );
    }
  }
  warnings.push(...tab.warnings);

  const sections = blocks.map((block): SheetSection => {
    const { labelColumn, slots } = block;
    const section: SheetSection = {
      columns: slots.map((slot) => slot.label),
      rows: [],
      cells: [],
    };
    const isSlot = new Set(slots.map((slot) => slot.column));
    const taken = new Set<string>();
    for (const c of grid.columns)
      if (c > labelColumn && grid.columnHidden(c)) hiddenColumns.add(c);

    for (const row of block.rows) {
      if (grid.rowHidden(row)) {
        hiddenRows.add(row);
        continue;
      }
      const label = grid.text(row, labelColumn);
      if (isBanner(grid, block, row)) {
        if (!TITLE.test(label))
          outside.push(`${grid.ref(row, labelColumn)} "${label}"`);
        continue;
      }
      section.rows.push(label);

      for (const c of grid.columns) {
        if (c === labelColumn || grid.columnHidden(c)) continue;
        const rawText = grid.text(row, c);
        if (!rawText) continue;
        const merge = grid.merge(row, c);
        const covered = merge
          ? slots.filter(
              (slot) => slot.column >= merge.left && slot.column <= merge.right,
            )
          : slots.filter((slot) => slot.column === c);
        if (!isSlot.has(c)) {
          // Part of a merged cell that does reach a time column: read there.
          if (!covered.length) outside.push(`${grid.ref(row, c)} "${rawText}"`);
          continue;
        }
        // One class per merged cell and batch, from its first slot to its last.
        // (A batch written over two merged rows is still one batch.)
        if (covered[0].column !== c) continue;
        const once = `${grid.ref(row, c)}|${grid.ref(row, labelColumn)}`;
        if (taken.has(once)) continue;
        taken.add(once);
        const last = covered[covered.length - 1];
        section.cells.push({
          row: label,
          column:
            last === covered[0]
              ? covered[0].label
              : `${covered[0].label} to ${last.label}`,
          rawText,
          sourceCell: `${grid.name}!${grid.ref(row, c)}`,
          startTimeSlot: covered[0].start,
          endTimeSlot: last.end,
        });
      }
    }
    return section;
  });

  if (hiddenRows.size || hiddenColumns.size) {
    const parts = [
      hiddenRows.size ? plural(hiddenRows.size, 'hidden row') : '',
      hiddenColumns.size ? plural(hiddenColumns.size, 'hidden column') : '',
    ].filter(Boolean);
    warnings.push(`Skipped ${parts.join(' and ')}.`);
  }
  const strays = Array.from(new Set(outside));
  if (strays.length) {
    warnings.push(
      `Not read as classes, because ${strays.length === 1 ? 'it is' : 'they are'} outside the time columns: ${strays.slice(0, 5).join(', ')}${strays.length > 5 ? ` and ${strays.length - 5} more` : ''}.`,
    );
  }

  return {
    scheduleDate: dateKey,
    sections,
    warnings,
    tab: grid.name,
    hidden: { rows: hiddenRows.size, columns: hiddenColumns.size },
    view: viewOf(tab),
  };
}

/** The tab as a table: visible rows with text, merged cells as spans. */
function viewOf({ grid, blocks }: TabReading): SheetView {
  const rows = grid.rows.filter((row) => !grid.rowHidden(row));
  const columns = grid.columns.filter((column) => !grid.columnHidden(column));
  const headerRows = new Set(blocks.map((block) => block.headerRow));
  const labelColumnOf = (row: number) =>
    blocks.find((block) => block.rows.includes(row))?.labelColumn;

  return {
    tab: grid.name,
    columns: columns.map(columnLetter),
    rows: rows.map((row) => ({
      number: row,
      cells: columns.flatMap((column): SheetViewCell[] => {
        const merge = grid.merge(row, column);
        const spanned = merge
          ? {
              rows: rows.filter((r) => r >= merge.top && r <= merge.bottom),
              columns: columns.filter(
                (c) => c >= merge.left && c <= merge.right,
              ),
            }
          : { rows: [row], columns: [column] };
        // Drawn once, where the merged area is first visible.
        if (spanned.rows[0] !== row || spanned.columns[0] !== column) return [];
        return [
          {
            ref: grid.ref(row, column),
            text: grid.text(row, column),
            ...(spanned.columns.length > 1
              ? { colSpan: spanned.columns.length }
              : {}),
            ...(spanned.rows.length > 1
              ? { rowSpan: spanned.rows.length }
              : {}),
            ...(headerRows.has(row) || labelColumnOf(row) === column
              ? { head: true as const }
              : {}),
          },
        ];
      }),
    })),
  };
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/**
 * Read one day from a workbook.
 *
 * Without `tab`, uses the tab whose date is `dateKey`. When no tab has it,
 * several do, or the one that does also holds another day, the tabs come back
 * for the admin to pick from; the picked name is then passed as `tab`, and is
 * read whatever date it carries.
 */
export async function readScheduleWorkbook(
  buffer: Buffer,
  options: { dateKey: string; tab?: string },
): Promise<SheetReading> {
  assertXlsxContent(buffer);

  const workbook = new ExcelJS.Workbook();
  try {
    // Only text and layout are needed. Rules and pictures are left out because a
    // rule set on a whole column makes exceljs write out a million cells.
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer, {
      ignoreNodes: [
        'dataValidations',
        'conditionalFormatting',
        'extLst',
        'drawing',
        'picture',
        'tableParts',
      ],
    });
  } catch (error) {
    console.warn(
      '[schedule/import-excel] workbook could not be parsed:',
      error instanceof Error ? error.message : error,
    );
    throw new SheetReadError(
      'FILE_UNREADABLE',
      `This workbook could not be read. ${SAVE_AS_XLSX}`,
    );
  }

  // `worksheets` holds no chart sheets. A hidden tab is skipped like a hidden row.
  const visible = workbook.worksheets.filter(
    (sheet) => sheet.state !== 'hidden' && sheet.state !== 'veryHidden',
  );
  const hiddenTabs = workbook.worksheets.length - visible.length;
  const tabs = visible
    .map((sheet) => readTab(new TabGrid(sheet)))
    .filter((tab) => tab.blocks.length > 0);

  if (!tabs.length) {
    throw new SheetReadError(
      'NO_SCHEDULE_FOUND',
      'No schedule was found in this workbook. A schedule starts with a row that has the date in its first cell and times after it.',
    );
  }

  const finish = (tab: TabReading): SheetReading => {
    const document = readDocument(tab, options.dateKey);
    if (hiddenTabs)
      document.warnings.push(`Skipped ${plural(hiddenTabs, 'hidden tab')}.`);
    return { status: 'ready', document };
  };

  if (options.tab !== undefined) {
    const picked = tabs.find((tab) => tab.grid.name === options.tab);
    if (!picked) {
      throw new SheetReadError(
        'TAB_NOT_FOUND',
        `There is no tab "${options.tab}" with a schedule in this workbook.`,
      );
    }
    return finish(picked);
  }

  const matching = tabs.filter((tab) => datesOf(tab).includes(options.dateKey));
  if (matching.length === 1 && datesOf(matching[0]).length === 1)
    return finish(matching[0]);
  return {
    status: 'choose-tab',
    reason:
      matching.length === 0
        ? 'no-match'
        : matching.length > 1
          ? 'several-match'
          : 'mixed-dates',
    tabs: tabs.map(summarize),
  };
}
