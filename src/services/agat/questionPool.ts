/* eslint-disable @typescript-eslint/no-explicit-any -- question documents from two banks of different shapes */
import { randomInt } from 'crypto';
import { Types } from 'mongoose';
import { getClassQuestionModel } from '../../models/ClassQuestion';
import { currentOrgId } from '../../core/tenancy/context';
import { stratifiedPick } from '../questionBank/paperBank';
import {
  findPipelineQuestionsByIds,
  isInlineImage,
  pipelineBankEnabled,
  pipelineReadAggregate,
  pipelineReadFind,
} from '../questionBank/pipelineBank';
import {
  BANKS,
  ELIGIBLE_CLASSES,
  SOURCE_CLASSES,
  browseStages,
  eligibleQuestionFilter,
  facetList,
  isObjectIdString,
  isPaperEligibleQuestion,
  overviewStages,
  paperModeOf,
  poolClassesFor,
  subjectDisplay,
  subjectFacet,
  subjectKey,
  type Bank,
  type FixedQuestion,
  type PoolSpec,
  type QuestionFilters,
  type QuestionRef,
  type Section,
} from './paperRules';

/**
 * Reading AGAT questions from either bank (see paperRules for what a paper
 * may use):
 *
 *   legacy    the main database's `class_N` collections — the institute's own
 *             questions, every board (CBSE, Scholarship, AGTS, …). Tenant-scoped
 *             by the tenancy plugin like every other read of them.
 *   pipeline  the question pipeline bank (QUESTION_DATABASE_URI), read through
 *             pipelineBank's read-only helpers. Shared content, not tenant data.
 *
 * Nothing here writes.
 */

export const BANK_LABELS: Record<Bank, string> = {
  legacy: 'Institute question bank',
  pipeline: 'Pipeline question bank',
};

export function bankEnabled(bank: Bank): boolean {
  return bank === 'legacy' || (bank === 'pipeline' && pipelineBankEnabled());
}

