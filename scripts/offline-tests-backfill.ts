/**
 * Offline tests: record when existing results were declared, and build the
 * indexes the redesigned admin page and the checking reminders read.
 *
 * DRY RUN BY DEFAULT: without --apply it connects, reads, prints what it would
 * change and writes nothing. The rules are in
 * src/services/offlineTests/backfill.ts:
 *
 *   - a test with marks and no `resultsDeclaredAt` gets its `updatedAt`
 *     (else `createdAt`), the best record of when the marks were saved;
 *   - a test without marks, or already dated, is left alone;
 *   - nothing else changes, and nobody is notified.
 *
 * IDEMPOTENT: each write asks again that the test is still undated.
 *
 * Not needed for the deploy to work: until it has run, tests declared before
 * the deploy are simply not counted in "Declared this week".
 *
 * ── Usage ───────────────────────────────────────────────────────────────────
 * Connection: MONGO_URI (as the application), or --uri-env <VAR>. The database
 * name must be typed; nothing is guessed.
 *
 *   npm run offline-tests:backfill -- --database <name>
 *   npm run offline-tests:backfill -- --database <name> --org-id <orgId>
 *   npm run offline-tests:backfill -- --database <name> --apply
 *   npm run offline-tests:backfill -- --database <name> --build-indexes --apply
 *
 * Writing to a production database (abhigyangurukul, abhigyangurukul_console)
 * also needs --production.
 *
 *   --build-indexes also create the four indexes in OFFLINE_TEST_INDEXES. The
 *                   existing database does not build indexes at boot. A dry
 *                   run reports whether they exist.
 *   --show <n>      how many tests to print (default 20).
 *
 * ── Undo ────────────────────────────────────────────────────────────────────
 * The field is new and read only by the admin page's "Declared this week":
 *   db.testresults.updateMany({}, { $unset: { resultsDeclaredAt: '' } })
 * (this also clears dates set by marks saved since the deploy).
 */

import 'dotenv/config';
import { mongo } from 'mongoose';
import TestResult from '../src/models/TestResult';
import {
  OFFLINE_TEST_INDEXES,
  planDeclaredAtBackfill,
  type LegacyTest,
} from '../src/services/offlineTests/backfill';
import {
  PROTECTED_DATABASES,
  connect,
  describeUri,
  redactUri,
} from './safety/lib';

function arg(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index > -1 ? (process.argv[index + 1] ?? null) : null;
}

function orgFilter(orgId: string | null): Record<string, unknown> {
  if (!orgId) return {};
  const values: unknown[] = [orgId];
  if (mongo.ObjectId.isValid(orgId)) values.push(new mongo.ObjectId(orgId));
  return { orgId: { $in: values } };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const buildIndexes = process.argv.includes('--build-indexes');
  const production = process.argv.includes('--production');
  const database = (arg('--database') || '').trim();
  const orgId = (arg('--org-id') || '').trim() || null;
  const show = Math.max(0, Number(arg('--show') ?? 20) || 0);
  const uriEnv = (arg('--uri-env') || 'MONGO_URI').trim();
  const uri = (process.env[uriEnv] || '').trim();

  if (!database) {
    console.error(
      'Refusing to guess a database: pass --database <name>. Without --apply nothing is written.',
    );
    process.exit(2);
  }
  if (!uri) {
    console.error(`${uriEnv} is not set.`);
    process.exit(2);
  }
  if (apply && PROTECTED_DATABASES.has(database.toLowerCase()) && !production) {
    console.error(
      `"${database}" is a production database. Add --production to write to it (run without --apply first).`,
    );
    process.exit(2);
  }

  console.log(
    `Offline tests backfill — ${apply ? 'APPLY (writes)' : 'DRY RUN (nothing is written)'}`,
  );
  console.log(`  host       ${describeUri(uri)?.host ?? redactUri(uri)}`);
  console.log(`  database   ${database}`);
  console.log(
    `  for        ${orgId ? `organization ${orgId}` : 'all organizations'}`,
  );

  const client = await connect(uri);
  try {
    const tests = client.db(database).collection(TestResult.collection.name);
    const rows = await tests
      .find(orgFilter(orgId))
      .project({
        orgId: 1,
        testName: 1,
        resultsDeclaredAt: 1,
        updatedAt: 1,
        createdAt: 1,
        'studentResults.studentId': 1,
      })
      .toArray();
    const plan = planDeclaredAtBackfill(rows as unknown as LegacyTest[]);

    console.log(`\nOffline tests read: ${rows.length}`);
    console.log(`  without marks (left alone)        ${plan.noMarks}`);
    console.log(`  already dated                     ${plan.alreadySet}`);
    console.log(`  with marks and no date            ${plan.changes.length}`);
    if (plan.undated)
      console.log(
        `  with marks and no usable date     ${plan.undated} (left alone)`,
      );
    for (const change of plan.changes.slice(0, show)) {
      console.log(
        `  ${change.resultsDeclaredAt.toISOString()}  org ${change.orgId ? String(change.orgId) : '(none)'}  ${change.testName}`,
      );
    }
    if (plan.changes.length > show)
      console.log(`  … and ${plan.changes.length - show} more (--show <n>)`);

    if (apply && plan.changes.length) {
      let written = 0;
      for (const change of plan.changes) {
        const result = await tests.updateOne(
          {
            _id: change._id as never,
            $or: [
              { resultsDeclaredAt: null },
              { resultsDeclaredAt: { $exists: false } },
            ],
          },
          { $set: { resultsDeclaredAt: change.resultsDeclaredAt } },
        );
        written += result.modifiedCount;
      }
      console.log(`\nDated ${written} test(s).`);
    }

    console.log('');
    const existing = await tests.indexes().catch(() => []);
    for (const key of OFFLINE_TEST_INDEXES) {
      const name = `${tests.collectionName} ${JSON.stringify(key)}`;
      const present = existing.some(
        (index) => JSON.stringify(index.key) === JSON.stringify(key),
      );
      if (present) console.log(`Index ${name}: present`);
      else if (buildIndexes && apply) {
        await tests.createIndex(key);
        console.log(`Index ${name}: created`);
      } else {
        console.log(
          `Index ${name}: absent (${buildIndexes ? 'would be created with --apply' : 'add --build-indexes --apply to create it'})`,
        );
      }
    }

    if (!apply)
      console.log(
        '\nDRY RUN — nothing was written. Re-run with --apply to write.',
      );
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
