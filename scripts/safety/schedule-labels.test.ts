/**
 * Every label on the daily sheet, matched to the institute's own batches,
 * teachers, rooms and subjects (schedule-import phase 3).
 *
 * Pure: no database, no network. The labels are the ones printed on the real
 * sheet; the rule throughout is that a label with no single answer stays
 * unresolved for an admin, and is never given to someone else.
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-labels.test.ts
 */

import {
  matchBatchName,
  withAliases,
} from '../../src/services/batchConfigService';
import {
  parseRowLabel,
  splitCellText,
} from '../../src/services/scheduleImageParsers';
import {
  planRoomListSave,
  parseStoredRoomList,
  type ScheduleRoomList,
} from '../../src/core/config/scheduleRooms';
import { resolveBatchForClass } from '../../src/services/schedule/scheduleBatchResolver';
import {
  isTestText,
  matchRoomText,
  matchSubjectText,
  matchTeacherName,
  matchTeacherText,
  teacherKey,
} from '../../src/services/schedule/sheetLabels';
import { compactLabel, normalizeLabel } from '../../src/utils/labels';

let passed = 0;
let failed = 0;
const j = (v: unknown) => JSON.stringify(v);
function eq(label: string, actual: unknown, expected: unknown) {
  if (j(actual) === j(expected)) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.log(
      `  ✗ ${label}\n      expected ${j(expected)}\n      got      ${j(actual)}`,
    );
  }
}
const section = (title: string) => console.log(`\n${title}`);

// ── The institute ───────────────────────────────────────────────────────────
const BATCHES: Record<string, string[]> = {
  '7': ['Dr Amin', 'Foundation'],
  '8': ['Bright Day', 'Foundation'],
  '9': ['Sanyam', 'ICSE'],
  '10': ['Advanced GSEB', 'JEE CBSE'],
  '11': [
    'Commerce CBSE',
    'Commerce GSEB',
    'Commerce CBSE N',
    'JEE Evening',
    'JEE Morning',
  ],
  '12': ['JEE', 'Biology ICSE'],
};
const BATCH_ALIASES: Record<string, string[]> = {
  'Advanced GSEB': ['10th adv gseb'],
  'Commerce CBSE': ['11th comm cbse'],
  'Commerce GSEB': ['comm gseb'],
  'Commerce CBSE N': ['11th comm cbse n'],
  'JEE Evening': ['11th jee even'],
  'Biology ICSE': ['12th bio icse'],
};

const TEACHERS = [
  { id: 'govind', name: 'Govind Patel' },
  { id: 'shivam', name: 'Shivam mishra' },
  { id: 'abhigyan', name: 'Abhigyan Gautam' },
  { id: 'ayesha', name: 'Ayesha Khan' },
  { id: 'archit', name: 'Archit Kanajariya' },
  { id: 'kamal', name: 'Kamal Joshi' },
  { id: 'soniya', name: 'Soniya Arora' },
  { id: 'priyanshu', name: 'Priyanshu Shah' },
  { id: 'nitesh', name: 'Nitesh Thakur' },
  { id: 'rajveer', name: 'Rajveer thakur' },
  { id: 'chandan', name: 'Chandan Kumar' },
  { id: 'harsh1', name: 'Harsh Sharma' },
  { id: 'harsh2', name: 'Harsh Vyas' },
];

// Rooms 1–11 as they have always been, and the P rooms once they are added.
const NUMBERED = Array.from({ length: 11 }, (_, i) => ({
  number: i + 1,
  name: `Room ${i + 1}`,
}));
const ROOMS = [
  ...NUMBERED,
  ...Array.from({ length: 7 }, (_, i) => ({
    number: 12 + i,
    name: `P${i + 1}`,
  })),
  { number: 19, name: 'Staff Room', aliases: ['staff room p'] },
];
const roomNamed = (n: number | null, rooms = ROOMS) =>
  rooms.find((r) => r.number === n)?.name ?? null;

const SUBJECTS = [
  { id: 'bio', name: 'Biology', aliases: ['bio'] },
  { id: 'che', name: 'Chemistry', aliases: ['chem'] },
  { id: 'sst', name: 'Social Science', aliases: ['ss'] },
  { id: 'gra', name: 'English Grammar', aliases: ['english gra'] },
  { id: 'eng', name: 'English' },
  { id: 'civ', name: 'Civics' },
  { id: 'sci', name: 'Science' },
];