function httpError(status: number, message: string, code?: string) {
  const err: any = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function requireBankClass(
  bankIn: unknown,
  classIn: unknown,
): { bank: Bank; classLevel: number } {
  const bank = BANKS.find(
    (b) =>
      b ===
      String(bankIn ?? '')
        .trim()
        .toLowerCase(),
  );
  if (!bank)
    throw httpError(
      400,
      "Choose the 'legacy' or 'pipeline' question bank",
      'AGAT_BAD_BANK',
    );
  if (!bankEnabled(bank)) {
    throw httpError(
      503,
      'The pipeline question bank is not configured on this server.',
      'QUESTION_BANK_NOT_CONFIGURED',
    );
  }
  const classLevel = Number(classIn);
  if (!(SOURCE_CLASSES as readonly number[]).includes(classLevel)) {
    throw httpError(
      400,
      'Choose a class collection from 6 to 12',
      'AGAT_BAD_CLASS',
    );
  }
  return { bank, classLevel };
}

const legacyModel = (classLevel: number) =>
  getClassQuestionModel(`Class ${classLevel}`);

async function aggregateOn(
  bank: Bank,
  classLevel: number,
  stages: Record<string, unknown>[],
): Promise<any[]> {
  if (bank === 'pipeline') return pipelineReadAggregate(classLevel, stages);
  return legacyModel(classLevel)
    .aggregate(stages as any[])
    .allowDiskUse(true)
    .exec() as Promise<any[]>;
}

// ── Questions by where they came from ───────────────────────────────────────

/**
 * Questions by reference, from whichever bank and class collection each one
 * lives in. Returns id → document (the bank's own document, normalized for
 * the pipeline). Unknown ids are simply absent.
 */
export async function findQuestionsByRefs(
  refs: QuestionRef[],
  select?: string,
): Promise<Map<string, any>> {
  const groups = new Map<
    string,
    { bank: Bank; classLevel: number; ids: string[] }
  >();
  for (const ref of refs || []) {
    const id = String(ref?.id || '');
    if (!isObjectIdString(id)) continue;
    const bank: Bank = ref.bank === 'pipeline' ? 'pipeline' : 'legacy';
    const classLevel = Number(ref.classLevel);
    if (!Number.isInteger(classLevel) || classLevel < 1 || classLevel > 12)
      continue;
    const key = `${bank}:${classLevel}`;
    const group = groups.get(key) || { bank, classLevel, ids: [] };
    group.ids.push(id);
    groups.set(key, group);
  }
  const out = new Map<string, any>();
  await Promise.all(
    [...groups.values()].map(async (g) => {
      const docs =
        g.bank === 'pipeline'
          ? await findPipelineQuestionsByIds(
              g.classLevel,
              g.ids,
              select ? { select } : {},
            )
          : await (select
              ? legacyModel(g.classLevel)
                  .find({
                    _id: { $in: g.ids.map((id) => new Types.ObjectId(id)) },
                  })
                  .select(select)
                  .lean()
              : legacyModel(g.classLevel)
                  .find({
                    _id: { $in: g.ids.map((id) => new Types.ObjectId(id)) },
                  })
                  .lean());
      for (const doc of docs as any[])
        out.set(String(doc._id), {
          ...doc,
          questionBank: g.bank,
          sourceClass: g.classLevel,
        });
    }),
  );
  return out;
}

/** The refs an attempt (or a fixed paper) stores, cleaned. */
export function refsOf(record: any): QuestionRef[] {
  const raw = Array.isArray(record?.questionRefs)
    ? record.questionRefs
    : Array.isArray(record)
      ? record
      : [];
  return raw
    .map((r: any) => ({
      id: String(r?.id || ''),
      bank: (r?.bank === 'pipeline' ? 'pipeline' : 'legacy') as Bank,
      classLevel: Number(r?.classLevel),
    }))
    .filter(
      (r: QuestionRef) =>
        isObjectIdString(r.id) && Number.isInteger(r.classLevel),
    );
}

// ── Candidates for a random paper ───────────────────────────────────────────

export interface Candidate {
  _id: string;
  subject?: string;
  chapter?: string;
  difficulty?: string;
  bank: Bank;
  classLevel: number;
}

const CANDIDATE_FIELDS =
  '_id type options isActive subject chapter difficulty board';

/**
 * Every eligible question for one subject across the given banks and class
 * collections (no text, no figures). The exact "one correct option" test is
 * applied here, on the rows read, so this works the same on every bank.
 */
export async function paperCandidates(spec: {
  banks: Bank[];
  classes: number[];
  boards: string[];
  subject: string;
}): Promise<Candidate[]> {
  const filter = eligibleQuestionFilter({
    boards: spec.boards,
    subjects: [spec.subject],
  });
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const bank of spec.banks) {
    if (!bankEnabled(bank)) continue;
    for (const classLevel of spec.classes) {
      const docs =
        bank === 'pipeline'
          ? await pipelineReadFind(classLevel, filter, CANDIDATE_FIELDS)
          : await legacyModel(classLevel)
              .find(filter)
              .select(CANDIDATE_FIELDS)
              .lean();
      for (const doc of docs as any[]) {
        const id = String(doc._id);
        if (seen.has(id) || !isPaperEligibleQuestion(doc)) continue;
        seen.add(id);
        out.push({
          _id: id,
          subject: doc.subject,
          chapter: doc.chapter,
          difficulty: doc.difficulty,
          bank,
          classLevel,
        });
      }
    }
  }
  return out;
}

function shuffle<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const sectionKey = (subject: unknown) => {
  // A Map key in the attempt record: no dots, no leading $.
  const name = subjectDisplay(subject) || 'General';
  return name.replace(/[.$]/g, ' ').trim() || 'General';
};

export interface DrawnPaper {
  refs: QuestionRef[];
  subjectQuestions: Record<string, string[]>;
}

/**
 * One candidate's paper from a redesigned paper (fixed or random). Throws an
 * Error whose message contains "not available yet" when the bank cannot fill
 * it, which the AGAT flow reports as "this paper is not available right now".
 */
