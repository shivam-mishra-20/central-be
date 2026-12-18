/**
 * Reading the daily schedule workbook, with no database (schedule-import
 * phase 4):
 *
 *   1. the file: tabs, dates, blocks, merged and hidden cells
 *   2. what a cell says (sheetCell.ts)
 *   3. combined classes and clashes (scheduleValidator.ts)
 *
 * The whole 16-12-2026 sheet, through the route, is
 * schedule-excel-import.test.ts.
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-excel-reader.test.ts
 */

import './localHarness'; // blanks every .env variable — keep first
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { SHEET_DATE, TITLE } from './fixtures/make-schedule-workbook';
import {
  ROOMS,
  SUBJECTS,
  TEACHERS,
  firstName,
  workbookOf,
  type Cells,
} from './fixtures/schedule-sheet-institute';
import {
  readScheduleWorkbook,
  sheetDateKey,
  type SheetDocument,
} from '../../src/services/schedule/scheduleExcelReader';
import {
  parseCellTime,
  parseSheetCell,
} from '../../src/services/schedule/sheetCell';
import {
  validateSessionSet,
  type ScheduleSession,
} from '../../src/services/schedule/scheduleValidator';

let checks = 0;
let failures = 0;
const j = (v: unknown) => JSON.stringify(v);
function check(label: string, ok: boolean, detail = ''): void {
  checks += 1;
  if (ok) console.log(`  ✓ ${label}`);
  else {
    failures += 1;
    console.log(`  ✗ ${label}${detail ? `\n      ${detail}` : ''}`);
  }
}
const eq = (label: string, actual: unknown, expected: unknown) =>
  check(
    label,
    j(actual) === j(expected),
    `expected ${j(expected)}\n      got      ${j(actual)}`,
  );
const section = (title: string) => console.log(`\n${title}`);

async function readDay(
  buffer: Buffer,
  dateKey = SHEET_DATE,
  tab?: string,
): Promise<SheetDocument> {
  const reading = await readScheduleWorkbook(buffer, { dateKey, tab });
  if (reading.status !== 'ready') throw new Error(`got ${j(reading)}`);
  return reading.document;
}

const refusal = async (buffer: Buffer, tab?: string) =>
  readScheduleWorkbook(buffer, { dateKey: SHEET_DATE, tab }).then(
    () => 'read',
    (error) => error.code ?? String(error),
  );

/** "C3 9th Sanyam 15:30-16:30 Govind sir" for each cell. */
const cellsOf = (document: SheetDocument) =>
  document.sections.flatMap((s) =>
    s.cells.map(
      (c) =>
        `${c.sourceCell.split('!')[1]} ${c.row} ${c.startTimeSlot}-${c.endTimeSlot} ${c.rawText}`,
    ),
  );

const DAY = '16-12-2026';
const HEAD = [DAY, '3:30-4:30PM', '4:30-5:30PM', '5:30-6:30PM'];

// ─── 1. The file ─────────────────────────────────────────────────────────────

