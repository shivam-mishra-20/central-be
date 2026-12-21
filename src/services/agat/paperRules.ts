/* eslint-disable @typescript-eslint/no-explicit-any -- question documents from two banks of different shapes */
/**
 * AGAT papers that draw from any question bank: the rules, with no database.
 *
 * ── What changed (2026-12-21) ───────────────────────────────────────────────
 * A paper used to name ONE bank (`questionSource`): the main database's
 * `class_N` collections filtered to the Scholarship/AGTS board, or the
 * question pipeline bank. Each candidate drew N questions per subject from
 * their own class's collection of that bank.
 *
 * A paper made by the redesigned builder names its questions itself, from
 * either bank, any class collection (6–12) and any board:
 *
 *   fixed   the admin picks the questions; every candidate gets the same
 *           paper (order shuffled per candidate unless the admin turns it off).
 *   random  the admin names subjects and how many of each, and a pool
 *           (banks × boards × class collections); every candidate gets their
 *           own random draw from that pool, spread across chapters.
 *
 * Either way each attempt records WHERE each question came from
 * (`questionRefs`: id, bank, class collection), because the same paper can now
 * mix collections. Papers and attempts made before this carry no `paperMode`
 * and no `questionRefs` and keep the old behaviour exactly.
 *
 * ── Which questions a paper may use ─────────────────────────────────────────
 * Multiple-choice questions the AGAT player can show and the scorer can grade:
 * active, type `mcq`, at least two options and EXACTLY one marked correct.
 * The player offers one choice per question (radio buttons), so a question
 * with several correct options, or a written answer, could not be answered or
 * graded there.
 */

export type Bank = 'legacy' | 'pipeline';
export type PaperMode = 'fixed' | 'random';

export const BANKS: readonly Bank[] = ['legacy', 'pipeline'];

/** Class collections a paper may draw questions from (class_6 … class_12). */
export const SOURCE_CLASSES = [6, 7, 8, 9, 10, 11, 12] as const;

/** Classes a candidate can take a paper in (the attempt record allows 7–12). */
export const ELIGIBLE_CLASSES = [7, 8, 9, 10, 11, 12] as const;

export const LIMITS = {
  testName: 120,
  description: 1000,
  minDuration: 5,
  maxDuration: 300,
  maxFixedQuestions: 200,
  maxSections: 12,
  maxPerSection: 100,
  maxBoards: 20,
  boardLength: 40,
  subjectLength: 60,
} as const;

export interface QuestionRef {
  id: string;
  bank: Bank;
  classLevel: number;
}

export interface FixedQuestion extends QuestionRef {
  subject: string;
}

export interface PoolSpec {
  banks: Bank[];
  /** Empty = any board. */
  boards: string[];
  /** Empty = the candidate's own class collection. */
  classes: number[];
}

export interface Section {
  subject: string;
  count: number;
}

// ── Errors ──────────────────────────────────────────────────────────────────

export class PaperValidationError extends Error {
  constructor(
    public readonly errors: Record<string, string>,
    message = 'Please check the highlighted fields.',
  ) {
    super(message);
    this.name = 'PaperValidationError';
  }
}

// ── Small cleaners ──────────────────────────────────────────────────────────

const CONTROL_CHARS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\uFEFF]/g;

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .normalize('NFKC')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Multi-line text (a note to a family): line breaks kept, other control characters removed. */
export function cleanNote(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\uFEFF]/g,
      ' ',
    )
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

const OBJECT_ID = /^[a-f0-9]{24}$/i;

export const isObjectIdString = (v: unknown): v is string =>
  typeof v === 'string' && OBJECT_ID.test(v);

function intIn(value: unknown, allowed: readonly number[]): number | null {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : NaN;
  return Number.isInteger(n) && allowed.includes(n) ? n : null;
}

export function parseBank(value: unknown): Bank | null {
  const v = String(value ?? '')
    .trim()
    .toLowerCase();
  return v === 'legacy' || v === 'pipeline' ? v : null;
}

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── Subjects and boards ─────────────────────────────────────────────────────

/**
 * Names that mean the same subject. The institute's own questions say
 * "Mathematics" where the books (and so the pipeline bank) say "Maths".
 * Kept in step with pipelineBank's SUBJECT_ALIAS_GROUPS.
 */