export async function drawMixedPaper(
  test: any,
  classLevel: number,
): Promise<DrawnPaper> {
  const mode = paperModeOf(test);
  const subjectQuestions: Record<string, string[]> = {};
  let picked: Array<{ ref: QuestionRef; subject: string }> = [];

  if (mode === 'fixed') {
    const fixed: FixedQuestion[] = (test.fixedQuestions || []).map(
      (q: any) => ({
        id: String(q.id),
        bank: q.bank === 'pipeline' ? 'pipeline' : 'legacy',
        classLevel: Number(q.classLevel),
        subject: String(q.subject || ''),
      }),
    );
    const found = await findQuestionsByRefs(fixed, '_id type options isActive');
    const missing = fixed.filter(
      (q) => !isPaperEligibleQuestion(found.get(q.id)),
    );
    if (!fixed.length || missing.length) {
      throw new Error(
        `Questions for Class ${classLevel} are not available yet: ${missing.length} of this paper's ${fixed.length} questions are no longer in the question bank.`,
      );
    }
    picked = fixed.map((q) => ({
      ref: { id: q.id, bank: q.bank, classLevel: q.classLevel },
      subject: q.subject,
    }));
  } else if (mode === 'random') {
    const pool: PoolSpec = test.pool || { banks: [], boards: [], classes: [] };
    const classes = poolClassesFor(pool, classLevel);
    const used = new Set<string>();
    for (const section of (test.sections || []) as Section[]) {
      const candidates = await paperCandidates({
        banks: pool.banks || [],
        classes,
        boards: pool.boards || [],
        subject: section.subject,
      });
      const chosen = stratifiedPick(candidates, section.count, used);
      if (chosen.length < section.count) {
        throw new Error(
          `Questions for Class ${classLevel} - ${section.subject} are not available yet. Required: ${section.count}, Found: ${chosen.length}`,
        );
      }
      for (const c of chosen) {
        used.add(c._id);
        picked.push({
          ref: { id: c._id, bank: c.bank, classLevel: c.classLevel },
          subject: section.subject,
        });
      }
    }
  } else {
    throw new Error('This paper does not choose its own questions');
  }

  if (test.shuffleQuestions !== false) shuffle(picked);
  for (const p of picked)
    (subjectQuestions[sectionKey(p.subject)] ||= []).push(p.ref.id);
  return { refs: picked.map((p) => p.ref), subjectQuestions };
}

/**
 * Why a redesigned paper cannot start, or [] when it can: fixed papers whose
 * questions left the bank, random papers whose pool is too small for a class.
 */
export async function mixedPaperShortfalls(
  test: any,
  classesIn?: number[],
): Promise<string[]> {
  const mode = paperModeOf(test);
  if (mode === 'fixed') {
    const fixed = refsOf(test.fixedQuestions || []);
    if (!fixed.length) return ['This paper has no questions'];
    const found = await findQuestionsByRefs(fixed, '_id type options isActive');
    const missing = fixed.filter(
      (q) => !isPaperEligibleQuestion(found.get(q.id)),
    ).length;
    return missing
      ? [
          `${missing} of the ${fixed.length} questions are no longer in the question bank`,
        ]
      : [];
  }
  if (mode !== 'random') return [];
  const pool: PoolSpec = test.pool || { banks: [], boards: [], classes: [] };
  if (!(pool.banks || []).some((b) => bankEnabled(b)))
    return ['None of its question banks is available on this server'];
  const eligible = (classesIn || test.eligibleClasses || []).filter(
    (c: number) => (ELIGIBLE_CLASSES as readonly number[]).includes(Number(c)),
  );
  // A pool that names its class collections is the same for every class.
  const targets = (pool.classes || []).length
    ? [{ label: 'the chosen classes', classes: poolClassesFor(pool, 0) }]
    : eligible.map((c: number) => ({
        label: `Class ${c}`,
        classes: [Number(c)],
      }));
  const short: string[] = [];
  for (const target of targets) {
    for (const section of (test.sections || []) as Section[]) {
      const n = (
        await paperCandidates({
          banks: pool.banks,
          classes: target.classes,
          boards: pool.boards || [],
          subject: section.subject,
        })
      ).length;
      if (n < section.count)
        short.push(
          `${target.label} ${section.subject}: ${n} of ${section.count}`,
        );
    }
  }
  return short;
}

