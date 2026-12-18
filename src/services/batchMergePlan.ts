/**
 * The existing system's "Advanced" + "Basic" → "Advanced/Basic" batch merge,
 * as a plan. Pure: rows in, decisions out; no database.
 *
 * Until schedule-import phase 2 this ran inside every read of the batch list
 * (GET /api/schedule/batches and the student/class pickers), so a GET could
 * create, rename and delete batches and move students and classes. It now runs
 * only when a person runs scripts/merge-advanced-basic-batches.ts, which prints
 * this plan and writes it only with --apply.
 *
 * The rule is the one the read path applied, per organization (rows with no
 * organization — the existing system's own data — are one group):
 *   - the batches named like a source ("Advanced", "Basic") or like the target
 *     ("Advanced/Basic"), compared without case or spaces, are related;
 *   - the target keeps, or is created with, the union of their classes (in
 *     class order) and is the default batch if any of them was;
 *   - the source batches are removed, and their students and classes move to
 *     the target name.
 * Differences from the read path, all on the cautious side:
 *   - nothing is planned when there is no source batch to fold in (the read
 *     path also rewrote a lone "Advanced/Basic" batch's classes on every read);
 *   - a class the system does not know is listed, not silently dropped;
 *   - a group it cannot merge safely (two batches named like the target, or no
 *     class it knows) is listed for review and left alone;
 *   - organizations are never mixed: with no organization in context the read
 *     path merged every organization's "Advanced" and "Basic" together.
 */

import {
  legacyClassLevels,
  resolveClassKey,
  type ResolvedClassLevel,
} from '../core/config/orgConfig';

export interface BatchMergeRule {
  merge: string[];
  into: string;
}

/** The existing system's historical rule. Organizations on the platform own their batches. */
export const LEGACY_BATCH_MERGE_RULES: ReadonlyArray<BatchMergeRule> = [
  { merge: ['Advanced', 'Basic'], into: 'Advanced/Basic' },
];

/**
 * The batch to use instead of a new one called `name`, when `name` is one the
 * existing system folds into another ("Advanced" or "Basic", any case or
 * spacing → "Advanced/Basic"); null for any other name. A new batch of that
 * name would undo the merge, so the existing system does not make one.
 */
export function mergedAwayBatch(
  name: unknown,
  rules: ReadonlyArray<BatchMergeRule> = LEGACY_BATCH_MERGE_RULES,
): string | null {
  const wanted = normalizeBatchLabel(String(name ?? ''));
  if (!wanted) return null;
  const rule = rules.find((r) =>
    r.merge.some((merged) => normalizeBatchLabel(merged) === wanted),
  );
  return rule ? rule.into : null;
}

/** A stored batch, as the script reads it. */
export interface MergeBatchRow {
  _id: unknown;
  name?: unknown;
  classLevels?: unknown;
  isDefault?: unknown;
  orgId?: unknown;
}

export interface BatchMergeStep {
  /** The organization, printed; null for rows with none. */
  org: string | null;
  /** The stored orgId value of the group's rows, to write on a new batch as-is. */
  orgId: unknown;
  target: string;
  /** The batch already named like the target, kept and updated; null when one is created. */
  keep: {
    id: unknown;
    name: string;
    classLevels: string[];
    isDefault: boolean;
  } | null;
  classLevels: string[];
  isDefault: boolean;
  /** The source batches: removed, their members moved to `target`. */
  remove: Array<{
    id: unknown;
    name: string;
    classLevels: string[];
    isDefault: boolean;
  }>;
  /** The stored names of `remove` — what students and classes are matched on. */
  removeNames: string[];
  /** Class values on the related batches that are not classes of this system. */
  unknownClassLevels: string[];
}

export interface BatchMergeReview {
  org: string | null;
  target: string;
  batches: string[];
  reason: string;
}

export interface BatchMergePlan {
  scanned: number;
  steps: BatchMergeStep[];
  review: BatchMergeReview[];
}

export const normalizeBatchLabel = (input: string): string =>
  input.trim().toLowerCase().replace(/\s+/g, '');

const orgKeyOf = (orgId: unknown): string | null =>
  orgId === undefined || orgId === null || orgId === '' ? null : String(orgId);

