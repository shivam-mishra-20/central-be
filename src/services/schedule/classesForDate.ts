/**
 * Which classes run on a date: the one answer every schedule reader uses.
 *
 * ── The rule ────────────────────────────────────────────────────────────────
 * The daily (custom) schedule is the source of truth. The weekly (regular)
 * timetable is only a fallback for a date that has no daily schedule:
 *
 *   1. If the organization has PUBLISHED that IST date (models/ScheduleDay.ts),
 *      the answer is that date's active custom rows, narrowed by the filters.
 *      Weekly rows for that weekday are not shown at all, not even for a class
 *      the daily schedule leaves out, nor for a day published with no classes.
 *   2. Otherwise the answer is the active weekly rows for that weekday whose
 *      validity window (effectiveFrom / effectiveTo) covers the date.
 *
 * "Is this date published?" lives in its own functions (`publishedDayOf`,
 * `datesWithDailySchedule`). A draft under review is not in the custom rows and
 * changes nothing here. A date that was unpublished has neither classes nor the
 * status, so the weekly rows apply to it again.
 *
 * Transitional: a date with custom rows saved before days were published as
 * such has no ScheduleDay, and counts as published, so its classes do not
 * disappear. Once scripts/schedule-days-backfill.ts has run everywhere, that
 * half of the two functions can go.
 *
 * ── Two modes ───────────────────────────────────────────────────────────────
 *   'live' (default) — what screens show. Active weekly rows only, and their
 *     window comes from effectiveFrom / effectiveTo alone. `createdAt` is not a
 *     fallback start: re-uploading the timetable on a Thursday must not blank
 *     the Monday a teacher is looking back at.
 *   'history' — what reports count (Daily Working Hours). Weekly rows retired
 *     with an end date still count for the dates they ran, and `createdAt`
 *     stands in for a missing effectiveFrom, because a slot cannot have run
 *     before it existed.
 *
 * ── Dates ───────────────────────────────────────────────────────────────────
 * Every date is an IST calendar date, "YYYY-MM-DD" (see utils/istDate.ts).
 * Custom rows are matched on `dateKey`. Rows written before `dateKey` existed
 * carry only `date`; until scripts/schedule-datekey-backfill.ts has run, those
 * are matched by the IST day their `date` falls in (`customDateClause`). That
 * branch is transitional and should go once the backfill has run everywhere.
 *
 * ── Tenancy ─────────────────────────────────────────────────────────────────
 * Every query carries the organization's read filter explicitly (the same
 * filter the tenancy plugin adds), so a reader never depends on the plugin's
 * mode to stay inside its organization. `orgId` defaults to the request's own
 * organization; pass it only to name that same organization explicitly.
 */

import { readFilterFor } from '../../core/tenancy/config';
import { tenantScope } from '../../core/tenancy/queryScope';
import {
  dateKeyToUtcMidnight,
  eachDateKey,
  isDateKey,
  istEndOfDay,
  istStartOfDay,
  legacyDateKey,
  nowMinutesIST,
  slotToMinutes,
  toDateKey,
  todayKey,
  utcDateKey,
  weekdayOf,
} from '../../utils/istDate';

export type ScheduleReadMode = 'live' | 'history';
export type DaySource = 'daily' | 'weekly';

type Query = Record<string, unknown>;

/** A stored schedule row as `.lean()` returns it. */
export type ScheduleRow = Record<string, unknown>;

export interface ClassFilters {
  /** "11" or "Class 11"; both spellings are matched. */
  classLevel?: string | string[];
  /** Matches the row's `batch` or any of its `batches`. */
  batch?: string;
  /** Exact `teacherId` values (ObjectId string, Firebase UID, …). */
  teacherId?: string | string[];
  /** A room's permanent number. */
  room?: number | string;
}

