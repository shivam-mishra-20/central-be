/**
 * What scripts/attendance-policy-seed.ts decides, apart from the database: who
 * the employee codes are, and whether the four-punch policy can be written.
 */

import {
  OFFICE_ROLES,
  isFourPunch,
  policyFor,
  readStore,
  withVersion,
  type PolicyFields,
  type PolicyStore,
} from './policy';

/** An account as the script reads it. */
export interface SeedUser {
  _id: unknown;
  orgId?: unknown;
  name?: string;
  role?: string;
  empCode?: unknown;
  status?: string;
  accountType?: string;
  archivedAt?: unknown;
}

export interface SeedPlan {
  /** One line per code, with the name and role to check by eye. */
  recipients: string[];
  /** Why nothing may be written. Empty when it can be. */
  refusals: string[];
  /** The store to write, or null when there is nothing to write. */
  store: PolicyStore | null;
  /** True when the date already has a four-punch policy. */
  alreadySet: boolean;
  /** Teachers whose punches cannot be told apart, or cannot be matched. */
  teachers: {
    total: number;
    withoutCode: string[];
    sharedCodes: string[];
  };
}

const trimmed = (value: unknown) => String(value ?? '').trim();

/** An account in use, as ACCOUNT_IN_USE reads it in a query. */
const inUse = (user: SeedUser) =>
  user.status !== 'pending' &&
  user.status !== 'rejected' &&
  user.accountType !== 'PUBLIC_LEARNER' &&
  !user.archivedAt;

export function planPolicySeed(
  users: SeedUser[],
  storedValue: unknown,
  fields: PolicyFields,
  at: Date,
): SeedPlan {
  const accounts = users.filter(inUse);
  const refusals: string[] = [];
  const recipients = fields.summaryRecipientIds.map((code) => {
    const found = accounts.filter((user) => trimmed(user.empCode) === code);
    const staff = found.filter((user) =>
      OFFICE_ROLES.includes(String(user.role)),
    );
    const shown = found
      .map((user) => `${user.name ?? '(no name)'}, ${user.role}`)
      .join(' | ');
    if (staff.length !== 1)
      refusals.push(
        staff.length
          ? `${staff.length} members of staff have the code ${code}; it must be one.`
          : `No member of staff has the code ${code}.`,
      );
    else if (String(staff[0].empCode) !== code)
      refusals.push(
        `The code ${code} is stored with spaces around it. Correct it on the account first.`,
      );
    return `${code}  ${shown || '(nobody)'}`;
  });

  const teachers = accounts.filter((user) => user.role === 'teacher');
  const byCode = new Map<string, string[]>();
  for (const teacher of teachers) {
    const code = trimmed(teacher.empCode);
    if (code)
      byCode.set(code, [...(byCode.get(code) ?? []), teacher.name ?? '?']);
  }

  const store = readStore(storedValue);
  const alreadySet = isFourPunch(store, fields.effectiveFrom);
  return {
    recipients,
    refusals,
    store:
      alreadySet || refusals.length
        ? null
        : withVersion(store, fields, { at, name: 'Setup script' }),
    alreadySet,
    teachers: {
      total: teachers.length,
      withoutCode: teachers
        .filter((teacher) => !trimmed(teacher.empCode))
        .map((teacher) => teacher.name ?? '?'),
      sharedCodes: [...byCode]
        .filter(([, names]) => names.length > 1)
        .map(([code, names]) => `${code}: ${names.join(', ')}`),
    },
  };
}

/** The settings that hold on a date, one line each, as the script prints them. */
export function describePolicy(store: PolicyStore, dateKey: string): string[] {
  const policy = policyFor(store, dateKey);
  return [
    `punches a day            ${policy.mode === 'four_punch' ? 'four (in, lunch start, lunch end, out)' : 'two (in, out)'}`,
    `from                     ${policy.effectiveFrom}`,
    `lunch allowed            ${policy.lunchAllowedMinutes} min, grace ${policy.lunchGraceMinutes}`,
    `late grace               ${policy.lateGraceMinutes} min (a longer one of the teacher's own still counts)`,
    `double punch within      ${policy.duplicateWindowMinutes} min`,
    `going home within        ${policy.outDetectionMinutes} min of the end of the shift`,
    `work for a full day      ${policy.fullDayWorkMinutes / 60} h, lunch taken out`,
    `fetched / notified       ${policy.syncTime} / ${policy.notifyTime} (India)`,
    `everyone's day goes to   ${policy.summaryRecipientIds.join(', ') || '(nobody)'}`,
    `tell on-time teachers    ${policy.notifyOnTimeTeachers ? 'yes' : 'no'}`,
  ];
}