const asStrings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.map((v) => String(v ?? '').trim()).filter(Boolean)
    : [];

export function planBatchMerge(
  rows: MergeBatchRow[],
  options: {
    rules?: ReadonlyArray<BatchMergeRule>;
    classLevels?: ResolvedClassLevel[];
  } = {},
): BatchMergePlan {
  const rules = options.rules ?? LEGACY_BATCH_MERGE_RULES;
  const levels = options.classLevels ?? legacyClassLevels();
  const rank = new Map(
    levels.map((level, index) => [level.key, level.order ?? index]),
  );
  const byClassOrder = (a: string, b: string) =>
    (rank.get(a) ?? 999) - (rank.get(b) ?? 999);

  const groups = new Map<string | null, MergeBatchRow[]>();
  for (const row of rows) {
    const key = orgKeyOf(row.orgId);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  const plan: BatchMergePlan = { scanned: rows.length, steps: [], review: [] };

  const orgOrder = [...groups.keys()].sort((a, b) =>
    (a ?? '').localeCompare(b ?? ''),
  );
  for (const org of orgOrder) {
    let group = groups.get(org)!;
    for (const rule of rules) {
      const sources = (rule.merge ?? [])
        .map((name) => normalizeBatchLabel(String(name ?? '')))
        .filter(Boolean);
      const target = String(rule.into ?? '').trim();
      if (!sources.length || !target) continue;
      const targetLabel = normalizeBatchLabel(target);

      const label = (row: MergeBatchRow) =>
        normalizeBatchLabel(String(row.name ?? ''));
      const legacy = group.filter((row) => sources.includes(label(row)));
      if (!legacy.length) continue;
      const targets = group.filter((row) => label(row) === targetLabel);
      const related = [...targets, ...legacy];
      const names = related.map((row) => String(row.name ?? ''));

      if (targets.length > 1) {
        plan.review.push({
          org,
          target,
          batches: names,
          reason: `more than one batch is named like "${target}"`,
        });
        continue;
      }

      const stored = related.flatMap((row) => asStrings(row.classLevels));
      const known = stored.map((value) => resolveClassKey(value, levels));
      const classLevels = Array.from(
        new Set(known.filter((key): key is string => Boolean(key))),
      ).sort(byClassOrder);
      const unknownClassLevels = Array.from(
        new Set(stored.filter((_, i) => !known[i])),
      );
      if (!classLevels.length) {
        plan.review.push({
          org,
          target,
          batches: names,
          reason: 'none of their classes is a class of this system',
        });
        continue;
      }

      const keep = targets[0];
      plan.steps.push({
        org,
        orgId: related[0].orgId ?? null,
        target,
        keep: keep
          ? {
              id: keep._id,
              name: String(keep.name ?? ''),
              classLevels: asStrings(keep.classLevels),
              isDefault: Boolean(keep.isDefault),
            }
          : null,
        classLevels,
        isDefault: related.some((row) => Boolean(row.isDefault)),
        remove: legacy.map((row) => ({
          id: row._id,
          name: String(row.name ?? ''),
          classLevels: asStrings(row.classLevels),
          isDefault: Boolean(row.isDefault),
        })),
        removeNames: Array.from(
          new Set(legacy.map((row) => String(row.name ?? ''))),
        ),
        unknownClassLevels,
      });

      // A later rule sees this one's result, as the read path's loop did.
      const merged: MergeBatchRow = {
        _id: keep?._id ?? null,
        name: target,
        classLevels,
        isDefault: plan.steps[plan.steps.length - 1].isDefault,
        orgId: related[0].orgId,
      };
      group = [...group.filter((row) => !related.includes(row)), merged];
    }
  }

  return plan;
}

/**
 * A class's `batches` list after the merge: each removed name replaced by the
 * target, once. Null when the list names none of them.
 */
export function mergedBatchList(
  list: unknown,
  removeNames: string[],
  target: string,
): string[] | null {
  if (!Array.isArray(list)) return null;
  const values = list.map((v) => String(v ?? ''));
  if (!values.some((v) => removeNames.includes(v))) return null;
  const out: string[] = [];
  for (const value of values) {
    const next = removeNames.includes(value) ? target : value;
    if (!out.includes(next)) out.push(next);
  }
  return out;
}
