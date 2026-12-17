/**
 * An organization's teachers as its timetable knows them: their accounts, plus
 * the short names and default subject saved for each (models/TeacherProfile.ts).
 */

import User from '../../models/User';
import TeacherProfile from '../../models/TeacherProfile';
import { tenantScope } from '../../core/tenancy';
import { AliasError, requireAlias } from '../../utils/labels';
import { resolveSubject, SubjectValidationError } from '../subjectService';
import { teacherKey, type TeacherEntry } from './sheetLabels';

export interface TimetableTeacher extends TeacherEntry {
  email?: string;
  aliases: string[];
  defaultSubjectId: string | null;
}

type ProfileRow = {
  teacherId: string;
  aliases?: string[];
  defaultSubjectId?: unknown;
};

/**
 * Every teacher who can be given a class, with their short names. The same
 * people the staffroom lists: an account waiting for approval, or refused, is
 * not one of them and cannot make a first name ambiguous.
 */
export async function loadTimetableTeachers(): Promise<TimetableTeacher[]> {
  const scope = tenantScope();
  const [users, profiles] = await Promise.all([
    User.find({
      ...scope,
      role: 'teacher',
      status: { $nin: ['pending', 'rejected'] },
    })
      .select('_id name email')
      .sort({ name: 1 })
      .lean(),
    TeacherProfile.find({ ...scope })
      .select('teacherId aliases defaultSubjectId')
      .lean(),
  ]);
  const byTeacher = new Map(
    (profiles as unknown as ProfileRow[]).map((row) => [
      String(row.teacherId),
      row,
    ]),
  );
  return (
    users as unknown as { _id: unknown; name?: string; email?: string }[]
  ).map((user) => {
    const profile = byTeacher.get(String(user._id));
    return {
      id: String(user._id),
      name: String(user.name || ''),
      email: user.email,
      aliases: profile?.aliases ?? [],
      defaultSubjectId: profile?.defaultSubjectId
        ? String(profile.defaultSubjectId)
        : null,
    };
  });
}

/**
 * Save a teacher's short names and default subject. A field that is absent is
 * left as it is; `defaultSubjectId: null` clears it.
 */
export async function saveTeacherProfile(
  teacherId: string,
  input: { aliases?: unknown; defaultSubjectId?: unknown },
): Promise<TimetableTeacher> {
  const scope = tenantScope();
  const teachers = await loadTimetableTeachers();
  const teacher = teachers.find((entry) => entry.id === String(teacherId));
  if (!teacher) throw new AliasError(404, 'Teacher not found');

  const changes: { aliases?: string[]; defaultSubjectId?: string | null } = {};

  if (input.aliases !== undefined) {
    if (!Array.isArray(input.aliases))
      throw new AliasError(400, 'aliases must be a list.');
    const aliases = Array.from(
      new Set(input.aliases.map((alias) => requireAlias(alias, teacherKey))),
    );
    for (const alias of aliases) {
      // A name printed in full must reach the person whose name it is.
      const owner = teachers.find(
        (other) =>
          other !== teacher &&
          (teacherKey(other.name) === alias || other.aliases.includes(alias)),
      );
      if (owner)
        throw new AliasError(409, `"${alias}" already means ${owner.name}.`);
    }
    changes.aliases = aliases;
  }

  if (input.defaultSubjectId !== undefined) {
    if (input.defaultSubjectId === null || input.defaultSubjectId === '')
      changes.defaultSubjectId = null;
    else {
      const subject = await resolveSubject(String(input.defaultSubjectId));
      if (!subject)
        throw new SubjectValidationError(
          'That subject no longer exists. Reload and choose another.',
        );
      changes.defaultSubjectId = subject.id;
    }
  }

  if (Object.keys(changes).length) {
    try {
      if (changes.aliases?.length) {
        // A teacher who has left keeps a row but no claim on a short name.
        await TeacherProfile.updateMany(
          {
            ...scope,
            teacherId: { $nin: teachers.map((entry) => entry.id) },
            aliases: { $in: changes.aliases },
          },
          { $set: { aliases: [] } },
        );
      }
      await TeacherProfile.findOneAndUpdate(
        { ...scope, teacherId: teacher.id },
        { $set: changes },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
    } catch (error) {
      if ((error as { code?: number })?.code === 11000) {
        throw new AliasError(
          409,
          'Another teacher was just given that short name. Reload and try again.',
        );
      }
      throw error;
    }
  }
  return { ...teacher, ...changes };
}