async function readingTheFile() {
  section('Dates');
  for (const text of [
    '16-12-2026',
    '16.12.2026',
    '16/12/2026',
    '16 - 12 - 2026',
    '16/12/26',
    'Wednesday 16-12-2026',
    '16-12-2026 (Wed)',
    '16 Dec 2026',
    '16th December, 2026',
    '2026-12-16',
  ])
    eq(`"${text}"`, sheetDateKey(text), SHEET_DATE);
  const excelDate = new Date(Date.UTC(2026, 11, 16));
  eq('a real Excel date', sheetDateKey(excelDate), SHEET_DATE);
  eq(
    'a formula that gives one',
    sheetDateKey({ formula: 'A2', result: excelDate }),
    SHEET_DATE,
  );
  for (const text of ['31-02-2026', TITLE, '3:30-4:30PM', '9th Sanyam', ''])
    eq(`"${text}" is not a date`, sheetDateKey(text), null);

  section('Blocks');
  let document = await readDay(
    await workbookOf({
      Sheet1: [
        [TITLE],
        [],
        HEAD,
        ['9th Sanyam', 'Govind   sir  ', '', 'OFF'],
        [],
        ['9th ICSE', '', 'Kamal sir\n P2'],
        [],
        [TITLE],
        [excelDate, '9:30 AM - 10:30 AM', '12:30 PM - 1:10 PM'],
        ['12th JEE', 'Abhigyan sir', ''],
      ],
    }),
  );
  eq(
    'title and blank rows are skipped, and a block ends at the next header',
    cellsOf(document),
    [
      'B4 9th Sanyam 15:30-16:30 Govind sir',
      'D4 9th Sanyam 17:30-18:30 OFF',
      'C6 9th ICSE 16:30-17:30 Kamal sir P2',
      'B10 12th JEE 09:30-10:30 Abhigyan sir',
    ],
  );
  eq(
    'in the shape the photo import returns',
    [document.sections[0].columns, document.sections[0].rows],
    [HEAD.slice(1), ['9th Sanyam', '9th ICSE']],
  );

  document = await readDay(
    await workbookOf({
      Sheet1: [
        ['', DAY, '3:30-4:30PM'],
        ['', '9th Sanyam', 'Govind sir'],
      ],
    }),
  );
  eq('a sheet that starts in column B', cellsOf(document), [
    'C2 9th Sanyam 15:30-16:30 Govind sir',
  ]);

  const at = (h: number, m: number) => new Date(Date.UTC(1899, 11, 30, h, m));
  document = await readDay(
    await workbookOf({
      Sheet1: [
        [DAY, at(9, 30), at(10, 30), '3:30-4:30'],
        ['9th Sanyam', 'A sir', 'B sir', 'C sir'],
      ],
    }),
  );
  eq(
    'header times stored as Excel times read as HH:MM',
    document.sections[0].columns,
    ['09:30', '10:30', '3:30-4:30'],
  );
  eq('a lone time ends where the next one starts', cellsOf(document), [
    'B2 9th Sanyam 09:30-10:30 A sir',
    // 10:30 to 15:30 is no class: the admin fills the end in.
    'C2 9th Sanyam 10:30- B sir',
    'D2 9th Sanyam 15:30-16:30 C sir',
  ]);
  check(
    'that, and a time without AM or PM, are said',
    document.warnings.length === 3 &&
      /"3:30-4:30" \(D1\) has no AM or PM\. It was read as 3:30 PM – 4:30 PM/.test(
        document.warnings.join(' '),
      ),
    j(document.warnings),
  );

  section('Merged cells');
  document = await readDay(
    await workbookOf(
      {
        Sheet1: [
          HEAD,
          ['9th Sanyam', 'Govind sir', '', ''],
          ['9th ICSE', '', 'Kamal sir', ''],
          ['10th JEE', '', '', ''],
          ['12th JEE', 'Nitesh sir', 'Test', ''],
          ['', 'Abhigyan sir', '', ''],
          ['Founders day: all classes end at 6', '', '', ''],
        ],
      },
      (workbook) => {
        const sheet = workbook.getWorksheet('Sheet1') as ExcelJS.Worksheet;
        for (const range of ['B2:D2', 'C3:D4', 'A5:A6', 'C5:C6', 'A7:D7'])
          sheet.mergeCells(range);
      },
    ),
  );
  eq('across slots, down batches, and both', cellsOf(document), [
    // across slots: one class, first start to last end
    'B2:D2 9th Sanyam 15:30-18:30 Govind sir',
    // and down batches: that class, for each batch
    'C3:D4 9th ICSE 16:30-18:30 Kamal sir',
    'C3:D4 10th JEE 16:30-18:30 Kamal sir',
    // one batch written over two rows is one batch
    'B5 12th JEE 15:30-16:30 Nitesh sir',
    'C5:C6 12th JEE 16:30-17:30 Test',
    'B6 12th JEE 15:30-16:30 Abhigyan sir',
  ]);
  check(
    'a line across the whole grid is not a batch, and is reported',
    document.warnings.length === 1 &&
      /A7:D7 "Founders day/.test(document.warnings[0]),
    j(document.warnings),
  );
  eq('the view spans what the sheet spans', document.view.rows[1].cells, [
    { ref: 'A2', text: '9th Sanyam', head: true },
    { ref: 'B2:D2', text: 'Govind sir', colSpan: 3 },
  ]);
  eq(
    'down as well as across, and drawn once',
    [
      document.view.rows[2].cells.map((c) => c.ref),
      document.view.rows[2].cells[2].rowSpan,
      document.view.rows[3].cells.map((c) => c.ref),
    ],
    [['A3', 'B3', 'C3:D4'], 2, ['A4', 'B4']],
  );

  section('Hidden rows, columns and tabs; text outside the grid');
  document = await readDay(
    await workbookOf(
      {
        Sheet1: [
          [...HEAD, 'Remarks'],
          ['9th Sanyam', 'A sir', 'B sir', 'C sir', 'ask Kamal sir'],
          ['9th ICSE', 'D sir', 'E sir', 'F sir'],
          ['10th JEE', 'G sir', 'H sir', 'I sir'],
        ],
        Old: [HEAD, ['9th Sanyam', 'Z sir']],
      },
      (workbook) => {
        const sheet = workbook.getWorksheet('Sheet1') as ExcelJS.Worksheet;
        sheet.getRow(3).hidden = true;
        sheet.getColumn(3).hidden = true;
        (workbook.getWorksheet('Old') as ExcelJS.Worksheet).state = 'hidden';
      },
    ),
  );
  eq('hidden cells are not classes', cellsOf(document), [
    'B2 9th Sanyam 15:30-16:30 A sir',
    'D2 9th Sanyam 17:30-18:30 C sir',
    'B4 10th JEE 15:30-16:30 G sir',
    'D4 10th JEE 17:30-18:30 I sir',
  ]);
  eq('how many is said', document.hidden, { rows: 1, columns: 1 });
  eq('and nothing is left out in silence', document.warnings, [
    'Skipped 1 hidden row and 1 hidden column.',
    'Not read as classes, because it is outside the time columns: E2 "ask Kamal sir".',
    'Skipped 1 hidden tab.',
  ]);
  eq('the view leaves them out too', document.view.columns.join(''), 'ABDE');

  document = await readDay(
    await workbookOf(
      {
        Sheet1: [
          ['15-12-2026', '3:30-4:30PM'],
          ['9th Sanyam', 'Old sir'],
          [DAY, '3:30-4:30PM'],
          ['9th Sanyam', 'New sir'],
        ],
      },
      (workbook) => {
        const sheet = workbook.getWorksheet('Sheet1') as ExcelJS.Worksheet;
        sheet.getRow(1).hidden = true;
        sheet.getRow(2).hidden = true;
      },
    ),
  );
  eq(
    'an old day hidden row by row does not count as a date',
    cellsOf(document),
    ['B4 9th Sanyam 15:30-16:30 New sir'],
  );
}

