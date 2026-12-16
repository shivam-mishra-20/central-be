/**
 * Every refusal of the student API: a status, a stable `code` for the client to
 * act on, and a sentence for the person using it. `fields` says which inputs.
 */

export type StudentErrorCode =
  | 'INVALID_FIELDS'
  | 'INVALID_FILTER'
  | 'TENANT_FIELD_REJECTED'
  | 'STUDENT_NOT_FOUND'
  | 'CLASS_UNKNOWN'
  | 'BATCH_NOT_IN_CLASS'
  | 'EMAIL_UNAVAILABLE'
  | 'CODE_TAKEN'
  | 'STUDENT_NOT_ENROLLED'
  | 'STUDENT_NOT_ARCHIVED'
  | 'STUDENT_HAS_RECORDS'
  | 'EXPORT_TOO_LARGE'
  | 'ACADEMIC_YEAR_NOT_FOUND'
  | 'ACADEMIC_YEAR_EXISTS'
  | 'ACADEMIC_YEAR_CURRENT';

export interface StudentErrorDetails {
  fields?: Record<string, string>;
  /** What a student still has, for STUDENT_HAS_RECORDS. */
  records?: Record<string, number>;
}

export class StudentError extends Error {
  constructor(
    readonly status: number,
    readonly code: StudentErrorCode,
    message: string,
    readonly details: StudentErrorDetails = {},
  ) {
    super(message);
    this.name = 'StudentError';
  }

  body() {
    return { code: this.code, message: this.message, ...this.details };
  }
}
