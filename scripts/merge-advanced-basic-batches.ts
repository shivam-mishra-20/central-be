/**
 * Fold the existing system's "Advanced" and "Basic" batches into
 * "Advanced/Basic" — once, when a person runs this.
 *
 * Until schedule-import phase 2 this merge ran inside every read of the batch
 * list (GET /api/schedule/batches, the sign-up and student-form pickers, ...),
 * so GET requests created, renamed and deleted batches. Reads are now
 * read-only; a newly created "Advanced" or "Basic" batch stays as it is until
 * this script is run.
 *
 * DRY RUN BY DEFAULT: without --apply it connects, reads, prints what it would
 * change and writes nothing. The rule is in src/services/batchMergePlan.ts:
 *   - "Advanced", "Basic" and "Advanced/Basic" (any case or spacing) of ONE
 *     organization are related; the target keeps or is created with the union
 *     of their classes and is the default batch if any of them was;
 *   - students (users.batch) and classes (schedules.batch, and each
 *     schedules.batches list) on "Advanced" or "Basic" move to "Advanced/Basic";
 *   - "Advanced" and "Basic" are deleted, last.
 * A group it cannot merge safely is listed for review and left alone.
 *
 * SCOPE: by default only rows with NO organization — the existing system's own
 * data. --org-id <id> merges that one organization's rows instead. Batches of
 * any other organization are counted and printed, never touched. The platform
 * database is refused outright: the platform never merges an organization's
 * batches.
 *
 * IDEMPOTENT: re-running after --apply plans nothing. Each write is guarded on
 * the value it replaces, so a row edited meanwhile is left alone.
 *
 * ── Usage ───────────────────────────────────────────────────────────────────
 * Connection: MONGO_URI (as the application), or --uri-env <VAR>. The database
 * name must be typed; nothing is guessed.
 *
 *   npx ts-node --transpile-only scripts/merge-advanced-basic-batches.ts --database <name>
 *   npx ts-node --transpile-only scripts/merge-advanced-basic-batches.ts --database <name> --apply
 *   npx ts-node --transpile-only scripts/merge-advanced-basic-batches.ts --database <name> --org-id <orgId>
 *
 * Writing to the production database (abhigyangurukul) also needs --production.
 *
 * ── Undo ────────────────────────────────────────────────────────────────────
 * The dry run prints every batch it would delete, with its classes and default
 * flag, and how many students and classes it would move. Keep that output: it
 * is what you need to recreate the batches and move people back by hand.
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
  LEGACY_BATCH_MERGE_RULES,
  mergedBatchList,
  normalizeBatchLabel,
  planBatchMerge,
  type BatchMergePlan,
  type BatchMergeStep,
  type MergeBatchRow,
} from '../src/services/batchMergePlan';

type Doc = Record<string, any>;

/** The part of a MongoDB driver collection this script uses. */
export interface MergeCollection {
  find(
    filter: Doc,
    options?: { projection?: Doc },
  ): { toArray(): Promise<Doc[]> };
  countDocuments(filter: Doc): Promise<number>;
  updateOne(
    filter: Doc,
    update: Doc,
  ): Promise<{ matchedCount: number; modifiedCount: number }>;
  updateMany(filter: Doc, update: Doc): Promise<{ modifiedCount: number }>;
  deleteMany(filter: Doc): Promise<{ deletedCount: number }>;
  insertOne(doc: Doc): Promise<unknown>;
}

export interface MergeCollections {
  batches: MergeCollection;
  users: MergeCollection;
  schedules: MergeCollection;
}

export interface MergeOptions {
  apply: boolean;
  /** One organization's rows; null for rows with no organization. */
  orgId: string | null;
  log?: (line: string) => void;
}

export interface StepResult {
  step: BatchMergeStep;
  users: number;
  schedulesBatch: number;
  schedulesList: number;
  /** Set with --apply. */
  written?: {
    target: 'updated' | 'created' | 'skipped';
    users: number;
    schedulesBatch: number;
    schedulesList: number;
    batchesDeleted: number;
    note?: string;
  };
}

export interface MergeSummary {
  plan: BatchMergePlan;
  /** Related batches that belong to another organization: listed, never touched. */
  elsewhere: Array<{ org: string | null; names: string[] }>;
  results: StepResult[];
}

const orgKeyOf = (orgId: unknown): string | null =>
  orgId === undefined || orgId === null || orgId === '' ? null : String(orgId);

