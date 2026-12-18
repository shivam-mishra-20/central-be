/**
 * Reading a class out of a request body: the single-class form and the rows of
 * an import, by the same rules.
 */

import { clampRoomNumber } from './scheduleValidator';

export const isBlank = (value: unknown): boolean =>
  value === undefined || value === null || value === '';

/**
 * The room a class is given: a bookable room's number, null for "no room", or
 * 'rejected' when something was named that is not a room it can have.
 */
export function roomFromInput(
  raw: unknown,
  bookable: ReadonlySet<number>,
): number | null | 'rejected' {
  return isBlank(raw) ? null : (clampRoomNumber(raw, bookable) ?? 'rejected');
}

export type CoTeacherInput = { teacherId?: string; teacherName?: string };

/**
 * The other teachers of a class. `undefined` means "not given" (an edit leaves
 * the stored list alone); an empty list clears it. Each person once, and never
 * the main teacher again. Someone with only a name (nobody on the roster
 * answered to the sheet's text) is kept by that name.
 */
export function coTeachersFromInput(
  raw: unknown,
  mainTeacherId: unknown,
): CoTeacherInput[] | undefined {
  if (raw === undefined) return undefined;
  const seen = new Set([String(mainTeacherId ?? '').trim()]);
  const out: CoTeacherInput[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const teacherId = String(entry?.teacherId ?? '').trim();
    const teacherName = String(entry?.teacherName ?? '').trim();
    const key = teacherId || `name:${teacherName.toLowerCase()}`;
    if ((!teacherId && !teacherName) || seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...(teacherId ? { teacherId } : {}),
      ...(teacherName ? { teacherName } : {}),
    });
  }
  return out;
}

/**
 * The batches a review-screen row names. Accepts both shapes: `batches: []`
 * from the multi-select, and the older single `batch`. Deduped, blanks
 * dropped, order preserved: the first survives into `Schedule.batch` for the
 * many queries that still read it.
 */
export function entryBatches(entry: {
  batch?: unknown;
  batches?: unknown;
}): string[] {
  const raw = [
    ...(Array.isArray(entry?.batches) ? entry.batches : []),
    entry?.batch,
  ];
  return Array.from(
    new Set(raw.map((name) => String(name ?? '').trim()).filter(Boolean)),
  );
}
