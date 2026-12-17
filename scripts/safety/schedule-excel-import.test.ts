/**
 * The daily schedule workbook → the review screen → saved (schedule-import
 * phase 4), over HTTP through the real router (scheduleRouteHarness.ts).
 *
 *   1. the 16-12-2026 sheet: every row and every flag
 *   2. labels that match nothing
 *   3. who may upload, and what files
 *   4. settling the flags and saving through /bulk
 *   5. "Remember this": the names saved from the review are known next time
 *   6. the institute's real sheet, when fixtures/daily-schedule-real.xlsx exists
 *
 * The workbook is built in memory by fixtures/make-schedule-workbook.ts. The
 * file reader and the cell rules have their own suite:
 * schedule-excel-reader.test.ts.
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-excel-import.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  bootScheduleRouter,
  check,
  finish,
  section,
  seedRole,
  seedUser,
  sent,
} from './scheduleRouteHarness'; // first
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { rowsIn, seed } from './memoryModels';
import {
  SHEET_DATE,
  SHEET_TAB,
  TITLE,
  buildDailyScheduleWorkbook,
} from './fixtures/make-schedule-workbook';
import {
  BATCHES,
  ROOMS,
  SUBJECTS,
  TEACHERS,
  firstName,
  workbookOf,
} from './fixtures/schedule-sheet-institute';

const j = (v: unknown) => JSON.stringify(v);
const eq = (label: string, actual: unknown, expected: unknown) =>
  check(
    label,
    j(actual) === j(expected),
    `expected ${j(expected)}\n      got      ${j(actual)}`,
  );

/** "C3 | 7 Dr Amin | 15:30-16:30 | Shivam mishra | Room 11 | Science", then the note and flags. */
function describeRows(body: any): string[] {
  return body.entries.map((e: any) => {
    const flags = body.issues
      .filter((i: any) => i.tempId === e.tempId)
      .map((i: any) => `${i.severity} ${i.rule}`);
    const people = [e, ...e.coTeachers].map((t: any) =>
      t.teacherName ? `${t.teacherId ? '' : '? '}${t.teacherName}` : '-',
    );
    return [
      e.sourceCell.split('!').pop(),
      `${e.classLevel || '?'} ${e.batches.join('+') || '?'}`,
      `${e.startTimeSlot}-${e.endTimeSlot}`,
      people.join(' + '),
      ROOMS.find((r) => r.number === e.roomNumber)?.name ??
        (e.roomText ? `? ${e.roomText}` : '-'),
      `${e.type === 'exam' ? 'TEST ' : ''}${e.practical ? 'PRACTICAL ' : ''}${e.subject || '-'}`,
      ...(e.note ? [`"${e.note}"`] : []),
      ...(e.unparsedText ? [`?? ${e.unparsedText}`] : []),
      ...(flags.length ? [`[${flags.join(', ')}]`] : []),
    ].join(' | ');
  });
}

type Upload = (
  content: Buffer,
  fields?: Record<string, string>,
  user?: any,
  name?: string,
) => Promise<{ status: number; body: any }>;

/**
 * fixtures/daily-schedule-real.xlsx is a real day with real names, so it and its
 * snapshot stay out of git (.gitignore). Where it exists, its rows and flags must
 * not change unnoticed. The first run writes the snapshot: check that one against
 * the sheet. UPDATE_SNAPSHOT=1 writes it again after a deliberate change.
 */
async function realSheet(upload: Upload) {
  section('The institute’s real sheet');
  const path = join(__dirname, 'fixtures', 'daily-schedule-real.xlsx');
  const snapshotPath = path.replace(/\.xlsx$/, '.snapshot.json');
  if (!existsSync(path)) {
    console.log(
      '  – not tested: there is no fixtures/daily-schedule-real.xlsx',
    );
    return;
  }
  const workbook = readFileSync(path);
  let r = await upload(workbook);
  if (r.body.status === 'choose-tab') {
    // Another day's file: its first tab, on that tab's own date.
    const [tab] = r.body.tabs;
    r = await upload(workbook, { date: tab.dates[0], tab: tab.name });
  }
  const read = check(
    'is read',
    r.status === 200 && r.body.status === 'ready',
    j(r.body).slice(0, 300),
  );
  if (!read) return;
  const now = {
    tab: r.body.tab,
    date: r.body.scheduleDate,
    warnings: r.body.warnings,
    summary: r.body.summary,
    rows: describeRows(r.body),
  };
  if (!existsSync(snapshotPath) || process.env.UPDATE_SNAPSHOT === '1') {
    writeFileSync(snapshotPath, `${JSON.stringify(now, null, 2)}\n`);
    console.log(`  – wrote ${snapshotPath}: check it against the sheet`);
    return;
  }
  eq(
    'reads as it did when the snapshot was taken',
    now,
    JSON.parse(readFileSync(snapshotPath, 'utf8')),
  );
}

