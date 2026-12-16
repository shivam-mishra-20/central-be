/**
 * The indexes of the student API (Phase 3.1, Wave 2): MG-3 for academic years,
 * and the student list.
 *
 *   academicyears   (orgId, key)  unique
 *                   (orgId)       unique where isCurrent — one current year each
 *   users           student_list  the list filtered by class and batch
 *
 * The application works without them, only slower, and with nothing but its own
 * checks against two years of one name. Building them changes no document.
 *
 * The PLATFORM database only, and only when its name is typed: see
 * scripts/platformTarget.ts.
 *
 *   ts-node --transpile-only scripts/student-indexes.ts                             the plan; connects to nothing
 *   ts-node --transpile-only scripts/student-indexes.ts --check --database <name>   read-only
 *   ts-node --transpile-only scripts/student-indexes.ts --build --database <name>
 *
 * To undo, drop the indexes by the names it prints.
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import AcademicYear from '../src/models/AcademicYear';
import { STUDENT_LIST_INDEX } from '../src/models/User';
import { platformDatabaseTarget, Refused } from './platformTarget';

interface Wanted {
  collection: string;
  key: Record<string, 1 | -1>;
  options: { name: string; unique?: boolean; partialFilterExpression?: object };
}

const { key, ...listOptions } = STUDENT_LIST_INDEX;
const WANTED: Wanted[] = [
  ...AcademicYear.schema.indexes().map(([fields, options]) => ({
    collection: AcademicYear.collection.name,
    key: fields as Wanted['key'],
    options: {
      name: String(options.name),
      unique: Boolean(options.unique),
      ...(options.partialFilterExpression ? { partialFilterExpression: options.partialFilterExpression } : {}),
    },
  })),
  { collection: 'users', key, options: listOptions },
];

type Index = mongoose.mongo.IndexDescriptionInfo;

const asWanted = (index: Index, { key: fields, options }: Wanted) =>
  JSON.stringify(index.key) === JSON.stringify(fields) &&
  Boolean(index.unique) === Boolean(options.unique) &&
  JSON.stringify(index.partialFilterExpression) === JSON.stringify(options.partialFilterExpression);

async function main() {
  const step = ['--check', '--build'].find((flag) => process.argv.includes(flag));
  const describe = (w: Wanted) =>
    `${w.collection}.${w.options.name}  ${JSON.stringify(w.key)}${w.options.unique ? '  unique' : ''}`;
  if (!step) {
    console.log(`Plan (nothing was connected to):\n${WANTED.map((w) => `  ${describe(w)}`).join('\n')}`);
    console.log('Use --check or --build, with --database <platform database name>.');
    return;
  }

  const at = process.argv.indexOf('--database');
  const { uri, name } = platformDatabaseTarget(at > -1 ? process.argv[at + 1] : undefined);
  // The plain driver: connecting Mongoose would have it build every index its
  // models declare.
  const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 15_000 });
  await client.connect();
  try {
    console.log(`Database: ${name}`);
    const state = async (wanted: Wanted) => {
      const indexes = await client.db(name).collection(wanted.collection).indexes().catch(() => [] as Index[]);
      const named = indexes.find((index) => index.name === wanted.options.name);
      if (named) return asWanted(named, wanted) ? 'present' : 'different';
      return 'absent';
    };
    for (const wanted of WANTED) {
      const before = await state(wanted);
      console.log(`  ${before.padEnd(9)} ${describe(wanted)}`);
      if (step !== '--build' || before === 'present') continue;
      if (before === 'different') throw new Refused(`"${wanted.options.name}" exists with other options. Drop it first.`);
      await client.db(name).collection(wanted.collection).createIndex(wanted.key, wanted.options);
      if ((await state(wanted)) !== 'present') throw new Error(`"${wanted.options.name}" was not created as required.`);
      console.log('  built');
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Refused ? `REFUSED: ${error.message}` : error);
  process.exitCode = 1;
});
