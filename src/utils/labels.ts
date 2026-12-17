/**
 * How a label is compared with another one.
 *
 * The daily sheet is typed by hand: "10th adv(GSEB)", "10TH Adv GSEB" and
 * "10th  adv (gseb)" are one batch. Short names (aliases) are stored in this
 * form, and text is put in this form before it is looked up.
 */

/** Longest short name an admin can save. */
export const ALIAS_MAX = 60;

/** Lowercase, single spaces, letters and digits only. Any script ("ધોરણ ૯" keeps its letters). */
export function normalizeLabel(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

/** `normalizeLabel` without its spaces: "P 2", "P-2" and "p2" are one room. */
export function compactLabel(value: unknown): string {
  return normalizeLabel(value).replace(/ /g, '');
}

/**
 * A list of short names as it is stored: normalised, blanks and repeats
 * dropped, order kept. Text that is not a list is read as no names.
 */
export function aliasList(
  values: unknown,
  normalize: (value: unknown) => string = normalizeLabel,
): string[] {
  if (!Array.isArray(values)) return [];
  return Array.from(
    new Set(values.map((value) => normalize(value)).filter(Boolean)),
  );
}

/** A short name that cannot be saved, with the sentence to show the admin. */
export class AliasError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

/** One short name, normalised, or an AliasError when there is nothing to save. */
export function requireAlias(
  value: unknown,
  normalize: (value: unknown) => string = normalizeLabel,
): string {
  const alias = normalize(value);
  if (!alias)
    throw new AliasError(
      400,
      'Type a short name with at least one letter or number.',
    );
  if (alias.length > ALIAS_MAX) {
    throw new AliasError(400, `Keep short names to ${ALIAS_MAX} characters.`);
  }
  return alias;
}
