/**
 * The short-name seed (scripts/seed-schedule-aliases.ts): what it would add,
 * what it leaves for a person, and that a dry run writes nothing. In memory.
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-alias-seed.test.ts
 */

// Rows from the driver are untyped documents.
/* eslint-disable @typescript-eslint/no-explicit-any */

import './localHarness'; // blanks every .env variable on import — keep first
import mongoose from 'mongoose';
import { memoryCollection } from './memoryModels';
import { runAliasSeed, type SeedCollections } from '../seed-schedule-aliases';

let checks = 0;
let failures = 0;
const j = (v: unknown) => JSON.stringify(v);
function eq(label: string, actual: unknown, expected: unknown) {
  checks += 1;
  if (j(actual) === j(expected)) return console.log(`  ✓ ${label}`);
  failures += 1;
  console.log(
    `  ✗ ${label}\n      expected ${j(expected)}\n      got      ${j(actual)}`,
  );
}
const section = (title: string) => console.log(`\n${title}`);
const oid = () => new mongoose.Types.ObjectId();
const AT = new Date('2026-12-01T00:00:00Z');

function database() {
  const orgId = 'org-other';
  const batch = (
    name: string,
    classLevels: string[],
    over: Record<string, unknown> = {},
  ) => ({ _id: oid(), name, classLevels, ...over });
  const teacher = (name: string, over: Record<string, unknown> = {}) => ({
    _id: oid(),
    name,
    role: 'teacher',
    status: 'approved',
    ...over,
  });
  return {
    batches: memoryCollection([
      batch('Dr. Amin', ['7']),
      batch('Advanced GSEB', ['10']),
      batch('JEE CBSE', ['Class 10']),
      batch('Commerce CBSE', ['11', '12']),
      batch('11th Commerce GSEB', ['11']),
      batch('JEE Evening', ['11']),
      batch('JEE Morning', ['11', '12']),
      batch('JEE Evening B', ['12']),
      batch('Biology ICSE', ['12'], { orgId }),
    ]),
    users: memoryCollection([
      teacher('Govind Patel'),
      teacher('Archit Kanajariya'),
      teacher('Kamal Joshi'),
      teacher('Kamal Shah'),
      teacher('Sonia Arora'),
      teacher('Nitesh Thakur'),
      teacher('Nitesh Rejected', { status: 'rejected' }),
      teacher('Chandan Kumar', { orgId }),
      {
        _id: oid(),
        name: 'Shivam Student',
        role: 'student',
        status: 'approved',
      },
    ]),
    teacherprofiles: memoryCollection([]) as any,
    appsettings: memoryCollection([
      {
        _id: oid(),
        key: 'SCHEDULE_ROOMS',
        updatedAt: AT,
        value: {
          nextNumber: 14,
          rooms: [
            { number: 2, name: 'Room 2', capacity: 20, active: true },
            { number: 3, name: 'Room 3', capacity: 20, active: true },
            { number: 12, name: 'P1', capacity: 0, active: true },
            { number: 13, name: 'Room P5', capacity: 10, active: true },
          ],
        },
      },
    ]),
    orgrooms: memoryCollection([]),
    subjects: memoryCollection([
      { _id: oid(), name: 'Biology', isActive: true },
      { _id: oid(), name: 'Chemistry', isActive: true, aliases: ['chem'] },
      { _id: oid(), name: 'Social Studies', isActive: true },
      { _id: oid(), name: 'English', isActive: true },
      { _id: oid(), name: 'Science', isActive: true },
    ]),
  };
}

