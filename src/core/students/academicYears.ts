/**
 * An institute's academic years. See models/AcademicYear.
 */

import type { Types } from 'mongoose';
import AcademicYear, { type AcademicYearStatus } from '../../models/AcademicYear';
import { inTransaction } from '../db/transaction';
import { requireTenantScope } from '../tenancy';
import { StudentError } from './errors';
import type { AcademicYearInput, NewAcademicYear } from './input';
import { dayOf } from './projection';

interface YearRecord {
  _id: Types.ObjectId;
  key: string;
  label: string;
  startDate: Date;
  endDate: Date;
  status: AcademicYearStatus;
  isCurrent: boolean;
}

const toYear = (year: YearRecord) => ({
  id: String(year._id),
  key: year.key,
  label: year.label,
  startDate: dayOf(year.startDate),
  endDate: dayOf(year.endDate),
  status: year.status,
  isCurrent: Boolean(year.isCurrent),
});
export type AcademicYearView = ReturnType<typeof toYear>;

const mine = (what: string) => requireTenantScope(`academic-years:${what}`);
const notFound = () => new StudentError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found.');
const isDuplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000;

const keyTaken = (key: string) =>
  new StudentError(409, 'ACADEMIC_YEAR_EXISTS', `You already have an academic year called ${key}.`, {
    fields: { key: 'Already used.' },
  });

/** Not left to the index alone: "Summer" and "summer" are two keys to an index. */
async function refuseTakenKey(key: string, exceptId?: string): Promise<void> {
  const others = await AcademicYear.find({ ...mine('keys'), ...(exceptId ? { _id: { $ne: exceptId } } : {}) })
    .select('key')
    .lean();
  if (others.some((other) => other.key.toLowerCase() === key.toLowerCase())) throw keyTaken(key);
}

function refuseBackwards(startDate: Date, endDate: Date): void {
  if (endDate > startDate) return;
  const message = 'The year must end after it starts.';
  throw new StudentError(400, 'INVALID_FIELDS', message, { fields: { endDate: message } });
}

export async function listYears(): Promise<AcademicYearView[]> {
  const years = await AcademicYear.find(mine('list')).sort({ startDate: -1, _id: -1 }).lean<YearRecord[]>();
  return years.map(toYear);
}

export async function createYear(input: NewAcademicYear): Promise<AcademicYearView> {
  refuseBackwards(input.startDate, input.endDate);
  await refuseTakenKey(input.key);
  try {
    return toYear(await AcademicYear.create({ ...input, label: input.label ?? input.key }));
  } catch (error) {
    throw isDuplicateKey(error) ? keyTaken(input.key) : error;
  }
}

export async function updateYear(id: string, changes: Partial<AcademicYearInput>): Promise<AcademicYearView> {
  const year = await AcademicYear.findOne({ _id: id, ...mine('update') }).lean<YearRecord>();
  if (!year) throw notFound();
  refuseBackwards(changes.startDate ?? year.startDate, changes.endDate ?? year.endDate);
  if (changes.key) await refuseTakenKey(changes.key, id);

  const leavesActive = changes.status !== undefined && changes.status !== 'active';
  let saved: YearRecord | null;
  try {
    saved = await AcademicYear.findOneAndUpdate(
      { _id: id, ...mine('update'), ...(leavesActive ? { isCurrent: { $ne: true } } : {}) },
      { $set: changes },
      { new: true, runValidators: true },
    ).lean<YearRecord>();
  } catch (error) {
    throw isDuplicateKey(error) && changes.key ? keyTaken(changes.key) : error;
  }
  if (saved) return toYear(saved);
  throw leavesActive
    ? new StudentError(409, 'ACADEMIC_YEAR_CURRENT', 'This is the current year. Make another year current first.')
    : notFound();
}

/** The year new students are placed in. The one that was current stops being so in the same step. */
export async function makeYearCurrent(id: string): Promise<AcademicYearView> {
  const change = () =>
    inTransaction(async (session) => {
      const scope = mine('make-current');
      if (!(await AcademicYear.exists({ _id: id, ...scope }).session(session ?? null))) throw notFound();
      await AcademicYear.updateMany(
        { ...scope, isCurrent: true, _id: { $ne: id } },
        { $set: { isCurrent: false } },
        { session },
      );
      return AcademicYear.findOneAndUpdate(
        { _id: id, ...scope },
        { $set: { isCurrent: true, status: 'active' } },
        { new: true, session },
      ).lean<YearRecord>();
    });
  const saved = await change().catch((error) => {
    // Another year was made current in between, and there can only be one:
    // asked again, this request sees it and replaces it.
    if (isDuplicateKey(error)) return change();
    throw error;
  });
  if (!saved) throw notFound();
  return toYear(saved);
}

/** For placing a student: one of this institute's years, or a refusal that names the field. */
export async function yearForPlacement(id: string): Promise<Types.ObjectId> {
  const year = await AcademicYear.findOne({ _id: id, ...mine('place') })
    .select('_id')
    .lean<YearRecord>();
  if (year) return year._id;
  const message = 'Choose one of your institute’s academic years.';
  throw new StudentError(400, 'ACADEMIC_YEAR_NOT_FOUND', message, { fields: { academicYearId: message } });
}

export async function currentYearId(): Promise<Types.ObjectId | null> {
  const year = await AcademicYear.findOne({ ...mine('current'), isCurrent: true })
    .select('_id')
    .lean<YearRecord>();
  return year?._id ?? null;
}