function main() {
  section('How labels are compared');
  eq(
    'lowercase, single spaces, letters and digits',
    normalizeLabel('  10th  adv(GSEB) '),
    '10th adv gseb',
  );
  eq('Gujarati keeps its letters', normalizeLabel('ધોરણ ૯ (અ)'), 'ધોરણ ૯ અ');
  eq(
    'rooms ignore spaces too',
    [compactLabel('P 2'), compactLabel('p-2')],
    ['p2', 'p2'],
  );
  eq(
    'teachers lose every honorific',
    [
      "Soniya ma'am",
      'Soniya Maam',
      'Soniya mam',
      'Soniya ma’am',
      'Miss Soniya',
      'Mrs. Soniya',
      'Ms Soniya',
      'soniya madam',
      'Mr. Soniya',
      'Soniya sir.',
    ].map(teacherKey),
    Array(10).fill('soniya'),
  );

  section('Batch labels');
  const batchOf = (label: string) => {
    const row = parseRowLabel(label);
    const found = resolveBatchForClass({
      classLevel: row.classLevel,
      hint: row.batch,
      label,
      batchRules: BATCHES,
      batchAliases: BATCH_ALIASES,
    });
    return [row.classLevel, found.batch || found.status];
  };
  for (const [label, expected] of [
    ['7th Dr.amin', ['7', 'Dr Amin']],
    ['8th Bright day', ['8', 'Bright Day']],
    ['9th Sanyam', ['9', 'Sanyam']],
    ['9th ICSE', ['9', 'ICSE']],
    ['10th adv(GSEB)', ['10', 'Advanced GSEB']],
    ['10TH ADV (gseb)', ['10', 'Advanced GSEB']],
    ['10th jee(CBSE)', ['10', 'JEE CBSE']],
    ['11th Comm CBSE', ['11', 'Commerce CBSE']],
    ['11th comm GSEB', ['11', 'Commerce GSEB']],
    ['11th Comm CBSE N', ['11', 'Commerce CBSE N']],
    ['11th jee even', ['11', 'JEE Evening']],
    ['12th jee', ['12', 'JEE']],
    ['12th JEE', ['12', 'JEE']],
    ['12th Bio ICSE', ['12', 'Biology ICSE']],
    // Nobody has said which batch these are.
    ['11th jee morn', ['11', 'needs-selection']],
    ['11th Comm', ['11', 'needs-selection']],
  ] as Array<[string, string[]]>) {
    eq(label, batchOf(label), expected);
  }
  eq(
    'a short name saved for a class 11 batch is not used for class 12',
    resolveBatchForClass({
      classLevel: '12',
      hint: 'comm gseb',
      batchRules: BATCHES,
      batchAliases: BATCH_ALIASES,
    }).status,
    'needs-selection',
  );

  section('matchBatchName');
  const named = withAliases(['Comm', 'Commerce CBSE'], {
    'Commerce CBSE': ['comm', 'comm cbse'],
  });
  eq('a name comes before a short name', matchBatchName('comm', named), 'Comm');
  eq(
    'then the short name',
    matchBatchName('Comm-CBSE', named),
    'Commerce CBSE',
  );
  eq(
    'a plain list of names still works',
    matchBatchName('jee', ['JEE', 'NEET']),
    'JEE',
  );
  eq(
    'punctuation does not matter',
    matchBatchName('Advanced / Basic', ['Advanced/Basic']),
    'Advanced/Basic',
  );
  eq('but "A+" is not "A"', matchBatchName('A+', ['A', 'B']), null);
  eq(
    'two names that read alike are not guessed between',
    matchBatchName('JEE.1', ['JEE-1', 'JEE 1']),
    null,
  );
  eq('part of a name is not a name', matchBatchName('CBSE', named), null);
  eq('blank', matchBatchName('  ', named), null);

  section('Teacher labels');
  const teacherOf = (label: string) => matchTeacherName(label, TEACHERS).id;
  for (const [label, id] of [
    ['Govind sir', 'govind'],
    ['Shivam sir', 'shivam'],
    ['Abhigyan sir', 'abhigyan'],
    ["Ayesha ma'am", 'ayesha'],
    ['Archit sir', 'archit'],
    ['Kamal sir', 'kamal'],
    ["Soniya ma'am", 'soniya'],
    ['Priyanshu sir', 'priyanshu'],
    ['Nitesh sir', 'nitesh'],
    ['Chandan sir', 'chandan'],
    ['NITESH THAKUR', 'nitesh'],
  ]) {
    eq(label, teacherOf(label), id);
  }
  eq(
    'a first name two teachers have',
    matchTeacherName('Harsh sir', TEACHERS),
    {
      id: null,
      name: 'Harsh sir',
      ambiguous: true,
    },
  );
  eq('is settled by a full name', teacherOf('Harsh Vyas sir'), 'harsh2');
  const withAlias = TEACHERS.map((t) =>
    t.id === 'harsh1' ? { ...t, aliases: ['harsh'] } : t,
  );
  eq(
    'or by a short name',
    matchTeacherName('Harsh sir', withAlias).id,
    'harsh1',
  );
  eq(
    'a surname alone is not a match, even when only one teacher has it',
    teacherOf('Kanajariya sir'),
    null,
  );
  eq(
    'nor when several do, which is said',
    matchTeacherName('Thakur sir', TEACHERS).ambiguous,
    true,
  );
  eq(
    'a surname can be saved as a short name',
    matchTeacherName(
      'Thakur sir',
      TEACHERS.map((t) =>
        t.id === 'rajveer' ? { ...t, aliases: ['thakur'] } : t,
      ),
    ).id,
    'rajveer',
  );
  eq(
    'a first name with a wrong surname is nobody',
    teacherOf('Archit Sharma'),
    null,
  );
  eq('an honorific alone is nobody', teacherOf('sir'), null);

  section('Two teachers in one cell');
  eq(
    "Kamal sir/ Soniya ma'am",
    matchTeacherText("Kamal sir/ Soniya ma'am", TEACHERS),
    {
      teachers: [
        { id: 'kamal', name: 'Kamal Joshi' },
        { id: 'soniya', name: 'Soniya Arora' },
      ],
      unresolved: [],
    },
  );
  eq(
    'one known, one not: the unknown one is kept as printed',
    matchTeacherText('Kamal sir & Zoya maam', TEACHERS),
    {
      teachers: [{ id: 'kamal', name: 'Kamal Joshi' }],
      unresolved: [{ text: 'Zoya maam', ambiguous: false, honorific: true }],
    },
  );
  eq(
    'the same person twice is one teacher',
    matchTeacherText('Kamal sir / Kamal Joshi', TEACHERS).teachers.length,
    1,
  );
  eq(
    'Science Prac./ Archit sir',
    matchTeacherText('Science Prac./ Archit sir', TEACHERS),
    {
      teachers: [{ id: 'archit', name: 'Archit Kanajariya' }],
      unresolved: [
        { text: 'Science Prac.', ambiguous: false, honorific: false },
      ],
    },
  );

  section('Rooms');
  for (const [text, name] of [
    ['P2', 'P2'],
    ['p5', 'P5'],
    ['P 7', 'P7'],
    ['staff room-P', 'Staff Room'],
    ['Staff Room', 'Staff Room'],
    ['1', 'Room 1'],
    ['11', 'Room 11'],
    ['Room 3', 'Room 3'],
    ['R-3', 'Room 3'],
    ['P9', null],
    ['14', 'P3'], // its permanent number
    ['45', null],
    ['', null],
  ] as Array<[string, string | null]>) {
    eq(
      `"${text}" is ${name ?? 'no room'}`,
      roomNamed(matchRoomText(text, ROOMS)),
      name,
    );
  }
  eq(
    '"P2" is not room 2 when no room is called P2',
    matchRoomText('P2', NUMBERED),
    null,
  );
  eq(
    'it is when room 2 is named P2',
    matchRoomText(
      'P2',
      NUMBERED.map((r) => (r.number === 2 ? { ...r, name: 'P2' } : r)),
    ),
    2,
  );
  eq(
    'or has it as a short name',
    matchRoomText(
      'p2',
      NUMBERED.map((r) => (r.number === 2 ? { ...r, aliases: ['p2'] } : r)),
    ),
    2,
  );
  eq(
    'a number can be a short name',
    matchRoomText('21', [
      ...ROOMS,
      { number: 30, name: 'Hall', aliases: ['21'] },
    ]),
    30,
  );
  eq(
    'a number two rooms answer to is not guessed',
    matchRoomText('9', [
      { number: 5, name: '9' },
      { number: 9, name: 'Hall' },
    ]),
    null,
  );

  section('Cells');
  const cell = (text: string, rooms = ROOMS) => {
    const s = splitCellText(text, rooms);
    return [
      s.teacherName,
      roomNamed(s.roomNumber, rooms),
      s.note,
      ...(s.roomText ? [s.roomText] : []),
    ];
  };
  for (const [text, expected] of [
    ['Govind sir   P2', ['Govind sir', 'P2', '']],
    ['Shivam sir    11', ['Shivam sir', 'Room 11', '']],
    ['Abhigyan sir', ['Abhigyan sir', null, '']],
    ["Ayesha ma'am (staff room-P)", ["Ayesha ma'am", 'Staff Room', '']],
    ['Bio test   P1', ['Bio test', 'P1', '']],
    ['Civics test   P4', ['Civics test', 'P4', '']],
    ['Chemistry test', ['Chemistry test', null, '']],
    ['SS writing prac.   11', ['SS writing prac.', 'Room 11', '']],
    ['English gra. Prac.', ['English gra. Prac.', null, '']],
    [
      'Science Prac./ Archit sir   3',
      ['Science Prac./ Archit sir', 'Room 3', ''],
    ],
    ["Kamal sir/ Soniya ma'am", ["Kamal sir/ Soniya ma'am", null, '']],
    ['Priyanshu sir ( 1:30-3:30) p5', ['Priyanshu sir', 'P5', '1:30-3:30']],
    [
      'Nitesh sir (Vedant and Aranav B)   3',
      ['Nitesh sir', 'Room 3', 'Vedant and Aranav B'],
    ],
    ['Chandan sir (Jasmine)', ['Chandan sir', null, 'Jasmine']],
    [
      'Archit sir extra class (Vedant) 6',
      ['Archit sir', 'Room 6', 'Extra Class; Vedant'],
    ],
    ['Harsh sir (3)', ['Harsh sir', 'Room 3', '']],
    ['Harsh sir3', ['Harsh sir', 'Room 3', '']],
    ['Nitesh K. 3', ['Nitesh K.', 'Room 3', '']],
  ] as Array<[string, unknown[]]>) {
    eq(text, cell(text), expected);
  }
  for (const text of [
    'Govind sir P2',
    'Govind sir p2',
    'Govind sir P-2',
    'Govind sir P 2',
    'Govind sir (P2)',
  ]) {
    const split = splitCellText(text, NUMBERED);
    eq(
      `"${text}" without a room called P2 has no room, and says what was printed`,
      [split.teacherName, split.roomNumber, compactLabel(split.roomText)],
      ['Govind sir', null, 'p2'],
    );
    eq(
      `"${text}" read with the plain 1–11 rule is not room 2 either`,
      splitCellText(text).roomNumber,
      null,
    );
  }
  eq(
    '"Lab2" is not room 2',
    splitCellText('Harsh sir Lab2', NUMBERED).roomNumber,
    null,
  );

  section('Subjects and tests');
  for (const [text, name] of [
    ['Bio test', 'Biology'],
    ['Chem', 'Chemistry'],
    ['Chemistry test', 'Chemistry'],
    ['Civics test', 'Civics'],
    ['SS writing prac.', 'Social Science'],
    ['English gra. Prac.', 'English Grammar'],
    ['Science Prac.', 'Science'],
    ['Zoology test', null],
  ] as Array<[string, string | null]>) {
    eq(
      `"${text}" is ${name ?? 'no subject'}`,
      matchSubjectText(text, SUBJECTS)?.name ?? null,
      name,
    );
  }
  eq(
    '"English gra." is not English while nobody has said what it is',
    matchSubjectText('English gra. Prac.', [{ id: 'eng', name: 'English' }]),
    null,
  );
  eq(
    'tests are told apart',
    ['Bio test', 'Govind sir', 'Testa sir'].map(isTestText),
    [true, false, false],
  );

  section('Saving the room list with short names');
  const current: ScheduleRoomList = {
    rooms: [
      { number: 1, name: 'Room 1', capacity: 20, active: true },
      {
        number: 2,
        name: 'Room 2',
        capacity: 20,
        active: true,
        aliases: ['p2'],
      },
    ],
    nextNumber: 3,
    customized: true,
  };
  const save = (rooms: unknown) => {
    const plan = planRoomListSave(current, rooms);
    return plan.ok === true
      ? plan.rooms.map((r) => r.aliases ?? [])
      : plan.error;
  };
  eq(
    'stored normalised, its own name and repeats dropped',
    save([
      {
        number: 1,
        name: 'Room 1',
        aliases: ['Staff room-P', 'staff ROOM p', 'room 1'],
      },
      { number: 2, name: 'Room 2' },
    ]),
    [['staff room p'], ['p2']],
  );
  eq(
    'an older screen that sends none keeps them',
    save([
      { number: 1, name: 'A' },
      { number: 2, name: 'B' },
    ]),
    [[], ['p2']],
  );
  eq(
    'an empty list clears them',
    save([
      { number: 1, name: 'A' },
      { number: 2, name: 'B', aliases: [] },
    ]),
    [[], []],
  );
  for (const [why, alias] of [
    ["another room's short name", 'P2'],
    ["another room's name", 'room 2'],
    ["another room's number", '2'],
  ]) {
    eq(
      `${why} is refused`,
      typeof save([
        { number: 1, name: 'Room 1', aliases: [alias] },
        { number: 2, name: 'Room 2' },
      ]),
      'string',
    );
  }
  eq(
    'read back from storage',
    parseStoredRoomList({
      rooms: [
        { number: 2, name: 'Room 2', capacity: 0, aliases: ['p2'] },
        { number: 1, name: 'Room 1' },
      ],
    })?.rooms.map((r) => r.aliases),
    [['p2'], undefined],
  );

  console.log(
    `\n${failed ? '✗ FAILED' : '✓ PASSED'} — ${passed}/${passed + failed} checks`,
  );
  process.exit(failed ? 1 : 0);
}

main();
