/**
 * What a client may send about a student, checked before anything is looked up.
 *
 * Only the fields listed here exist: anything else is refused by name rather
 * than ignored, so a misspelt field is not a change that silently never happened
 * and a filter nobody knows is not an export of everyone.
 *
 * In a change, `undefined` means "not mentioned" and `null` means "clear it".
 */

import { GENDERS, STUDENT_LEFT_STATUSES, type Gender, type IGuardianContact, type StudentLeftStatus } from '../../models/User';
import { ACADEMIC_YEAR_STATUSES, type AcademicYearStatus } from '../../models/AcademicYear';
import { phoneKey } from '../guardians/guardians';
import { StudentError, type StudentErrorCode } from './errors';

export const MAX_GUARDIANS = 4;
export const MAX_BULK = 500;
export const MAX_PAGE_SIZE = 100;
const MAX_SEARCH = 80;

/* ── Single values ───────────────────────────────────────────────────────── */

class Invalid extends Error {}
const refuse = (message: string): never => {
  throw new Invalid(message);
};

type Reader<T> = (value: unknown) => T;

const text =
  (max: number, ask: string): Reader<string> =>
  (value) => {
    if (typeof value !== 'string') return refuse(ask);
    const clean = value.replace(/\s+/g, ' ').trim();
    if (!clean) return refuse(ask);
    if (clean.length > max) return refuse(`Use at most ${max} characters.`);
    return /\p{Cc}/u.test(clean) ? refuse('Remove the unreadable characters.') : clean;
  };

/** A value that may be left out: `null` and `''` both clear it. */
const optional =
  <T>(read: Reader<T>): Reader<T | null> =>
  (value) =>
    value === null || value === '' ? null : read(value);

const oneOf =
  <T extends string>(allowed: readonly T[]): Reader<T> =>
  (value) =>
    allowed.includes(value as T) ? (value as T) : refuse(`Choose one of: ${allowed.join(', ')}.`);

const email: Reader<string> = (value) => {
  const clean = text(120, 'Enter an email address.')(value).toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean) ? clean : refuse('Enter an email address like name@example.com.');
};

const phone: Reader<string> = (value) => {
  const clean = text(25, 'Enter a phone number.')(value);
  // phoneKey is how a parent's number is compared with this one.
  return /^\+?[\d\s().-]+$/.test(clean) && phoneKey(clean) ? clean : refuse('Enter a phone number with its area or mobile code.');
};

const isId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value);

const id: Reader<string> = (value) => (isId(value) ? value : refuse('This is not a valid id.'));