/** For the builder: per class (or once for a named pool), how many questions each subject can draw on. */
export async function checkRandomPool(input: {
  pool: PoolSpec;
  sections: Section[];
  eligibleClasses: number[];
}) {
  const pool = input.pool;
  const targets = pool.classes.length
    ? [
        {
          key: 'pool',
          label: `Class ${pool.classes.join(', ')} collections`,
          classes: pool.classes,
        },
      ]
    : input.eligibleClasses.map((c) => ({
        key: String(c),
        label: `Class ${c}`,
        classes: [c],
      }));
  const rows = [];
  for (const target of targets) {
    const cells = [];
    for (const section of input.sections) {
      const available = (
        await paperCandidates({
          banks: pool.banks,
          classes: target.classes,
          boards: pool.boards,
          subject: section.subject,
        })
      ).length;
      cells.push({
        subject: section.subject,
        needed: section.count,
        available,
        enough: available >= section.count,
      });
    }
    rows.push({ key: target.key, label: target.label, cells });
  }
  return { rows, ok: rows.every((r) => r.cells.every((c) => c.enough)) };
}

// ── Browsing (the builder's question picker) ────────────────────────────────

const HAS_FIGURE = {
  $or: [
    { $gt: [{ $strLenCP: { $ifNull: ['$diagramUrl', ''] } }, 0] },
    { $gt: [{ $strLenCP: { $ifNull: ['$diagram.url', ''] } }, 0] },
    { $gt: [{ $strLenCP: { $ifNull: ['$diagram.svgInline', ''] } }, 0] },
  ],
};

/** A figure URL a list may carry: https only (inline images are large; the detail read serves them). */
const LINKED_FIGURE = {
  $let: {
    vars: {
      u: { $ifNull: ['$diagram.url', { $ifNull: ['$diagramUrl', ''] }] },
    },
    in: {
      $cond: [
        { $regexMatch: { input: '$$u', regex: '^https://' } },
        '$$u',
        '$$REMOVE',
      ],
    },
  },
};

const LIST_PROJECTION: Record<string, any> = {
  text: 1,
  type: 1,
  options: 1,
  subject: 1,
  chapter: 1,
  topic: 1,
  difficulty: 1,
  board: 1,
  marks: 1,
  isPYQ: 1,
  pyqYear: 1,
  pyqExam: 1,
  questionOrigin: 1,
  bookQuestionRef: 1,
  hasDiagram: HAS_FIGURE,
  figureUrl: LINKED_FIGURE,
};

function listItem(doc: any, bank: Bank, classLevel: number) {
  return {
    id: String(doc._id),
    bank,
    classLevel,
    text: String(doc.text || ''),
    options: (Array.isArray(doc.options) ? doc.options : []).map((o: any) => ({
      id: String(o?._id || ''),
      text: String(o?.text || ''),
      isCorrect: o?.isCorrect === true,
    })),
    subject: subjectDisplay(doc.subject) || 'General',
    chapter: doc.chapter || '',
    topic: doc.topic || '',
    difficulty: doc.difficulty || '',
    board: doc.board || '',
    marks: Number(doc.marks) > 0 ? Number(doc.marks) : 1,
    pyq: doc.isPYQ ? [doc.pyqExam, doc.pyqYear].filter(Boolean).join(' ') : '',
    origin: doc.questionOrigin || '',
    bookRef: doc.bookQuestionRef || '',
    hasFigure: Boolean(doc.hasDiagram),
    figureUrl: typeof doc.figureUrl === 'string' ? doc.figureUrl : '',
  };
}

