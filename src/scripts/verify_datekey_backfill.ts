/**
 * Regression checks for the dateKey backfill planner
 * (`services/schedule/dateKeyBackfillPlan.ts`), which decides what
 * scripts/schedule-datekey-backfill.ts writes.
 *
 *     npm run verify:datekey-backfill
 *
 * No database. The rule under test: a `dateKey` is written only where the
 * stored `date` makes the day certain (exactly 00:00 UTC); every other row is
 * listed for a person to decide, never guessed.
 */
import {
  REVIEW_REASONS,
  type BackfillRow,
  planDateKeyBackfill,
  planRow,
} from '../services/schedule/dateKeyBackfillPlan';

let failures = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures += 1;
    console.log(`FAIL  ${name}\n      expected ${e}\n      actual   ${a}`);
  } else {
    console.log(`ok    ${name}`);
  }
}

const custom = (over: Partial<BackfillRow>): BackfillRow => ({
  _id: 'x',
  orgId: 'org-1',
  scheduleType: 'custom',
  isActive: true,
  ...over,
});
const kind = (row: BackfillRow) => planRow(row).kind;
const reason = (row: BackfillRow) => {
  const decision = planRow(row);
  return decision.kind === 'review' ? decision.review.reason : null;
};

// ── One row at a time ───────────────────────────────────────────────────────
check(
  'regular rows are skipped',
  kind({ _id: 'r', scheduleType: 'regular' }),
  'skip',
);

const utcMidnight = planRow(
  custom({ date: new Date('2026-12-16T00:00:00.000Z') }),
);
check('UTC midnight → set', utcMidnight.kind, 'set');
check(
  'UTC midnight → that date',
  utcMidnight.kind === 'set' ? utcMidnight.set.dateKey : null,
  '2026-12-16',
);
check(
  'year end at UTC midnight → that date',
  (() => {
    const d = planRow(custom({ date: new Date('2026-12-31T00:00:00.000Z') }));
    return d.kind === 'set' ? d.set.dateKey : null;
  })(),
  '2026-12-31',
);
check(
  'a date stored as a string still reads',
  kind(custom({ date: '2026-12-16T00:00:00.000Z' })),
  'set',
);

const deviceMidnight = planRow(
  custom({ _id: 'dev', date: new Date('2026-12-15T18:30:00.000Z') }),
);
check(
  'device midnight in India (18:30Z) → review, not guessed',
  deviceMidnight.kind,
  'review',
);
check(
  '…listed with both readings',
  deviceMidnight.kind === 'review'
    ? [
        deviceMidnight.review.istDateKey,
        deviceMidnight.review.utcDateKey,
        deviceMidnight.review.reason,
      ]
    : null,
  ['2026-12-16', '2026-12-15', REVIEW_REASONS.timeOfDay],
);
check(
  '1 ms past UTC midnight → review',
  reason(custom({ date: new Date('2026-12-16T00:00:00.001Z') })),
  REVIEW_REASONS.timeOfDay,
);
check('no date → review', reason(custom({})), REVIEW_REASONS.noDate);
check(
  'unreadable date → review',
  reason(custom({ date: 'not a date' })),
  REVIEW_REASONS.noDate,
);

check(
  'has a matching dateKey → already',
  kind(
    custom({ dateKey: '2026-12-16', date: new Date('2026-12-16T00:00:00Z') }),
  ),
  'already',
);
check(
  'dateKey matching the IST day of an 18:30Z date → already',
  kind(
    custom({ dateKey: '2026-12-16', date: new Date('2026-12-15T18:30:00Z') }),
  ),
  'already',
);
check(
  'dateKey with no date → already',
  kind(custom({ dateKey: '2026-12-16' })),
  'already',
);
check(
  'dateKey naming another day → review',
  reason(
    custom({ dateKey: '2026-12-17', date: new Date('2026-12-16T00:00:00Z') }),
  ),
  REVIEW_REASONS.disagree,
);
check(
  'impossible dateKey → review',
  reason(
    custom({ dateKey: '2026-02-30', date: new Date('2026-02-28T00:00:00Z') }),
  ),
  REVIEW_REASONS.badKey,
);
check(
  'inactive rows are planned too (history reads them)',
  kind(custom({ isActive: false, date: new Date('2026-12-16T00:00:00Z') })),
  'set',
);
check(
  'review keeps active flag',
  (() => {
    const d = planRow(
      custom({ isActive: false, date: new Date('2026-12-15T18:30:00Z') }),
    );
    return d.kind === 'review' ? d.review.isActive : null;
  })(),
  false,
);

// ── A whole collection ──────────────────────────────────────────────────────
const weeklyRow: BackfillRow = {
  _id: 'f',
  orgId: 'org-1',
  scheduleType: 'regular',
};
const plan = planDateKeyBackfill([
  {
    _id: 'a',
    orgId: 'org-1',
    scheduleType: 'custom',
    date: new Date('2026-12-16T00:00:00Z'),
  },
  {
    _id: 'b',
    orgId: 'org-1',
    scheduleType: 'custom',
    date: new Date('2026-12-15T18:30:00Z'),
  },
  {
    _id: 'c',
    orgId: 'org-1',
    scheduleType: 'custom',
    dateKey: '2026-12-16',
    date: new Date('2026-12-16T00:00:00Z'),
  },
  {
    _id: 'd',
    orgId: 'org-2',
    scheduleType: 'custom',
    date: new Date('2026-12-17T00:00:00Z'),
  },
  { _id: 'e', scheduleType: 'custom', date: new Date('2026-12-18T00:00:00Z') },
  weeklyRow,
]);
check(
  'totals',
  [plan.scanned, plan.alreadySet, plan.toSet.length, plan.review.length],
  [5, 1, 3, 1],
);
check(
  'what is set',
  plan.toSet.map((s) => [s.id, s.dateKey]),
  [
    ['a', '2026-12-16'],
    ['d', '2026-12-17'],
    ['e', '2026-12-18'],
  ],
);
check(
  'what is listed',
  plan.review.map((r) => r.id),
  ['b'],
);
check('per organization, rows without one shown as (none)', plan.byOrg, {
  'org-1': { scanned: 3, alreadySet: 1, toSet: 1, review: 1 },
  'org-2': { scanned: 1, alreadySet: 0, toSet: 1, review: 0 },
  '(none)': { scanned: 1, alreadySet: 0, toSet: 1, review: 0 },
});
check(
  'the write guard keeps the exact stored date',
  plan.toSet[0].date.toISOString(),
  '2026-12-16T00:00:00.000Z',
);

if (failures > 0) {
  console.log(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll dateKey backfill planner checks passed.');
