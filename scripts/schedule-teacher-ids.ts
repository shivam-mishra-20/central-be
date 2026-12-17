/**
 * Link classes that name their teacher without an account id to the account.
 *
 * DRY RUN BY DEFAULT: without --apply it connects, reads, prints what it would
 * change and writes nothing. The rules are in
 * src/services/schedule/teacherIdPlan.ts:
 *
 *   - only active classes, weekly and daily;
 *   - a name is linked when it is exactly one teacher's whole name in the same
 *     organization; other names are listed and left alone;
 *   - only the teacher's id is written: not the name, not the class, and nobody
 *     is notified.
 *
 * IDEMPOTENT: a class is written only while it still has the value read here.
 *
 * ── Why ─────────────────────────────────────────────────────────────────────
 * Since Phase 6 a teacher is shown the classes that carry their id, and never
 * those that only carry their name. Run the dry run before deploying that: each
 * class it lists is one a teacher stops seeing until it is linked, here or by
 * choosing the teacher again in App Management → Schedule.
 *
 * ── Usage ───────────────────────────────────────────────────────────────────
 * Connection: MONGO_URI (as the application), or --uri-env <VAR>. The database
 * name must be typed; nothing is guessed.
 *
 *   npx ts-node --transpile-only scripts/schedule-teacher-ids.ts --database <name>
 *   npx ts-node --transpile-only scripts/schedule-teacher-ids.ts --database <name> --org-id <orgId>
 *   npx ts-node --transpile-only scripts/schedule-teacher-ids.ts --database <name> --apply
 *
 * Writing to a production database (abhigyangurukul, abhigyangurukul_console)
 * also needs --production.
 *
 *   --show <n>      how many classes to print (default 50; with --apply, all).
 *
 * Undo: every class it changes is printed with what it had before.
 */

import 'dotenv/config';
import { mongo } from 'mongoose';
import Schedule from '../src/models/Schedule';
import User from '../src/models/User';
import {
  planTeacherIds,
  type TaughtRow,
  type TeacherAccount,
} from '../src/services/schedule/teacherIdPlan';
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
  const production = process.argv.includes('--production');
  const database = (arg('--database') || '').trim();
  const orgId = (arg('--org-id') || '').trim() || null;
  const show = apply ? Infinity : Math.max(0, Number(arg('--show') ?? 50) || 0);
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
    `Schedule teacher ids — ${apply ? 'APPLY (writes)' : 'DRY RUN (nothing is written)'}`,
  );
  console.log(`  host       ${describeUri(uri)?.host ?? redactUri(uri)}`);
  console.log(`  database   ${database}`);
  console.log(
    `  for        ${orgId ? `organization ${orgId}` : 'all organizations'}`,
  );

  const client = await connect(uri);
  try {
    const db = client.db(database);
    const schedules = db.collection(Schedule.collection.name);
    const [rows, accounts] = await Promise.all([
      schedules.find({ isActive: true, ...orgFilter(orgId) }).toArray(),
      db
        .collection(User.collection.name)
        .find({ role: { $in: ['teacher', 'admin'] }, ...orgFilter(orgId) })
        .project({ name: 1, firebaseUid: 1, orgId: 1 })
        .toArray(),
    ]);
    const plan = planTeacherIds(
      rows as unknown as TaughtRow[],
      accounts as unknown as TeacherAccount[],
    );

    console.log(`\nActive classes read: ${rows.length}`);
    console.log(`  teachers already by account  ${plan.linked}`);
    console.log(
      `  ${apply ? 'to link' : 'it would link'}                ${plan.links.length}`,
    );
    const byId = new Map(rows.map((row) => [String(row._id), row]));
    for (const link of plan.links.slice(0, show)) {
      const row = byId.get(String(link.rowId));
      console.log(
        `  ${link.rowId}  ${row?.dateKey ?? `weekday ${row?.dayOfWeek}`} ${row?.startTimeSlot}  ${row?.subject}  ${link.field}: ${JSON.stringify(link.from ?? null)} → ${link.to} (${link.name})`,
      );
    }
    if (plan.links.length > show)
      console.log(`  … and ${plan.links.length - show} more (--show <n>)`);
    for (const [title, names] of [
      ['No teacher here has this name', plan.nobody],
      ['More than one teacher has this name', plan.several],
    ] as const) {
      if (!names.size) continue;
      console.log(`\n${title} (left alone; choose the teacher by hand):`);
      for (const [name, classes] of names)
        console.log(`  ${name}  ${classes} class(es)`);
    }

    if (!apply) {
      console.log(
        '\nDRY RUN — nothing was written. Re-run with --apply to write.',
      );
      return;
    }
    let written = 0;
    for (const { rowId, field, from, to } of plan.links) {
      const result = await schedules.updateOne(
        { _id: rowId as mongo.ObjectId, [field]: from ?? null },
        { $set: { [field]: to } },
      );
      written += result.modifiedCount;
    }
    console.log(`\nLinked ${written} of ${plan.links.length}.`);
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
