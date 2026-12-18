/**
 * Teach the timetable the daily sheet's labels: "10th adv(GSEB)", "Govind sir",
 * "P2", "Bio" — as short names of the institute's own batches, teachers, rooms
 * and subjects.
 *
 * DRY RUN BY DEFAULT: without --apply it connects, reads, prints what it would
 * add and writes nothing. The rule is in
 * src/services/schedule/aliasSeedPlan.ts: a label gets a short name only when
 * exactly one batch (of that class), teacher, room or subject fits it. The rest
 * is printed for you to map by hand, on the web:
 *   batches             App Management → Batch Management
 *   teachers, subjects  App Management → Schedule → Teacher Names
 *   rooms               App Management → Schedule → Manage Rooms
 *
 * It only ever ADDS short names. No batch, teacher, room, subject or class is
 * created, renamed or removed, and no class already on the timetable changes.
 *
 * SCOPE: by default only rows with NO organization — the existing system's own
 * data. --org-id <id> works on that one organization, and is required for the
 * platform database.
 *
 * IDEMPOTENT: re-running after --apply finds the labels already known.
 *
 * ── Usage ───────────────────────────────────────────────────────────────────
 * Connection: MONGO_URI (as the application), or --uri-env <VAR>. The database
 * name must be typed; nothing is guessed.
 *
 *   npx ts-node --transpile-only scripts/seed-schedule-aliases.ts --database <name>
 *   npx ts-node --transpile-only scripts/seed-schedule-aliases.ts --database <name> --apply
 *   npx ts-node --transpile-only scripts/seed-schedule-aliases.ts --database <name> --org-id <orgId>
 *
 * Writing to a production database also needs --production.
 */

// Rows from the driver are untyped documents.
/* eslint-disable @typescript-eslint/no-explicit-any */

import { mongo } from 'mongoose';
import {
  PROTECTED_DATABASES,
  connect,
  describeUri,
  redactUri,
} from './safety/lib';
import {
  SCHEDULE_ROOMS_KEY,
  parseStoredRoomList,
  roomsFromConfiguration,
} from '../src/core/config/scheduleRooms';
import { legacyRooms } from '../src/core/config/orgConfig';
import {
  planAliasSeed,
  type LabelKind,
  type SeedPlan,
} from '../src/services/schedule/aliasSeedPlan';

type Doc = Record<string, any>;

/** The part of a MongoDB driver collection this script uses. */
export interface SeedCollection {
  find(
    filter: Doc,
    options?: { projection?: Doc },
  ): { toArray(): Promise<Doc[]> };
  updateOne(
    filter: Doc,
    update: Doc,
  ): Promise<{ matchedCount: number; modifiedCount: number }>;
  insertOne(doc: Doc): Promise<unknown>;
}

export interface SeedCollections {
  batches: SeedCollection;
  users: SeedCollection;
  teacherprofiles: SeedCollection;
  appsettings: SeedCollection;
  orgrooms: SeedCollection;
  subjects: SeedCollection;
}

export interface SeedOptions {
  apply: boolean;
  /** One organization's rows; null for rows with no organization. */
  orgId: string | null;
  log?: (line: string) => void;
}

/** Rows of one organization, or of none. */
export function scopeFilter(orgId: string | null): Doc {
  if (!orgId) return { orgId: { $in: [null, ''] } };
  const values: unknown[] = [orgId];
  if (mongo.ObjectId.isValid(orgId)) values.push(new mongo.ObjectId(orgId));
  return { orgId: { $in: values } };
}

const aliasesOf = (row: Doc | undefined): string[] =>
  Array.isArray(row?.aliases) ? row.aliases.map(String) : [];

