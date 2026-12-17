/**
 * Subjects available to a teacher's picker, per organization.
 *
 * ── Read path reuses the existing registry, write path is new ──────────────
 * `Subject` (models/Subject.ts) and `getOrgConfiguration()` (core/config/orgConfig)
 * already existed — a per-org `Subject` collection with a legacy-list fallback
 * for any org that has never configured its own. What was missing was any way
 * to ADD to that collection outside the platform console's all-or-nothing
 * `setOrganizationConfig` (which deletes and replaces the whole list). This
 * file is that additive path: list what a teacher can pick from, and let one
 * be created without touching the admin bulk-replace flow at all.
 *
 * ── Why not just call getOrgConfiguration() here ────────────────────────────
 * That helper returns bare names (`string[]`) with no id, which is enough for
 * a read-only picker but not for a create flow that needs to hand back "here is
 * the row you just made". It also, deliberately, never seeds the database — an
 * org with zero rows keeps reading the constant forever. The moment a teacher
 * adds ONE custom subject that can no longer be true: `Subject.find()` would
 * return only that one row and the other fourteen legacy subjects would vanish
 * from every picker in the org. `ensureSeeded()` below exists to make "add a
 * subject" additive from the teacher's point of view even though the
 * underlying storage flips from constant-backed to database-backed.
 *
 * ── The pre-tenancy bucket ───────────────────────────────────────────────────
 * Production runs today with no TENANT_MODE / ORG_ID configured at all — see
 * core/tenancy/config.ts. `currentOrgId()` is null for every request. Subjects
 * created in that state have no `orgId` field at all (never set to null;
 * genuinely absent, matching every other document written before tenancy
 * existed — same convention `batchConfigService.orgScope()` uses for `Batch`).
 * They form one shared bucket, which is correct: today there is exactly one
 * institute using this deployment. When `api-legacy` is later pinned to a real
 * ORG_ID, those rows become a backfill candidate like every other
 * pre-tenancy collection — not a new problem this feature introduces.
 */

import Subject from '../models/Subject';
import { currentOrgId } from '../core/tenancy/context';
import {
  CURRICULUM_SUBJECT_ALIASES,
  CURRICULUM_SUBJECTS,
} from '../config/subjects';
import { AliasError, normalizeLabel, requireAlias } from '../utils/labels';

export class SubjectValidationError extends Error {}

export class SubjectConflictError extends Error {
  constructor(public readonly existingName: string) {
    super(`A subject named "${existingName}" already exists.`);
    this.name = 'SubjectConflictError';
  }
}

export interface SubjectDTO {
  id: string;
  name: string;
  /** Short names the timetable uses ("bio"). */
  aliases: string[];
}

/** The id of a subject on the built-in list, which has no stored row yet. */
const BUILT_IN_PREFIX = 'legacy:';

const toDTO = (row: {
  _id: unknown;
  name: string;
  aliases?: string[];
}): SubjectDTO => ({
  id: String(row._id),
  name: row.name,
  aliases: row.aliases ?? [],
});

const MAX_NAME_LENGTH = 60;

