/**
 * The admin's list of offline tests: filters that combine, sorts, pages and the
 * summary counts. Every read is a Mongoose read of TestResult, so the tenant
 * plugin scopes it to the organization in context.
 *
 * ── Filters (query string) ──────────────────────────────────────────────────
 *   class, batch, subject      exact values (class matches "11" and "Class 11")
 *   results                    pending | upcoming | declared
 *   checking                   assigned | checking | checked | marks_uploaded | none
 *   teacher                    the assigned teacher's id, or "none"
 *   from, to                   test date range, "YYYY-MM-DD", both included
 *   overdue=1                  overdue checking only
 *   declared=week              results declared this week (IST, Monday first)
 *   q                          part of the test name, any case
 *
 * ── Sorts ───────────────────────────────────────────────────────────────────
 *   pending (default)  results pending first, then the newest test date
 *   newest / oldest    test date
 *   deadline           soonest checking deadline first, unassigned last
 *   name               test name A–Z
 *   created            most recently created
 *
 * "Pending first" and "unassigned last" are two segments read one after the
 * other, so a page that straddles them is still exact.
 */

import TestResult from '../../models/TestResult';
import {
  CHECKING_STATUSES,
  countStudents,
  isCheckingStatus,
  isOverdue,
  isResultsStatus,
  istWeek,
  overdueFilter,
  resultsStatusFilter,
  resultsStatusOf,
  type LeanTest,
  type ResultsStatus,
} from './rules';
import { presentPaper, type PresentedPaper } from './questionPaper';
import { todayKey } from '../../utils/istDate';

export const SORTS = [
  'pending',
  'newest',
  'oldest',
  'deadline',
  'name',
  'created',
] as const;
export type SortKey = (typeof SORTS)[number];

