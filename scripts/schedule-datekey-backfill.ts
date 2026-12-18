/**
 * Give every custom (daily) Schedule row its `dateKey` — the IST day it is on.
 *
 * DRY RUN BY DEFAULT: without --apply it connects, reads, prints what it would
 * change and writes nothing. The rules are in
 * src/services/schedule/dateKeyBackfillPlan.ts:
 *
 *   - a row whose `date` is exactly 00:00 UTC gets `dateKey` = that date;
 *   - a row whose `date` has a time of day is NOT changed: it is listed with
 *     both readings (IST and UTC) for a person to decide;
 *   - rows that already have a `dateKey` are left alone (a bad or
 *     contradicting one is listed).
 *
 * IDEMPOTENT: each write is guarded on the row still having no `dateKey` and
 * the same `date`, so a re-run, or a row edited meanwhile, is never clobbered.
 * Only `dateKey` is written; `date`, `orgId` and everything else stay as they are.
 *
 * Until this has run, the application still finds these rows through a
 * transitional read of `date` (classesForDate.ts), so it can run any time
 * after the Phase 1 deploy.
 *
 * ── Usage ───────────────────────────────────────────────────────────────────
 * Connection: MONGO_URI (as the application), or --uri-env <VAR>. The database
 * name must be typed; nothing is guessed.
 *
 *   npx ts-node --transpile-only scripts/schedule-datekey-backfill.ts --database <name>
 *   npx ts-node --transpile-only scripts/schedule-datekey-backfill.ts --database <name> --org-id <orgId>
 *   npx ts-node --transpile-only scripts/schedule-datekey-backfill.ts --database <name> --apply
 *   npx ts-node --transpile-only scripts/schedule-datekey-backfill.ts --database <name> --build-index --apply
 *
 * Writing to a production database (abhigyangurukul, abhigyangurukul_console)
 * also needs --production.
 *
 *   --build-index   also create { orgId: 1, dateKey: 1, isActive: 1 } (the
 *                   existing database does not build indexes at boot).
 *                   Dry run reports whether it exists.
 *   --show <n>      how many planned changes to print (default 20); every
 *                   row needing review is always printed.
 *
 * ── Undo ────────────────────────────────────────────────────────────────────
 * The field is additive. While the transitional read exists (Phase 1), removing
 * it changes nothing users see:
 *   db.schedules.updateMany({ scheduleType: 'custom' }, { $unset: { dateKey: 1 } })
 * and the index can be dropped by the name this script prints.
 */

import 'dotenv/config';
import { mongo } from 'mongoose';
import Schedule from '../src/models/Schedule';
import {
  planDateKeyBackfill,
  type BackfillRow,
} from '../src/services/schedule/dateKeyBackfillPlan';
import {
  PROTECTED_DATABASES,
  connect,
  describeUri,
  redactUri,
} from './safety/lib';

