/**
 * Classes that name a teacher without an account id, which nobody is shown as
 * their own (scheduleAudience.ts): what scripts/schedule-teacher-ids.ts would
 * link, and what is left for a person to decide. Pure.
 *
 * Older classes have the teacher's name in `teacherId`, or no id at all. A name
 * links to an account only when it is that account's whole name, whatever the
 * capitals and spaces, and only one teacher in the organization has it.
 */

export interface TeacherAccount {
  _id: unknown;
  name?: unknown;
  firebaseUid?: unknown;
  orgId?: unknown;
}

export interface TaughtRow {
  _id: unknown;
  orgId?: unknown;
  teacherId?: unknown;
  teacherName?: unknown;
  coTeachers?: { teacherId?: unknown; teacherName?: unknown }[] | null;
  [field: string]: unknown;
}

export interface TeacherLink {
  rowId: unknown;
  /** "teacherId", or "coTeachers.1.teacherId". */
  field: string;
  /** As stored, so that a write can check it is still that. */
  from: unknown;
  to: string;
  name: string;
}

export interface TeacherIdPlan {
  links: TeacherLink[];
  /** Already by account. */
  linked: number;
  /** Name → how many classes, where it is nobody's name or several people's. */
  nobody: Map<string, number>;
  several: Map<string, number>;
}

const clean = (value: unknown) =>
  String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ');
const inOrg = (orgId: unknown, value: string) =>
  `${orgId ? String(orgId) : ''}|${value}`;

/** Placeholders, not people. */
const NO_TEACHER = new Set(['', 'tba', 'tbd', 'n/a', 'na', 'none', '-']);

export function planTeacherIds(
  rows: TaughtRow[],
  accounts: TeacherAccount[],
): TeacherIdPlan {
  const ids = new Set<string>();
  const byName = new Map<string, string[]>();
  for (const account of accounts) {
    for (const id of [account._id, account.firebaseUid])
      if (id) ids.add(inOrg(account.orgId, String(id)));
    const name = clean(account.name).toLowerCase();
    if (!name) continue;
    const key = inOrg(account.orgId, name);
    byName.set(key, [...(byName.get(key) ?? []), String(account._id)]);
  }

  const plan: TeacherIdPlan = {
    links: [],
    linked: 0,
    nobody: new Map(),
    several: new Map(),
  };
  const count = (into: Map<string, number>, name: string) =>
    into.set(name, (into.get(name) ?? 0) + 1);

  for (const row of rows) {
    const teachers = [
      { field: 'teacherId', teacher: row as TaughtRow['coTeachers'][number] },
      ...(row.coTeachers ?? []).map((teacher, i) => ({
        field: `coTeachers.${i}.teacherId`,
        teacher,
      })),
    ];
    for (const { field, teacher } of teachers) {
      const stored = clean(teacher.teacherId);
      if (stored && ids.has(inOrg(row.orgId, stored))) {
        plan.linked += 1;
        continue;
      }
      // An id of nobody here is looked up as a name, which it may be; the
      // class's own `teacherName` is not trusted over it.
      const name = stored || clean(teacher.teacherName);
      if (NO_TEACHER.has(name.toLowerCase())) continue;
      const found = byName.get(inOrg(row.orgId, name.toLowerCase())) ?? [];
      if (found.length === 1)
        plan.links.push({
          rowId: row._id,
          field,
          from: teacher.teacherId,
          to: found[0],
          name,
        });
      else count(found.length ? plan.several : plan.nobody, name);
    }
  }
  return plan;
}
