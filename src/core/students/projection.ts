/**
 * What the student API answers with: these fields, named one by one, and
 * nothing that happens to be on the account. Some of what is loaded (the
 * invitation's hash) is only read to work out an answer and is never in one.
 *
 * The shapes are mirrored in platform-client-core/src/students.ts.
 */

import type { Types } from 'mongoose';
import type { Gender, IGuardianContact, StudentLeftStatus, UserStatus } from '../../models/User';
import { matchClassLevel, type OrgConfiguration } from '../config/orgConfig';
import type { StudentStatus } from './input';

const SUMMARY = [
  'name', 'email', 'phone', 'empCode', 'classLevel', 'batch', 'profileImage', 'academicYearId', 'createdAt',
  'status', 'archivedAt', 'studentStatus',
  'inviteTokenHash', 'inviteExpiresAt', 'invitedAt',
];
const DETAIL = [...SUMMARY, 'dateOfBirth', 'gender', 'guardians', 'archivedBy', 'registrationSource', 'updatedAt'];

/** For `.select()`. Naming them is also what loads the fields that are hidden by default. */
export const SUMMARY_FIELDS = SUMMARY.join(' ');
export const DETAIL_FIELDS = DETAIL.join(' ');
/** The same list for an aggregation, which knows nothing of `select: false`. */
export const projectFields = (which: 'summary' | 'detail') =>
  Object.fromEntries((which === 'summary' ? SUMMARY : DETAIL).map((field) => [field, 1 as const]));

/** A stored student, as loaded with the fields above. */
export interface StudentRecord {
  _id: Types.ObjectId;
  name: string;
  email: string;
  phone?: string;
  empCode?: string;
  classLevel?: string;
  batch?: string;
  profileImage?: string;
  academicYearId?: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
  status?: UserStatus;
  archivedAt?: Date | null;
  archivedBy?: string;
  studentStatus?: StudentLeftStatus;
  inviteTokenHash?: string;
  inviteExpiresAt?: Date;
  invitedAt?: Date;
  dateOfBirth?: Date;
  gender?: Gender;
  guardians?: IGuardianContact[];
  registrationSource?: string;
}

/** `none`: never invited. `active`: has a password of their own. */
export type StudentAccess = 'none' | 'invited' | 'expired' | 'active';
export type ClassConfiguration = Pick<OrgConfiguration, 'classLevels' | 'usingDefaults'>;

export function statusOf(student: Pick<StudentRecord, 'status' | 'archivedAt' | 'studentStatus'>): StudentStatus {
  if (student.archivedAt) return student.studentStatus ?? 'inactive';
  return student.status === 'pending' || student.status === 'rejected' ? student.status : 'active';
}

export function accessOf(
  student: Pick<StudentRecord, 'inviteTokenHash' | 'inviteExpiresAt' | 'invitedAt'>,
  now = Date.now(),
): StudentAccess {
  if (!student.inviteTokenHash) return 'active';
  if (student.inviteExpiresAt && student.inviteExpiresAt.getTime() > now) return 'invited';
  return student.invitedAt ? 'expired' : 'none';
}

export const dayOf = (date: Date | undefined | null): string | null => (date ? date.toISOString().slice(0, 10) : null);

export function toSummary(student: StudentRecord, classes: ClassConfiguration) {
  // The record keeps "Class 10" or a key like "dropper". A screen needs what the
  // institute calls the class, and a form needs the key its picker uses. No key
  // means the institute no longer has that class.
  const level = matchClassLevel(student.classLevel, classes);
  return {
    id: String(student._id),
    name: student.name,
    email: student.email,
    phone: student.phone || null,
    empCode: student.empCode || null,
    classLevel: student.classLevel || null,
    classKey: level?.key ?? null,
    classLabel: level?.label ?? (student.classLevel || null),
    batch: student.batch || null,
    academicYearId: student.academicYearId ? String(student.academicYearId) : null,
    profileImage: student.profileImage || null,
    status: statusOf(student),
    access: accessOf(student),
    archivedAt: student.archivedAt ?? null,
    createdAt: student.createdAt ?? null,
  };
}

export function toDetail(student: StudentRecord, classes: ClassConfiguration, archivedBy: { id: string; name: string } | null) {
  const summary = toSummary(student, classes);
  return {
    ...summary,
    dateOfBirth: dayOf(student.dateOfBirth),
    gender: student.gender ?? null,
    guardians: (student.guardians ?? []).map((g) => ({
      name: g.name,
      relation: g.relation || null,
      phone: g.phone,
      email: g.email || null,
      isPrimary: Boolean(g.isPrimary),
    })),
    inviteExpiresAt: summary.access === 'invited' ? student.inviteExpiresAt : null,
    registrationSource: student.registrationSource ?? null,
    archivedBy,
    updatedAt: student.updatedAt ?? null,
  };
}

export type StudentSummary = ReturnType<typeof toSummary>;
export type StudentDetail = ReturnType<typeof toDetail>;