export interface ListParams {
  class?: string;
  batch?: string;
  subject?: string;
  results?: ResultsStatus;
  checking?: string;
  teacher?: string;
  from?: string;
  to?: string;
  overdue: boolean;
  declaredThisWeek: boolean;
  q?: string;
  sort: SortKey;
  page: number;
  pageSize: number;
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PAGE_SIZE = 100;

function text(value: unknown, max = 120): string | undefined {
  const v = typeof value === 'string' ? value.trim() : '';
  return v ? v.slice(0, max) : undefined;
}

export function parseListParams(query: Record<string, unknown>): ListParams {
  const sort = text(query.sort) as SortKey | undefined;
  const checking = text(query.checking);
  const pageSize = Math.min(
    MAX_PAGE_SIZE,
    Math.max(1, Number(query.pageSize) || 20),
  );
  return {
    class: text(query.class),
    batch: text(query.batch),
    subject: text(query.subject),
    results: isResultsStatus(query.results) ? query.results : undefined,
    checking:
      checking && (checking === 'none' || isCheckingStatus(checking))
        ? checking
        : undefined,
    teacher: text(query.teacher, 64),
    from: DATE_KEY.test(String(query.from ?? ''))
      ? String(query.from)
      : undefined,
    to: DATE_KEY.test(String(query.to ?? '')) ? String(query.to) : undefined,
    overdue: ['1', 'true', 'yes'].includes(
      String(query.overdue ?? '').toLowerCase(),
    ),
    declaredThisWeek: String(query.declared ?? '') === 'week',
    q: text(query.q, 80),
    sort:
      sort && (SORTS as readonly string[]).includes(sort) ? sort : 'pending',
    page: Math.max(1, Math.floor(Number(query.page) || 1)),
    pageSize,
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** "11" and "Class 11" are the same class to an admin. */
export function classVariants(value: string): string[] {
  const bare = value.replace(/^class\s*/i, '').trim();
  return [...new Set([value, bare, `Class ${bare}`].filter(Boolean))];
}

type Clause = Record<string, unknown>;

/** Who and what: class, batch, subject, teacher, name. The summary counts use these alone. */
export function scopeClauses(p: ListParams): Clause[] {
  const clauses: Clause[] = [];
  if (p.class) clauses.push({ class: { $in: classVariants(p.class) } });
  if (p.batch) clauses.push({ batch: p.batch });
  if (p.subject) clauses.push({ subject: p.subject });
  if (p.teacher === 'none') clauses.push({ checking: null });
  else if (p.teacher) clauses.push({ 'checking.teacherId': p.teacher });
  if (p.q)
    clauses.push({ testName: { $regex: escapeRegex(p.q), $options: 'i' } });
  return clauses;
}

/** Status, dates, overdue: the rest of the filters. */
export function stateClauses(p: ListParams, now: Date): Clause[] {
  const today = todayKey(now);
  const clauses: Clause[] = [];
  if (p.results) clauses.push(resultsStatusFilter(p.results, today));
  if (p.checking === 'none') clauses.push({ checking: null });
  else if (p.checking) clauses.push({ 'checking.status': p.checking });
  if (p.from) clauses.push({ testDate: { $gte: p.from } });
  if (p.to) clauses.push({ testDate: { $lte: p.to } });
  if (p.overdue) clauses.push(overdueFilter(now));
  if (p.declaredThisWeek) {
    const week = istWeek(now);
    clauses.push(resultsStatusFilter('declared', today), {
      resultsDeclaredAt: { $gte: week.from, $lte: week.to },
    });
  }
  return clauses;
}

function all(clauses: Clause[]): Clause {
  return clauses.length ? { $and: clauses } : {};
}

interface Segment {
  filter: Clause;
  sort: Record<string, 1 | -1>;
}

const NEWEST: Record<string, 1 | -1> = { testDate: -1, createdAt: -1 };

function segmentsFor(sort: SortKey, base: Clause[], today: string): Segment[] {
  switch (sort) {
    case 'pending':
      return [
        {
          filter: all([...base, resultsStatusFilter('pending', today)]),
          sort: NEWEST,
        },
        {
          filter: all([
            ...base,
            {
              $or: [
                { 'studentResults.0': { $exists: true } },
                { testDate: { $gt: today } },
              ],
            },
          ]),
          sort: NEWEST,
        },
      ];
    case 'deadline':
      return [
        {
          filter: all([...base, { checking: { $ne: null } }]),
          sort: { 'checking.deadline': 1, testDate: -1 },
        },
        { filter: all([...base, { checking: null }]), sort: NEWEST },
      ];
    case 'oldest':
      return [{ filter: all(base), sort: { testDate: 1, createdAt: 1 } }];
    case 'name':
      return [{ filter: all(base), sort: { testName: 1, testDate: -1 } }];
    case 'created':
      return [{ filter: all(base), sort: { createdAt: -1 } }];
    case 'newest':
    default:
      return [{ filter: all(base), sort: NEWEST }];
  }
}

const LIST_FIELDS =
  '_id testName testDate class batch subject maxMarks studentResults note checking resultsDeclaredAt createdBy createdAt updatedAt +questionPaper';

/** Read one page across the segments, in order. */
async function readPage(
  segments: Segment[],
  page: number,
  pageSize: number,
): Promise<{ rows: LeanTest[]; total: number }> {
  const counts = await Promise.all(
    segments.map((s) => TestResult.countDocuments(s.filter)),
  );
  const total = counts.reduce((a, b) => a + b, 0);
  const start = (page - 1) * pageSize;
  const end = start + pageSize;
  const rows: LeanTest[] = [];
  let offset = 0;
  for (let i = 0; i < segments.length; i++) {
    const segStart = offset;
    const segEnd = offset + counts[i];
    offset = segEnd;
    const from = Math.max(start, segStart);
    const to = Math.min(end, segEnd);
    if (from >= to) continue;
    const found = await TestResult.find(segments[i].filter)
      .select(LIST_FIELDS)
      .sort(segments[i].sort)
      .skip(from - segStart)
      .limit(to - from)
      .lean<LeanTest[]>();
    rows.push(...found);
  }
  return { rows, total };
}

/** One test as the admin list shows it: no student rows, the statuses worked out. */
export function presentListItem(
  test: LeanTest,
  names: Record<string, string>,
  now: Date,
  today = todayKey(now),
) {
  return {
    _id: String(test._id),
    testName: test.testName,
    testDate: test.testDate,
    class: test.class,
    batch: test.batch || '',
    subject: test.subject,
    maxMarks: test.maxMarks,
    ...countStudents(test),
    resultsStatus: resultsStatusOf(test, today),
    resultsDeclaredAt: test.resultsDeclaredAt ?? null,
    note: test.note?.text ? test.note : null,
    checking: test.checking
      ? {
          teacherId: test.checking.teacherId,
          teacherName: test.checking.teacherName,
          deadline: test.checking.deadline,
          status: test.checking.status,
          overdue: isOverdue(test.checking, now),
        }
      : null,
    questionPaper: presentPaper(test),
    createdBy: test.createdBy,
    createdByName: names[String(test.createdBy)] || '',
    createdAt: test.createdAt,
  };
}

export interface ListAnswer {
  items: ReturnType<typeof presentListItem>[];
  total: number;
  page: number;
  pageSize: number;
  pages: number;
  sort: SortKey;
  counts: {
    pending: number;
    overdue: number;
    declaredThisWeek: number;
    upcoming: number;
  };
}

export async function listTests(
  params: ListParams,
  creatorNames: (ids: string[]) => Promise<Record<string, string>>,
  now: Date = new Date(),
): Promise<ListAnswer> {
  const today = todayKey(now);
  const scope = scopeClauses(params);
  const base = [...scope, ...stateClauses(params, now)];
  const week = istWeek(now);

  const [{ rows, total }, pending, overdue, declaredThisWeek, upcoming] =
    await Promise.all([
      readPage(
        segmentsFor(params.sort, base, today),
        params.page,
        params.pageSize,
      ),
      TestResult.countDocuments(
        all([...scope, resultsStatusFilter('pending', today)]),
      ),
      TestResult.countDocuments(all([...scope, overdueFilter(now)])),
      TestResult.countDocuments(
        all([
          ...scope,
          resultsStatusFilter('declared', today),
          { resultsDeclaredAt: { $gte: week.from, $lte: week.to } },
        ]),
      ),
      TestResult.countDocuments(
        all([...scope, resultsStatusFilter('upcoming', today)]),
      ),
    ]);

  const names = await creatorNames([
    ...new Set(rows.map((r) => String(r.createdBy || '')).filter(Boolean)),
  ]);
  return {
    items: rows.map((r) => presentListItem(r, names, now, today)),
    total,
    page: params.page,
    pageSize: params.pageSize,
    pages: Math.max(1, Math.ceil(total / params.pageSize)),
    sort: params.sort,
    counts: { pending, overdue, declaredThisWeek, upcoming },
  };
}

const HAS_PAPER: Clause = { questionPaper: { $ne: null } };

export interface PaperListAnswer {
  items: {
    _id: string;
    testName: string;
    testDate: string;
    class: string;
    batch: string;
    subject: string;
    createdByName: string;
    questionPaper: PresentedPaper | null;
  }[];
  total: number;
  page: number;
  pages: number;
  classes: string[];
  subjects: string[];
}

/**
 * Every test that has a question paper, newest first, for any teacher: the
 * test and its paper, never marks, notes or who is checking.
 */
export async function listPapers(
  params: ListParams,
  creatorNames: (ids: string[]) => Promise<Record<string, string>>,
): Promise<PaperListAnswer> {
  const filter = all([HAS_PAPER, ...scopeClauses(params)]);
  const [rows, total, options] = await Promise.all([
    TestResult.find(filter)
      .select(
        '_id testName testDate class batch subject createdBy +questionPaper',
      )
      .sort(NEWEST)
      .skip((params.page - 1) * params.pageSize)
      .limit(params.pageSize)
      .lean<LeanTest[]>(),
    TestResult.countDocuments(filter),
    filterOptions(HAS_PAPER),
  ]);
  const names = await creatorNames([
    ...new Set(rows.map((r) => String(r.createdBy || '')).filter(Boolean)),
  ]);
  return {
    items: rows.map((test) => ({
      _id: String(test._id),
      testName: test.testName,
      testDate: test.testDate,
      class: test.class,
      batch: test.batch || '',
      subject: test.subject,
      createdByName: names[String(test.createdBy)] || '',
      questionPaper: presentPaper(test),
    })),
    total,
    page: params.page,
    pages: Math.max(1, Math.ceil(total / params.pageSize)),
    classes: options.classes,
    subjects: options.subjects,
  };
}

/** Values the filters offer, from the organization's own tests. */
export async function filterOptions(among: Clause = {}): Promise<{
  classes: string[];
  batches: string[];
  subjects: string[];
}> {
  const [classes, batches, subjects] = await Promise.all([
    TestResult.distinct('class', among),
    TestResult.distinct('batch', among),
    TestResult.distinct('subject', among),
  ]);
  const clean = (values: unknown[]) =>
    [
      ...new Set(values.map((v) => String(v ?? '').trim()).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  // "11" and "Class 11" are one class: offer it once, as "Class 11".
  const classLabels = clean(classes).map(
    (c) => `Class ${c.replace(/^class\s*/i, '').trim()}`,
  );
  return {
    classes: clean(classLabels),
    batches: clean(batches),
    subjects: clean(subjects),
  };
}

export { CHECKING_STATUSES };