const BATCH = 500;
const INDEX_KEY = { orgId: 1, dateKey: 1, isActive: 1 } as const;
const INDEX_NAME = 'orgId_1_dateKey_1_isActive_1';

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
  const buildIndex = process.argv.includes('--build-index');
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

  const collectionName = Schedule.collection.name;
  const host = describeUri(uri)?.host ?? redactUri(uri);
  console.log(
    `Schedule dateKey backfill — ${apply ? 'APPLY (writes)' : 'DRY RUN (nothing is written)'}`,
  );
  console.log(`  host       ${host}`);
  console.log(`  database   ${database}`);
  console.log(
    `  collection ${collectionName}${orgId ? `   organization ${orgId}` : '   all organizations'}`,
  );

  const client = await connect(uri);
  try {
    const collection = client.db(database).collection(collectionName);

    const rows = await collection
      .find({ scheduleType: 'custom', ...orgFilter(orgId) })
      .project<BackfillRow>({
        _id: 1,
        orgId: 1,
        scheduleType: 1,
        date: 1,
        dateKey: 1,
        isActive: 1,
      })
      .toArray();
    const plan = planDateKeyBackfill(rows);

    console.log(`\nCustom rows scanned: ${plan.scanned}`);
    console.log(`  already have a dateKey      ${plan.alreadySet}`);
    console.log(
      `  ${apply ? 'getting' : 'would get'} a dateKey        ${plan.toSet.length}   (date at exactly 00:00 UTC)`,
    );
    console.log(`  need review (not changed)   ${plan.review.length}`);

    console.log('\nPer organization:');
    for (const [org, counts] of Object.entries(plan.byOrg).sort()) {
      console.log(
        `  ${org.padEnd(26)} scanned ${counts.scanned}, already ${counts.alreadySet}, ${apply ? 'setting' : 'to set'} ${counts.toSet}, review ${counts.review}`,
      );
    }

    if (plan.toSet.length) {
      console.log(
        `\n${apply ? 'Setting' : 'Would set'} (first ${Math.min(show, plan.toSet.length)} of ${plan.toSet.length}):`,
      );
      for (const item of plan.toSet.slice(0, show)) {
        console.log(
          `  ${item.id}  org ${item.orgId ?? '(none)'}  date ${item.date.toISOString()}  → dateKey ${item.dateKey}`,
        );
      }
    }

    if (plan.review.length) {
      console.log(`\nRows to review — NOT changed (${plan.review.length}):`);
      console.log(
        '  id                        org                        active  date                      dateKey     IST day     UTC day     reason',
      );
      for (const item of plan.review) {
        console.log(
          `  ${item.id.padEnd(25)} ${(item.orgId ?? '(none)').padEnd(26)} ${String(item.isActive).padEnd(7)} ${String(item.date ?? '-').padEnd(25)} ${String(item.dateKey ?? '-').padEnd(11)} ${String(item.istDateKey ?? '-').padEnd(11)} ${String(item.utcDateKey ?? '-').padEnd(11)} ${item.reason}`,
        );
      }
      console.log(
        '  The application reads these rows on their IST day until they are fixed.',
      );
    }

    if (apply && plan.toSet.length) {
      // The stored _id (an ObjectId, Mongoose's default), not its printed form.
      const storedIds = new Map(
        rows.map((row) => [String(row._id), row._id as mongo.ObjectId]),
      );
      let written = 0;
      for (let i = 0; i < plan.toSet.length; i += BATCH) {
        const batch = plan.toSet.slice(i, i + BATCH);
        const result = await collection.bulkWrite(
          batch.map((item) => ({
            updateOne: {
              // Guarded: still custom, still no dateKey, still the same date.
              filter: {
                _id: storedIds.get(item.id),
                scheduleType: 'custom',
                dateKey: null,
                date: item.date,
              },
              update: { $set: { dateKey: item.dateKey } },
            },
          })),
          { ordered: false },
        );
        written += result.modifiedCount;
      }
      console.log(
        `\nWrote dateKey on ${written} row(s)${written < plan.toSet.length ? ` (${plan.toSet.length - written} changed meanwhile and were left alone)` : ''}.`,
      );
    }

    const indexes = await collection
      .indexes()
      .catch(() => [] as Array<{ name?: string; key?: unknown }>);
    const present = indexes.some(
      (index) =>
        index.name === INDEX_NAME ||
        JSON.stringify(index.key) === JSON.stringify(INDEX_KEY),
    );
    console.log(`\nIndex ${INDEX_NAME}: ${present ? 'present' : 'absent'}`);
    if (!present && buildIndex) {
      if (apply) {
        await collection.createIndex(INDEX_KEY, { name: INDEX_NAME });
        console.log(`  created ${INDEX_NAME}`);
      } else {
        console.log('  would be created (add --apply)');
      }
    } else if (!present) {
      console.log('  add --build-index --apply to create it');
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