const SUBJECT_ALIASES: Array<{ display: string; names: string[] }> = [
  { display: 'Mathematics', names: ['mathematics', 'maths', 'math'] },
  {
    display: 'Social Science',
    names: ['social science', 'social studies', 'sst'],
  },
];

/** One key per subject, whatever the bank calls it ("Maths" and "Mathematics" → "mathematics"). */
export function subjectKey(name: unknown): string {
  const key = cleanText(name, LIMITS.subjectLength).toLowerCase();
  const group = SUBJECT_ALIASES.find((g) => g.names.includes(key));
  return group ? group.names[0] : key;
}

/** The name to show for a subject ("maths" → "Mathematics"; others as written). */
export function subjectDisplay(name: unknown): string {
  const clean = cleanText(name, LIMITS.subjectLength);
  const group = SUBJECT_ALIASES.find((g) =>
    g.names.includes(clean.toLowerCase()),
  );
  return group ? group.display : clean;
}

/** Case-insensitive exact matchers for subjects and their aliases. */
export function subjectMatchers(names: string[]): RegExp[] {
  const wanted = new Set<string>();
  for (const name of names) {
    const key = cleanText(name, LIMITS.subjectLength).toLowerCase();
    if (!key) continue;
    wanted.add(key);
    SUBJECT_ALIASES.find((g) => g.names.includes(key))?.names.forEach((alias) =>
      wanted.add(alias),
    );
  }
  return [...wanted].map((s) => new RegExp(`^\\s*${escapeRegex(s)}\\s*$`, 'i'));
}

/** Case-insensitive exact matchers for boards ("cbse" finds "CBSE"). */
export function boardMatchers(boards: string[]): RegExp[] {
  return [
    ...new Set(
      boards
        .map((b) => cleanText(b, LIMITS.boardLength).toLowerCase())
        .filter(Boolean),
    ),
  ].map((b) => new RegExp(`^\\s*${escapeRegex(b)}\\s*$`, 'i'));
}

/** A clean, de-duplicated board list (first spelling kept). */
export function cleanBoards(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const board = cleanText(item, LIMITS.boardLength);
    const key = board.toLowerCase();
    if (!board || seen.has(key)) continue;
    seen.add(key);
    out.push(board);
  }
  return out.slice(0, LIMITS.maxBoards);
}

/** A clean, de-duplicated subject list (aliases collapse to one entry). */
export function cleanSubjects(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const name = cleanText(item, LIMITS.subjectLength);
    const key = subjectKey(name);
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.slice(0, 30);
}

// ── Which questions a paper may use ─────────────────────────────────────────

export function correctOptionCount(options: unknown): number {
  return Array.isArray(options)
    ? options.filter((o: any) => o && o.isCorrect === true).length
    : 0;
}

/** True for a question the AGAT player can show and the scorer can grade. Pure. */
export function isPaperEligibleQuestion(q: any): boolean {
  if (!q || typeof q !== 'object') return false;
  if (q.isActive === false) return false;
  if (
    String(q.type || '')
      .trim()
      .toLowerCase() !== 'mcq'
  )
    return false;
  const options = Array.isArray(q.options) ? q.options : [];
  return options.length >= 2 && correctOptionCount(options) === 1;
}

export interface QuestionFilters {
  boards?: string[];
  subjects?: string[];
  chapters?: string[];
  difficulty?: string;
  q?: string;
}

const CORRECT_COUNT_EXPR = {
  $size: {
    $filter: {
      input: { $ifNull: ['$options', []] },
      as: 'o',
      cond: { $eq: ['$$o.isCorrect', true] },
    },
  },
};

/**
 * The database filter for paper-eligible questions, narrowed by the filters
 * given. `exact` adds the "exactly one correct option" test, which needs
 * `$expr` (aggregations and counts); without it the filter keeps every MCQ
 * with two or more options and at least one correct, and the caller finishes
 * with `isPaperEligibleQuestion` on the rows it read.
 */
