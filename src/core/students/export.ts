/**
 * The student list as a file: the same people as GET /students with the same
 * filters, with the personal details a list does not show.
 */

import type { Response } from 'express';
import User from '../../models/User';
import { getOrgConfiguration } from '../config/orgConfig';
import { sendTable, type Cell } from '../export/table';
import { listYears } from './academicYears';
import { StudentError } from './errors';
import { MAX_GUARDIANS, type ExportFormat, type StudentFilters } from './input';
import { dayOf, toSummary, type StudentRecord } from './projection';
import { studentQuery } from './students';

const maxRows = () => Number(process.env.STUDENT_EXPORT_MAX_ROWS) || 20_000;

/** Counted first and sent afterwards, so that the caller can log it before anything has left. */
export async function prepareExport(
  filters: StudentFilters,
  format: ExportFormat,
): Promise<{ rows: number; send: (res: Response) => Promise<void> }> {
  const classes = await getOrgConfiguration();
  const { filter, stages } = studentQuery(filters, classes, 'detail');
  const total = await User.countDocuments(filter);
  if (total > maxRows()) {
    throw new StudentError(
      413,
      'EXPORT_TOO_LARGE',
      `These are ${total} students; a file can hold ${maxRows()}. Export one class or batch at a time.`,
    );
  }
  const years = new Map((await listYears()).map((year) => [year.id, year.label]));
  // As many guardian columns as someone here needs.
  let guardians = 1;
  while (guardians < MAX_GUARDIANS && (await User.exists({ ...filter, [`guardians.${guardians}`]: { $exists: true } }))) guardians++;
  const each = <T>(value: (i: number) => T[]) => Array.from({ length: guardians }, (_, i) => value(i)).flat();

  async function* rows(): AsyncGenerator<Cell[]> {
    for await (const student of User.aggregate<StudentRecord>(stages).allowDiskUse(true).cursor()) {
      const s = toSummary(student, classes);
      // The main contact first, wherever it was entered.
      const contacts = [...(student.guardians ?? [])].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
      yield [
        s.empCode,
        s.name,
        s.email,
        s.phone,
        s.classLabel,
        s.batch,
        s.academicYearId && years.get(s.academicYearId),
        s.status,
        dayOf(student.dateOfBirth),
        student.gender,
        dayOf(student.createdAt),
        ...each((i) => [contacts[i]?.name, contacts[i]?.relation, contacts[i]?.phone, contacts[i]?.email]),
      ];
    }
  }

  const header = [
    'Student code', 'Name', 'Email', 'Phone', 'Class', 'Batch', 'Academic year', 'Status', 'Date of birth', 'Gender', 'Added on',
    ...each((i) => [`Guardian ${i + 1} name`, `Guardian ${i + 1} relation`, `Guardian ${i + 1} phone`, `Guardian ${i + 1} email`]),
  ];
  return {
    rows: total,
    send: (res) => sendTable(res, format, { fileName: `students-${dayOf(new Date())}`, header, rows: rows() }),
  };
}
