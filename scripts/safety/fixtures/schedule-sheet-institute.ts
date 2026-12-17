/**
 * The institute the Excel import suites read the daily sheet for: its batches,
 * teachers, subjects and rooms, and a way to make a small workbook.
 */

import ExcelJS from 'exceljs';

export const TEACHERS = [
  'Govind Patel',
  'Shivam mishra',
  'Abhigyan Gautam',
  'Ayesha Khan',
  'Archit Sharma',
  'Kamal Joshi',
  'Soniya Arora',
  'Priyanshu Rao',
  'Nitesh Thakur',
  'Chandan Singh',
];

/** Name, short names. */
export const SUBJECTS: [string, string[]][] = [
  ['Biology', ['bio']],
  ['Maths', ['math']],
  ['Social Studies', ['ss']],
  ['English', []],
  ['Science', ['sci']],
  ['Civics', []],
  ['Chemistry', ['chem']],
  ['Science and Technology', []],
];

/** Rooms 1–11, P1–P7 and the staff room. */
export const ROOMS: {
  number: number;
  name: string;
  capacity: number;
  active: boolean;
  aliases?: string[];
}[] = [
  ...Array.from({ length: 11 }, (_, i) => ({
    number: i + 1,
    name: `Room ${i + 1}`,
  })),
  ...Array.from({ length: 7 }, (_, i) => ({
    number: i + 12,
    name: `P${i + 1}`,
  })),
  { number: 19, name: 'Staff room', aliases: ['staff room p'] },
].map((room) => ({ capacity: 20, active: true, ...room }));

/** Name, classes, short names. */
export const BATCHES: [string, string[], string[]][] = [
  ['Dr Amin', ['7'], []],
  ['Bright Day', ['8'], []],
  ['Sanyam', ['9'], []],
  ['ICSE', ['9'], []],
  ['Advanced GSEB', ['10'], ['10th adv gseb']],
  ['JEE CBSE', ['10'], []],
  ['Commerce CBSE', ['11'], ['11th comm cbse']],
  ['Commerce GSEB', ['11', '12'], ['comm gseb']],
  ['Commerce CBSE N', ['11'], ['11th comm cbse n']],
  ['JEE Evening', ['11'], ['11th jee even']],
  ['JEE', ['12'], []],
  ['Biology ICSE', ['12'], ['12th bio icse']],
];

export const firstName = (name: string) => name.split(' ')[0].toLowerCase();

/** Rows of values, from A1. '' leaves a cell empty. */
export type Cells = unknown[][];

export async function workbookOf(
  tabs: Record<string, Cells>,
  change?: (workbook: ExcelJS.Workbook) => void,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(tabs)) {
    const sheet = workbook.addWorksheet(name);
    rows.forEach((row, r) =>
      row.forEach((value, c) => {
        if (value === '') return;
        const cell = sheet.getCell(r + 1, c + 1);
        cell.value = value as ExcelJS.CellValue;
        if (value instanceof Date)
          cell.numFmt = value.getUTCFullYear() < 1901 ? 'hh:mm' : 'dd-mm-yyyy';
      }),
    );
  }
  change?.(workbook);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