async function choosingTheTab() {
  section('Which tab');
  const day = (date: string, teacher: string): Cells => [
    [date, '3:30-4:30PM'],
    ['9th Sanyam', teacher],
    ['9th ICSE', teacher],
  ];
  const many = await workbookOf({
    Sheet1: day('15-12-2026', 'A sir'),
    'Copy of 16': day(DAY, 'B sir'),
    'sheet 2': day('16/12/2026', 'C sir'),
    Notes: [['Buy chalk']],
  });
  const batchLabels = ['9th Sanyam', '9th ICSE'];
  let reading = await readScheduleWorkbook(many, { dateKey: SHEET_DATE });
  eq('several tabs with the date: the admin is asked', reading, {
    status: 'choose-tab',
    reason: 'several-match',
    tabs: [
      { name: 'Sheet1', dates: ['2026-12-15'], batchLabels },
      { name: 'Copy of 16', dates: [SHEET_DATE], batchLabels },
      { name: 'sheet 2', dates: [SHEET_DATE], batchLabels },
    ],
  });
  let document = await readDay(many, SHEET_DATE, 'sheet 2');
  eq(
    'and the tab they pick is read',
    cellsOf(document)[0],
    'B2 9th Sanyam 15:30-16:30 C sir',
  );
  document = await readDay(many, SHEET_DATE, 'Sheet1');
  check(
    'even one with another date, which is pointed out',
    cellsOf(document).length === 2 &&
      document.scheduleDate === SHEET_DATE &&
      /row 1 says 15-12-2026, not 16-12-2026/.test(document.warnings[0]),
    j(document.warnings),
  );
  reading = await readScheduleWorkbook(many, { dateKey: '2026-12-25' });
  eq(
    'no tab with the date',
    reading.status === 'choose-tab' && reading.reason,
    'no-match',
  );
  reading = await readScheduleWorkbook(many, { dateKey: '2026-12-15' });
  eq('exactly one: no question', reading.status, 'ready');
  reading = await readScheduleWorkbook(
    await workbookOf({
      Sheet1: [...day(DAY, 'A sir'), [], ...day('15-12-2026', 'B sir')],
    }),
    { dateKey: SHEET_DATE },
  );
  eq(
    'a tab half typed over (two dates) is asked about, not half read',
    reading.status === 'choose-tab' && [reading.reason, reading.tabs[0].dates],
    ['mixed-dates', [SHEET_DATE, '2026-12-15']],
  );

  section('Files that are not the daily sheet');
  eq(
    'an .xls file, or one with a password',
    await refusal(Buffer.from('d0cf11e0a1b11ae1'.padEnd(120, '0'), 'hex')),
    'NOT_XLSX',
  );
  eq(
    'a text file',
    await refusal(Buffer.from('a,b,c\n'.repeat(20))),
    'NOT_XLSX',
  );
  eq('an empty file', await refusal(Buffer.alloc(0)), 'NOT_XLSX');
  const zip = new JSZip();
  const zipped = () => zip.generateAsync({ type: 'nodebuffer' });
  zip.file('word/document.xml', '<x/>');
  eq('a Word document', await refusal(await zipped()), 'NOT_XLSX');
  zip.file('xl/workbook.xml', '<not-a-workbook');
  eq('a broken workbook', await refusal(await zipped()), 'FILE_UNREADABLE');
  zip.file('xl/vbaProject.bin', 'x');
  eq('one with macros', await refusal(await zipped()), 'NOT_XLSX');
  eq(
    'a workbook with no schedule in it',
    await refusal(await workbookOf({ Sheet1: [['Fees', 'Paid']] })),
    'NO_SCHEDULE_FOUND',
  );
  eq('a tab that is not there', await refusal(many, 'Sheet9'), 'TAB_NOT_FOUND');

  // A rule set on a whole column, as Excel writes one: exceljs would expand it
  // to a million cells if the reader did not leave rules out.
  const ruled = await JSZip.loadAsync(
    await workbookOf({ Sheet1: day(DAY, 'A sir') }),
  );
  const path = 'xl/worksheets/sheet1.xml';
  const xml = await (ruled.file(path) as JSZip.JSZipObject).async('string');
  ruled.file(
    path,
    xml.replace(
      '</sheetData>',
      '</sheetData><dataValidations count="1"><dataValidation type="list" sqref="A1:F1048576"><formula1>"a,b"</formula1></dataValidation></dataValidations>',
    ),
  );
  const started = Date.now();
  document = await readDay(await ruled.generateAsync({ type: 'nodebuffer' }));
  check(
    'a rule on whole columns does not slow the import down',
    cellsOf(document).length === 2 && Date.now() - started < 3000,
    `${Date.now() - started} ms`,
  );
}

