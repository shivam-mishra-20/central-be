/**
 * The attendance policy: what a teacher's punches mean, and when the day is
 * fetched and reported.
 *
 * ── Versions by date ────────────────────────────────────────────────────────
 * The policy is a list of versions, each with the first date it applies to. A
 * date uses the NEWEST version that had started by then, so an edit holds from
 * its own date on and a day already past keeps the rules it was worked under.
 * Versions are only ever added.
 *
 * ── Two modes ───────────────────────────────────────────────────────────────
 *   two_punch   first punch in, last punch out. What every organization has
 *               until it is given something else, and what a date before the
 *               first four-punch version always keeps.
 *   four_punch  in, lunch start, lunch end, out (computeDay.ts).
 *
 * Stored per organization as one AppSetting row, so reading it adds one small
 * query and the collection count stays as it is.
 */

import AppSetting from '../../models/AppSetting';
import { ownOrg, tenantScope } from '../../core/tenancy/queryScope';
import { isDateKey, slotToMinutes } from '../../utils/istDate';

export type AttendanceMode = 'two_punch' | 'four_punch';

/** What an administrator can set. */
export interface PolicyFields {
  mode: AttendanceMode;
  /** First IST date it applies to. */
  effectiveFrom: string;
  lunchAllowedMinutes: number;
  lunchGraceMinutes: number;
  lateGraceMinutes: number;
  /** A punch this close to the one before it is the same punch. */
  duplicateWindowMinutes: number;
  /** A second punch this close to the end of the shift is the way out. */
  outDetectionMinutes: number;
  /**
   * Work, lunch taken out, that makes a full paid day. Time at the institute
   * still makes one on its own (AttendanceRule.fullDayMinHours), so a lunch
   * break never reduces what is paid.
   */
  fullDayWorkMinutes: number;
  /** "HH:MM" in IST. */
  syncTime: string;
  notifyTime: string;
  /** Employee codes of the people who get everyone's day. */
  summaryRecipientIds: string[];
  notifyOnTimeTeachers: boolean;
}

export interface PolicyVersion extends PolicyFields {
  version: number;
  createdAt?: string;
  createdBy?: string;
  createdByName?: string;
}

/** A teacher whose breaks are shown but never counted as over, from a date on. */
export interface LunchRuleOff {
  userId: string;
  from: string;
  /** Last date, inclusive. Absent while it is still off. */
  to?: string;
}

export interface PolicyStore {
  versions: PolicyVersion[];
  lunchRuleOff: LunchRuleOff[];
}

export const POLICY_SETTING_KEY = 'attendance.policy';

export const POLICY_DEFAULTS: PolicyFields = {
  mode: 'two_punch',
  effectiveFrom: '2000-01-01',
  lunchAllowedMinutes: 60,
  lunchGraceMinutes: 0,
  lateGraceMinutes: 0,
  duplicateWindowMinutes: 3,
  outDetectionMinutes: 30,
  fullDayWorkMinutes: 480,
  syncTime: '16:00',
  notifyTime: '16:30',
  summaryRecipientIds: [],
  notifyOnTimeTeachers: true,
};

/** Who can be named in `summaryRecipientIds`. A student's code never counts. */
export const OFFICE_ROLES = ['teacher', 'admin'];

/** Minutes after `syncTime` at which a failed fetch is tried again. */
export const FETCH_SLOT_OFFSETS = [0, 5, 10, 15, 20];
/** How long after `notifyTime` a restarted server may still send. */
export const CATCH_UP_MINUTES = 30;

// ─── Reading ─────────────────────────────────────────────────────────────────

export function emptyStore(): PolicyStore {
  return { versions: [], lunchRuleOff: [] };
}

/** The stored value as a store; anything unreadable is no policy at all. */
export function readStore(value: unknown): PolicyStore {
  const raw = (value ?? {}) as Partial<PolicyStore>;
  const versions = (Array.isArray(raw.versions) ? raw.versions : [])
    .filter((v) => v && isDateKey(v.effectiveFrom))
    .map((v, index) => ({
      ...POLICY_DEFAULTS,
      ...v,
      version: Number(v.version) || index + 1,
    }));
  const lunchRuleOff = (
    Array.isArray(raw.lunchRuleOff) ? raw.lunchRuleOff : []
  ).filter((entry) => entry?.userId && isDateKey(entry.from));
  return { versions, lunchRuleOff };
}

