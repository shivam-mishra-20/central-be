/**
 * What scripts/schedule-datekey-backfill.ts would change, decided per row.
 * Pure: no database, so every rule is unit-tested
 * (src/scripts/verify_datekey_backfill.ts).
 *
 * A custom (daily) row needs a `dateKey`, the IST day it is on. For rows
 * written before the field existed it is taken from `date`, but only where
 * that is certain:
 *
 *   `date` exactly 00:00:00.000 UTC  → its UTC date, which is also its IST
 *                                      date. Written by every path that sent
 *                                      "YYYY-MM-DD". Set.
 *   `date` with any time of day      → NOT set. Listed for review with both
 *                                      readings (IST and UTC): a device's
 *                                      local midnight in India (18:30Z the day
 *                                      before) means the IST date, but other
 *                                      writers cannot be ruled out.
 *   no usable `date`                 → listed.
 *
 * Rows that already have a `dateKey` are left alone; one that is not a real
 * date, or that names a different day than its `date`, is listed.
 */

import {
  isDateKey,
  isUtcMidnight,
  toDateKey,
  utcDateKey,
} from '../../utils/istDate';

export interface BackfillRow {
  _id: unknown;
  orgId?: unknown;
  scheduleType?: unknown;
  date?: unknown;
  dateKey?: unknown;
  isActive?: unknown;
}

export interface PlannedSet {
  id: string;
  orgId: string | null;
  /** The exact stored `date`, used as a guard when writing. */
  date: Date;
  dateKey: string;
}

export interface ReviewItem {
  id: string;
  orgId: string | null;
  isActive: boolean;
  date: string | null;
  dateKey: string | null;
  /** The IST day `date` falls on (what the transitional reader assumes). */
  istDateKey: string | null;
  /** The UTC day of `date`. */
  utcDateKey: string | null;
  reason: string;
}

export type RowDecision =
  | { kind: 'already' }
  | { kind: 'set'; set: PlannedSet }
  | { kind: 'review'; review: ReviewItem }
  | { kind: 'skip' };

export interface OrgCounts {
  scanned: number;
  alreadySet: number;
  toSet: number;
  review: number;
}

export interface BackfillPlan {
  scanned: number;
  alreadySet: number;
  toSet: PlannedSet[];
  review: ReviewItem[];
  byOrg: Record<string, OrgCounts>;
}

export const REVIEW_REASONS = {
  noDate: 'no usable date',
  timeOfDay:
    'date carries a time of day (not 00:00 UTC), so its day is not certain',
  badKey: 'dateKey is not a real YYYY-MM-DD date',
  disagree: 'dateKey and date name different days',
} as const;

function asDate(value: unknown): Date | null {
  if (value === undefined || value === null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date;
}

function orgOf(row: BackfillRow): string | null {
  return row.orgId === undefined || row.orgId === null
    ? null
    : String(row.orgId);
}

/** The decision for one stored row. Rows that are not `custom` are skipped. */
export function planRow(row: BackfillRow): RowDecision {
  if (row.scheduleType !== 'custom') return { kind: 'skip' };

  const date = asDate(row.date);
  const hasKey =
    row.dateKey !== undefined && row.dateKey !== null && row.dateKey !== '';
  const review = (reason: string): RowDecision => ({
    kind: 'review',
    review: {
      id: String(row._id),
      orgId: orgOf(row),
      isActive: row.isActive !== false,
      date: date
        ? date.toISOString()
        : row.date === undefined || row.date === null
          ? null
          : String(row.date),
      dateKey: hasKey ? String(row.dateKey) : null,
      istDateKey: date ? toDateKey(date) : null,
      utcDateKey: date ? utcDateKey(date) : null,
      reason,
    },
  });

  if (hasKey) {
    if (!isDateKey(row.dateKey)) return review(REVIEW_REASONS.badKey);
    // A dateKey that names the day its `date` is read as (IST) is consistent.
    if (date && toDateKey(date) !== row.dateKey)
      return review(REVIEW_REASONS.disagree);
    return { kind: 'already' };
  }

  if (!date) return review(REVIEW_REASONS.noDate);
  if (!isUtcMidnight(date)) return review(REVIEW_REASONS.timeOfDay);
  return {
    kind: 'set',
    set: {
      id: String(row._id),
      orgId: orgOf(row),
      date,
      dateKey: utcDateKey(date),
    },
  };
}

/** The plan for a set of rows, with counts per organization ("(none)" for rows without one). */
export function planDateKeyBackfill(rows: Iterable<BackfillRow>): BackfillPlan {
  const plan: BackfillPlan = {
    scanned: 0,
    alreadySet: 0,
    toSet: [],
    review: [],
    byOrg: {},
  };
  for (const row of rows) {
    const decision = planRow(row);
    if (decision.kind === 'skip') continue;
    plan.scanned += 1;
    const org = orgOf(row) ?? '(none)';
    const counts = (plan.byOrg[org] ??= {
      scanned: 0,
      alreadySet: 0,
      toSet: 0,
      review: 0,
    });
    counts.scanned += 1;
    if (decision.kind === 'already') {
      plan.alreadySet += 1;
      counts.alreadySet += 1;
    } else if (decision.kind === 'set') {
      plan.toSet.push(decision.set);
      counts.toSet += 1;
    } else {
      plan.review.push(decision.review);
      counts.review += 1;
    }
  }
  return plan;
}