async function main() {
  const db = database();
  const collections = db as unknown as SeedCollections;
  const snapshot = () => j(Object.values(db).map((c: any) => c.rows));
  const lines: string[] = [];
  const log = (line: string) => void lines.push(line);

  section('Dry run');
  const before = snapshot();
  const { plan, written } = await runAliasSeed(collections, {
    apply: false,
    orgId: null,
    log,
  });
  eq('writes nothing', [written, snapshot() === before], [0, true]);
  check(
    'and says so',
    lines.some((l) => /DRY RUN/.test(l)),
  );
  const adds = (kind: string) =>
    plan.add
      .filter((a) => a.kind === kind)
      .map((a) => [a.label, a.alias, a.targetName]);
  const review = (kind: string) =>
    plan.review.filter((r) => r.kind === kind).map((r) => r.label);
  const known = (kind: string) =>
    plan.known.filter((r) => r.kind === kind).map((r) => r.label);

  section('Batches');
  eq('one batch of that class fits, word for word', adds('batch'), [
    ['10th adv(GSEB)', '10th adv gseb', 'Advanced GSEB'],
    ['11th Comm CBSE', '11th comm cbse', 'Commerce CBSE'],
    ['11th comm GSEB', '11th comm gseb', '11th Commerce GSEB'],
    ['11th jee even', '11th jee even', 'JEE Evening'],
  ]);
  eq('already understood by name', known('batch'), [
    '7th Dr.amin',
    '10th jee(CBSE)',
  ]);
  eq('the rest is left for a person', review('batch'), [
    '8th Bright day',
    '9th Sanyam',
    '9th ICSE',
    '11th Comm CBSE N',
    '12th jee',
    '12th Bio ICSE',
  ]);
  eq(
    '"12th jee" lists the JEE batches of class 12 and picks neither',
    plan.review.find((r) => r.label === '12th jee')?.maybe,
    ['JEE Evening B', 'JEE Morning'],
  );

  section('Teachers');
  eq('a first name only one teacher has', adds('teacher'), [
    ['Govind sir', 'govind', 'Govind Patel'],
    ['Archit sir', 'archit', 'Archit Kanajariya'],
    ['Nitesh sir', 'nitesh', 'Nitesh Thakur'],
  ]);
  const why = (label: string) => plan.review.find((r) => r.label === label);
  eq(
    'two Kamals are not guessed between',
    [why('Kamal sir')?.reason, why('Kamal sir')?.maybe],
    ['several teachers have this name', ['Kamal Joshi', 'Kamal Shah']],
  );
  eq(
    'a near spelling is only suggested',
    [why("Soniya ma'am")?.reason, why("Soniya ma'am")?.maybe],
    ['no teacher has this first name', ['Sonia Arora']],
  );
  eq(
    "another organization's teacher is not offered",
    why('Chandan sir')?.maybe,
    [],
  );

  section('Rooms');
  eq('"Room P5" is P5', adds('room'), [['P5', 'p5', 'Room P5']]);
  eq('known by name or number', known('room'), ['P1', '3']);
  eq(
    '"P2" is never room 2, and is not even suggested',
    [review('room').includes('P2'), why('P2')?.maybe],
    [true, []],
  );

  section('Subjects');
  eq('added', adds('subject'), [
    ['Bio', 'bio', 'Biology'],
    ['SS', 'ss', 'Social Studies'],
  ]);
  eq('known', known('subject'), ['Chem', 'Science']);
  eq(
    '"English gra." is not quietly English',
    [review('subject'), why('English gra.')?.maybe],
    [['English gra.', 'Civics'], ['English']],
  );

  section('Apply');
  const run = await runAliasSeed(collections, {
    apply: true,
    orgId: null,
    log,
  });
  eq(
    'writes every addition',
    [run.written, run.skipped],
    [plan.add.length, []],
  );
  const row = (rows: any[], name: string) => rows.find((r) => r.name === name);
  eq('on the batch', row(db.batches.rows, 'Commerce CBSE').aliases, [
    '11th comm cbse',
  ]);
  eq(
    "not on another organization's",
    row(db.batches.rows, 'Biology ICSE').aliases,
    undefined,
  );
  eq(
    'a profile per teacher, with no organization, like their accounts',
    db.teacherprofiles.rows.map((p: any) => [
      p.teacherId,
      p.aliases,
      'orgId' in p,
    ]),
    [
      [String(row(db.users.rows, 'Govind Patel')._id), ['govind'], false],
      [String(row(db.users.rows, 'Archit Kanajariya')._id), ['archit'], false],
      [String(row(db.users.rows, 'Nitesh Thakur')._id), ['nitesh'], false],
    ],
  );
  const setting = db.appsettings.rows[0] as any;
  eq(
    'on the room, and only there',
    setting.value.rooms.map((r: any) => r.aliases ?? null),
    [null, null, null, ['p5']],
  );
  eq(
    'the rest of the room list is as it was',
    [setting.value.nextNumber, setting.value.rooms[3].capacity],
    [14, 10],
  );

  const after = snapshot();
  const again = await runAliasSeed(collections, {
    apply: true,
    orgId: null,
    log,
  });
  eq(
    'a second run finds nothing to do',
    [again.plan.add.length, again.written, snapshot() === after],
    [0, 0, true],
  );

  section('One organization');
  const org = await runAliasSeed(collections, {
    apply: true,
    orgId: 'org-other',
    log,
  });
  eq(
    'only its own rows, stamped with it',
    [
      org.plan.add.map((a) => a.targetName),
      db.teacherprofiles.rows.at(-1)?.orgId,
    ],
    [['Biology ICSE', 'Chandan Kumar'], 'org-other'],
  );
  eq(
    'without a saved room list, nothing is added to it',
    org.plan.add.some((a) => a.kind === 'room'),
    false,
  );
  eq(
    'on the built-in subjects, "Bio" is already understood',
    org.plan.known.some((k) => k.label === 'Bio'),
    true,
  );

  section('A change made while it runs');
  const raced = database();
  const guarded = raced as unknown as SeedCollections;
  const find = raced.appsettings.find.bind(raced.appsettings);
  raced.appsettings.find = ((...args: [any, any]) => ({
    toArray: async () => {
      const rows = await find(...args).toArray();
      (raced.appsettings.rows[0] as any).updatedAt = new Date(); // an admin saves rooms now
      return rows;
    },
  })) as any;
  const lost = await runAliasSeed(guarded, { apply: true, orgId: null, log });
  eq(
    'a room list saved meanwhile is not overwritten',
    [lost.skipped, (raced.appsettings.rows[0] as any).value.rooms[3].aliases],
    [['P5'], undefined],
  );

  console.log(`\n  ${checks - failures}/${checks} checks passed.\n`);
  process.exit(failures ? 1 : 0);
}

function check(label: string, ok: boolean) {
  eq(label, ok, true);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