/** A calendar day, kept as midnight UTC so that no time zone can move it. */
const day: Reader<Date> = (value) => {
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00.000Z`) : null;
  const real = date && !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  return real ? (date as Date) : refuse('Enter a date as YYYY-MM-DD.');
};

const dateOfBirth: Reader<Date> = (value) => {
  const date = day(value);
  return date.getUTCFullYear() >= 1900 && date.getTime() <= Date.now() ? date : refuse('Enter a date of birth in the past.');
};

const guardians: Reader<IGuardianContact[] | null> = (value) => {
  if (value === null) return null;
  if (!Array.isArray(value)) return refuse('Send a list of guardians.');
  if (value.length > MAX_GUARDIANS) return refuse(`Add at most ${MAX_GUARDIANS} guardians.`);
  const list = value.map((entry, i) => {
    try {
      const g = fields(entry, {
        name: text(80, 'Enter a name.'),
        relation: optional(text(40, 'Enter a relation.')),
        phone,
        email: optional(email),
        isPrimary: (v) => (typeof v === 'boolean' ? v : refuse('Use true or false.')),
      }, ['name', 'phone']);
      return {
        name: g.name as string,
        phone: g.phone as string,
        ...(g.relation ? { relation: g.relation } : {}),
        ...(g.email ? { email: g.email } : {}),
        isPrimary: g.isPrimary === true,
      };
    } catch (error) {
      if (!(error instanceof StudentError)) throw error;
      const [field, why] = Object.entries(error.details.fields ?? {})[0] ?? ['', error.message];
      return refuse(`Guardian ${i + 1}${field && `, ${field}`}: ${why}`);
    }
  });
  if (list.filter((g) => g.isPrimary).length > 1) return refuse('Only one guardian can be the main contact.');
  if (list.length && !list.some((g) => g.isPrimary)) list[0].isPrimary = true;
  return list.length ? list : null;
};

/* ── Whole objects ───────────────────────────────────────────────────────── */

/** Read exactly these fields, and report everything wrong with them at once. */
function fields<R extends Record<string, Reader<unknown>>>(
  input: unknown,
  readers: R,
  required: (keyof R & string)[] = [],
  code: StudentErrorCode = 'INVALID_FIELDS',
): { [K in keyof R]?: ReturnType<R[K]> } {
  const source = (input ?? {}) as Record<string, unknown>;
  if (typeof source !== 'object' || Array.isArray(source)) throw new StudentError(400, code, 'Send an object with the fields to use.');
  const out: Record<string, unknown> = {};
  const wrong: Record<string, string> = {};
  const read = (key: string, value: unknown) => {
    try {
      out[key] = readers[key](value);
    } catch (error) {
      if (!(error instanceof Invalid)) throw error;
      wrong[key] = error.message;
    }
  };
  for (const [key, value] of Object.entries(source)) {
    if (!Object.prototype.hasOwnProperty.call(readers, key)) wrong[key] = 'This field is not known here.';
    else if (value !== undefined) read(key, value);
  }
  for (const key of required) if (source[key] === undefined) read(key, undefined);
  const first = Object.values(wrong)[0];
  if (first) throw new StudentError(400, code, Object.keys(wrong).length > 1 ? 'Some of these details need to be corrected.' : first, { fields: wrong });
  return out as { [K in keyof R]?: ReturnType<R[K]> };
}

/**
 * The institute a request is about is the one that signed in. A request that
 * names one is refused even when it is the right one: a client that believes it
 * can choose is a mistake worth hearing about.
 */
export function refuseTenantFields(...values: unknown[]): void {
  const look = (value: unknown, depth: number): boolean =>
    Boolean(value) &&
    typeof value === 'object' &&
    (depth > 8 ||
      Object.entries(value as object).some(([key, inner]) => /^org_?id$/i.test(key.replace(/[\s\-.$[\]]/g, '')) || look(inner, depth + 1)));
  if (values.some((value) => look(value, 0))) {
    throw new StudentError(400, 'TENANT_FIELD_REJECTED', 'The institute is taken from your sign-in and cannot be sent.');
  }
}

/** A malformed id and somebody else's get the same answer. */
export function studentId(value: unknown): string {
  if (isId(value)) return value;
  throw new StudentError(404, 'STUDENT_NOT_FOUND', 'Student not found.');
}

/* ── Students ────────────────────────────────────────────────────────────── */

export interface StudentInput {
  name: string;
  email: string;
  empCode: string;
  classLevel: string;
  batch: string | null;
  phone: string | null;
  dateOfBirth: Date | null;
  gender: Gender | null;
  guardians: IGuardianContact[] | null;
  academicYearId: string | null;
}
export type StudentChanges = Partial<StudentInput>;
export type NewStudent = StudentChanges & Pick<StudentInput, 'name' | 'email' | 'empCode' | 'classLevel'>;

/** Whether a new student is given a sign-in link now, or kept on record only. */
export type NewStudentAccess = 'invite' | 'none';

const STUDENT_FIELDS = {
  name: text(80, 'Enter the student’s name.'),
  email,
  empCode: text(40, 'Enter a student code.'),
  classLevel: text(60, 'Choose a class.'),
  batch: optional(text(80, 'Choose a batch.')),
  phone: optional(phone),
  dateOfBirth: optional(dateOfBirth),
  gender: optional(oneOf(GENDERS)),
  guardians,
  academicYearId: optional(id),
};

export function readNewStudent(body: unknown): { student: NewStudent; access: NewStudentAccess } {
  const { access, ...student } = fields(
    body,
    { ...STUDENT_FIELDS, access: oneOf(['invite', 'none'] as const) },
    ['name', 'email', 'empCode', 'classLevel', 'access'],
  );
  return { student: student as NewStudent, access: access as NewStudentAccess };
}

export function readStudentChanges(body: unknown): StudentChanges {
  const changes = fields(body, STUDENT_FIELDS) as StudentChanges;
  if (!Object.keys(changes).length) throw new StudentError(400, 'INVALID_FIELDS', 'Send at least one field to change.');
  return changes;
}

const reason = oneOf(STUDENT_LEFT_STATUSES);

/** Why a student is being archived, if the caller said. */
export function readReason(body: unknown): StudentLeftStatus | undefined {
  return fields(body, { reason }).reason;
}

export interface BulkRequest {
  ids: string[];
  action: 'move' | 'archive' | 'restore' | 'invite';
  classLevel?: string;
  batch?: string | null;
  academicYearId?: string | null;
  reason?: StudentLeftStatus;
}

export function readBulk(body: unknown): BulkRequest {
  const { classLevel, batch, academicYearId } = STUDENT_FIELDS;
  const request = fields(
    body,
    {
      ids: (value) => {
        if (!Array.isArray(value) || !value.length) return refuse('Choose at least one student.');
        if (value.length > MAX_BULK) return refuse(`Choose at most ${MAX_BULK} students at a time.`);
        // An id that is not one is reported with the ids that match nobody.
        return value.every((v) => typeof v === 'string' && v.length <= 64) ? [...new Set(value as string[])] : refuse('Send the ids as text.');
      },
      action: oneOf(['move', 'archive', 'restore', 'invite'] as const),
      classLevel,
      batch,
      academicYearId,
      reason,
    },
    ['ids', 'action'],
  ) as BulkRequest;
  const belongs = { move: ['classLevel', 'batch', 'academicYearId'], archive: ['reason'], restore: [], invite: [] }[request.action] as string[];
  const given = Object.keys(request).filter((key) => key !== 'ids' && key !== 'action');
  const stray = given.filter((key) => !belongs.includes(key));
  if (stray.length) {
    throw new StudentError(400, 'INVALID_FIELDS', `"${request.action}" does not use ${stray.join(', ')}.`, {
      fields: Object.fromEntries(stray.map((key) => [key, 'Not used by this action.'])),
    });
  }
  if (request.action === 'move' && !given.length) {
    throw new StudentError(400, 'INVALID_FIELDS', 'Choose the class, batch or academic year to move them to.');
  }
  return request;
}

/* ── Lists ───────────────────────────────────────────────────────────────── */

/**
 * What a student is, in one word. Not stored: the account's approval and
 * `archivedAt` are, and this is read off them (see projection.ts).
 */
export const STUDENT_STATUSES = ['active', 'pending', 'rejected', ...STUDENT_LEFT_STATUSES] as const;
export type StudentStatus = (typeof STUDENT_STATUSES)[number];

export const isLeftStatus = (status: StudentStatus | undefined): status is StudentLeftStatus =>
  (STUDENT_LEFT_STATUSES as readonly (string | undefined)[]).includes(status);

export const STUDENT_SORTS = ['name', '-createdAt', 'empCode', 'classLevel'] as const;
export type StudentSort = (typeof STUDENT_SORTS)[number];

export interface StudentFilters {
  q?: string;
  classLevel?: string;
  batch?: string;
  status?: StudentStatus;
  academicYearId?: string;
  archived?: 'exclude' | 'include' | 'only';
  sort?: StudentSort;
}
export interface StudentPage extends StudentFilters {
  page: number;
  pageSize: number;
}

const whole =
  (min: number, max: number): Reader<number> =>
  (value) => {
    const n = typeof value === 'string' && /^\d{1,7}$/.test(value) ? Number(value) : NaN;
    return n >= min && n <= max ? n : refuse(`Use a whole number from ${min} to ${max}.`);
  };

const FILTERS = {
  q: text(MAX_SEARCH, 'Enter something to search for.'),
  classLevel: text(60, 'Choose a class.'),
  batch: text(80, 'Choose a batch.'),
  status: oneOf(STUDENT_STATUSES),
  academicYearId: id,
  archived: oneOf(['exclude', 'include', 'only'] as const),
  sort: oneOf(STUDENT_SORTS),
};

/** An empty parameter is a filter left blank, not a search for nothing. */
const filled = (query: unknown) =>
  Object.fromEntries(Object.entries((query ?? {}) as object).filter(([, value]) => value !== ''));

/** "Alumni who are not archived" would be an empty list that looks like an answer. */
function refuseContradiction({ status, archived }: StudentFilters): void {
  if (!status || archived !== (isLeftStatus(status) ? 'exclude' : 'only')) return;
  const message = `Nobody can be both "${status}" and ${archived === 'only' ? '' : 'not '}archived.`;
  throw new StudentError(400, 'INVALID_FILTER', message, { fields: { archived: message } });
}

export function readPage(query: unknown): StudentPage {
  const page = fields(filled(query), { ...FILTERS, page: whole(1, 1_000_000), pageSize: whole(1, MAX_PAGE_SIZE) }, [], 'INVALID_FILTER');
  refuseContradiction(page);
  return { ...page, page: page.page ?? 1, pageSize: page.pageSize ?? 25 };
}

export type ExportFormat = 'csv' | 'xlsx';

export function readExport(query: unknown): { filters: StudentFilters; format: ExportFormat } {
  const { format, ...filters } = fields(filled(query), { ...FILTERS, format: oneOf(['csv', 'xlsx'] as const) }, [], 'INVALID_FILTER');
  refuseContradiction(filters);
  return { filters, format: format ?? 'csv' };
}

/* ── Academic years ──────────────────────────────────────────────────────── */

export interface AcademicYearInput {
  key: string;
  label: string;
  startDate: Date;
  endDate: Date;
  status: AcademicYearStatus;
}

const YEAR_FIELDS = {
  key: text(20, 'Enter a short name, like 2026-27.'),
  label: text(60, 'Enter a name.'),
  startDate: day,
  endDate: day,
  status: oneOf(ACADEMIC_YEAR_STATUSES),
};

export type NewAcademicYear = Partial<AcademicYearInput> & Pick<AcademicYearInput, 'key' | 'startDate' | 'endDate'>;

export function readNewYear(body: unknown): NewAcademicYear {
  return fields(body, YEAR_FIELDS, ['key', 'startDate', 'endDate']) as NewAcademicYear;
}

export function readYearChanges(body: unknown): Partial<AcademicYearInput> {
  const changes = fields(body, YEAR_FIELDS);
  if (!Object.keys(changes).length) throw new StudentError(400, 'INVALID_FIELDS', 'Send at least one field to change.');
  return changes;
}

export function yearId(value: unknown): string {
  if (isId(value)) return value;
  throw new StudentError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found.');
}