export async function runAliasSeed(
  db: SeedCollections,
  options: SeedOptions,
): Promise<{ plan: SeedPlan; written: number; skipped: string[] }> {
  const log = options.log ?? ((line: string) => console.log(line));
  const scope = scopeFilter(options.orgId);

  const [
    batchRows,
    userRows,
    profileRows,
    settingRows,
    orgRoomRows,
    subjectRows,
  ] = await Promise.all([
    db.batches.find(scope).toArray(),
    db.users
      .find(
        {
          ...scope,
          role: 'teacher',
          status: { $nin: ['pending', 'rejected'] },
        },
        { projection: { _id: 1, name: 1, orgId: 1 } },
      )
      .toArray(),
    db.teacherprofiles.find(scope).toArray(),
    db.appsettings.find({ ...scope, key: SCHEDULE_ROOMS_KEY }).toArray(),
    db.orgrooms.find({ ...scope, isActive: true }).toArray(),
    db.subjects.find({ ...scope, isActive: { $ne: false } }).toArray(),
  ]);

  const profileOf = new Map(
    profileRows.map((row) => [String(row.teacherId), row]),
  );
  // The same reading of the room list as the application: the saved list, else
  // the configured rooms, else the built-in ones.
  const roomSetting = settingRows.length === 1 ? settingRows[0] : undefined;
  const savedRooms = parseStoredRoomList(roomSetting?.value);
  const roomList =
    savedRooms ??
    roomsFromConfiguration(
      orgRoomRows.length
        ? orgRoomRows.map((row) => ({
            name: String(row.name),
            capacity: row.capacity,
          }))
        : legacyRooms(),
    );

  const plan = planAliasSeed({
    batches: batchRows.map((row) => ({
      id: String(row._id),
      name: String(row.name ?? ''),
      classLevels: Array.isArray(row.classLevels)
        ? row.classLevels.map(String)
        : [],
      aliases: aliasesOf(row),
    })),
    teachers: userRows.map((row) => ({
      id: String(row._id),
      name: String(row.name ?? ''),
      aliases: aliasesOf(profileOf.get(String(row._id))),
    })),
    rooms: roomList.rooms.filter((room) => room.active),
    roomsSaved: savedRooms !== null,
    subjects: subjectRows.map((row) => ({
      id: String(row._id),
      name: String(row.name ?? ''),
      aliases: aliasesOf(row),
    })),
  });

  log(
    `In scope (${options.orgId ? `organization ${options.orgId}` : 'rows with no organization'}): ` +
      `${batchRows.length} batch(es), ${userRows.length} teacher(s), ${roomList.rooms.length} room(s)` +
      `${savedRooms ? '' : ' (default list, not saved)'}, ` +
      `${subjectRows.length ? `${subjectRows.length} subject(s)` : 'built-in subject list'}`,
  );

  log(`\n${options.apply ? 'Adding' : 'Would add'} (${plan.add.length}):`);
  for (const item of plan.add)
    log(
      `  ${item.kind.padEnd(8)} "${item.alias}" → ${item.targetName}   (printed: ${item.label})`,
    );
  log(`\nAlready understood (${plan.known.length}):`);
  for (const item of plan.known)
    log(`  ${item.kind.padEnd(8)} ${item.label} → ${item.targetName}`);
  log(`\nFor you to map by hand (${plan.review.length}):`);
  for (const item of plan.review) {
    log(
      `  ${item.kind.padEnd(8)} ${item.label}: ${item.reason}${item.maybe.length ? `. Maybe: ${item.maybe.join(', ')}` : ''}`,
    );
  }

  const skipped: string[] = [];
  let written = 0;
  if (!options.apply) {
    if (plan.add.length)
      log('\nDRY RUN — nothing was written. Re-run with --apply to write.');
    return { plan, written, skipped };
  }

  const now = new Date();
  const additions = (kind: LabelKind) =>
    plan.add.filter((item) => item.kind === kind);
  const count = (changed: boolean, label: string) => {
    if (changed) written += 1;
    else skipped.push(label);
  };
  const add = (alias: string) => ({
    $addToSet: { aliases: alias },
    $set: { updatedAt: now },
  });

  for (const [kind, collection, rows] of [
    ['batch', db.batches, batchRows],
    ['subject', db.subjects, subjectRows],
  ] as const) {
    for (const item of additions(kind)) {
      const row = rows.find(
        (candidate) => String(candidate._id) === item.targetId,
      ) as Doc;
      // Guarded on the name that was matched, so a row renamed meanwhile is left alone.
      const result = await collection.updateOne(
        { _id: row._id, name: row.name },
        add(item.alias),
      );
      count(result.matchedCount === 1, item.label);
    }
  }

  for (const item of additions('teacher')) {
    const profile = profileOf.get(item.targetId);
    if (profile) {
      count(
        (
          await db.teacherprofiles.updateOne(
            { _id: profile._id },
            add(item.alias),
          )
        ).matchedCount === 1,
        item.label,
      );
      continue;
    }
    const user = userRows.find(
      (row) => String(row._id) === item.targetId,
    ) as Doc;
    const row: Doc = {
      _id: new mongo.ObjectId(),
      teacherId: item.targetId,
      aliases: [item.alias],
      defaultSubjectId: null,
      ...(user.orgId ? { orgId: user.orgId } : {}),
      createdAt: now,
      updatedAt: now,
      __v: 0,
    };
    await db.teacherprofiles.insertOne(row);
    profileOf.set(item.targetId, row);
    count(true, item.label);
  }

  const roomAdditions = additions('room');
  if (roomAdditions.length && roomSetting && savedRooms) {
    const rooms = savedRooms.rooms.map((room) => {
      const aliases = roomAdditions
        .filter((item) => item.targetId === String(room.number))
        .map((item) => item.alias);
      return aliases.length
        ? {
            ...room,
            aliases: [...new Set([...(room.aliases ?? []), ...aliases])],
          }
        : room;
    });
    // Guarded on the list that was read: a room saved meanwhile is not undone.
    const result = await db.appsettings.updateOne(
      { _id: roomSetting._id, updatedAt: roomSetting.updatedAt },
      { $set: { 'value.rooms': rooms, updatedAt: now } },
    );
    for (const item of roomAdditions)
      count(result.matchedCount === 1, item.label);
  }

  log(`\nWrote ${written} short name(s).`);
  if (skipped.length)
    log(`Skipped, changed meanwhile (run again): ${skipped.join(', ')}`);
  return { plan, written, skipped };
}