async function main() {
  // ── The institute ─────────────────────────────────────────────────────────
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const people = Object.fromEntries(
    TEACHERS.map((name) => [
      firstName(name),
      seedUser({ name, role: 'teacher' }),
    ]),
  );
  const teacher = (who: string) => ({
    teacherId: String(people[who]._id),
    teacherName: people[who].name,
  });
  const subjects = seed(
    'Subject',
    SUBJECTS.map(([name, aliases], order) => ({
      name,
      aliases,
      order,
      isActive: true,
    })),
  );
  const subjectId = (name: string) =>
    String(subjects.find((s: any) => s.name === name)?._id);
  // Everyone but Archit and Kamal has a default subject.
  seed(
    'TeacherProfile',
    Object.entries({
      govind: 'Maths',
      shivam: 'Science',
      abhigyan: 'Maths',
      ayesha: 'English',
      soniya: 'Chemistry',
      priyanshu: 'Maths',
      nitesh: 'Chemistry',
      chandan: 'Biology',
    }).map(([who, subject]) => ({
      teacherId: teacher(who).teacherId,
      aliases: [],
      defaultSubjectId: subjectId(subject),
    })),
  );
  seed(
    'Batch',
    BATCHES.map(([name, classLevels, aliases]) => ({
      name,
      classLevels,
      aliases,
    })),
  );
  seed('AppSetting', [
    { key: 'SCHEDULE_ROOMS', value: { rooms: ROOMS, nextNumber: 20 } },
  ]);

  const api = await bootScheduleRouter();
  const PATH = '/api/schedule/import-excel';
  const workbook = await buildDailyScheduleWorkbook();
  const upload: Upload = (
    content,
    fields = { date: SHEET_DATE },
    user = admin,
    name = 'Daily Schedule.xlsx',
  ) => api.upload(PATH, user, { field: 'file', name, content }, fields);
  const errorsOf = (body: any, tempId: string) =>
    body.issues
      .filter((i: any) => i.severity === 'error' && i.tempId === tempId)
      .map((i: any) => i.message);

  try {
    section('The 16-12-2026 sheet: every row and every flag');
    let r = await upload(workbook);
    check('is read (200)', r.status === 200, j(r.body));
    const day = r.body;
    eq(
      'from the tab with that date, past the chart and the old tabs',
      [day.status, day.source, day.scheduleDate, day.tab],
      ['ready', 'excel', SHEET_DATE, SHEET_TAB],
    );
    const expected = [
      'C3 | 7 Dr Amin | 15:30-16:30 | Shivam mishra | Room 11 | Science',
      'D3 | 7 Dr Amin | 16:30-17:30 | - | Room 11 | PRACTICAL Social Studies | "SS writing prac." | [warning missingTeacher]',
      'C4 | 8 Bright Day | 15:30-16:30 | Kamal Joshi + Soniya Arora | - | - | [warning missingRoom, warning subjectMissing]',
      'D4 | 8 Bright Day | 16:30-17:30 | Archit Sharma | Room 3 | PRACTICAL Science | "Science Prac."',
      // Clash: Nitesh sir is in room 3 and in P5.
      'E4 | 8 Bright Day | 17:30-18:30 | Nitesh Thakur | Room 3 | Chemistry | [error teacherDoubleBooking]',
      'C5 | 9 Sanyam | 15:30-16:30 | - | P1 | TEST Biology',
      'D5 | 9 Sanyam | 16:30-17:30 | Priyanshu Rao | P3 | Maths | [info combinedClass]',
      // Clash: Govind sir and Chandan sir are both in P3.
      'E5 | 9 Sanyam | 17:30-18:30 | Govind Patel | P3 | Maths | [error roomDoubleBooking]',
      'C6 | 9 ICSE | 15:30-16:30 | - | P4 | TEST Civics',
      'D6 | 9 ICSE | 16:30-17:30 | Priyanshu Rao | P3 | Maths | [info combinedClass]',
      'E6 | 9 ICSE | 17:30-18:30 | Chandan Singh | P3 | Biology | [error roomDoubleBooking]',
      'C7 | 10 Advanced GSEB | 15:30-16:30 | Govind Patel | P2 | Maths',
      // Merged over two slots.
      'E7:F7 | 10 Advanced GSEB | 17:30-19:30 | Shivam mishra | Room 9 | Science',
      'C8 | 10 JEE CBSE | 15:30-16:30 | Abhigyan Gautam | - | Maths | [warning missingRoom]',
      'D8 | 10 JEE CBSE | 16:30-17:30 | - | - | TEST Chemistry | [warning missingRoom]',
      'E8 | 10 JEE CBSE | 17:30-18:30 | - | - | PRACTICAL English | "English gra. Prac." | [warning missingRoom, warning missingTeacher]',
      // Merged over two batches.
      'F9:F10 | 11 Commerce CBSE | 18:30-19:30 | Ayesha Khan | Staff room | English | [info combinedClass]',
      'F9:F10 | 11 Commerce GSEB | 18:30-19:30 | Ayesha Khan | Staff room | English | [info combinedClass]',
      'F12 | 12 JEE | 18:30-19:30 | Nitesh Thakur | Room 3 | Chemistry | "Vedant and Aranav B"',
      'G12 | 12 JEE | 19:30-20:30 | Chandan Singh | - | Biology | "Jasmine" | [warning missingRoom]',
      'E13 | 12 Commerce GSEB | 17:30-18:30 | Nitesh Thakur | P5 | Chemistry | [error teacherDoubleBooking]',
      'D14 | 12 Biology ICSE | 16:30-17:30 | Soniya Arora | Room 8 | Chemistry',
      'G15 | 11 JEE Evening | 19:30-20:30 | Abhigyan Gautam | Room 1 | Maths',
      'B18 | 12 JEE | 09:30-10:30 | Abhigyan Gautam | Room 1 | Maths',
      'C18 | 12 JEE | 10:30-11:30 | Nitesh Thakur | Room 3 | Chemistry',
      'B19 | 12 Biology ICSE | 09:30-10:30 | Ayesha Khan | P7 | English',
      'D19 | 12 Biology ICSE | 11:30-12:30 | - | P1 | TEST Chemistry',
      // Its own time, not the column's 1:10 – 2:10 PM.
      'F20 | 11 JEE Evening | 13:30-15:30 | Priyanshu Rao | P5 | Maths',
    ];
    const rows = describeRows(day);
    expected.forEach((line, i) => eq(line, rows[i], line));
    eq('and no other rows', rows.length, expected.length);

    const at = (cell: string) =>
      day.entries.find((e: any) => e.sourceCell === `${SHEET_TAB}!${cell}`);
    const said = (cell: string) => errorsOf(day, at(cell).tempId);
    eq(
      'two teachers in P3: each row names the other',
      [said('E5'), said('E6')],
      [
        [
          'P3 is already used by Class 9 ICSE (Chandan Singh) at an overlapping time (17:30-18:30).',
        ],
        [
          'P3 is already used by Class 9 Sanyam (Govind Patel) at an overlapping time (17:30-18:30).',
        ],
      ],
    );
    eq(
      'Nitesh sir in two rooms: each row names the other',
      [said('E4'), said('E13')],
      [
        [
          'Nitesh Thakur is already assigned to Class 12 Commerce GSEB at an overlapping time (17:30-18:30).',
        ],
        [
          'Nitesh Thakur is already assigned to Class 8 Bright Day at an overlapping time (17:30-18:30).',
        ],
      ],
    );
    eq('the counts', day.summary, {
      sections: 2,
      rowLabels: 13,
      timeColumns: 12,
      populatedCells: 33,
      offCells: 5,
      rejectedCells: 0,
      entries: 28,
      needsBatchSelection: 0,
      hiddenRows: 0,
      hiddenColumns: 0,
      needsReview: 10,
      resolved: 18,
    });
    eq('nothing else to report', day.warnings, []);
    check(
      'the tab comes back as a table, title and all',
      day.sheet.rows[0].cells[0].text === TITLE &&
        day.sheet.rows[0].cells[0].colSpan === 7 &&
        day.sheet.columns.join('') === 'ABCDEFG',
    );
    eq(
      'with each teacher’s default subject, for one picked later',
      day.defaultSubjects[teacher('chandan').teacherId],
      { subject: 'Biology', subjectId: subjectId('Biology') },
    );
    eq(
      'nothing was saved, and nobody was told',
      [rowsIn('Schedule').length, sent.length],
      [0, 0],
    );

    section('Labels that match nothing');
    const unknowns = await workbookOf({
      Sheet1: [
        ['16-12-2026', '3:30-4:30PM', '4:30-5:30PM', '5:30-6:30PM'],
        ['8th Nayan', "Zoya ma'am P9", 'Govind sir (3:30-1:30)', ''],
        ['8th', 'Govind sir P2', '', ''],
        ['Dropper', '', '', 'Parents meeting'],
        ['', '', 'Archit sir 3', ''],
      ],
    });
    r = await upload(unknowns);
    eq('are errors, each for its own reason', describeRows(r.body), [
      // Class 8 has one batch, and "Nayan" is not it.
      "B2 | 8 ? | 15:30-16:30 | ? Zoya ma'am | ? P9 | - | [error unknownBatch, error unknownTeacher, error unknownRoom, warning subjectMissing]",
      'C2 | 8 ? | 15:30-13:30 | Govind Patel | - | Maths | [error timeOrder, warning missingRoom, error unknownBatch]',
      // No batch written, and only one it could be.
      'B3 | 8 Bright Day | 15:30-16:30 | Govind Patel | P2 | Maths',
      'D4 | ? ? | 17:30-18:30 | - | - | - | ?? Parents meeting | [error classRequired, warning missingRoom, warning missingTeacher, error unknownBatch, error unparsedText, warning subjectMissing]',
      'C5 | ? ? | 16:30-17:30 | Archit Sharma | Room 3 | - | [error classRequired, warning subjectMissing]',
    ]);
    const first = r.body.entries[0];
    eq(
      'the label is kept, and the real batches are offered',
      [first.classLevelRaw, first.batchStatus, first.availableBatches],
      ['8th Nayan', 'unknown-batch', ['Bright Day']],
    );
    eq('each message names the text', errorsOf(r.body, first.tempId), [
      '“8th Nayan” is not one of your batches or their short names. Choose the batch.',
      "“Zoya ma'am” matches no teacher. Choose who it is.",
      '“P9” is not on the room list. Choose the room, or “No room”.',
    ]);

    section('Who may upload, and what');
    r = await upload(workbook, {}, people.govind);
    eq('a teacher may not (403)', r.status, 403);
    r = await upload(workbook, {}, null);
    eq('nor may someone signed out (401)', r.status, 401);
    const coordinator = seedUser({
      name: 'Timetable Desk',
      role: 'teacher',
      roleIds: [
        seedRole('Timetable coordinator', [
          'schedule.manage',
          'classes.manage',
        ]),
      ],
    });
    r = await upload(workbook, { date: SHEET_DATE }, coordinator);
    eq('the permissions are the bulk import’s', r.status, 200);

    const tooBig = Buffer.alloc(10 * 1024 * 1024 + 1);
    const notOne = Buffer.from('not a workbook'.repeat(9));
    const noSchedule = await workbookOf({ Sheet1: [['Fees']] });
    for (const [why, name, content, status, code] of [
      ['a photo', 'day.png', workbook, 400, 'NOT_XLSX'],
      ['an .xls name', 'day.xls', workbook, 400, 'NOT_XLSX'],
      ['text named .xlsx', 'day.xlsx', notOne, 400, 'NOT_XLSX'],
      ['no schedule inside', 'day.xlsx', noSchedule, 422, 'NO_SCHEDULE_FOUND'],
      ['over 10 MB', 'day.xlsx', tooBig, 413, 'FILE_TOO_LARGE'],
    ] as [string, string, Buffer, number, string][]) {
      r = await upload(content, { date: SHEET_DATE }, admin, name);
      check(
        `${why} is refused in words (${status} ${code})`,
        r.status === status &&
          r.body.code === code &&
          typeof r.body.error === 'string',
        `${r.status} ${j(r.body).slice(0, 200)}`,
      );
    }
    r = await upload(workbook, { date: SHEET_DATE }, admin, 'DAY.XLSX');
    eq('the ending may be in capitals', r.status, 200);
    r = await api.upload(PATH, admin, null, { date: SHEET_DATE });
    eq(
      'no file (400)',
      [r.status, r.body.error],
      [400, 'No workbook uploaded'],
    );
    r = await upload(workbook, { date: '16-12-2026' });
    eq('a date in another form (400)', r.status, 400);

    r = await upload(workbook, { date: '2026-12-17' });
    eq(
      'a day no tab has: the tabs to pick from',
      [
        r.status,
        r.body.status,
        r.body.reason,
        r.body.tabs.map((t: any) => t.name),
      ],
      [200, 'choose-tab', 'no-match', ['Sheet1', SHEET_TAB, 'YYY']],
    );
    r = await upload(workbook, { date: '2026-12-17', tab: SHEET_TAB });
    check(
      'the picked one is read for the chosen day; its own date is pointed out',
      r.body.status === 'ready' &&
        r.body.scheduleDate === '2026-12-17' &&
        r.body.entries.length === 28 &&
        r.body.warnings.length === 2,
      j(r.body.warnings),
    );
    r = await upload(workbook, { date: SHEET_DATE, tab: 'Chart1' });
    eq(
      'a chart is not a tab to read (400)',
      [r.status, r.body.code],
      [400, 'TAB_NOT_FOUND'],
    );

    section('Settling the flags, and saving');
    const post = (path: string, entries: unknown, source?: string) =>
      api.call('POST', `/api/schedule/bulk${path}`, admin, {
        date: SHEET_DATE,
        entries,
        source,
      });
    const rules = (body: any) =>
      body.issues.map((i: any) => `${i.severity} ${i.rule}`);
    r = await post('', day.entries, 'excel');
    check(
      'a day with clashes is refused (400), and nothing is saved',
      r.status === 400 &&
        r.body.issues.filter((i: any) => i.severity === 'error').length === 4 &&
        rowsIn('Schedule').length === 0,
      j(r.body).slice(0, 300),
    );
    const open = { ...first, startTimeSlot: '20:30', endTimeSlot: '21:30' };
    r = await post('/validate', [open], 'excel');
    eq('the same checks run as the admin edits', rules(r.body), [
      'error unknownBatch',
      'error unknownTeacher',
      'error unknownRoom',
      'warning subjectMissing',
    ]);
    const chosen = {
      ...open,
      ...teacher('soniya'),
      batch: 'Bright Day',
      batches: ['Bright Day'],
      roomText: undefined,
      subject: 'English',
    };
    r = await post('/validate', [chosen], 'excel');
    eq(
      'and go once each is settled; "No room" leaves a warning',
      [r.body.valid, rules(r.body)],
      [true, ['warning missingRoom']],
    );
    r = await post('/validate', [{ ...open, batches: ['8th Nayan'] }], 'excel');
    check(
      'the label itself is never accepted as a batch',
      rules(r.body).includes('error batchMustExist'),
      j(r.body.issues),
    );
    r = await post('/validate', [open]);
    check(
      'the photo import is not held to them',
      !rules(r.body).some((rule: string) => /unknown|unparsed/.test(rule)),
      j(r.body.issues),
    );

    const changes: Record<string, unknown> = {
      [at('E6').tempId]: { roomNumber: 4 },
      [at('E13').tempId]: teacher('kamal'),
    };
    r = await post(
      '',
      day.entries.map((e: any) => ({
        ...e,
        ...(changes[e.tempId] as object | undefined),
      })),
      'excel',
    );
    check(
      'with the clashes settled the day is saved (201)',
      r.status === 201 && r.body.counts.created === 28,
      j(r.body).slice(0, 400),
    );
    r = await upload(workbook);
    const dayWarning = r.body.issues.filter(
      (i: any) => i.rule === 'dayHasClasses',
    );
    eq(
      'the same day again: a warning that saving adds to what is there',
      dayWarning.map((i: any) => [i.severity, i.tempId ?? null, i.message]),
      [
        [
          'warning',
          null,
          'This day already has 28 saved classes. Saving adds these to them. To replace them, use Clear Day first.',
        ],
      ],
    );
    r = await post('/validate', [chosen]);
    check(
      'the photo import is as it was',
      !rules(r.body).some((rule: string) => /dayHasClasses/.test(rule)),
      j(r.body.issues),
    );
    const saved = (cell: string) =>
      rowsIn('Schedule').filter(
        (row) => row.sourceCell === `${SHEET_TAB}!${cell}`,
      );
    eq(
      'each class knows it came from the sheet, and from where',
      [
        rowsIn('Schedule').every((row) => row.source === 'excel'),
        saved('F9:F10').map((row) => row.batch),
      ],
      [true, ['Commerce CBSE', 'Commerce GSEB']],
    );
    const [test] = saved('C5');
    eq(
      'a test is an exam in its subject, with no teacher',
      [test.type, test.subject, String(test.subjectId), test.teacherId ?? null],
      ['exam', 'Biology', subjectId('Biology'), null],
    );
    const [plain] = saved('C3');
    eq(
      'a class with no subject written has its teacher’s',
      [plain.subject, String(plain.subjectId)],
      ['Science', subjectId('Science')],
    );
    const [ownTime] = saved('F20');
    eq(
      'the note, the co-teacher and a cell’s own time are kept',
      [
        saved('F12')[0].notes,
        saved('C4')[0].coTeachers.map((t: any) => t.teacherName),
        ownTime.startTimeSlot,
        ownTime.endTimeSlot,
      ],
      ['Vedant and Aranav B', ['Soniya Arora'], '13:30', '15:30'],
    );

    section('“Remember this”: names saved from the review');
    const batchId = (name: string) =>
      String(rowsIn('Batch').find((row) => row.name === name)?._id);
    const remember = (name: string, alias: string) =>
      api.call(
        'POST',
        `/api/schedule/batches/${batchId(name)}/aliases`,
        admin,
        {
          alias,
        },
      );
    const rooms = (await api.call('GET', '/api/schedule/rooms', admin)).body;
    const answers = [
      await remember('Bright Day', '8th Nayan'),
      // A label with no class in it: the batch says which class it is.
      await remember('JEE', 'Dropper'),
      await api.call(
        'PUT',
        `/api/schedule/teacher-profiles/${teacher('ayesha').teacherId}`,
        admin,
        { aliases: ["Zoya ma'am"] },
      ),
      await api.call('PUT', '/api/schedule/rooms', admin, {
        rooms: rooms.map((room: any) =>
          room.number === 5
            ? { ...room, aliases: [...(room.aliases ?? []), 'P9'] }
            : room,
        ),
      }),
    ];
    eq(
      'are saved',
      answers.map((a) => a.status),
      [200, 200, 200, 200],
    );
    r = await upload(unknowns);
    eq(
      'and settle the same sheet the next time',
      describeRows(r.body).filter((row) => /^(B2|C2|D4) /.test(row)),
      [
        'B2 | 8 Bright Day | 15:30-16:30 | Ayesha Khan | Room 5 | English',
        'C2 | 8 Bright Day | 15:30-13:30 | Govind Patel | - | Maths | [error timeOrder, warning missingRoom]',
        'D4 | 12 JEE | 17:30-18:30 | - | - | - | ?? Parents meeting | [warning missingRoom, warning missingTeacher, error unparsedText, warning subjectMissing]',
      ],
    );
    r = await remember('Commerce GSEB', 'Last bench');
    r = await upload(
      await workbookOf({
        Sheet1: [
          ['16-12-2026', '8:30-9:30PM'],
          ['Last bench', 'Govind sir P2'],
        ],
      }),
    );
    eq(
      'a batch of two classes does not say which class a label is for',
      describeRows(r.body),
      [
        'B2 | ? ? | 20:30-21:30 | Govind Patel | P2 | Maths | [error classRequired, error unknownBatch]',
      ],
    );

    await realSheet(upload);
  } finally {
    await api.close();
  }
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
