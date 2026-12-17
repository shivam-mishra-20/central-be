/**
 * The one-off Advanced + Basic batch merge (schedule-import phase 2, task 6).
 *
 * The merge used to run inside every GET of the batch list. It is now
 * scripts/merge-advanced-basic-batches.ts, dry run by default. This suite
 * checks the plan (src/services/batchMergePlan.ts), then runs the script's
 * runner over in-memory driver collections: a dry run writes nothing, --apply
 * writes exactly the plan, a re-run plans nothing, other organizations are
 * never touched, and a row edited meanwhile is left alone. Last, the command
 * line refuses the platform database, a missing --database, and a write to
 * production without --production — each before any connection is made.
 *
 *   npx ts-node --transpile-only scripts/safety/batch-merge-script.test.ts
 */

// Stored rows are untyped documents.
/* eslint-disable @typescript-eslint/no-explicit-any */

import { check, finish, section } from './scheduleRouteHarness'; // first
import { spawnSync } from 'child_process';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import { memoryCollection } from './memoryModels';
import {
  mergedBatchList,
  planBatchMerge,
} from '../../src/services/batchMergePlan';
import {
  runBatchMerge,
  type MergeCollections,
} from '../merge-advanced-basic-batches';

const oid = () => new mongoose.Types.ObjectId();
const j = (v: unknown) => JSON.stringify(v);

function planner() {
  section('The plan');
  const adv = {
    _id: oid(),
    name: 'Advanced',
    classLevels: ['11'],
    isDefault: false,
  };
  const basic = {
    _id: oid(),
    name: 'Basic',
    classLevels: ['12'],
    isDefault: true,
  };
  const morning = {
    _id: oid(),
    name: 'Morning',
    classLevels: ['12'],
    isDefault: false,
  };
  let plan = planBatchMerge([morning, basic, adv]);
  const step = plan.steps[0];
  check(
    'Advanced (11) + Basic (12, default) → one new "Advanced/Basic"',
    plan.steps.length === 1 &&
      step.keep === null &&
      step.target === 'Advanced/Basic',
    j(plan),
  );
  check(
    '…with classes 11, 12 in class order, and the default flag',
    j(step?.classLevels) === j(['11', '12']) && step?.isDefault === true,
    j(step),
  );
  check(
    '…removing Advanced and Basic, and only them',
    j(step?.remove.map((b) => b.id)) === j([basic._id, adv._id]) &&
      j(step?.removeNames) === j(['Basic', 'Advanced']),
    j(step?.remove),
  );

  const existing = {
    _id: oid(),
    name: 'advanced/basic',
    classLevels: ['Class 10'],
    isDefault: false,
  };
  const loud = {
    _id: oid(),
    name: 'ADVANCED ',
    classLevels: ['11'],
    isDefault: false,
  };
  plan = planBatchMerge([loud, existing]);
  check(
    'an existing "advanced/basic" is kept (any case), and "ADVANCED " is folded into it',
    plan.steps.length === 1 &&
      String(plan.steps[0].keep?.id) === String(existing._id) &&
      j(plan.steps[0].removeNames) === j(['ADVANCED ']),
    j(plan),
  );
  check(
    '…with both classes, the "Class 10" spelling read as 10',
    j(plan.steps[0]?.classLevels) === j(['10', '11']),
    j(plan.steps[0]?.classLevels),
  );

  const orgA = oid();
  const orgB = oid();
  plan = planBatchMerge([
    { _id: oid(), name: 'Advanced', classLevels: ['11'], orgId: orgA },
    { _id: oid(), name: 'Basic', classLevels: ['12'], orgId: orgB },
  ]);
  check(
    'two organizations are two merges, never one',
    plan.steps.length === 2 &&
      plan.steps.every((s) => s.remove.length === 1) &&
      new Set(plan.steps.map((s) => s.org)).size === 2,
    j(plan.steps.map((s) => [s.org, s.removeNames])),
  );
  check(
    '…each keeping its own organization',
    plan.steps.every((s) => String(s.orgId) === s.org),
    j(plan.steps.map((s) => [s.org, String(s.orgId)])),
  );

  check(
    'after a merge there is nothing left to plan',
    planBatchMerge([
      {
        _id: oid(),
        name: 'Advanced/Basic',
        classLevels: ['11', '12'],
        isDefault: true,
      },
    ]).steps.length === 0,
  );
  const quiet = planBatchMerge([morning]);
  check(
    'no Advanced or Basic: nothing planned, nothing to review',
    quiet.steps.length === 0 && quiet.review.length === 0,
  );

  plan = planBatchMerge([
    { _id: oid(), name: 'Advanced', classLevels: ['11', 'Dropper'] },
  ]);
  check(
    'a class the system does not know is listed, not silently kept or lost',
    j(plan.steps[0]?.classLevels) === j(['11']) &&
      j(plan.steps[0]?.unknownClassLevels) === j(['Dropper']),
    j(plan.steps[0]),
  );
  plan = planBatchMerge([
    { _id: oid(), name: 'Basic', classLevels: ['Dropper'] },
  ]);
  check(
    'no known class at all: left for review',
    plan.steps.length === 0 && plan.review.length === 1,
    j(plan),
  );
  plan = planBatchMerge([
    { _id: oid(), name: 'Advanced/Basic', classLevels: ['11'] },
    { _id: oid(), name: 'advanced / basic', classLevels: ['12'] },
    { _id: oid(), name: 'Advanced', classLevels: ['11'] },
  ]);
  check(
    'two batches named like the target: left for review',
    plan.steps.length === 0 &&
      /more than one/.test(plan.review[0]?.reason ?? ''),
    j(plan.review),
  );

  check(
    'a class list: each name replaced once, others kept',
    j(
      mergedBatchList(
        ['Advanced', 'Morning', 'Basic'],
        ['Advanced', 'Basic'],
        'Advanced/Basic',
      ),
    ) === j(['Advanced/Basic', 'Morning']),
  );
  check(
    'a list naming neither (or no list) is not touched',
    mergedBatchList(['Morning'], ['Advanced', 'Basic'], 'Advanced/Basic') ===
      null && mergedBatchList(undefined, ['Advanced'], 'X') === null,
  );
}

