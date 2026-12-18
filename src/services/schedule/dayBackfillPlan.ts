/**
 * Dates with daily classes from before days were published as such: what
 * scripts/schedule-days-backfill.ts would record for each. Pure.
 *
 * The application does the same for a date the first time it is changed
 * (scheduleDays.ts, `standingOf`); this is for all of them at once, so that the
 * transitional half of classesForDate.ts can go.
 */

import type { IDaySource } from '../../models/ScheduleDay';
import type {
  DayAction,
  IChangeSummary,
} from '../../models/ScheduleDayVersion';
import { customRowDateKey } from './classesForDate';
import { dayRowOf, type DayRow } from './dayRows';

/** An active custom row, as stored. */
export interface LegacyRow {
  orgId?: unknown;
  dateKey?: unknown;
  date?: unknown;
  createdAt?: Date;
  createdBy?: unknown;
  [field: string]: unknown;
}

export interface KnownDay {
  orgId?: unknown;
  dateKey: string;
  status: string;
}

export interface DayToRecord {
  /** As stored, so that it is written back the same: absent stays absent. */
  orgId?: unknown;
  dateKey: string;
  /** The date already has a ScheduleDay holding a draft; it is updated, not added. */
  hasDraft: boolean;
  version: {
    rows: DayRow[];
    action: DayAction;
    source: IDaySource;
    summary: IChangeSummary;
    publishedAt: Date;
    publishedBy?: unknown;
  };
}

export interface DayBackfillPlan {
  toRecord: DayToRecord[];
  alreadyPublished: number;
  /** Rows with no usable date. Nobody is shown them on any date. */
  undated: number;
}

const keyOf = (orgId: unknown, dateKey: string) =>
  `${orgId ? String(orgId) : ''}|${dateKey}`;

export function planDayBackfill(
  rows: LegacyRow[],
  days: KnownDay[],
  now = new Date(),
): DayBackfillPlan {
  const known = new Map(days.map((d) => [keyOf(d.orgId, d.dateKey), d.status]));
  const byDay = new Map<string, { dateKey: string; rows: LegacyRow[] }>();
  let undated = 0;
  for (const row of rows) {
    const dateKey = customRowDateKey(row);
    if (!dateKey) {
      undated += 1;
      continue;
    }
    const key = keyOf(row.orgId, dateKey);
    const day = byDay.get(key) ?? { dateKey, rows: [] };
    day.rows.push(row);
    byDay.set(key, day);
  }

  const toRecord: DayToRecord[] = [];
  let alreadyPublished = 0;
  for (const [key, day] of byDay) {
    if (known.get(key) === 'published') {
      alreadyPublished += 1;
      continue;
    }
    const newest = day.rows.reduce((a, b) =>
      Number(a.createdAt ?? 0) >= Number(b.createdAt ?? 0) ? a : b,
    );
    toRecord.push({
      orgId: day.rows[0].orgId,
      dateKey: day.dateKey,
      hasDraft: known.has(key),
      version: {
        rows: day.rows.map(dayRowOf),
        action: 'existing',
        source: { type: dayRowOf(newest).source ?? 'manual' },
        summary: { added: day.rows.length, changed: 0, removed: 0 },
        publishedAt: newest.createdAt ?? now,
        publishedBy: newest.createdBy,
      },
    });
  }
  toRecord.sort((a, b) =>
    keyOf(a.orgId, a.dateKey).localeCompare(keyOf(b.orgId, b.dateKey)),
  );
  return { toRecord, alreadyPublished, undated };
}

/** What the writes below need of a MongoDB driver collection. */
interface DayCollection {
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
  updateOne(
    filter: Record<string, unknown>,
    change: Record<string, unknown>,
  ): Promise<unknown>;
}

/**
 * Record the planned dates. Each is looked up again first: one that was
 * published meanwhile is left alone, so running this twice does nothing more.
 */
export async function recordDays(
  toRecord: DayToRecord[],
  days: DayCollection,
  versions: DayCollection,
  now = new Date(),
): Promise<number> {
  let written = 0;
  for (const { orgId, dateKey, version } of toRecord) {
    const which = { orgId: orgId ?? null, dateKey };
    if (await days.countDocuments({ ...which, status: 'published' })) continue;
    const owner = orgId ? { orgId } : {};
    const times = { createdAt: now, updatedAt: now };
    // The version first: if it stops here, the date is still to be recorded.
    if (!(await versions.countDocuments({ ...which, version: 1 })))
      await versions.insertOne({
        ...owner,
        dateKey,
        version: 1,
        ...version,
        ...times,
      });
    const published = {
      status: 'published',
      publishedVersion: 1,
      publishedAt: version.publishedAt,
      publishedBy: version.publishedBy ?? null,
    };
    if (await days.countDocuments(which))
      await days.updateOne(which, { $set: { ...published, updatedAt: now } });
    else await days.insertOne({ ...owner, dateKey, ...published, ...times });
    written += 1;
  }
  return written;
}
