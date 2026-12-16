/**
 * Student and employee codes: unique per organization, not per platform.
 *
 *   MG-1  build  { orgId: 1, empCode: 1 }  unique, where a code exists
 *   MG-2  drop   the old platform-wide unique index  empCode_1
 *
 * Until MG-2 the first institute to use "S-101" blocks every other institute
 * from using it. The application works before, between and after the two steps.
 *
 * ── Which database ──────────────────────────────────────────────────────────
 * The PLATFORM database only (PLATFORM_MONGODB_URI). The existing system serves
 * one institute, where `empCode_1` is the right rule, so its database is
 * refused. The name must also be typed: `--database <name>` has to equal the
 * one in the connection string, so nothing happens by running this in the
 * wrong shell.
 *
 *   ts-node --transpile-only scripts/student-code-index.ts                              the plan; connects to nothing
 *   ts-node --transpile-only scripts/student-code-index.ts --check --database <name>    read-only
 *   ts-node --transpile-only scripts/student-code-index.ts --build --database <name>    MG-1
 *   ts-node --transpile-only scripts/student-code-index.ts --drop-global --database <name>   MG-2
 *
 * Take a verified backup first. Each step re-checks what it depends on: MG-1
 * refuses while codes repeat inside an organization, MG-2 refuses until the new
 * index is there AND unique — in the other order there would be a moment with
 * no uniqueness at all, and duplicates made in it cannot be un-made.
 *
 * ── Undoing it ──────────────────────────────────────────────────────────────
 * After MG-1: drop the new index. After MG-2: re-create `empCode_1` — possible
 * only until two institutes first share a code. Then there is no way back.
 *
 * Prints counts and organization ids, never a person's name or code.
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import { USER_CODE_INDEX } from '../src/models/User';
import { platformDatabaseTarget, Refused } from './platformTarget';

const STEPS = ['--check', '--build', '--drop-global'] as const;
const OLD_INDEX = 'empCode_1';

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : undefined;
};

type Users = mongoose.mongo.Collection;
type Index = mongoose.mongo.IndexDescriptionInfo;
const sameKey = (index: Index, key: object) => JSON.stringify(index.key) === JSON.stringify(key);

async function inspect(users: Users) {
  const indexes = await users.indexes().catch(() => [] as Index[]);
  const withCode = { empCode: { $exists: true } };
  const repeated = await users
    .aggregate<{ _id: string | null; codes: number }>([
      { $match: withCode },
      { $group: { _id: { org: { $toString: '$orgId' }, code: '$empCode' }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
      { $group: { _id: '$_id.org', codes: { $sum: 1 } } },
    ])
    .toArray();
  const orgIdTypes = await users
    .aggregate<{ _id: string; n: number }>([{ $match: withCode }, { $group: { _id: { $type: '$orgId' }, n: { $sum: 1 } } }])
    .toArray();
  return {
    accountsWithCode: await users.countDocuments(withCode),
    blankCodes: await users.countDocuments({ empCode: { $in: [null, ''], $exists: true } }),
    withoutOrganization: orgIdTypes.filter((t) => t._id === 'missing' || t._id === 'null').reduce((sum, t) => sum + t.n, 0),
    orgIdTypes: Object.fromEntries(orgIdTypes.map((t) => [t._id, t.n])),
    repeatedInOrganization: Object.fromEntries(repeated.map((r) => [String(r._id), r.codes])),
    oldIndex: indexes.find((i) => i.name === OLD_INDEX && sameKey(i, { empCode: 1 })),
    newIndex: indexes.find((i) => sameKey(i, USER_CODE_INDEX.key)),
  };
}

const isReady = (index: Index | undefined) =>
  Boolean(index?.unique) &&
  JSON.stringify(index?.partialFilterExpression) === JSON.stringify(USER_CODE_INDEX.partialFilterExpression);

async function main() {
  const step = STEPS.find((s) => process.argv.includes(s));
  if (!step) {
    console.log(
      `Plan (nothing was connected to):\n  1. --check        read-only report\n  2. --build        create ${USER_CODE_INDEX.name} (unique)\n  3. --drop-global  drop ${OLD_INDEX}\nEach needs --database <platform database name>. Back up first.`,
    );
    return;
  }

  const { uri, name } = platformDatabaseTarget(arg('--database'));
  // The plain driver, not a Mongoose connection: connecting Mongoose would have
  // it build every index the User model declares.
  const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 15_000 });
  await client.connect();
  try {
    const users = client.db(name).collection('users');
    const before = await inspect(users);
    console.log(`Database: ${name}`);
    console.log(`  accounts with a code          ${before.accountsWithCode}`);
    console.log(`  … with a blank code           ${before.blankCodes}`);
    console.log(`  … with no organization        ${before.withoutOrganization}`);
    console.log(`  orgId stored as               ${JSON.stringify(before.orgIdTypes)}`);
    console.log(`  codes repeated in an org      ${JSON.stringify(before.repeatedInOrganization)}`);
    console.log(`  ${OLD_INDEX} (platform-wide)     ${before.oldIndex ? 'present' : 'absent'}`);
    console.log(`  ${USER_CODE_INDEX.name}             ${before.newIndex ? (isReady(before.newIndex) ? 'present, unique' : 'present but NOT as required') : 'absent'}`);

    if (step === '--build') {
      if (Object.keys(before.repeatedInOrganization).length) throw new Refused('Codes repeat inside an organization. Resolve them with that institute first.');
      if (before.newIndex && !isReady(before.newIndex)) throw new Refused(`An index on the same fields exists with other options. Drop "${before.newIndex.name}" first.`);
      const { key, ...options } = USER_CODE_INDEX;
      await users.createIndex(key, options);
      if (!isReady((await inspect(users)).newIndex)) throw new Error('The index was not created as required.');
      console.log(`\nBuilt ${USER_CODE_INDEX.name}. ${OLD_INDEX} is still in force until --drop-global.`);
    }

    if (step === '--drop-global') {
      if (!before.oldIndex) return void console.log(`\n${OLD_INDEX} is already gone.`);
      if (!isReady(before.newIndex)) throw new Refused(`${USER_CODE_INDEX.name} is not in place. Run --build first.`);
      // "orgId" saved as two types would be two organizations to the index.
      const types = Object.keys(before.orgIdTypes).filter((t) => t !== 'missing' && t !== 'null');
      if (types.length > 1) throw new Refused(`orgId is stored as ${types.join(' and ')}; one organization could then hold the same code twice.`);
      await users.dropIndex(OLD_INDEX);
      console.log(`\nDropped ${OLD_INDEX}. Codes are now unique within each organization.`);
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Refused ? `REFUSED: ${error.message}` : error);
  process.exitCode = 1;
});