function fixture() {
  const orgX = oid();
  const batches = memoryCollection([
    { _id: oid(), name: 'Advanced', classLevels: ['11'], isDefault: false },
    { _id: oid(), name: 'Basic', classLevels: ['12'], isDefault: true },
    { _id: oid(), name: 'Morning', classLevels: ['12'], isDefault: false },
    {
      _id: oid(),
      name: 'Advanced',
      classLevels: ['9'],
      isDefault: false,
      orgId: orgX,
    },
  ]);
  const users = memoryCollection([
    { _id: oid(), name: 's1', batch: 'Basic' },
    { _id: oid(), name: 's2', batch: 'Advanced' },
    { _id: oid(), name: 's3', batch: 'Morning' },
    { _id: oid(), name: 'x1', batch: 'Advanced', orgId: orgX },
  ]);
  const schedules = memoryCollection([
    {
      _id: oid(),
      title: 'c1',
      batch: 'Advanced',
      batches: ['Advanced', 'Basic', 'Morning'],
    },
    { _id: oid(), title: 'c2', batch: 'Morning', batches: ['Morning'] },
    {
      _id: oid(),
      title: 'x1',
      batch: 'Advanced',
      batches: ['Advanced'],
      orgId: orgX,
    },
  ]);
  const db: MergeCollections = { batches, users, schedules };
  const snapshot = () =>
    j({ b: batches.rows, u: users.rows, s: schedules.rows });
  const by = (rows: any[], key: string, value: string, org?: unknown) =>
    rows.find(
      (r) => r[key] === value && String(r.orgId ?? '') === String(org ?? ''),
    );
  return { db, batches, users, schedules, orgX, snapshot, by };
}