/** Rows of one organization, or of none. */
export function scopeFilter(orgId: string | null): Doc {
  if (!orgId) return { orgId: { $in: [null, ''] } };
  const values: unknown[] = [orgId];
  if (mongo.ObjectId.isValid(orgId)) values.push(new mongo.ObjectId(orgId));
  return { orgId: { $in: values } };
}

export async function runBatchMerge(
  db: MergeCollections,
  options: MergeOptions,
): Promise<MergeSummary> {
  const log = options.log ?? ((line: string) => console.log(line));
  const scope = scopeFilter(options.orgId);
  const now = new Date();

  const all = (await db.batches
    .find(
      {},
      {
        projection: { _id: 1, name: 1, classLevels: 1, isDefault: 1, orgId: 1 },
      },
    )
    .toArray()) as MergeBatchRow[];
  const inScope = all.filter(
    (row) => orgKeyOf(row.orgId) === (options.orgId || null),
  );

  const ruleLabels = new Set(
    LEGACY_BATCH_MERGE_RULES.flatMap((rule) => [...rule.merge, rule.into]).map(
      (name) => normalizeBatchLabel(name),
    ),
  );
  const elsewhereByOrg = new Map<string | null, string[]>();
  for (const row of all) {
    if (
      inScope.includes(row) ||
      !ruleLabels.has(normalizeBatchLabel(String(row.name ?? '')))
    )
      continue;
    const org = orgKeyOf(row.orgId);
    elsewhereByOrg.set(org, [
      ...(elsewhereByOrg.get(org) ?? []),
      String(row.name ?? ''),
    ]);
  }
  const elsewhere = [...elsewhereByOrg.entries()].map(([org, names]) => ({
    org,
    names,
  }));

  const plan = planBatchMerge(inScope);
  log(
    `Batches scanned: ${all.length} in the database, ${inScope.length} in scope (${options.orgId ? `organization ${options.orgId}` : 'rows with no organization'})`,
  );
  log(
    `  merges ${options.apply ? 'to apply' : 'planned'}: ${plan.steps.length}   need review (not changed): ${plan.review.length}`,
  );
  if (elsewhere.length) {
    log(
      '\nOther organizations with Advanced / Basic batches — NOT touched (use --org-id to merge one):',
    );
    for (const item of elsewhere)
      log(`  ${item.org ?? '(none)'}  ${item.names.join(', ')}`);
  }

  const results: StepResult[] = [];
  for (const step of plan.steps) {
    const members = { ...scope, batch: { $in: step.removeNames } };
    const listRows = await db.schedules
      .find(
        { ...scope, batches: { $in: step.removeNames } },
        { projection: { _id: 1, batches: 1 } },
      )
      .toArray();
    const listMoves = listRows
      .map((row) => ({
        id: row._id,
        before: row.batches,
        after: mergedBatchList(row.batches, step.removeNames, step.target),
      }))
      .filter(
        (move): move is { id: unknown; before: string[]; after: string[] } =>
          move.after !== null,
      );
    const result: StepResult = {
      step,
      users: await db.users.countDocuments(members),
      schedulesBatch: await db.schedules.countDocuments(members),
      schedulesList: listMoves.length,
    };
    results.push(result);

    const fmt = (b: {
      name: string;
      classLevels: string[];
      isDefault: boolean;
    }) =>
      `"${b.name}" (classes ${b.classLevels.join(', ') || 'none'}${b.isDefault ? ', default' : ''})`;
    log(`\nOrganization ${step.org ?? '(none)'}:`);
    log(`  ${step.remove.map(fmt).join(' + ')}`);
    log(
      `    → "${step.target}" ${step.keep ? `(existing batch ${String(step.keep.id)}, was ${fmt(step.keep)})` : '(new batch)'}` +
        ` with classes ${step.classLevels.join(', ')}${step.isDefault ? ', default' : ''}`,
    );
    log(
      `  ${options.apply ? 'moving' : 'would move'}: ${result.users} user(s) · ${result.schedulesBatch} class(es) by batch · ${result.schedulesList} class(es) listing it in batches`,
    );
    log(
      `  ${options.apply ? 'deleting' : 'would delete'}: ${step.remove.map((b) => `${String(b.id)} "${b.name}"`).join(', ')}`,
    );
    if (step.unknownClassLevels.length) {
      log(
        `  not classes of this system, left off the merged batch: ${step.unknownClassLevels.join(', ')}`,
      );
    }

    if (!options.apply) continue;

    // 1. The target first: a crash after this leaves the sources in place, and
    //    a re-run plans the same merge again.
    let target: 'updated' | 'created' | 'skipped' = 'skipped';
    let note: string | undefined;
    if (step.keep) {
      const r = await db.batches.updateOne(
        { _id: step.keep.id, name: step.keep.name },
        {
          $set: {
            name: step.target,
            classLevels: step.classLevels,
            isDefault: step.isDefault,
            updatedAt: now,
          },
        },
      );
      if (r.matchedCount === 1) target = 'updated';
      else note = `"${step.keep.name}" was renamed or deleted meanwhile`;
    } else {
      try {
        await db.batches.insertOne({
          name: step.target,
          classLevels: step.classLevels,
          isDefault: step.isDefault,
          ...(step.orgId !== null &&
          step.orgId !== undefined &&
          step.orgId !== ''
            ? { orgId: step.orgId }
            : {}),
          createdAt: now,
          updatedAt: now,
          __v: 0,
        });
        target = 'created';
      } catch (error: any) {
        note = `could not create "${step.target}": ${error?.message ?? error}`;
      }
    }
    if (target === 'skipped') {
      result.written = {
        target,
        users: 0,
        schedulesBatch: 0,
        schedulesList: 0,
        batchesDeleted: 0,
        note,
      };
      log(
        `  SKIPPED — ${note}. Nothing else was written for this organization; run the dry run again.`,
      );
      continue;
    }

    // 2. Members, then 3. the source batches, last.
    const users = await db.users.updateMany(members, {
      $set: { batch: step.target, updatedAt: now },
    });
    const schedulesBatch = await db.schedules.updateMany(members, {
      $set: { batch: step.target, updatedAt: now },
    });
    let schedulesList = 0;
    for (const move of listMoves) {
      const r = await db.schedules.updateOne(
        { _id: move.id, batches: move.before },
        { $set: { batches: move.after, updatedAt: now } },
      );
      schedulesList += r.modifiedCount;
    }
    const deleted = await db.batches.deleteMany({
      ...scope,
      _id: { $in: step.remove.map((b) => b.id) },
      name: { $in: step.removeNames },
    });
    result.written = {
      target,
      users: users.modifiedCount,
      schedulesBatch: schedulesBatch.modifiedCount,
      schedulesList,
      batchesDeleted: deleted.deletedCount,
    };
    log(
      `  wrote: "${step.target}" ${target}; moved ${users.modifiedCount} user(s), ${schedulesBatch.modifiedCount} class(es) by batch, ` +
        `${schedulesList} batches list(s); deleted ${deleted.deletedCount} batch(es)`,
    );
  }

  if (plan.review.length) {
    log(`\nTo review — NOT changed (${plan.review.length}):`);
    for (const item of plan.review) {
      log(
        `  organization ${item.org ?? '(none)'}  ${item.batches.map((n) => `"${n}"`).join(', ')}: ${item.reason}`,
      );
    }
  }
  if (!plan.steps.length) log('\nNothing to merge.');
  else if (!options.apply)
    log('\nDRY RUN — nothing was written. Re-run with --apply to write.');

  return { plan, elsewhere, results };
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
  const production = process.argv.includes('--production');
  const database = (arg('--database') || '').trim();
  const orgId = (arg('--org-id') || '').trim() || null;
  const uriEnv = (arg('--uri-env') || 'MONGO_URI').trim();
  const uri = (process.env[uriEnv] || '').trim();

  if (!database) {
    console.error(
      'Refusing to guess a database: pass --database <name>. Without --apply nothing is written.',
    );
    process.exit(2);
  }
  if (PLATFORM_DATABASES.has(database.toLowerCase())) {
    console.error(
      `"${database}" is the platform database. This merge is the existing system's rule; the platform never merges an organization's batches.`,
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
    `Advanced + Basic batch merge — ${apply ? 'APPLY (writes)' : 'DRY RUN (nothing is written)'}`,
  );
  console.log(`  host       ${describeUri(uri)?.host ?? redactUri(uri)}`);
  console.log(`  database   ${database}\n`);

  const client = await connect(uri);
  try {
    const db = client.db(database);
    await runBatchMerge(
      {
        batches: db.collection('batches'),
        users: db.collection('users'),
        schedules: db.collection('schedules'),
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