export function eligibleQuestionFilter(
  f: QuestionFilters = {},
  opts: { exact?: boolean } = {},
): Record<string, unknown> {
  const and: Record<string, unknown>[] = [
    { isActive: { $ne: false } },
    { type: 'mcq' },
    { 'options.1': { $exists: true } },
    { options: { $elemMatch: { isCorrect: true } } },
  ];
  if (opts.exact) and.push({ $expr: { $eq: [CORRECT_COUNT_EXPR, 1] } });
  const boards = boardMatchers(f.boards || []);
  if (boards.length) and.push({ board: { $in: boards } });
  const subjects = subjectMatchers(f.subjects || []);
  if (subjects.length) and.push({ subject: { $in: subjects } });
  const chapters = (f.chapters || [])
    .map((c) => cleanText(c, 300))
    .filter(Boolean);
  if (chapters.length) and.push({ chapter: { $in: chapters } });
  const difficulty = cleanText(f.difficulty, 20).toLowerCase();
  if (difficulty) and.push({ difficulty });
  const q = cleanText(f.q, 120);
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: 'i' };
    and.push({ $or: [{ text: rx }, { chapter: rx }, { topic: rx }] });
  }
  return { $and: and };
}

/** Read the question-search query string into filters. */
export function readQuestionFilters(
  query: Record<string, unknown>,
): QuestionFilters {
  const list = (v: unknown, max: number) =>
    (Array.isArray(v) ? v : typeof v === 'string' ? [v] : [])
      .flatMap((x) => (typeof x === 'string' ? [x] : []))
      .map((x) => cleanText(x, max))
      .filter(Boolean)
      .slice(0, 30);
  return {
    boards: cleanBoards(query.board ?? query.boards),
    subjects: cleanSubjects(query.subject ?? query.subjects),
    chapters: list(query.chapter, 300),
    difficulty: ['easy', 'medium', 'hard'].includes(
      String(query.difficulty || '').toLowerCase(),
    )
      ? String(query.difficulty).toLowerCase()
      : '',
    q: cleanText(query.q, 120),
  };
}

/**
 * The aggregation that pages through one class collection's eligible
 * questions and lists the values each filter can take (cascading: board →
 * subject → chapter → difficulty), each with how many questions it holds.
 * Run on either bank (questionPool). `project` removes the bank's heavy fields.
 */
export function browseStages(
  f: QuestionFilters,
  skip: number,
  limit: number,
  project: Record<string, 0 | 1>,
): Record<string, unknown>[] {
  const base = eligibleQuestionFilter({}, { exact: true });
  const atBoard = eligibleQuestionFilter({ boards: f.boards });
  const atSubject = eligibleQuestionFilter({
    boards: f.boards,
    subjects: f.subjects,
  });
  const atChapter = eligibleQuestionFilter({
    boards: f.boards,
    subjects: f.subjects,
    chapters: f.chapters,
  });
  const all = eligibleQuestionFilter(f);
  return [
    { $match: base },
    {
      $facet: {
        boards: [{ $group: { _id: '$board', n: { $sum: 1 } } }],
        subjects: [
          { $match: atBoard },
          { $group: { _id: '$subject', n: { $sum: 1 } } },
        ],
        chapters: [
          { $match: atSubject },
          {
            $group: {
              _id: { subject: '$subject', chapter: '$chapter' },
              n: { $sum: 1 },
              order: { $min: '$bookChapterNo' },
            },
          },
        ],
        difficulties: [
          { $match: atChapter },
          { $group: { _id: '$difficulty', n: { $sum: 1 } } },
        ],
        total: [{ $match: all }, { $count: 'n' }],
        items: [
          { $match: all },
          { $sort: { subject: 1, bookChapterNo: 1, chapter: 1, _id: 1 } },
          { $skip: Math.max(0, Math.floor(skip)) },
          { $limit: Math.max(1, Math.min(100, Math.floor(limit))) },
          { $project: project },
        ],
      },
    },
  ];
}

/** Per class collection: eligible questions in all, by board and by subject. */
export function overviewStages(): Record<string, unknown>[] {
  return [
    { $match: eligibleQuestionFilter({}, { exact: true }) },
    {
      $facet: {
        total: [{ $count: 'n' }],
        boards: [{ $group: { _id: '$board', n: { $sum: 1 } } }],
        subjects: [{ $group: { _id: '$subject', n: { $sum: 1 } } }],
      },
    },
  ];
}

