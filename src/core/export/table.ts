/**
 * Tables people download: CSV and Excel, written so that opening one cannot run
 * anything.
 *
 * A spreadsheet treats a cell that starts with = + - or @ as a formula, and a
 * name is whatever its owner typed. `=HYPERLINK(…)` as a student's name would
 * run on the computer of whoever opens the class list. Such a cell gets a
 * leading apostrophe, which spreadsheets read as "this is text".
 *
 * Every export goes through here. Do not join cells by hand.
 */

import { PassThrough } from 'stream';
import { pipeline } from 'stream/promises';
import type { Response } from 'express';

export type Cell = string | number | boolean | Date | null | undefined;

/** Starts a formula, in any spreadsheet: also the full-width forms some locales accept, and after blanks. */
const STARTS_FORMULA = /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/;
/** -4, +2.5 and +91 98765 43210 are values. With letters, brackets or a second sign they would not be. */
const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?$|^\+\d[\d ]*$/;

export function safeCell(value: Cell): string {
  const text = value instanceof Date ? value.toISOString() : String(value ?? '');
  return STARTS_FORMULA.test(text) && !PLAIN_NUMBER.test(text) ? `'${text}` : text;
}

/** One line of CSV, without its line break. */
export function csvLine(cells: Cell[]): string {
  return cells
    .map(safeCell)
    .map((cell) => (/[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell))
    .join(',');
}

export interface Table {
  /** Without an extension. Plain letters, digits and hyphens. */
  fileName: string;
  header: string[];
  rows: AsyncIterable<Cell[]>;
}

async function* csvOf({ header, rows }: Table): AsyncGenerator<string> {
  // The mark that tells Excel this is UTF-8; without it names in Indian scripts
  // open as gibberish.
  yield `\uFEFF${csvLine(header)}\r\n`;
  for await (const row of rows) yield `${csvLine(row)}\r\n`;
}

async function writeWorkbook({ header, rows }: Table, stream: PassThrough): Promise<void> {
  // Loaded when first needed: it is large, and most servers never export.
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useStyles: true });
  const sheet = workbook.addWorksheet('Sheet1', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = header.map((name) => ({ width: Math.max(12, name.length + 2) }));
  const titles = sheet.addRow(header.map(safeCell));
  titles.font = { bold: true };
  titles.commit();
  for await (const row of rows) {
    // The person cancelled the download: stop reading the database for it.
    if (stream.destroyed) return;
    sheet.addRow(row.map(safeCell)).commit();
  }
  await workbook.commit();
}

/**
 * Stream a table as a download. Rows are written as they are read, so a large
 * one is never held in memory. If reading fails part-way the connection is
 * broken off: a download that fails is better than half a list that looks whole.
 */
export async function sendTable(res: Response, format: 'csv' | 'xlsx', table: Table): Promise<void> {
  res.setHeader('Content-Disposition', `attachment; filename="${table.fileName}.${format}"`);
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    await pipeline(csvOf(table), res);
    return;
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const stream = new PassThrough();
  const sent = pipeline(stream, res);
  const written = writeWorkbook(table, stream).catch((error) => {
    stream.destroy(error);
    throw error;
  });
  await Promise.all([sent, written]);
}