// ─── 2. Cells ────────────────────────────────────────────────────────────────

function whatCellsSay() {
  const lists = {
    teachers: TEACHERS.map((name) => ({
      id: firstName(name),
      name,
      aliases: name === 'Nitesh Thakur' ? ['thakur'] : [],
      defaultSubjectId: name === 'Govind Patel' ? 'Maths' : null,
    })),
    rooms: ROOMS,
    subjects: SUBJECTS.map(([name, aliases]) => ({ id: name, name, aliases })),
  };
  const slot = { startTimeSlot: '13:10', endTimeSlot: '14:10' };
  /** Only what the cell says: blanks, nulls and the column's own time left out. */
  const read = (text: string) => {
    const cell = parseSheetCell(text, slot, lists);
    if (!cell) return null;
    const time = `${cell.startTimeSlot}-${cell.endTimeSlot}`;
    return {
      ...(cell.teachers.length
        ? { who: cell.teachers.map((t) => t.teacherId || `? ${t.teacherName}`) }
        : {}),
      ...(cell.roomNumber !== null
        ? { room: ROOMS.find((r) => r.number === cell.roomNumber)?.name }
        : {}),
      ...(cell.roomText ? { roomText: cell.roomText } : {}),
      ...(cell.subject
        ? { subject: cell.subject + (cell.subjectId ? '' : ' (as printed)') }
        : {}),
      ...(cell.type === 'exam' ? { test: true } : {}),
      ...(cell.practical ? { practical: true } : {}),
      ...(time !== '13:10-14:10' ? { time } : {}),
      ...(cell.note ? { note: cell.note } : {}),
      ...(cell.unparsedText ? { unparsed: cell.unparsedText } : {}),
    };
  };
  const says = (text: string, expected: unknown) =>
    eq(j(text), read(text), expected);

  section('Cells: nothing there');
  for (const text of [
    '',
    '  ',
    'No class',
    'no class.',
    'NO CLASS',
    'OFF',
    'Off.',
    '-',
  ])
    says(text, null);

  section('Cells: teacher and room');
  says('Govind sir   P2', { who: ['govind'], room: 'P2', subject: 'Maths' });
  says('Shivam sir    11', { who: ['shivam'], room: 'Room 11' });
  says('Abhigyan sir', { who: ['abhigyan'] });
  says("Ayesha ma'am (staff room-P)", { who: ['ayesha'], room: 'Staff room' });
  says('Ayesha ma’am [P7]', { who: ['ayesha'], room: 'P7' });
  says('Priyanshu sir p 5', { who: ['priyanshu'], room: 'P5' });
  says('Priyanshu sir3', { who: ['priyanshu'], room: 'Room 3' });
  says('Shivam sir Room 3', { who: ['shivam'], room: 'Room 3' });
  says('Thakur sir 3', { who: ['nitesh'], room: 'Room 3' });
  says('thakur 3', { who: ['nitesh'], room: 'Room 3' });
  says('Shivam sir P9', { who: ['shivam'], roomText: 'P9' });
  says('Shivam sir P 9', { who: ['shivam'], roomText: 'P 9' });
  says('Shivam sir 45', { who: ['shivam'], roomText: '45' });
  says("Zoya ma'am 3", { who: ["? Zoya ma'am"], room: 'Room 3' });

  section('Cells: two teachers');
  says("Kamal sir/ Soniya ma'am", { who: ['kamal', 'soniya'] });
  says("Kamal sir + Soniya ma'am P3", { who: ['kamal', 'soniya'], room: 'P3' });
  says("Kamal sir Soniya ma'am", { who: ['kamal', 'soniya'] });
  says("Kamal sir/ Zoya ma'am", { who: ['kamal', "? Zoya ma'am"] });

  section('Cells: tests, practicals, subjects');
  says('Bio test   P1', { room: 'P1', subject: 'Biology', test: true });
  says('Civics test   P4', { room: 'P4', subject: 'Civics', test: true });
  says('Chemistry test', { subject: 'Chemistry', test: true });
  says('Account test', { subject: 'Account (as printed)', test: true });
  says('Test  Bio', { subject: 'Biology', test: true });
  says('Test', { test: true });
  says('Bio test Govind sir P1', {
    who: ['govind'],
    room: 'P1',
    subject: 'Biology',
    test: true,
  });
  says('SS writing prac.   11', {
    room: 'Room 11',
    subject: 'Social Studies',
    practical: true,
    note: 'SS writing prac.',
  });
  says('English gra. Prac.', {
    subject: 'English',
    practical: true,
    note: 'English gra. Prac.',
  });
  says('Science Prac./ Archit sir   3', {
    who: ['archit'],
    room: 'Room 3',
    subject: 'Science',
    practical: true,
    note: 'Science Prac.',
  });
  says('Shivam sir ss  11', {
    who: ['shivam'],
    room: 'Room 11',
    subject: 'Social Studies',
  });
  says('Sci Govind sir', { who: ['govind'], subject: 'Science' });
  says('Science and Technology', { subject: 'Science and Technology' });

  section('Cells: brackets');
  for (const text of [
    'Priyanshu sir ( 1:30-3:30) p5',
    'Priyanshu sir [1:30-3:30] p5',
  ])
    says(text, { who: ['priyanshu'], room: 'P5', time: '13:30-15:30' });
  says('Nitesh sir (Vedant and Aranav B)   3', {
    who: ['nitesh'],
    room: 'Room 3',
    note: 'Vedant and Aranav B',
  });
  says('Chandan sir (Jasmine)', { who: ['chandan'], note: 'Jasmine' });
  says('Chandan sir (Jasmine) (1:30-3:30)', {
    who: ['chandan'],
    time: '13:30-15:30',
    note: 'Jasmine',
  });
  says('Archit sir extra class 6', {
    who: ['archit'],
    room: 'Room 6',
    note: 'extra class',
  });

  section('Cells: text no rule can place is kept');
  says('Parents meeting', { unparsed: 'Parents meeting' });
  says('Robotics/ Archit sir 3', {
    who: ['archit'],
    room: 'Room 3',
    unparsed: 'Robotics',
  });
  says('Shivam sir (P2) 3', { who: ['shivam'], room: 'P2', unparsed: '3' });

  section("A cell's own time takes AM or PM from its column");
  const under = (text: string, start: string, end: string) => {
    const time = parseCellTime(text, {
      startTimeSlot: start,
      endTimeSlot: end,
    });
    return time && `${time.startTimeSlot}-${time.endTimeSlot}`;
  };
  eq('afternoon', under('1:30-3:30', '13:10', '14:10'), '13:30-15:30');
  eq('morning', under('9:45-10:45', '09:30', '10:30'), '09:45-10:45');
  eq('across noon', under('11:30-1:00', '11:30', '12:30'), '11:30-13:00');
  eq('its own PM wins', under('1:30-3:30 PM', '09:30', '10:30'), '13:30-15:30');
  eq(
    'both its own',
    under('9:30 am to 11 am', '15:30', '16:30'),
    '09:30-11:00',
  );
  eq('24-hour', under('13:30-15:30', '13:10', '14:10'), '13:30-15:30');
  eq(
    'backwards stays backwards',
    under('3:30-1:30', '13:10', '14:10'),
    '15:30-13:30',
  );
  eq('a count is not a time', under('3-4 students', '13:10', '14:10'), null);
}