/** The policy a date is worked under. */
export function policyFor(store: PolicyStore, dateKey: string): PolicyVersion {
  let found: PolicyVersion | null = null;
  for (const version of store.versions) {
    if (version.effectiveFrom > dateKey) continue;
    if (!found || version.version > found.version) found = version;
  }
  return found ?? { ...POLICY_DEFAULTS, version: 0 };
}

export function isFourPunch(store: PolicyStore, dateKey: string): boolean {
  return policyFor(store, dateKey).mode === 'four_punch';
}

/** The first date of four punches, for the screens to say so. */
export function firstFourPunchDate(store: PolicyStore): string | null {
  const dates = store.versions
    .filter((v) => v.mode === 'four_punch')
    .map((v) => v.effectiveFrom)
    .sort();
  return dates[0] ?? null;
}

/** Whether the one-hour lunch rule applies to a teacher on a date. */
export function lunchRuleApplies(
  store: PolicyStore,
  userId: string,
  dateKey: string,
): boolean {
  return !store.lunchRuleOff.some(
    (entry) =>
      entry.userId === userId &&
      entry.from <= dateKey &&
      (!entry.to || entry.to >= dateKey),
  );
}

// ─── Changing (pure) ─────────────────────────────────────────────────────────

export interface PolicyCheck {
  ok: boolean;
  message: string;
  fields?: PolicyFields;
}

const MINUTE_FIELDS: Array<[keyof PolicyFields, string, number, number]> = [
  ['lunchAllowedMinutes', 'Lunch time allowed', 0, 240],
  ['lunchGraceMinutes', 'Lunch grace', 0, 60],
  ['lateGraceMinutes', 'Late grace', 0, 120],
  ['duplicateWindowMinutes', 'Double-punch window', 0, 30],
  ['outDetectionMinutes', 'Going-home window', 0, 240],
  ['fullDayWorkMinutes', 'Work for a full day', 60, 720],
];

/** Checks and normalizes the settings an administrator sent, over `base`. */
export function checkPolicyInput(
  input: Record<string, unknown>,
  base: PolicyFields,
): PolicyCheck {
  const refuse = (message: string): PolicyCheck => ({ ok: false, message });
  const fields: PolicyFields = {
    mode: base.mode,
    effectiveFrom: base.effectiveFrom,
    lunchAllowedMinutes: base.lunchAllowedMinutes,
    lunchGraceMinutes: base.lunchGraceMinutes,
    lateGraceMinutes: base.lateGraceMinutes,
    duplicateWindowMinutes: base.duplicateWindowMinutes,
    outDetectionMinutes: base.outDetectionMinutes,
    fullDayWorkMinutes: base.fullDayWorkMinutes,
    syncTime: base.syncTime,
    notifyTime: base.notifyTime,
    summaryRecipientIds: [...base.summaryRecipientIds],
    notifyOnTimeTeachers: base.notifyOnTimeTeachers,
  };

  if (input.mode !== undefined) {
    if (input.mode !== 'two_punch' && input.mode !== 'four_punch')
      return refuse('Choose two punches or four punches a day.');
    fields.mode = input.mode;
  }
  if (input.effectiveFrom !== undefined) {
    if (!isDateKey(input.effectiveFrom))
      return refuse('Choose the date the settings start from.');
    fields.effectiveFrom = input.effectiveFrom;
  }
  for (const [key, label, min, max] of MINUTE_FIELDS) {
    if (input[key] === undefined) continue;
    const value = Number(input[key]);
    if (!Number.isInteger(value) || value < min || value > max)
      return refuse(`${label} must be ${min} to ${max} minutes.`);
    (fields as unknown as Record<string, number>)[key] = value;
  }
  for (const key of ['syncTime', 'notifyTime'] as const) {
    if (input[key] === undefined) continue;
    const value = String(input[key]).trim();
    if (!/^\d{2}:\d{2}$/.test(value) || slotToMinutes(value) === null)
      return refuse('Times must be like 16:00.');
    fields[key] = value;
  }
  const sync = slotToMinutes(fields.syncTime) as number;
  const notify = slotToMinutes(fields.notifyTime) as number;
  if (notify < sync + 10)
    return refuse(
      'Leave at least 10 minutes between fetching and notifying, so a failed fetch can be tried again.',
    );
  if (notify > 23 * 60) return refuse('Notifications must go out by 11:00 PM.');
  if (input.summaryRecipientIds !== undefined) {
    if (!Array.isArray(input.summaryRecipientIds))
      return refuse('Give the employee codes as a list.');
    const codes = [
      ...new Set(
        input.summaryRecipientIds
          .map((code) => String(code ?? '').trim())
          .filter(Boolean),
      ),
    ];
    if (codes.length > 20)
      return refuse('At most 20 people can get everyone’s day.');
    if (codes.some((code) => !/^[A-Za-z0-9_-]{1,32}$/.test(code)))
      return refuse('An employee code has only letters and numbers.');
    fields.summaryRecipientIds = codes;
  }
  if (input.notifyOnTimeTeachers !== undefined)
    fields.notifyOnTimeTeachers = Boolean(input.notifyOnTimeTeachers);

  return { ok: true, message: '', fields };
}

