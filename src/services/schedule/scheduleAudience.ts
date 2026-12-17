/**
 * Who a schedule row belongs to, as Mongo filters.
 *
 * A student's classes are found by class and batch, a teacher's by id alone.
 */

// A row filter is a Mongo query of any shape, and a user comes from either store.
/* eslint-disable @typescript-eslint/no-explicit-any */

/** Every regular-expression metacharacter in `text`, escaped. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeBatchName(value: unknown): string {
  return String(value ?? '').trim();
}

/** Every batch a stored class is for: its `batches`, else its one `batch`. */
export function getScheduleBatches(schedule: any): string[] {
  const listed = (Array.isArray(schedule?.batches) ? schedule.batches : [])
    .map(normalizeBatchName)
    .filter(Boolean);
  if (listed.length > 0) return Array.from(new Set<string>(listed));
  const single = normalizeBatchName(schedule?.batch);
  return single ? [single] : [];
}

/**
 * Rows a teacher teaches: theirs, or theirs together with someone else.
 *
 * By id only (the account's id or Firebase uid), never by name: two teachers
 * can share a name, and the daily sheet writes the same one several ways. A
 * class that names its teacher without an id is shown to nobody as their own;
 * scripts/schedule-teacher-ids.ts lists those and links the ones it can.
 */
export function teacherAudienceClause(user: any): { $or: any[] } {
  const ids = Array.from(
    new Set(
      [user?.id, user?._id, user?.firebaseUid]
        .filter(Boolean)
        .map((id) => String(id)),
    ),
  );
  // `$in: []` matches nothing: a user with no id has no classes.
  return {
    $or: [
      { teacherId: { $in: ids } },
      { 'coTeachers.teacherId': { $in: ids } },
    ],
  };
}

function studentClassClause(classVariants: string[], userBatch: string): any {
  const batch = normalizeBatchName(userBatch);
  return {
    classLevel: { $in: classVariants },
    $or: batch
      ? [
          { batch: { $in: [batch, 'All Batches', 'All'] } },
          { batches: batch },
          { batches: { $in: ['All Batches', 'All'] } },
        ]
      : [
          { batch: { $in: ['', null] } },
          { batch: { $exists: false } },
          { batches: { $size: 0 } },
          { batches: { $exists: false } },
        ],
  };
}

/**
 * Rows a student attends, as /live and /day-view have always matched them:
 * `strict` is their class and batch (or "All"), plus sessions naming them;
 * `relaxed` also accepts rows with no batch, and is tried for the weekly
 * timetable only when `strict` finds nothing.
 */
export function studentAudienceClauses(user: any): {
  strict: any;
  relaxed: any;
} {
  const userClassLevel = String(user.classLevel || '')
    .replace(/^Class\s*/i, '')
    .trim();
  const userBatch = user.batch || '';
  const classLevels = [
    userClassLevel,
    `Class ${userClassLevel}`,
    user.classLevel,
  ].filter(Boolean) as string[];
  const ids = Array.from(
    new Set(
      [user.id ?? user._id, user.firebaseUid].filter(Boolean).map(String),
    ),
  );
  const named = ids.map((id) => ({ students: id }));
  const everyone = ['All Batches', 'All'];
  return {
    strict: {
      $or: [studentClassClause(classLevels, userBatch), ...named],
    },
    relaxed: {
      classLevel: { $in: classLevels },
      $or: [
        {
          batch: {
            $in: [...(userBatch ? [userBatch] : []), ...everyone, '', null],
          },
        },
        { batch: { $exists: false } },
        { batches: { $in: [...(userBatch ? [userBatch] : []), ...everyone] } },
        { batches: { $size: 0 } },
        { batches: { $exists: false } },
        ...named,
      ],
    },
  };
}

/**
 * Whose classes a person is shown as their own: a student's class and batch, a
 * teacher's own classes. Anyone else is staff and gets the whole institute.
 * The two parts are `getClassesForDate`'s options of the same names.
 */
export function audienceOf(user: any): { match?: any; fallbackMatch?: any } {
  if (user.role === 'student') {
    const { strict, relaxed } = studentAudienceClauses(user);
    return { match: strict, fallbackMatch: relaxed };
  }
  if (user.role === 'teacher') return { match: teacherAudienceClause(user) };
  return {};
}

/** Staff see everything about a class; anyone else only what is theirs. */
export function isScheduleStaff(user: any): boolean {
  return user?.role === 'admin' || user?.role === 'teacher';
}