// ─── 3. Combined classes and clashes ─────────────────────────────────────────

function combinedAndClashes() {
  section('One combined class, or a clash');
  const row = (over: Partial<ScheduleSession>): ScheduleSession => ({
    classLevel: '9',
    batch: 'Sanyam',
    startTimeSlot: '16:30',
    endTimeSlot: '17:30',
    roomNumber: 14,
    teacherId: 'priyanshu',
    teacherName: 'Priyanshu Rao',
    ...over,
  });
  /** What two rows raise on the first of them, besides missing fields. */
  const between = (a: Partial<ScheduleSession>, b: Partial<ScheduleSession>) =>
    validateSessionSet([
      row({ tempId: 'a', ...a }),
      row({ tempId: 'b', batch: 'ICSE', ...b }),
    ])
      .filter((i) => i.tempId === 'a' && !/^missing/.test(i.rule))
      .map((i) => `${i.severity} ${i.rule}`);
  const nobody = { teacherId: undefined, teacherName: undefined };
  const govind = { teacherId: 'govind', teacherName: 'Govind Patel' };
  const withPriyanshu = { ...govind, coTeachers: [{ teacherId: 'priyanshu' }] };

  eq('same teacher, same room: combined', between({}, {}), [
    'info combinedClass',
  ]);
  eq(
    'of two classes: combined too, and worth confirming',
    between({}, { classLevel: '10', batch: 'Sanyam' }),
    ['warning combinedAcrossClasses'],
  );
  eq(
    'two teachers, or two rooms, stay a clash across classes',
    [
      between({}, { ...govind, classLevel: '10' }),
      between({}, { roomNumber: 3, classLevel: '10' }),
    ],
    [['error roomDoubleBooking'], ['error teacherDoubleBooking']],
  );
  eq('two teachers in one room: a clash', between({}, govind), [
    'error roomDoubleBooking',
  ]);
  eq('one teacher in two rooms: a clash', between({}, { roomNumber: 3 }), [
    'error teacherDoubleBooking',
  ]);
  eq(
    'a co-teacher counts as a teacher',
    [
      between({}, withPriyanshu),
      between({}, { ...withPriyanshu, roomNumber: 3 }),
    ],
    [['info combinedClass'], ['error teacherDoubleBooking']],
  );
  eq(
    'one teacher twice with a room missing: asked, not refused',
    [
      between({ roomNumber: null }, {}),
      between({ roomNumber: null }, { roomNumber: null }),
    ],
    [
      ['warning teacherSharedWithoutRoom'],
      ['warning teacherSharedWithoutRoom'],
    ],
  );
  eq(
    'two tests in one hall: of one class they are combined, of two worth a look',
    [between(nobody, nobody), between(nobody, { ...nobody, classLevel: '10' })],
    [['info combinedClass'], ['warning roomSharedWithoutTeacher']],
  );
  const cell = { sourceCell: 'S!C3:C4' };
  eq(
    'rows of one merged cell are combined whatever it says',
    between(
      { ...nobody, ...cell, roomNumber: null },
      { ...nobody, ...cell, roomNumber: null, classLevel: '10' },
    ),
    ['warning combinedAcrossClasses'],
  );
  eq(
    'until they are given different rooms',
    between(cell, { ...cell, roomNumber: 3 }),
    ['error teacherDoubleBooking'],
  );
  eq(
    'one batch twice in one room with two teachers is still a clash',
    between({}, { ...govind, batch: 'Sanyam' }),
    ['error roomDoubleBooking'],
  );
  eq(
    'back to back is neither',
    between({}, { startTimeSlot: '17:30', endTimeSlot: '18:30' }),
    [],
  );
}

async function main() {
  await readingTheFile();
  await choosingTheTab();
  whatCellsSay();
  combinedAndClashes();
  console.log(`\n  ${checks - failures}/${checks} checks passed.\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