export interface ClassesForDateOptions {
  /** Defaults to the request's organization. */
  orgId?: string | null;
  dateKey: string;
  filters?: ClassFilters;
  /**
   * Extra Mongo conditions ANDed into the class query: a route's own audience
   * rule (a student's class and batch, a teacher's identities). Never used for
   * the "has a daily schedule?" decision, which is organization-wide.
   */
  match?: Query;
  /**
   * Tried for WEEKLY rows only when `match` finds none — the relaxed student
   * batch match /day-view and /live have always used.
   */
  fallbackMatch?: Query;
  mode?: ScheduleReadMode;
  /** Skip the daily-schedule lookup when the caller already knows the answer. */
  source?: DaySource;
  /** Mongoose field selection; the fields this module needs are added to it. */
  select?: string;
}

/** The daily schedule a date was published with. */
export interface PublishedDay {
  /** Null for classes saved before versions were kept, and not changed since. */
  version: number | null;
  publishedAt: Date | null;
  /** Published again since it went live: what people saw first has changed. */
  updated: boolean;
}

export interface ClassesForDate<T> {
  dateKey: string;
  weekday: number;
  source: DaySource;
  /** Absent when it was not looked up: for a range, or a `source` the caller gave. */
  published?: PublishedDay | null;
  classes: T[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_FIELDS =
  'scheduleType isActive dayOfWeek dateKey date effectiveFrom effectiveTo createdAt startTimeSlot';

// ─── Query pieces (pure) ─────────────────────────────────────────────────────

/** ANDs clauses together, dropping empty ones, so no `$or` overwrites another. */
export function andClauses(...clauses: Array<Query | null | undefined>): Query {
  const kept = clauses.filter(
    (clause): clause is Query => !!clause && Object.keys(clause).length > 0,
  );
  if (kept.length === 0) return {};
  if (kept.length === 1) return kept[0];
  return { $and: kept };
}

/** Custom rows dated `fromKey`..`toKey` (IST, inclusive), whether or not they have a `dateKey` yet. */
export function customRangeClause(fromKey: string, toKey: string): Query {
  if (!isDateKey(fromKey) || !isDateKey(toKey)) {
    throw new RangeError(
      `customRangeClause: expected YYYY-MM-DD dates, got ${fromKey}..${toKey}`,
    );
  }
  return {
    $or: [
      { dateKey: fromKey === toKey ? fromKey : { $gte: fromKey, $lte: toKey } },
      // Transitional: rows written before `dateKey` existed.
      {
        dateKey: null,
        date: { $gte: istStartOfDay(fromKey), $lte: istEndOfDay(toKey) },
      },
    ],
  };
}

/** Custom rows dated `fromKey` (IST) or later, whether or not they have a `dateKey` yet. */
export function customOnOrAfterClause(fromKey: string): Query {
  if (!isDateKey(fromKey))
    throw new RangeError(
      `customOnOrAfterClause: expected YYYY-MM-DD, got ${fromKey}`,
    );
  return {
    $or: [
      { dateKey: { $gte: fromKey } },
      // Transitional: rows written before `dateKey` existed.
      { dateKey: null, date: { $gte: istStartOfDay(fromKey) } },
    ],
  };
}

/** Custom rows dated `dateKey` (IST), whether or not they have a `dateKey` yet. */
export function customDateClause(dateKey: string): Query {
  return customRangeClause(dateKey, dateKey);
}

/** The values to write on a custom row for an IST date: `dateKey`, and `date` kept in step. */
export function customDateFields(dateKey: string): {
  dateKey: string;
  date: Date;
} {
  if (!isDateKey(dateKey))
    throw new RangeError(
      `customDateFields: expected YYYY-MM-DD, got ${dateKey}`,
    );
  return { dateKey, date: dateKeyToUtcMidnight(dateKey) };
}

/** The IST date a stored custom row is on, or null if it has no usable date. */
export function customRowDateKey(row: {
  dateKey?: unknown;
  date?: unknown;
}): string | null {
  if (isDateKey(row?.dateKey)) return row.dateKey;
  if (row?.date) {
    const date = new Date(row.date as string);
    if (!Number.isNaN(date.getTime())) return legacyDateKey(date);
  }
  return null;
}

function classLevelSpellings(values: string[]): string[] {
  const out = new Set<string>();
  for (const value of values) {
    const raw = String(value ?? '').trim();
    if (!raw) continue;
    const stripped = raw.replace(/^Class\s*/i, '').trim();
    out.add(raw);
    out.add(stripped);
    out.add(`Class ${stripped}`);
  }
  return Array.from(out);
}

/** The `filters` option as Mongo clauses. */
export function filterClauses(filters: ClassFilters = {}): Query[] {
  const clauses: Query[] = [];
  if (filters.classLevel !== undefined && filters.classLevel !== '') {
    const levels = classLevelSpellings(
      Array.isArray(filters.classLevel)
        ? filters.classLevel
        : [filters.classLevel],
    );
    if (levels.length) clauses.push({ classLevel: { $in: levels } });
  }
  const batch = String(filters.batch ?? '').trim();
  if (batch) clauses.push({ $or: [{ batch }, { batches: batch }] });
  if (filters.teacherId !== undefined) {
    const ids = (
      Array.isArray(filters.teacherId) ? filters.teacherId : [filters.teacherId]
    )
      .map((id) => String(id ?? '').trim())
      .filter(Boolean);
    // An empty list matches nothing rather than everything.
    clauses.push({
      $or: [
        { teacherId: { $in: ids } },
        { 'coTeachers.teacherId': { $in: ids } },
      ],
    });
  }
  if (filters.room !== undefined && filters.room !== '') {
    const room = Number(filters.room);
    clauses.push({ roomNumber: Number.isFinite(room) ? room : -1 });
  }
  return clauses;
}

/** Active custom rows on one IST date. */
export function dailyRowsClause(dateKey: string): Query {
  return andClauses(
    { scheduleType: 'custom', isActive: true },
    customDateClause(dateKey),
  );
}

/** Weekly rows for one or more weekdays, as the mode reads them (window applied afterwards). */
export function weeklyRowsClause(
  weekday: number | number[],
  mode: ScheduleReadMode,
): Query {
  const dayOfWeek = Array.isArray(weekday) ? { $in: weekday } : weekday;
  if (mode === 'live')
    return { scheduleType: 'regular', dayOfWeek, isActive: true };
  // A retired slot is `isActive: false` with an end date; it still ran up to it.
  return andClauses(
    { scheduleType: 'regular', dayOfWeek },
    {
      $or: [{ isActive: true }, { effectiveTo: { $exists: true, $ne: null } }],
    },
  );
}

// ─── Weekly validity windows (pure) ──────────────────────────────────────────

function asDate(value: unknown): Date | null {
  if (value === undefined || value === null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The first IST day an `effectiveFrom` (or `createdAt`) covers: the IST day it falls on. */
export function startBoundaryKey(value: unknown): string | null {
  const date = asDate(value);
  return date ? toDateKey(date) : null;
}

/**
 * The last IST day an `effectiveTo` covers.
 *
 * The IST day the instant falls on — except the last millisecond of a UTC day
 * (23:59:59.999Z), which is what the old DELETE wrote as "end of day" on a
 * server running in UTC, and means that UTC day. Every other way this field
 * has been written reads correctly as its IST day: UTC midnight from a
 * "YYYY-MM-DD" string, IST end of day (18:29:59.999Z, written now), and a
 * device's local midnight in India (18:30Z the day before).
 */
export function endBoundaryKey(value: unknown): string | null {
  const date = asDate(value);
  if (!date) return null;
  const msIntoUtcDay = ((date.getTime() % DAY_MS) + DAY_MS) % DAY_MS;
  return msIntoUtcDay === DAY_MS - 1 ? utcDateKey(date) : toDateKey(date);
}

export interface WeeklyRowLike {
  isActive?: unknown;
  effectiveFrom?: unknown;
  effectiveTo?: unknown;
  createdAt?: unknown;
}

/** The fields the date rule reads from a stored row. */
export interface StoredRowLike extends WeeklyRowLike {
  dayOfWeek?: unknown;
  dateKey?: unknown;
  date?: unknown;
  startTimeSlot?: unknown;
  startTimeslot?: unknown;
  endTimeSlot?: unknown;
  endTimeslot?: unknown;
}

/** The IST days a weekly row applies to; either end may be open (null). */
export function weeklyRowWindow(
  row: WeeklyRowLike,
  mode: ScheduleReadMode,
): { from: string | null; to: string | null } {
  const fromSource =
    row.effectiveFrom ?? (mode === 'history' ? row.createdAt : null);
  return {
    from: startBoundaryKey(fromSource),
    to: endBoundaryKey(row.effectiveTo),
  };
}

/** Whether a window covers an IST date (both ends inclusive). */
export function windowCovers(
  window: { from: string | null; to: string | null },
  dateKey: string,
): boolean {
  if (window.from && dateKey < window.from) return false;
  if (window.to && dateKey > window.to) return false;
  return true;
}

/** Whether a weekly row applies on an IST date, in a mode (weekday is checked by the query). */
export function weeklyRowAppliesOn(
  row: WeeklyRowLike,
  dateKey: string,
  mode: ScheduleReadMode,
): boolean {
  if (mode === 'live' && row.isActive === false) return false;
  if (mode === 'history' && row.isActive === false && !asDate(row.effectiveTo))
    return false;
  return windowCovers(weeklyRowWindow(row, mode), dateKey);
}

// ─── Picking (pure) ──────────────────────────────────────────────────────────

function startOf(row: unknown): string {
  const r = (row ?? {}) as StoredRowLike;
  return String(r.startTimeSlot || r.startTimeslot || '');
}
function endOf(row: unknown): string {
  const r = (row ?? {}) as StoredRowLike;
  return String(r.endTimeSlot || r.endTimeslot || '');
}

/** Rows in start-time order; unreadable times sort last. Stable. */
export function sortBySlot<T>(rows: T[]): T[] {
  const minutes = (row: T) => slotToMinutes(startOf(row)) ?? 24 * 60;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => minutes(a.row) - minutes(b.row) || a.index - b.index)
    .map(({ row }) => row);
}

/**
 * The rule, on rows already loaded: a date's custom rows when the date has a
 * daily schedule, else its weekly rows that apply. Used by tests, and by the
 * range loader where each date is decided separately.
 */
export function pickClassesForDate<T extends StoredRowLike>(input: {
  dateKey: string;
  hasDailySchedule: boolean;
  customRows: T[];
  weeklyRows: T[];
  mode?: ScheduleReadMode;
}): ClassesForDate<T> {
  const mode = input.mode ?? 'live';
  const weekday = weekdayOf(input.dateKey);
  if (input.hasDailySchedule) {
    const classes = input.customRows.filter(
      (row) =>
        row.isActive !== false && customRowDateKey(row) === input.dateKey,
    );
    return {
      dateKey: input.dateKey,
      weekday,
      source: 'daily',
      classes: sortBySlot(classes),
    };
  }
  const classes = input.weeklyRows.filter(
    (row) =>
      Number(row.dayOfWeek) === weekday &&
      weeklyRowAppliesOn(row, input.dateKey, mode),
  );
  return {
    dateKey: input.dateKey,
    weekday,
    source: 'weekly',
    classes: sortBySlot(classes),
  };
}

/**
 * The class happening now and the next one to start, by the IST clock.
 * Start inclusive, end exclusive; an end at or before the start (or missing)
 * is read as one hour, the institute's standard block.
 */
export function pickLiveClasses<T>(
  classes: T[],
  nowMinutes: number,
): { currentClass: T | null; nextClass: T | null } {
  let currentClass: T | null = null;
  let nextClass: T | null = null;
  for (const row of sortBySlot(classes)) {
    const start = slotToMinutes(startOf(row));
    if (start === null) continue;
    let end = slotToMinutes(endOf(row));
    if (end === null || end <= start) end = Math.min(start + 60, 24 * 60);
    if (!currentClass && nowMinutes >= start && nowMinutes < end)
      currentClass = row;
    if (!nextClass && start > nowMinutes) nextClass = row;
    if (currentClass && nextClass) break;
  }
  return { currentClass, nextClass };
}

// ─── Loading ─────────────────────────────────────────────────────────────────

/** The part of the Mongoose models this module uses. */
interface LeanQuery<R> {
  select(fields: string): LeanQuery<R>;
  lean(): PromiseLike<R>;
}
interface ModelLike {
  find(filter: Query): LeanQuery<ScheduleRow[]>;
  findOne(filter: Query): LeanQuery<ScheduleRow | null>;
}

// Loaded lazily so this module can be imported before the tenancy plugin is
// registered (models compile at import time; see server.ts).
function scheduleModel(): ModelLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../models/Schedule').default as ModelLike;
}
function scheduleDayModel(): ModelLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../models/ScheduleDay').default as ModelLike;
}

function scopeFor(orgId?: string | null): Query {
  if (orgId) return readFilterFor(orgId) ?? {};
  return tenantScope();
}

function withWindowFields(select?: string): string | undefined {
  if (!select) return undefined;
  return `${select} ${WINDOW_FIELDS}`;
}

/**
 * The daily schedule the organization has published for this IST date, be it
 * one with no classes; null when there is none. Keep every caller going
 * through this and `datesWithDailySchedule`.
 */
export async function publishedDayOf(options: {
  orgId?: string | null;
  dateKey: string;
}): Promise<PublishedDay | null> {
  const day = await scheduleDayModel()
    .findOne({
      ...scopeFor(options.orgId),
      dateKey: options.dateKey,
      status: 'published',
    })
    .select('publishedVersion firstVersion publishedAt')
    .lean();
  if (day) {
    const version = Number(day.publishedVersion) || null;
    return {
      version,
      publishedAt: day.publishedAt instanceof Date ? day.publishedAt : null,
      updated: version !== null && version > (Number(day.firstVersion) || 1),
    };
  }
  // Transitional: see the header.
  const row = await scheduleModel()
    .findOne(
      andClauses(scopeFor(options.orgId), dailyRowsClause(options.dateKey)),
    )
    .select('_id')
    .lean();
  return row ? { version: null, publishedAt: null, updated: false } : null;
}

/** Whether there is one. See `publishedDayOf`. */
export async function dateHasDailySchedule(options: {
  orgId?: string | null;
  dateKey: string;
}): Promise<boolean> {
  return (await publishedDayOf(options)) !== null;
}

/** The published IST dates in `fromKey`..`toKey`. See `publishedDayOf`. */
export async function datesWithDailySchedule(options: {
  orgId?: string | null;
  fromKey: string;
  toKey: string;
}): Promise<Set<string>> {
  const scope = scopeFor(options.orgId);
  const [published, rows] = await Promise.all([
    scheduleDayModel()
      .find({
        ...scope,
        dateKey: { $gte: options.fromKey, $lte: options.toKey },
        status: 'published',
      })
      .select('dateKey')
      .lean(),
    // Transitional: see the header.
    scheduleModel()
      .find(
        andClauses(
          scope,
          { scheduleType: 'custom', isActive: true },
          customRangeClause(options.fromKey, options.toKey),
        ),
      )
      .select('dateKey date')
      .lean(),
  ]);
  const dates = new Set(published.map((day) => String(day.dateKey)));
  for (const row of rows) {
    const key = customRowDateKey(row);
    if (key && key >= options.fromKey && key <= options.toKey) dates.add(key);
  }
  return dates;
}

/** Stored rows as the caller's row type (lean documents carry no static type). */
function asRows<T>(rows: ScheduleRow[]): T[] {
  return rows as unknown as T[];
}

async function findRows(query: Query, select?: string): Promise<ScheduleRow[]> {
  let cursor = scheduleModel().find(query);
  const fields = withWindowFields(select);
  if (fields) cursor = cursor.select(fields);
  return cursor.lean();
}

/**
 * The classes on one IST date for this organization, by the rule above.
 * Rows come back in start-time order.
 */
export async function getClassesForDate<T = ScheduleRow>(
  options: ClassesForDateOptions,
): Promise<ClassesForDate<T>> {
  const { dateKey } = options;
  if (!isDateKey(dateKey))
    throw new RangeError(
      `getClassesForDate: expected YYYY-MM-DD, got ${dateKey}`,
    );
  const mode = options.mode ?? 'live';
  const scope = scopeFor(options.orgId);
  const weekday = weekdayOf(dateKey);
  const published = options.source
    ? undefined
    : await publishedDayOf({ orgId: options.orgId, dateKey });
  const source: DaySource = options.source ?? (published ? 'daily' : 'weekly');
  const about = { dateKey, weekday, source, published };
  const filters = filterClauses(options.filters);

  if (source === 'daily') {
    const rows = await findRows(
      andClauses(scope, dailyRowsClause(dateKey), ...filters, options.match),
      options.select,
    );
    return { ...about, classes: asRows<T>(sortBySlot(rows)) };
  }

  const weekly = async (match?: Query) => {
    const rows = await findRows(
      andClauses(scope, weeklyRowsClause(weekday, mode), ...filters, match),
      options.select,
    );
    return rows.filter((row) => weeklyRowAppliesOn(row, dateKey, mode));
  };
  let rows = await weekly(options.match);
  if (rows.length === 0 && options.fallbackMatch)
    rows = await weekly(options.fallbackMatch);
  return { ...about, classes: asRows<T>(sortBySlot(rows)) };
}

/**
 * The classes on every IST date from `fromKey` to `toKey`, each date decided
 * on its own by the rule above. Three queries, whatever the length.
 */
export async function getClassesForDateRange<T = ScheduleRow>(options: {
  orgId?: string | null;
  fromKey: string;
  toKey: string;
  filters?: ClassFilters;
  match?: Query;
  mode?: ScheduleReadMode;
  select?: string;
}): Promise<Array<ClassesForDate<T>>> {
  const { fromKey, toKey } = options;
  const mode = options.mode ?? 'live';
  const keys = eachDateKey(fromKey, toKey);
  if (keys.length === 0) return [];
  const scope = scopeFor(options.orgId);
  const filters = filterClauses(options.filters);

  const dailyDates = await datesWithDailySchedule({
    orgId: options.orgId,
    fromKey,
    toKey,
  });
  const weeklyWeekdays = Array.from(
    new Set(
      keys.filter((key) => !dailyDates.has(key)).map((key) => weekdayOf(key)),
    ),
  );

  const [customRows, weeklyRows] = await Promise.all([
    dailyDates.size
      ? findRows(
          andClauses(
            scope,
            { scheduleType: 'custom', isActive: true },
            customRangeClause(fromKey, toKey),
            ...filters,
            options.match,
          ),
          options.select,
        )
      : Promise.resolve([]),
    weeklyWeekdays.length
      ? findRows(
          andClauses(
            scope,
            weeklyRowsClause(weeklyWeekdays, mode),
            ...filters,
            options.match,
          ),
          options.select,
        )
      : Promise.resolve([]),
  ]);

  return keys.map((dateKey) =>
    pickClassesForDate<T & StoredRowLike>({
      dateKey,
      hasDailySchedule: dailyDates.has(dateKey),
      customRows: asRows<T & StoredRowLike>(customRows),
      weeklyRows: asRows<T & StoredRowLike>(weeklyRows),
      mode,
    }),
  );
}

/**
 * Today's classes for an audience and where "now" falls in them, by the IST
 * clock. What GET /schedule/live serves.
 */
export async function loadLiveSchedule<T = ScheduleRow>(options: {
  orgId?: string | null;
  now?: Date;
  match?: Query;
  fallbackMatch?: Query;
}): Promise<
  ClassesForDate<T> & {
    nowMinutes: number;
    currentClass: T | null;
    nextClass: T | null;
  }
> {
  const now = options.now ?? new Date();
  const day = await getClassesForDate<T>({
    orgId: options.orgId,
    dateKey: todayKey(now),
    match: options.match,
    fallbackMatch: options.fallbackMatch,
  });
  const nowMinutes = nowMinutesIST(now);
  return { ...day, nowMinutes, ...pickLiveClasses(day.classes, nowMinutes) };
}
