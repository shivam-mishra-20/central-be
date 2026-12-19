/**
 * Four punches a day for one institute's teachers: writes its attendance policy
 * (one AppSetting row, `attendance.policy`) and builds the new collections'
 * indexes.
 *
 * DRY RUN BY DEFAULT: without --apply it connects, reads, prints what it would
 * write and writes nothing. It prints the name and role behind each employee
 * code that will get everyone's day, and refuses unless each code belongs to
 * exactly one member of staff. CHECK THE NAMES before --apply.
 *
 * Run it BEFORE the first day. No attendance is touched: a date before --from
 * keeps in and out as it is, and until this has run nothing changes at all.
 * IDEMPOTENT: where the date already has a four-punch policy it writes nothing;
 * later changes are made on the admin page (Attendance, Teacher punches,
 * Settings).
 *
 * ── Usage ───────────────────────────────────────────────────────────────────
 * Connection: MONGO_URI (as the application), or --uri-env <VAR>. The database
 * name must be typed; nothing is guessed.
 *
 *   npm run attendance:policy-seed -- --database <name>
 *   npm run attendance:policy-seed -- --database <name> --build-indexes --apply
 *
 * Writing to a production database (abhigyangurukul, abhigyangurukul_console)
 * also needs --production.
 *
 *   --from <date>        first day of four punches (default 2026-12-21).
 *   --recipients <codes> who get everyone's day (default 1002,1012).
 *   --org-id <orgId>     the organization, where accounts carry one.
 *   --build-indexes      also create the indexes. The existing database does
 *                        not build them at boot. A dry run says which exist.
 *
 * ── Undo ────────────────────────────────────────────────────────────────────
 * On the admin page choose two punches a day from a date on. To take it back
 * completely before the first day:
 *   db.appsettings.deleteOne({ key: 'attendance.policy' })
 */

import 'dotenv/config';
import { mongo } from 'mongoose';
import AppSetting from '../src/models/AppSetting';
import AttendanceCorrection from '../src/models/AttendanceCorrection';
import AttendanceDailyRun from '../src/models/AttendanceDailyRun';
import AttendancePunch from '../src/models/AttendancePunch';
import User from '../src/models/User';
import {
  POLICY_DEFAULTS,
  POLICY_SETTING_KEY,
  checkPolicyInput,
  readStore,
} from '../src/services/attendance/policy';
import {
  describePolicy,
  planPolicySeed,
  type SeedUser,
} from '../src/services/attendance/policySeed';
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

function refuse(...lines: string[]): never {
  for (const line of lines) console.error(line);
  process.exit(2);
}