async function runner() {
  const quiet = () => undefined;
  const f = fixture();

  section('Dry run (the default)');
  const before = f.snapshot();
  const lines: string[] = [];
  let summary = await runBatchMerge(f.db, {
    apply: false,
    orgId: null,
    log: (l) => lines.push(l),
  });
  check('writes nothing', f.snapshot() === before);
  check(
    'reports the merge with what it would move: 2 users, 1 class by batch, 1 batches list',
    summary.results.length === 1 &&
      summary.results[0].users === 2 &&
      summary.results[0].schedulesBatch === 1 &&
      summary.results[0].schedulesList === 1,
    j(summary.results.map((r) => [r.users, r.schedulesBatch, r.schedulesList])),
  );
  check(
    'lists the other organization\'s "Advanced" as not touched',
    summary.elsewhere.length === 1 &&
      summary.elsewhere[0].org === String(f.orgX),
    j(summary.elsewhere),
  );
  check(
    'says it was a dry run',
    lines.some((l) => l.includes('DRY RUN')),
    lines.slice(-2).join(' | '),
  );

  section('--apply');
  summary = await runBatchMerge(f.db, { apply: true, orgId: null, log: quiet });
  const merged = f.by(f.batches.rows, 'name', 'Advanced/Basic');
  check(
    '"Advanced/Basic" exists with classes 11, 12 and the default flag, and no organization',
    merged &&
      j(merged.classLevels) === j(['11', '12']) &&
      merged.isDefault === true &&
      !('orgId' in merged),
    j(merged),
  );
  check(
    '"Advanced" and "Basic" (no organization) are gone; "Morning" is untouched',
    !f.by(f.batches.rows, 'name', 'Advanced') &&
      !f.by(f.batches.rows, 'name', 'Basic') &&
      f.by(f.batches.rows, 'name', 'Morning')?.isDefault === false,
  );
  check(
    'students s1 and s2 moved to "Advanced/Basic"; s3 still in Morning',
    f.users.rows
      .filter((u) => u.batch === 'Advanced/Basic')
      .map((u) => u.name)
      .sort()
      .join() === 's1,s2' &&
      f.by(f.users.rows, 'name', 's3')?.batch === 'Morning',
  );
  const c1 = f.by(f.schedules.rows, 'title', 'c1');
  check(
    'class c1: batch and batches list moved, "Advanced/Basic" listed once',
    c1?.batch === 'Advanced/Basic' &&
      j(c1?.batches) === j(['Advanced/Basic', 'Morning']),
    j(c1),
  );
  check(
    'class c2 (Morning) untouched',
    j(f.by(f.schedules.rows, 'title', 'c2')?.batches) === j(['Morning']),
  );
  check(
    'the other organization: its batch, student and class are untouched',
    f.by(f.batches.rows, 'name', 'Advanced', f.orgX) !== undefined &&
      f.by(f.users.rows, 'name', 'x1', f.orgX)?.batch === 'Advanced' &&
      f.by(f.schedules.rows, 'title', 'x1', f.orgX)?.batch === 'Advanced',
  );
  check(
    'reports what it wrote',
    j(summary.results[0]?.written) ===
      j({
        target: 'created',
        users: 2,
        schedulesBatch: 1,
        schedulesList: 1,
        batchesDeleted: 2,
      }),
    j(summary.results[0]?.written),
  );

  section('Running it again');
  const after = f.snapshot();
  summary = await runBatchMerge(f.db, { apply: true, orgId: null, log: quiet });
  check(
    'plans nothing and writes nothing',
    summary.plan.steps.length === 0 && f.snapshot() === after,
  );

  section('--org-id');
  summary = await runBatchMerge(f.db, {
    apply: true,
    orgId: String(f.orgX),
    log: quiet,
  });
  const mergedX = f.by(f.batches.rows, 'name', 'Advanced/Basic', f.orgX);
  check(
    'merges that organization\'s "Advanced", keeping its orgId (same type)',
    mergedX &&
      mergedX.orgId instanceof mongoose.Types.ObjectId &&
      j(mergedX.classLevels) === j(['9']) &&
      !f.by(f.batches.rows, 'name', 'Advanced', f.orgX),
    j(mergedX),
  );
  check(
    '…and moves its student and class',
    f.by(f.users.rows, 'name', 'x1', f.orgX)?.batch === 'Advanced/Basic' &&
      f.by(f.schedules.rows, 'title', 'x1', f.orgX)?.batch === 'Advanced/Basic',
  );
  check(
    'the rows with no organization are as they were',
    f.batches.rows.filter((b) => !b.orgId).length === 2 &&
      summary.results.length === 1,
  );

  section('A row edited meanwhile');
  const g = fixture();
  g.batches.rows.push({
    _id: oid(),
    name: 'Advanced/Basic',
    classLevels: ['10'],
    isDefault: false,
  });
  const realUpdateOne = g.batches.updateOne;
  // Someone renames the kept batch between the plan and the write.
  g.db.batches = {
    ...g.batches,
    updateOne: async (filter: any, change: any) => {
      const row = g.batches.rows.find((r) => r.name === 'Advanced/Basic');
      if (row) row.name = 'Renamed';
      return realUpdateOne(filter, change);
    },
  };
  summary = await runBatchMerge(g.db, { apply: true, orgId: null, log: quiet });
  check(
    'the merge is skipped, saying why',
    summary.results[0]?.written?.target === 'skipped' &&
      /meanwhile/.test(summary.results[0]?.written?.note ?? ''),
    j(summary.results[0]?.written),
  );
  check(
    '…and nothing else was written: sources kept, nobody moved',
    !!g.by(g.batches.rows, 'name', 'Advanced') &&
      !!g.by(g.batches.rows, 'name', 'Basic') &&
      g.by(g.users.rows, 'name', 's1')?.batch === 'Basic',
  );
}

function commandLine() {
  section('Command line (exits before connecting)');
  const script = path.resolve(
    __dirname,
    '..',
    'merge-advanced-basic-batches.ts',
  );
  const tsNode = require.resolve('ts-node/dist/bin.js');
  const run = (args: string[]) => {
    // Run from an empty directory so dotenv finds no .env, and with a URI
    // that cannot be reached: none of these may get as far as connecting.
    const r = spawnSync(
      process.execPath,
      [tsNode, '--transpile-only', script, ...args],
      {
        cwd: os.tmpdir(),
        env: {
          PATH: process.env.PATH ?? '',
          SystemRoot: process.env.SystemRoot ?? '',
          MONGO_URI: 'mongodb://127.0.0.1:9/never',
        },
        encoding: 'utf8',
        timeout: 90_000,
      },
    );
    return { status: r.status, text: `${r.stdout}${r.stderr}` };
  };
  let r = run([]);
  check(
    'no --database → refused (exit 2)',
    r.status === 2 && /--database/.test(r.text),
    r.text.trim(),
  );
  r = run(['--database', 'abhigyangurukul_console']);
  check(
    'the platform database → refused (exit 2)',
    r.status === 2 && /platform/.test(r.text),
    r.text.trim(),
  );
  r = run(['--database', 'abhigyangurukul', '--apply']);
  check(
    'writing to production without --production → refused (exit 2)',
    r.status === 2 && /--production/.test(r.text),
    r.text.trim(),
  );
}

async function main() {
  planner();
  await runner();
  commandLine();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