// ── Command line ────────────────────────────────────────────────────────────

const PLATFORM_DATABASES = new Set(['abhigyangurukul_console']);

function arg(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index > -1 ? (process.argv[index + 1] ?? null) : null;
}

async function main() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('dotenv').config();

  const apply = process.argv.includes('--apply');
  const database = (arg('--database') || '').trim();
  const orgId = (arg('--org-id') || '').trim() || null;
  const uriEnv = (arg('--uri-env') || 'MONGO_URI').trim();
  const uri = (process.env[uriEnv] || '').trim();

  const refusal = !database
    ? 'Refusing to guess a database: pass --database <name>. Without --apply nothing is written.'
    : PLATFORM_DATABASES.has(database.toLowerCase()) && !orgId
      ? `"${database}" holds many organizations. Add --org-id <id>.`
      : !uri
        ? `${uriEnv} is not set.`
        : apply &&
            PROTECTED_DATABASES.has(database.toLowerCase()) &&
            !process.argv.includes('--production')
          ? `"${database}" is a production database. Add --production to write to it (run without --apply first).`
          : null;
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }

  console.log(
    `Timetable short names — ${apply ? 'APPLY (writes)' : 'DRY RUN (nothing is written)'}`,
  );
  console.log(`  host       ${describeUri(uri)?.host ?? redactUri(uri)}`);
  console.log(`  database   ${database}\n`);

  const client = await connect(uri);
  try {
    const db = client.db(database);
    await runAliasSeed(
      {
        batches: db.collection('batches'),
        users: db.collection('users'),
        teacherprofiles: db.collection('teacherprofiles'),
        appsettings: db.collection('appsettings'),
        orgrooms: db.collection('orgrooms'),
        subjects: db.collection('subjects'),
      },
      { apply, orgId },
    );
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