async function main() {
  const apply = process.argv.includes('--apply');
  const buildIndexes = process.argv.includes('--build-indexes');
  const production = process.argv.includes('--production');
  const database = (arg('--database') || '').trim();
  const orgId = (arg('--org-id') || '').trim() || null;
  const uriEnv = (arg('--uri-env') || 'MONGO_URI').trim();
  const uri = (process.env[uriEnv] || '').trim();

  const checked = checkPolicyInput(
    {
      mode: 'four_punch',
      effectiveFrom: (arg('--from') || '2026-12-21').trim(),
      summaryRecipientIds: (arg('--recipients') || '1002,1012').split(','),
    },
    POLICY_DEFAULTS,
  );
  if (!checked.ok || !checked.fields) return refuse(checked.message);
  const fields = checked.fields;

  if (!database)
    refuse(
      'Refusing to guess a database: pass --database <name>. Without --apply nothing is written.',
    );
  if (!uri) refuse(`${uriEnv} is not set.`);
  if (apply && PROTECTED_DATABASES.has(database.toLowerCase()) && !production)
    refuse(
      `"${database}" is a production database. Add --production to write to it (run without --apply first).`,
    );

  console.log(
    `Attendance policy — ${apply ? 'APPLY (writes)' : 'DRY RUN (nothing is written)'}`,
  );
  console.log(`  host       ${describeUri(uri)?.host ?? redactUri(uri)}`);
  console.log(`  database   ${database}`);
  console.log(
    `  for        ${orgId ? `organization ${orgId}` : 'accounts without an organization'}`,
  );

  const client = await connect(uri);
  try {
    const db = client.db(database);
    const users = (await db
      .collection(User.collection.name)
      .find({
        $or: [
          { role: 'teacher' },
          {
            empCode: {
              $in: fields.summaryRecipientIds.map(
                (code) => new RegExp(`^\\s*${code}\\s*$`),
              ),
            },
          },
        ],
      })
      .project({
        orgId: 1,
        name: 1,
        role: 1,
        empCode: 1,
        status: 1,
        accountType: 1,
        archivedAt: 1,
      })
      .toArray()) as unknown as SeedUser[];

    // A policy written for the wrong organization would silently do nothing.
    const orgOf = (user: SeedUser) => (user.orgId ? String(user.orgId) : null);
    const orgs = [...new Set(users.map(orgOf))];
    const own = users.filter((user) => orgOf(user) === orgId);
    if (!own.length)
      refuse(
        '',
        orgId
          ? `No teacher belongs to the organization ${orgId}.`
          : 'Every account here belongs to an organization: pass --org-id <orgId>.',
        `Organizations found: ${orgs.map((org) => org ?? '(none)').join(', ') || '(no teachers at all)'}`,
      );

    const settings = db.collection(AppSetting.collection.name);
    const row = await settings.findOne({
      key: POLICY_SETTING_KEY,
      orgId: orgId
        ? {
            $in: mongo.ObjectId.isValid(orgId)
              ? [orgId, new mongo.ObjectId(orgId)]
              : [orgId],
          }
        : null,
    });
    const now = new Date();
    const plan = planPolicySeed(own, row?.value, fields, now);

    console.log('\nWho gets everyone’s day (check these names and roles):');
    for (const line of plan.recipients) console.log(`  ${line}`);

    console.log(`\nTeachers: ${plan.teachers.total}`);
    if (plan.teachers.withoutCode.length)
      console.log(
        `  without an employee code, so their punches cannot be matched: ${plan.teachers.withoutCode.join(', ')}`,
      );
    for (const shared of plan.teachers.sharedCodes)
      console.log(`  one employee code, several teachers: ${shared}`);

    if (plan.refusals.length) {
      console.log('');
      for (const reason of plan.refusals) console.log(`REFUSED: ${reason}`);
      console.log('Nothing was written.');
      process.exitCode = 2;
      return;
    }

    console.log(
      `\n${plan.alreadySet ? `${fields.effectiveFrom} already has a four-punch policy; it is left as it is` : `The policy ${apply ? 'written' : 'to write'}`}:`,
    );
    for (const line of describePolicy(
      plan.store ?? readStore(row?.value),
      fields.effectiveFrom,
    ))
      console.log(`  ${line}`);

    if (apply && plan.store) {
      if (row) {
        const result = await settings.updateOne(
          { _id: row._id, updatedAt: row.updatedAt },
          { $set: { value: plan.store, updatedAt: now } },
        );
        if (!result.modifiedCount)
          throw new Error(
            'The settings were changed while this ran. Nothing was written; run it again.',
          );
      } else {
        await settings.insertOne({
          ...(orgId ? { orgId } : {}),
          key: POLICY_SETTING_KEY,
          value: plan.store,
          description: 'Teacher attendance: punches a day, lunch, daily report',
          createdAt: now,
          updatedAt: now,
        });
      }
      console.log('\nWritten.');
    }

    console.log('');
    for (const model of [
      AttendancePunch,
      AttendanceCorrection,
      AttendanceDailyRun,
    ]) {
      const collection = db.collection(model.collection.name);
      const existing = await collection.indexes().catch(() => []);
      // Only those naming a date: the rest are the tenancy plugin's.
      const wanted = model.schema
        .indexes()
        .filter(([key]) => 'dateKey' in key || 'timestamp' in key);
      for (const [key, options] of wanted) {
        const name = `${model.collection.name} ${JSON.stringify(key)}`;
        const present = existing.some(
          (index) => JSON.stringify(index.key) === JSON.stringify(key),
        );
        if (present) console.log(`Index ${name}: present`);
        else if (buildIndexes && apply) {
          await collection.createIndex(key as never, {
            ...(options?.unique ? { unique: true } : {}),
          });
          console.log(`Index ${name}: created`);
        } else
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