/** `[{ _id, n }]` facet rows as `[{ value, count }]`, blanks dropped, biggest first. */
export function facetList(
  rows: unknown,
): Array<{ value: string; count: number }> {
  const out = new Map<string, number>();
  for (const r of Array.isArray(rows) ? rows : []) {
    const value = cleanText((r as any)?._id, 300);
    if (!value) continue;
    out.set(value, (out.get(value) || 0) + Number((r as any)?.n || 0));
  }
  return [...out.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

/** Subject facet rows merged by alias ("Maths" + "Mathematics" → one "Mathematics" row). */
export function subjectFacet(
  rows: unknown,
): Array<{ value: string; count: number }> {
  const out = new Map<string, { value: string; count: number }>();
  for (const row of facetList(rows)) {
    const key = subjectKey(row.value);
    const hit = out.get(key);
    if (hit) hit.count += row.count;
    else out.set(key, { value: subjectDisplay(row.value), count: row.count });
  }
  return [...out.values()].sort(
    (a, b) => b.count - a.count || a.value.localeCompare(b.value),
  );
}

// ── Papers ──────────────────────────────────────────────────────────────────

/** 'fixed' / 'random' for a paper made by the redesigned builder; null for one made before. */
export function paperModeOf(
  test: { paperMode?: unknown } | null | undefined,
): PaperMode | null {
  return test?.paperMode === 'fixed' || test?.paperMode === 'random'
    ? test.paperMode
    : null;
}

export const isMixedPaper = (
  test: { paperMode?: unknown } | null | undefined,
) => paperModeOf(test) !== null;

/** How many questions a candidate gets on a redesigned paper. */
export function mixedQuestionCount(test: any): number {
  if (paperModeOf(test) === 'fixed')
    return Array.isArray(test?.fixedQuestions) ? test.fixedQuestions.length : 0;
  if (paperModeOf(test) === 'random') {
    return (Array.isArray(test?.sections) ? test.sections : []).reduce(
      (s: number, x: any) => s + (Number(x?.count) || 0),
      0,
    );
  }
  return 0;
}

/** The subjects of a redesigned paper, in paper order, display names, no repeats. */
export function mixedSubjects(test: any): string[] {
  const names =
    paperModeOf(test) === 'fixed'
      ? (test?.fixedQuestions || []).map((q: any) => q?.subject)
      : (test?.sections || []).map((s: any) => s?.subject);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const key = subjectKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(subjectDisplay(name) || 'General');
  }
  return out;
}

/** Class collections a candidate of `classLevel` draws from on a random paper. */
export function poolClassesFor(
  pool: PoolSpec | undefined,
  classLevel: number,
): number[] {
  const listed = (pool?.classes || [])
    .filter((c) => (SOURCE_CLASSES as readonly number[]).includes(Number(c)))
    .map(Number);
  return listed.length
    ? [...new Set(listed)].sort((a, b) => a - b)
    : [classLevel];
}

export interface ParsedPaper {
  testName: string;
  description: string;
  eligibleClasses: number[];
  durationMins: number;
  visibility: 'public' | 'private';
  paperMode: PaperMode;
  shuffleQuestions: boolean;
  /** fixed: the picked questions (subjects are filled from the bank by the caller). */
  questions: QuestionRef[];
  /** random: */
  sections: Section[];
  pool: PoolSpec;
}

/**
 * Read a paper from the builder. Every field is from an allow-list; nothing
 * else in the body can set anything. Throws PaperValidationError with
 * field-level messages.
 */
export function parsePaperDraft(
  body: any,
  opts: { pipelineEnabled: boolean },
): ParsedPaper {
  const errors: Record<string, string> = {};
  const src =
    body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  const testName = cleanText(src.testName, LIMITS.testName);
  if (!testName) errors.testName = 'Give the test a name';
  else if (testName.length < 3) errors.testName = 'The name is too short';

  const description = cleanNote(src.description, LIMITS.description);

  const classes = (
    Array.isArray(src.eligibleClasses) ? src.eligibleClasses : []
  )
    .map((c: unknown) => intIn(c, ELIGIBLE_CLASSES))
    .filter((c: number | null): c is number => c !== null);
  const eligibleClasses = [...new Set<number>(classes)].sort((a, b) => a - b);
  if (!eligibleClasses.length)
    errors.eligibleClasses =
      'Choose at least one class that can take this test';

  const duration = Number(src.durationMins);
  const durationMins = Number.isInteger(duration) ? duration : NaN;
  if (
    !Number.isFinite(durationMins) ||
    durationMins < LIMITS.minDuration ||
    durationMins > LIMITS.maxDuration
  ) {
    errors.durationMins = `Duration must be a whole number of minutes from ${LIMITS.minDuration} to ${LIMITS.maxDuration}`;
  }

  const visibility =
    src.visibility === 'public'
      ? 'public'
      : src.visibility === 'private'
        ? 'private'
        : null;
  if (!visibility) errors.visibility = 'Choose who can take the test';

  const paperMode: PaperMode | null =
    src.paperMode === 'fixed' || src.paperMode === 'random'
      ? src.paperMode
      : null;
  if (!paperMode) errors.paperMode = 'Choose how the questions are chosen';

  const shuffleQuestions = src.shuffleQuestions !== false;

  // fixed
  const questions: QuestionRef[] = [];
  if (paperMode === 'fixed') {
    const raw = Array.isArray(src.questions) ? src.questions : [];
    const seen = new Set<string>();
    let bad = 0;
    for (const item of raw.slice(0, LIMITS.maxFixedQuestions + 50)) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      const bank = parseBank(item?.bank);
      const classLevel = intIn(item?.classLevel, SOURCE_CLASSES);
      if (!isObjectIdString(id) || !bank || classLevel === null) {
        bad++;
        continue;
      }
      if (bank === 'pipeline' && !opts.pipelineEnabled) {
        errors.questions =
          'The pipeline question bank is not available on this server; remove its questions';
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      questions.push({ id: id.toLowerCase(), bank, classLevel });
    }
    if (bad)
      errors.questions =
        'Some selected questions could not be read; remove them and pick again';
    else if (!questions.length && !errors.questions)
      errors.questions = 'Pick at least one question';
    else if (questions.length > LIMITS.maxFixedQuestions) {
      errors.questions = `A paper can have at most ${LIMITS.maxFixedQuestions} questions`;
    }
  }

  // random
  const sections: Section[] = [];
  let pool: PoolSpec = { banks: [], boards: [], classes: [] };
  if (paperMode === 'random') {
    const raw = Array.isArray(src.sections) ? src.sections : [];
    const seen = new Set<string>();
    for (const item of raw) {
      const subject = cleanText(item?.subject, LIMITS.subjectLength);
      const count = Number(item?.count);
      const key = subjectKey(subject);
      if (!subject) continue;
      if (
        !Number.isInteger(count) ||
        count < 1 ||
        count > LIMITS.maxPerSection
      ) {
        errors.sections = `Each subject needs a number of questions from 1 to ${LIMITS.maxPerSection}`;
        continue;
      }
      if (seen.has(key)) {
        errors.sections = `${subjectDisplay(subject)} is listed twice`;
        continue;
      }
      seen.add(key);
      sections.push({ subject: subjectDisplay(subject), count });
    }
    if (!sections.length && !errors.sections)
      errors.sections = 'Add at least one subject';
    if (sections.length > LIMITS.maxSections)
      errors.sections = `A paper can have at most ${LIMITS.maxSections} subjects`;

    const p = src.pool && typeof src.pool === 'object' ? src.pool : {};
    const banks = [
      ...new Set(
        (Array.isArray(p.banks) ? p.banks : [])
          .map(parseBank)
          .filter(Boolean) as Bank[],
      ),
    ];
    if (!banks.length) errors.pool = 'Choose at least one question bank';
    else if (banks.includes('pipeline') && !opts.pipelineEnabled) {
      errors.pool =
        'The pipeline question bank is not available on this server';
    }
    const poolClasses = [
      ...new Set(
        (Array.isArray(p.classes) ? p.classes : [])
          .map((c: unknown) => intIn(c, SOURCE_CLASSES))
          .filter((c: number | null): c is number => c !== null),
      ),
    ].sort((a, b) => (a as number) - (b as number)) as number[];
    pool = { banks, boards: cleanBoards(p.boards), classes: poolClasses };
  }

  if (Object.keys(errors).length) throw new PaperValidationError(errors);
  return {
    testName,
    description,
    eligibleClasses,
    durationMins,
    visibility: visibility as 'public' | 'private',
    paperMode: paperMode as PaperMode,
    shuffleQuestions,
    questions,
    sections,
    pool,
  };
}

// ── Results: ranks and figures ──────────────────────────────────────────────

export interface RankInput {
  attemptId: string;
  classLevel: number;
  submitted: boolean;
  percentage: number;
  score: number;
  timeTakenSec?: number | null;
}

/**
 * Standard competition ranking (1, 2, 2, 4) of SUBMITTED attempts by
 * percentage, then score. Equal percentage and score share a rank; time is
 * not a tie-breaker, so two equal papers are never split by a stopwatch.
 * Returns attemptId → { rank, of, classRank, classOf }.
 */
export function rankAttempts(rows: RankInput[]) {
  const done = rows.filter((r) => r.submitted);
  const order = (a: RankInput, b: RankInput) =>
    b.percentage - a.percentage || b.score - a.score;
  const rankOf = (list: RankInput[]) => {
    const sorted = [...list].sort(order);
    const out = new Map<string, number>();
    sorted.forEach((r, i) => {
      const prev = sorted[i - 1];
      const tied =
        prev && prev.percentage === r.percentage && prev.score === r.score;
      out.set(r.attemptId, tied ? (out.get(prev.attemptId) as number) : i + 1);
    });
    return out;
  };
  const overall = rankOf(done);
  const byClass = new Map<number, RankInput[]>();
  for (const r of done) {
    const list = byClass.get(r.classLevel) || [];
    list.push(r);
    byClass.set(r.classLevel, list);
  }
  const classRanks = new Map<string, { rank: number; of: number }>();
  for (const list of byClass.values()) {
    const ranks = rankOf(list);
    for (const r of list)
      classRanks.set(r.attemptId, {
        rank: ranks.get(r.attemptId) as number,
        of: list.length,
      });
  }
  const result = new Map<
    string,
    { rank: number; of: number; classRank: number; classOf: number }
  >();
  for (const r of done) {
    const c = classRanks.get(r.attemptId) as { rank: number; of: number };
    result.set(r.attemptId, {
      rank: overall.get(r.attemptId) as number,
      of: done.length,
      classRank: c.rank,
      classOf: c.of,
    });
  }
  return result;
}

export const percentOf = (score: number, max: number) =>
  max > 0 ? Math.round((Number(score || 0) / max) * 1000) / 10 : 0;

// ── Scholarship and admission offer ─────────────────────────────────────────

export type OfferDecision = 'draft' | 'approved';

export interface OfferInput {
  scholarshipPercent: number;
  scholarshipAmount: number | null;
  tuitionFee: number | null;
  admissionClass: number | null;
  stream: string;
  batch: string;
  session: string;
  classStartDate: string;
  classTimings: string;
  validUntil: string;
  familyNote: string;
  staffNote: string;
  decision: OfferDecision;
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

function dateKey(value: unknown): string | null {
  const v = cleanText(value, 10);
  if (!v) return '';
  if (!DATE_KEY.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v
    ? null
    : v;
}

function money(value: unknown): number | null | undefined {
  if (value === '' || value === null || value === undefined) return null;
  const n =
    typeof value === 'number'
      ? value
      : Number(String(value).replace(/[,\s₹]/g, ''));
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000) return undefined;
  return Math.round(n);
}

export const ADMISSION_CLASSES = [6, 7, 8, 9, 10, 11, 12] as const;

/** Read the scholarship and admission details an admin entered. Throws PaperValidationError. */
export function parseOffer(body: any): OfferInput {
  const errors: Record<string, string> = {};
  const src =
    body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  let scholarshipPercent = 0;
  if (
    src.scholarshipPercent !== '' &&
    src.scholarshipPercent !== null &&
    src.scholarshipPercent !== undefined
  ) {
    const p = Number(src.scholarshipPercent);
    if (!Number.isFinite(p) || p < 0 || p > 100)
      errors.scholarshipPercent = 'Scholarship must be from 0% to 100%';
    else scholarshipPercent = Math.round(p * 10) / 10;
  }

  const scholarshipAmount = money(src.scholarshipAmount);
  if (scholarshipAmount === undefined)
    errors.scholarshipAmount = 'Enter the amount in rupees, or leave it blank';
  const tuitionFee = money(src.tuitionFee);
  if (tuitionFee === undefined)
    errors.tuitionFee = 'Enter the fee in rupees, or leave it blank';
  if (
    typeof scholarshipAmount === 'number' &&
    typeof tuitionFee === 'number' &&
    tuitionFee > 0 &&
    scholarshipAmount > tuitionFee
  ) {
    errors.scholarshipAmount =
      'The scholarship cannot be more than the tuition fee';
  }

  let admissionClass: number | null = null;
  if (
    src.admissionClass !== '' &&
    src.admissionClass !== null &&
    src.admissionClass !== undefined
  ) {
    admissionClass = intIn(src.admissionClass, ADMISSION_CLASSES);
    if (admissionClass === null)
      errors.admissionClass = 'Choose a class from 6 to 12';
  }

  const session = cleanText(src.session, 9);
  if (session && !/^\d{4}-\d{2}$/.test(session))
    errors.session = 'Write the session like 2027-28';

  const classStartDate = dateKey(src.classStartDate);
  if (classStartDate === null) errors.classStartDate = 'Not a valid date';
  const validUntil = dateKey(src.validUntil);
  if (validUntil === null) errors.validUntil = 'Not a valid date';

  const decision: OfferDecision =
    src.decision === 'approved' ? 'approved' : 'draft';
  if (
    decision === 'approved' &&
    !scholarshipPercent &&
    !scholarshipAmount &&
    !admissionClass
  ) {
    errors.decision =
      'Add a scholarship or the admission class before approving';
  }

  if (Object.keys(errors).length) throw new PaperValidationError(errors);
  return {
    scholarshipPercent,
    scholarshipAmount: scholarshipAmount ?? null,
    tuitionFee: tuitionFee ?? null,
    admissionClass,
    stream: cleanText(src.stream, 40),
    batch: cleanText(src.batch, 60),
    session,
    classStartDate: classStartDate || '',
    classTimings: cleanText(src.classTimings, 80),
    validUntil: validUntil || '',
    familyNote: cleanNote(src.familyNote, 1000),
    staffNote: cleanNote(src.staffNote, 1000),
    decision,
  };
}

/**
 * The money on an offer: the amount is the admin's figure when given, else
 * the percentage of the tuition fee. Payable is the fee less the scholarship.
 */
export function offerFigures(o: {
  scholarshipPercent?: number;
  scholarshipAmount?: number | null;
  tuitionFee?: number | null;
}) {
  const percent = Number(o?.scholarshipPercent) || 0;
  const fee =
    typeof o?.tuitionFee === 'number' && o.tuitionFee > 0 ? o.tuitionFee : null;
  const given =
    typeof o?.scholarshipAmount === 'number' && o.scholarshipAmount > 0
      ? o.scholarshipAmount
      : null;
  const amount =
    given ??
    (fee !== null && percent > 0 ? Math.round((fee * percent) / 100) : null);
  const payable = fee !== null ? Math.max(0, fee - (amount || 0)) : null;
  return { percent, fee, amount, payable };
}

/** What a family may see of an offer (the shared result page). Nothing internal. */
export function publicOffer(offer: any) {
  if (!offer || offer.status !== 'approved') return null;
  const f = offerFigures(offer);
  return {
    scholarshipPercent: f.percent,
    scholarshipAmount: f.amount,
    tuitionFee: f.fee,
    payable: f.payable,
    admissionClass:
      typeof offer.admissionClass === 'number' ? offer.admissionClass : null,
    stream: offer.stream || '',
    batch: offer.batch || '',
    session: offer.session || '',
    classStartDate: offer.classStartDate || '',
    classTimings: offer.classTimings || '',
    validUntil: offer.validUntil || '',
    familyNote: offer.familyNote || '',
  };
}
