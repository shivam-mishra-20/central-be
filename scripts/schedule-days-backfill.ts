/**
 * Record every date that already has daily classes as published, version 1.
 *
 * DRY RUN BY DEFAULT: without --apply it connects, reads, prints what it would
 * record and writes nothing. The rules are in
 * src/services/schedule/dayBackfillPlan.ts:
 *
 *   - a date (per organization) with active custom classes and no published
 *     ScheduleDay gets one, and its classes are kept as version 1;
 *   - a date that is already published is left alone;
 *   - no class is changed, and nobody is notified.
 *
 * IDEMPOTENT: each date is looked up again before it is written.
 *
 * Not needed for the Phase 5 deploy to work: until this has run, the
 * application counts these dates as published (classesForDate.ts), and records
 * a date itself the first time it is changed. Afterwards every date shows its
 * version, and that transitional rule can be removed.
 *
 * Run scripts/schedule-datekey-backfill.ts first, so that old classes are on
 * their settled date.
 *
 * ── Usage ───────────────────────────────────────────────────────────────────
 * Connection: MONGO_URI (as the application), or --uri-env <VAR>. The database
 * name must be typed; nothing is guessed.
 *
 *   npx ts-node --transpile-only scripts/schedule-days-backfill.ts --database <name>
 *   npx ts-node --transpile-only scripts/schedule-days-backfill.ts --database <name> --org-id <orgId>
 *   npx ts-node --transpile-only scripts/schedule-days-backfill.ts --database <name> --apply
 *   npx ts-node --transpile-only scripts/schedule-days-backfill.ts --database <name> --build-indexes --apply
 *
 * Writing to a production database (abhigyangurukul, abhigyangurukul_console)
 * also needs --production.
 *
 *   --build-indexes also create the two unique indexes (one ScheduleDay per
 *                   date, one document per version). The existing database does
 *                   not build indexes at boot. Dry run reports whether they exist.
 *   --show <n>      how many dates to print (default 20).
 *
 * ── Undo ────────────────────────────────────────────────────────────────────
 * Only for dates nobody has changed since (they are still at version 1):
 *   db.scheduledayversions.deleteMany({ action: 'existing' })
 *   db.scheduledays.deleteMany({ publishedVersion: 1, draft: { $exists: false } })
 */

import 'dotenv/config';
import { mongo } from 'mongoose';
import Schedule from '../src/models/Schedule';
import ScheduleDay from '../src/models/ScheduleDay';
import ScheduleDayVersion from '../src/models/ScheduleDayVersion';
import {
  planDayBackfill,
  recordDays,
  type KnownDay,
  type LegacyRow,
} from '../src/services/schedule/dayBackfillPlan';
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
    `Schedule days backfill — ${apply ? 'APPLY (writes)' : 'DRY RUN (nothing is written)'}`,
  );
  console.log(`  host       ${describeUri(uri)?.host ?? redactUri(uri)}`);
  console.log(`  database   ${database}`);
  console.log(
    `  for        ${orgId ? `organization ${orgId}` : 'all organizations'}`,
  );

  const client = await connect(uri);
  try {
    const db = client.db(database);
    const days = db.collection(ScheduleDay.collection.name);
    const versions = db.collection(ScheduleDayVersion.collection.name);

    const [rows, known] = await Promise.all([
      db
        .collection(Schedule.collection.name)
        .find({ scheduleType: 'custom', isActive: true, ...orgFilter(orgId) })
        .toArray(),
      days
        .find(orgFilter(orgId))
        .project({ orgId: 1, dateKey: 1, status: 1 })
        .toArray(),
    ]);
    const plan = planDayBackfill(
      rows as unknown as LegacyRow[],
      known as unknown as KnownDay[],
    );

    console.log(`\nActive daily classes read: ${rows.length}`);
    console.log(`  dates already published    ${plan.alreadyPublished}`);
    console.log(
      `  dates ${apply ? 'to record' : 'it would record'}   ${plan.toRecord.length}`,
    );
    if (plan.undated)
      console.log(`  classes with no usable date ${plan.undated} (left alone)`);
    for (const day of plan.toRecord.slice(0, show)) {
      console.log(
        `  ${day.dateKey}  org ${day.orgId ? String(day.orgId) : '(none)'}  ${day.version.rows.length} class(es)  last saved ${day.version.publishedAt.toISOString()}${day.hasDraft ? '  (has a draft, kept)' : ''}`,
      );
    }
    if (plan.toRecord.length > show)
      console.log(`  … and ${plan.toRecord.length - show} more (--show <n>)`);

    if (apply && plan.toRecord.length)
      console.log(
        `\nRecorded ${await recordDays(plan.toRecord, days, versions)} date(s).`,
      );

    console.log('');
    for (const [collection, key] of [
      [days, { orgId: 1, dateKey: 1 }],
      [versions, { orgId: 1, dateKey: 1, version: 1 }],
    ] as const) {
      const name = `${collection.collectionName} ${JSON.stringify(key)}`;
      const present = (await collection.indexes().catch(() => [])).some(
        (index) => JSON.stringify(index.key) === JSON.stringify(key),
      );
      if (present) console.log(`Index ${name}: present`);
      else if (buildIndexes && apply) {
        await collection.createIndex(key, { unique: true });
        console.log(`Index ${name}: created`);
      } else
        console.log(
          `Index ${name}: absent (${buildIndexes ? 'would be created with --apply' : 'add --build-indexes --apply to create it'})`,
        );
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