/** Collapse internal whitespace runs and trim ends. Does not touch casing. */
function normalizeName(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

/** Same convention as `batchConfigService.orgScope()`: scope when there is a
 *  tenant, and match the single pre-tenancy bucket (no `orgId` field on any
 *  document) when there is not. */
function orgScope(): Record<string, unknown> {
  const orgId = currentOrgId();
  return orgId ? { orgId } : {};
}

export async function listSubjects(): Promise<{ subjects: SubjectDTO[]; usingDefaults: boolean }> {
  const rows = await Subject.find({ ...orgScope(), isActive: true })
    .sort({ order: 1, name: 1 })
    .lean();

  if (!rows.length) {
    return {
      subjects: CURRICULUM_SUBJECTS.map((name) => ({
        id: `${BUILT_IN_PREFIX}${name}`,
        name,
        aliases: CURRICULUM_SUBJECT_ALIASES[name] ?? [],
      })),
      usingDefaults: true,
    };
  }

  return {
    subjects: rows.map(toDTO),
    usingDefaults: false,
  };
}

/**
 * If this org (or the pre-tenancy bucket) has never stored a subject, seed it
 * with today's constant list first — so the org's very first custom subject
 * doesn't silently delete the other fourteen from every picker.
 *
 * Idempotent and race-safe: `insertMany(..., { ordered: false })` lets
 * independent rows insert even when some collide with a concurrent seed
 * attempt (or with rows another request just inserted), and duplicate-key
 * failures on those specific rows are swallowed — the row existing at all is
 * the only thing this needed. Anything that is NOT a duplicate-key failure is
 * rethrown; a seed that failed for a real reason must not look like success.
 */
async function ensureSeeded(): Promise<void> {
  const scope = orgScope();
  const alreadySeeded = await Subject.exists(scope);
  if (alreadySeeded) return;

  const orgId = currentOrgId();
  const docs = CURRICULUM_SUBJECTS.map((name, index) => ({
    ...(orgId ? { orgId } : {}),
    name,
    aliases: CURRICULUM_SUBJECT_ALIASES[name] ?? [],
    order: index,
    isActive: true,
  }));

  try {
    await Subject.insertMany(docs, { ordered: false });
  } catch (error) {
    const writeErrors: Array<{ code?: number; err?: { code?: number } }> =
      (error as { writeErrors?: unknown[] })?.writeErrors as never[] | undefined ??
      (error as { errors?: unknown[] })?.errors as never[] | undefined ??
      [];
    const topLevelCode = (error as { code?: number })?.code;
    const allDuplicates =
      writeErrors.length > 0
        ? writeErrors.every((e) => (e.code ?? e.err?.code) === 11000)
        : topLevelCode === 11000;

    if (!allDuplicates) throw error;
  }
}

/**
 * Create a subject for the current organization (or the shared pre-tenancy
 * bucket). Validates, seeds the legacy list on first use, and rejects a
 * case-insensitive duplicate — including one lost to a concurrent request,
 * via the `{ orgId, nameLower }` unique index on the model, which is the part
 * an app-level `findOne` check alone cannot guarantee under a race.
 */
export async function createSubject(
  rawName: unknown,
): Promise<{ subject: SubjectDTO; subjects: SubjectDTO[] }> {
  const name = normalizeName(rawName);

  if (!name) {
    throw new SubjectValidationError('Subject name cannot be empty.');
  }
  if (name.length > MAX_NAME_LENGTH) {
    throw new SubjectValidationError(`Subject name must be ${MAX_NAME_LENGTH} characters or fewer.`);
  }

  await ensureSeeded();

  const scope = orgScope();
  const nameLower = name.toLowerCase();

  const existing =
    (await Subject.findOne({ ...scope, nameLower }).lean()) ??
    // "Bio" is already how the timetable writes Biology.
    (await Subject.findOne({
      ...scope,
      isActive: true,
      aliases: normalizeLabel(name),
    }).lean());
  if (existing) {
    throw new SubjectConflictError(existing.name);
  }

  const orgId = currentOrgId();
  const last = await Subject.findOne(scope).sort({ order: -1 }).select('order').lean();
  const nextOrder = (last?.order ?? -1) + 1;

  let created;
  try {
    created = await Subject.create({
      ...(orgId ? { orgId } : {}),
      name,
      order: nextOrder,
      isActive: true,
    });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      // Lost a race to a concurrent create for the same name between our check
      // and our insert. The winner's row is what the caller should see.
      const clash = await Subject.findOne({ ...scope, nameLower }).lean();
      throw new SubjectConflictError(clash?.name ?? name);
    }
    throw error;
  }

  const { subjects } = await listSubjects();
  return { subject: toDTO(created), subjects };
}

/**
 * One of this organization's subjects by the id a picker holds, or null. An id
 * from the built-in list ("legacy:Biology") has no row until something refers
 * to it, so choosing one stores the list first.
 */
export async function resolveSubject(id: string): Promise<SubjectDTO | null> {
  const scope = orgScope();
  if (id.startsWith(BUILT_IN_PREFIX)) {
    await ensureSeeded();
    const nameLower = normalizeName(
      id.slice(BUILT_IN_PREFIX.length),
    ).toLowerCase();
    const row = await Subject.findOne({
      ...scope,
      nameLower,
      isActive: true,
    }).lean();
    return row ? toDTO(row) : null;
  }
  if (!/^[0-9a-f]{24}$/i.test(id)) return null;
  const row = await Subject.findOne({
    ...scope,
    _id: id,
    isActive: true,
  }).lean();
  return row ? toDTO(row) : null;
}

/** Replace a subject's short names. One short name means one subject. */
export async function setSubjectAliases(
  id: string,
  input: unknown,
): Promise<SubjectDTO> {
  if (!Array.isArray(input))
    throw new AliasError(400, 'aliases must be a list.');
  const wanted = Array.from(new Set(input.map((alias) => requireAlias(alias))));
  const subject = await resolveSubject(id);
  if (!subject) throw new AliasError(404, 'Subject not found');

  const { subjects } = await listSubjects();
  const aliases = wanted.filter(
    (alias) => alias !== normalizeLabel(subject.name),
  );
  for (const alias of aliases) {
    const owner = subjects.find(
      (other) =>
        other.id !== subject.id &&
        (normalizeLabel(other.name) === alias || other.aliases.includes(alias)),
    );
    if (owner)
      throw new AliasError(409, `"${alias}" already means ${owner.name}.`);
  }
  const saved = await Subject.findOneAndUpdate(
    { ...orgScope(), _id: subject.id },
    { $set: { aliases } },
    { new: true },
  ).lean();
  if (!saved) throw new AliasError(404, 'Subject not found');
  return toDTO(saved);
}
