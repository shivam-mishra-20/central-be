/**
 * Class levels and their batches, per organization.
 *
 * ── Each organization owns its batches ──────────────────────────────────────
 * Batches are optional and organization-specific. An organization creates,
 * renames and deletes its own through the batch routes; until it creates any,
 * every picker simply has none and a student needs no batch. The platform
 * never creates, merges, renames or deletes an organization's batches on its
 * own.
 *
 * ── Reading batches writes nothing ──────────────────────────────────────────
 * The existing system (`/api/*`, Abhigyan Gurukul's database) used to fold its
 * "Advanced" and "Basic" batches into "Advanced/Basic" every time batches were
 * read — creating, renaming and deleting batches and moving students and
 * classes inside GET requests. Since schedule-import phase 2 that merge is a
 * one-off script a person runs (scripts/merge-advanced-basic-batches.ts, dry
 * run by default; the rule is in services/batchMergePlan.ts). Every function
 * here only reads.
 *
 * Inputs:
 *   classes   getOrgConfiguration() — the org's ClassLevel rows, falling back to
 *             the legacy 7–12 when it has none.
 *   batches   the org's own Batch documents, scoped by orgId.
 */

import {
  getOrgConfiguration,
  matchClassLevel,
  resolveClassKey,
  storedClassValue,
} from '../core/config/orgConfig';

export interface StudentBatchClassRule {
  classValue: string;
  classLabel: string;
  batches: string[];
  requiresBatch: boolean;
}

export interface StudentBatchConfigResponse {
  classes: StudentBatchClassRule[];
  batchRules: Record<string, string[]>;
}

/**
 * Retained as a named export because other modules import it. It is now only a
 * FALLBACK — the live list comes from the organization's configuration.
 */
export const SUPPORTED_CLASS_VALUES = ['7', '8', '9', '10', '11', '12'];

export function matchBatchName(
  batchInput: string | undefined,
  allowedBatches: string[],
): string | null {
  if (!batchInput || typeof batchInput !== 'string') return null;

  const trimmed = batchInput.trim();
  if (!trimmed) return null;

  const exact = allowedBatches.find((item) => item === trimmed);
  if (exact) return exact;

  const byCaseInsensitive = allowedBatches.find(
    (item) => item.toLowerCase() === trimmed.toLowerCase(),
  );

  return byCaseInsensitive || null;
}

/** Why a student cannot be placed there. The message is meant for the person filling the form. */
export class PlacementError extends Error {
  constructor(
    readonly code: 'CLASS_UNKNOWN' | 'BATCH_NOT_IN_CLASS',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Where a student is placed: their class, and their batch when the class has
 * any. Throws a PlacementError.
 *
 * Classes are the organization's own. Without any configured (always, in the
 * existing system) they are 7–12, with the spellings and messages that has
 * always had — see matchClassLevel.
 */
export async function resolveStudentClassAndBatch(
  classLevelInput?: string,
  batchInput?: string,
): Promise<{ classLevel: string; batch: string }> {
  const configuration = await getOrgConfiguration();
  const level = matchClassLevel(classLevelInput, configuration);
  if (!level) {
    throw new PlacementError(
      'CLASS_UNKNOWN',
      configuration.usingDefaults.classLevels
        ? 'Student class must be between 7 and 12'
        : `Choose one of your institute's classes: ${configuration.classLevels.map((l) => l.label).join(', ')}`,
    );
  }

  const classLevel = storedClassValue(level);
  const config = await getStudentBatchConfigFromDatabase();
  const allowedBatches = config.batchRules[level.key] || [];
  if (allowedBatches.length === 0) return { classLevel, batch: '' };

  const matchedBatch = matchBatchName(batchInput, allowedBatches);
  if (!matchedBatch) {
    throw new PlacementError('BATCH_NOT_IN_CLASS', `Invalid batch for ${level.label}. Allowed: ${allowedBatches.join(', ')}`);
  }
  return { classLevel, batch: matchedBatch };
}

export async function getStudentBatchConfigFromDatabase(): Promise<StudentBatchConfigResponse> {
  const configuration = await getOrgConfiguration();
  const classKeys = configuration.classLevels.map((level) => level.key);

  const batchRules: Record<string, string[]> = Object.fromEntries(
    classKeys.map((classValue) => [classValue, []]),
  );

  const batchNameSets: Record<string, Set<string>> = Object.fromEntries(
    classKeys.map((classValue) => [classValue, new Set<string>()]),
  ) as Record<string, Set<string>>;

  configuration.batches.forEach((batch) => {
    const batchName = String(batch.name || '').trim();
    if (!batchName) return;

    (batch.classLevels ?? []).forEach((level) => {
      // `resolveClassKey`, not the old `normalizeClassValue`: that helper pulled
      // the first digits out of the string, so a non-numeric level such as
      // "Dropper" resolved to null and every batch on it silently vanished from
      // every picker.
      const normalized = resolveClassKey(String(level), configuration.classLevels);
      if (!normalized || !(normalized in batchNameSets)) return;
      batchNameSets[normalized].add(batchName);
    });
  });

  classKeys.forEach((classValue) => {
    batchRules[classValue] = Array.from(batchNameSets[classValue]).sort((a, b) =>
      a.localeCompare(b),
    );
  });

  return {
    classes: configuration.classLevels.map((level) => ({
      classValue: level.key,
      classLabel: level.label,
      batches: batchRules[level.key],
      requiresBatch: batchRules[level.key].length > 0,
    })),
    batchRules,
  };
}
