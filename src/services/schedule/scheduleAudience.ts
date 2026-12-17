/**
 * Who a schedule row belongs to, as Mongo filters.
 *
 * Every name that reaches a pattern here is escaped and anchored: a name is
 * data, never a regular expression. Built from a user's name unescaped, "A.(b"
 * threw (an unterminated group), and "A.b" matched "AXb" too.
 */

// A row filter is a Mongo query of any shape.
/* eslint-disable @typescript-eslint/no-explicit-any */

/** Every regular-expression metacharacter in `text`, escaped. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A person's name as a whole-string, case-insensitive pattern. Escaped, so a
 * name such as "A.(b" or "A. Kumar (Sir)" matches itself only, instead of
 * throwing or matching other names. Null when there is no name.
 */
export function exactNameRegex(name: unknown): RegExp | null {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return null;
  return new RegExp(`^${escapeRegExp(trimmed)}$`, 'i');
}

/**
 * Rows a teacher teaches.
 *
 * By id wherever the row has one: the teacher's own id, Mongo `_id` or
 * Firebase uid. A name decides only for rows that carry no teacher id — older
 * rows that stored the NAME in `teacherId`, or none at all — so a teacher can
 * never pick up a colleague's classes because the two share a name. The name
 * is escaped and matched as the whole string, case-insensitively. A class they
 * teach together with someone else is theirs too, by the same two rules.
 */
export function teacherAudienceClause(user: any): { $or: any[] } {
  const ids = Array.from(
    new Set(
      [user?.id, user?._id, user?.firebaseUid]
        .filter(Boolean)
        .map((v) => String(v)),
    ),
  );
  const nameRegex = exactNameRegex(user?.name);
  return {
    $or: [
      // `$in: []` matches nothing, and keeps `$or` non-empty for a user with neither.
      { teacherId: { $in: ids } },
      { 'coTeachers.teacherId': { $in: ids } },
      ...(nameRegex
        ? [
            // Some older schedules store the teacher's name in teacherId.
            { teacherId: { $regex: nameRegex } },
            // And some have no teacher id at all, only a name.
            {
              teacherId: { $in: [null, ''] },
              teacherName: { $regex: nameRegex },
            },
            {
              coTeachers: {
                $elemMatch: {
                  teacherId: { $in: [null, ''] },
                  teacherName: { $regex: nameRegex },
                },
              },
            },
          ]
        : []),
    ],
  };
}