/** The store with one more version. */
export function withVersion(
  store: PolicyStore,
  fields: PolicyFields,
  by: { id?: string; name?: string; at: Date },
): PolicyStore {
  const version =
    store.versions.reduce((max, v) => Math.max(max, v.version), 0) + 1;
  return {
    ...store,
    versions: [
      ...store.versions,
      {
        ...fields,
        version,
        createdAt: by.at.toISOString(),
        ...(by.id ? { createdBy: by.id } : {}),
        ...(by.name ? { createdByName: by.name } : {}),
      },
    ],
  };
}

/** The store with the lunch rule switched for one teacher, from `today` on. */
export function withLunchRule(
  store: PolicyStore,
  userId: string,
  on: boolean,
  today: string,
  yesterday: string,
): PolicyStore {
  if (lunchRuleApplies(store, userId, today) === on) return store;
  if (!on)
    return {
      ...store,
      lunchRuleOff: [...store.lunchRuleOff, { userId, from: today }],
    };
  return {
    ...store,
    lunchRuleOff: store.lunchRuleOff.flatMap((entry) => {
      const open = entry.userId === userId && (!entry.to || entry.to >= today);
      if (!open) return [entry];
      // Switched off and on again the same day: as if it never was.
      return entry.from >= today ? [] : [{ ...entry, to: yesterday }];
    }),
  };
}

// ─── Storage ─────────────────────────────────────────────────────────────────

export async function loadPolicyStore(): Promise<PolicyStore> {
  const row = await AppSetting.findOne({
    ...tenantScope(),
    key: POLICY_SETTING_KEY,
  }).lean();
  return readStore(row?.value);
}

/**
 * Changes the stored policy. Two administrators saving at once both count: the
 * second one's change is made again on top of the first one's.
 */
export async function changePolicyStore(
  change: (store: PolicyStore) => PolicyStore,
  by?: string,
): Promise<PolicyStore> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const row = await AppSetting.findOne({
      ...tenantScope(),
      key: POLICY_SETTING_KEY,
    }).lean();
    const after = change(readStore(row?.value));
    if (!row) {
      await AppSetting.create({
        ...ownOrg(),
        key: POLICY_SETTING_KEY,
        value: after,
        description: 'Teacher attendance: punches a day, lunch, daily report',
        updatedBy: by,
      });
      return after;
    }
    const saved = await AppSetting.findOneAndUpdate(
      { _id: row._id, updatedAt: row.updatedAt },
      { $set: { value: after, ...(by ? { updatedBy: by } : {}) } },
      { new: true },
    );
    if (saved) return after;
  }
  throw new Error('The attendance settings are being changed. Try again.');
}