/** One page of a class collection's eligible questions, with the filter values and their counts. */
export async function searchQuestions(
  bankIn: unknown,
  classIn: unknown,
  filters: QuestionFilters,
  pageIn: unknown,
  limitIn: unknown,
) {
  const { bank, classLevel } = requireBankClass(bankIn, classIn);
  const limit = Math.min(
    100,
    Math.max(1, Number.parseInt(String(limitIn ?? '25'), 10) || 25),
  );
  const page = Math.max(1, Number.parseInt(String(pageIn ?? '1'), 10) || 1);
  const [facets] = await aggregateOn(
    bank,
    classLevel,
    browseStages(filters, (page - 1) * limit, limit, LIST_PROJECTION),
  );
  const total = facets?.total?.[0]?.n || 0;
  const chapters = (facets?.chapters || [])
    .filter((r: any) => r?._id?.chapter)
    .map((r: any) => ({
      value: String(r._id.chapter),
      subject: subjectDisplay(r._id.subject) || '',
      count: Number(r.n) || 0,
      order: typeof r.order === 'number' ? r.order : null,
    }))
    .sort(
      (a: any, b: any) =>
        a.subject.localeCompare(b.subject) ||
        (a.order ?? 999) - (b.order ?? 999) ||
        a.value.localeCompare(b.value),
    );
  const difficultyOrder = ['easy', 'medium', 'hard'];
  return {
    bank,
    classLevel,
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    items: (facets?.items || []).map((d: any) => listItem(d, bank, classLevel)),
    facets: {
      boards: facetList(facets?.boards),
      subjects: subjectFacet(facets?.subjects),
      chapters,
      difficulties: facetList(facets?.difficulties).sort(
        (a, b) =>
          difficultyOrder.indexOf(a.value) - difficultyOrder.indexOf(b.value),
      ),
    },
  };
}

/** One question in full, figure included, for the builder's preview. */
export async function questionDetail(
  bankIn: unknown,
  classIn: unknown,
  idIn: unknown,
) {
  const { bank, classLevel } = requireBankClass(bankIn, classIn);
  const id = String(idIn || '');
  if (!isObjectIdString(id))
    throw httpError(404, 'Question not found', 'AGAT_QUESTION_NOT_FOUND');
  const found = await findQuestionsByRefs([{ id, bank, classLevel }]);
  const doc = found.get(id);
  if (!doc)
    throw httpError(404, 'Question not found', 'AGAT_QUESTION_NOT_FOUND');
  const figure = String(doc.diagram?.url || doc.diagramUrl || '');
  return {
    ...listItem({ ...doc, hasDiagram: Boolean(figure) }, bank, classLevel),
    figureUrl:
      /^https:\/\//i.test(figure) || isInlineImage(figure) ? figure : '',
    explanation: String(doc.explanation || ''),
    eligible: isPaperEligibleQuestion(doc),
  };
}

// ── Overview: what each bank holds ──────────────────────────────────────────

const OVERVIEW_TTL_MS = 60_000;
const overviewCache = new Map<string, { at: number; value: any }>();

/** Per bank and class collection: eligible questions, by board and subject. Cached a minute. */
export async function sourcesOverview() {
  const key = currentOrgId() || '-';
  const hit = overviewCache.get(key);
  if (hit && Date.now() - hit.at < OVERVIEW_TTL_MS) return hit.value;

  const banks = await Promise.all(
    BANKS.map(async (bank) => {
      if (!bankEnabled(bank))
        return { bank, label: BANK_LABELS[bank], enabled: false, classes: [] };
      const classes = await Promise.all(
        SOURCE_CLASSES.map(async (classLevel) => {
          try {
            const [f] = await aggregateOn(bank, classLevel, overviewStages());
            return {
              classLevel,
              total: f?.total?.[0]?.n || 0,
              boards: facetList(f?.boards),
              subjects: subjectFacet(f?.subjects),
            };
          } catch (err) {
            console.warn(
              `[agat] overview of ${bank} class ${classLevel} failed:`,
              (err as Error)?.message,
            );
            return {
              classLevel,
              total: 0,
              boards: [],
              subjects: [],
              error: true,
            };
          }
        }),
      );
      return { bank, label: BANK_LABELS[bank], enabled: true, classes };
    }),
  );
  const value = { banks };
  overviewCache.set(key, { at: Date.now(), value });
  return value;
}

/** Subject keys present in a set of fixed questions (for messages). */
export const subjectsOfRefs = (refs: FixedQuestion[]) => [
  ...new Set(refs.map((r) => subjectKey(r.subject))),
];
