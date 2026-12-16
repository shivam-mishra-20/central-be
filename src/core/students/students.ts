/**
 * The student service: the one place the platform creates, changes, places,
 * archives, restores and deletes a student. The API uses it; the import will.
 *
 * ── A student is an account ─────────────────────────────────────────────────
 * Not a record of its own. Some fifteen modules find a class by comparing the
 * account's `classLevel` and `batch`, so those fields ARE the placement.
 *
 * ── Whose students ──────────────────────────────────────────────────────────
 * Every query names the caller's institute (`mine`), which comes from the
 * signed-in session. Nothing here takes one as an argument, so an id from
 * another institute is simply not found.
 *
 * ── Archived ────────────────────────────────────────────────────────────────
 * `archivedAt` is the only switch. While it is set the student cannot sign in,
 * holds no seat and is in no list or audience, and everything they did is kept.
 * Only an approved account can be archived: a registration is approved or
 * rejected instead.
 */

import { Types, type PipelineStage } from 'mongoose';
import User, { type StudentLeftStatus } from '../../models/User';
import OfflineResult from '../../models/OfflineResult';
import PushDevice from '../../models/PushDevice';
import socketService from '../../services/SocketService';
import { PlacementError, resolveStudentClassAndBatch } from '../../services/batchConfigService';
import { issueInvite, notInvitedYet, unusablePassword } from '../accounts/accountLinks';
import { EMAIL_UNAVAILABLE, duplicateAccountKey, takenAnywhere, type AccountKey } from '../accounts/uniqueness';
import { getOrgConfiguration, matchClassLevel, storedClassValue } from '../config/orgConfig';
import { withCapacity } from '../subscriptions/usage';
import { currentTenantOrgId, requireTenantScope } from '../tenancy';
import { currentYearId, yearForPlacement } from './academicYears';
import { StudentError } from './errors';
import {
  isLeftStatus,
  type BulkRequest,
  type NewStudent,
  type NewStudentAccess,
  type StudentChanges,
  type StudentFilters,
  type StudentPage,
} from './input';
import {
  DETAIL_FIELDS,
  SUMMARY_FIELDS,
  projectFields,
  toDetail,
  toSummary,
  type ClassConfiguration,
  type StudentDetail,
  type StudentRecord,
  type StudentSummary,
} from './projection';
import { deleteBelongings, recordsOf } from './records';

const mine = (what: string) => ({
  ...requireTenantScope(`students:${what}`),
  role: 'student' as const,
  accountType: { $ne: 'PUBLIC_LEARNER' as const },
});

const notFound = () => new StudentError(404, 'STUDENT_NOT_FOUND', 'Student not found.');

/* ── Reading ─────────────────────────────────────────────────────────────── */

async function load(id: string, what: string, fields = DETAIL_FIELDS): Promise<StudentRecord> {
  const student = await User.findOne({ _id: id, ...mine(what) })
    .select(fields)
    .lean<StudentRecord>();
  if (!student) throw notFound();
  return student;
}

async function detailOf(student: StudentRecord): Promise<StudentDetail> {
  const archivist = student.archivedBy
    ? await User.findOne({ _id: student.archivedBy, ...requireTenantScope('students:archived-by') })
        .select('name')
        .lean()
    : null;
  return toDetail(
    student,
    await getOrgConfiguration(),
    archivist ? { id: String(archivist._id), name: archivist.name } : null,
  );
}

async function summaryOf(id: string): Promise<StudentSummary> {
  return toSummary(await load(id, 'summary', SUMMARY_FIELDS), await getOrgConfiguration());
}

export async function getStudent(id: string): Promise<StudentDetail> {
  return detailOf(await load(id, 'get'));
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Who a list is about. Without a status: everyone enrolled. People waiting for
 * approval, or refused, are in it only when asked for.
 */
function studentFilter(filters: StudentFilters, classes: ClassConfiguration): Record<string, unknown> {
  const { status, archived = 'exclude' } = filters;
  const filter: Record<string, unknown> = { ...mine('list'), status: 'approved' };
  if (isLeftStatus(status)) {
    filter.archivedAt = { $ne: null };
    filter.studentStatus = status;
  } else if (status) {
    filter.archivedAt = null;
    if (status !== 'active') filter.status = status;
  } else if (archived !== 'include') {
    filter.archivedAt = archived === 'only' ? { $ne: null } : null;
  }

  if (filters.classLevel) {
    const level = matchClassLevel(filters.classLevel, classes);
    // Every spelling of the class that records may carry. A class the institute
    // no longer has is matched as written, so its students can still be found.
    filter.classLevel = {
      $in: level
        ? [...new Set([storedClassValue(level), level.key, level.label, ...level.aliases])]
        : [filters.classLevel],
    };
  }
  if (filters.batch) filter.batch = filters.batch;
  if (filters.academicYearId) filter.academicYearId = new Types.ObjectId(filters.academicYearId);
  if (filters.q) {
    const contains = new RegExp(escapeRegExp(filters.q), 'i');
    filter.$or = [{ name: contains }, { email: contains }, { empCode: contains }, { phone: contains }];
  }
  return filter;
}

/**
 * In the order a person expects: names without regard to capitals, classes in
 * the institute's own order (as text, "Class 10" comes before "Class 9"). Always
 * ending in the id, so that no one is on two pages or on none.
 */
function studentOrder(sort: StudentFilters['sort'], classes: ClassConfiguration): PipelineStage[] {
  if (sort === '-createdAt') return [{ $sort: { createdAt: -1, _id: -1 } }];
  if (sort === 'empCode') return [{ $sort: { empCode: 1, _id: 1 } }];
  const byName = { $toLower: '$name' };
  if (sort !== 'classLevel') return [{ $set: { _name: byName } }, { $sort: { _name: 1, _id: 1 } }];
  const order = classes.classLevels.map(storedClassValue);
  const place = { $indexOfArray: [{ $literal: order }, '$classLevel'] };
  return [
    { $set: { _name: byName, _class: { $cond: [{ $lt: [place, 0] }, order.length, place] } } },
    { $sort: { _class: 1, batch: 1, _name: 1, _id: 1 } },
  ];
}

/** The students a list or an export is about, in order. For an aggregation on `User`. */
export function studentQuery(
  filters: StudentFilters,
  classes: ClassConfiguration,
  which: 'summary' | 'detail',
): { filter: Record<string, unknown>; stages: PipelineStage[] } {
  const filter = studentFilter(filters, classes);
  return {
    filter,
    stages: [{ $match: filter }, { $project: projectFields(which) }, ...studentOrder(filters.sort, classes)],
  };
}

export async function listStudents(
  request: StudentPage,
): Promise<{ items: StudentSummary[]; total: number; page: number; pageSize: number }> {
  const { page, pageSize, ...filters } = request;
  const classes = await getOrgConfiguration();
  const { filter, stages } = studentQuery(filters, classes, 'summary');
  const [rows, total] = await Promise.all([
    User.aggregate<StudentRecord>([...stages, { $skip: (page - 1) * pageSize }, { $limit: pageSize }]),
    User.countDocuments(filter),
  ]);
  return { items: rows.map((row) => toSummary(row, classes)), total, page, pageSize };
}

/* ── Placing ─────────────────────────────────────────────────────────────── */

type PlacementChange = Pick<StudentChanges, 'classLevel' | 'batch' | 'academicYearId'>;
interface Placement {
  classLevel?: string;
  batch?: string;
  /** null takes the student out of every year. */
  academicYearId?: Types.ObjectId | null;
}

async function classAndBatch(classLevel: string, batch: string): Promise<Placement> {
  try {
    return await resolveStudentClassAndBatch(classLevel, batch);
  } catch (error) {
    if (!(error instanceof PlacementError)) throw error;
    throw new StudentError(400, error.code, error.message, {
      fields: { [error.code === 'CLASS_UNKNOWN' ? 'classLevel' : 'batch']: error.message },
    });
  }
}

/**
 * The class, batch and year a change puts a student in. Every placement is
 * decided here, which is where a history of them will be written from.
 *
 * Only what changes is checked. A student whose class has gained batches since
 * they joined can still have their phone number corrected, by a form that sends
 * everything back.
 */
export async function placeStudent(
  change: PlacementChange,
  now: { classLevel?: string; batch?: string } = {},
): Promise<Placement> {
  const placement: Placement = {};
  if (change.classLevel !== undefined || change.batch !== undefined) {
    const classLevel = change.classLevel ?? now.classLevel ?? '';
    const batch = (change.batch === undefined ? now.batch : change.batch) ?? '';
    const level = matchClassLevel(classLevel, await getOrgConfiguration());
    const unmoved =
      Boolean(now.classLevel) &&
      (classLevel === now.classLevel || (level !== null && storedClassValue(level) === now.classLevel)) &&
      batch === (now.batch ?? '');
    if (!unmoved) Object.assign(placement, await classAndBatch(classLevel, batch));
  }
  if (change.academicYearId !== undefined) {
    placement.academicYearId = change.academicYearId && (await yearForPlacement(change.academicYearId));
  }
  return placement;
}

/* ── Creating and changing ───────────────────────────────────────────────── */

const keyTaken = (field: AccountKey, message: string) =>
  new StudentError(409, field === 'email' ? 'EMAIL_UNAVAILABLE' : 'CODE_TAKEN', message, {
    fields: { [field]: message },
  });

async function refuseTakenKeys(keys: { email?: string; empCode?: string }, exceptId?: string): Promise<void> {
  const { email, empCode } = keys;
  // The same words whoever holds the address: see accounts/uniqueness.
  if (email && (await takenAnywhere('email', email, exceptId))) throw keyTaken('email', EMAIL_UNAVAILABLE);
  const holder = empCode ? await takenAnywhere('empCode', empCode, exceptId) : null;
  if (!holder) return;
  throw keyTaken(
    'empCode',
    holder.name ? `${empCode} is already the code of ${holder.name}.` : `${empCode} is already in use.`,
  );
}

/** Two people saved the same email or code at once, and the index let one through. */
async function savingKeys<T>(save: () => Promise<T>): Promise<T> {
  try {
    return await save();
  } catch (error) {
    const field = duplicateAccountKey(error);
    if (!field) throw error;
    throw keyTaken(
      field,
      field === 'email' ? EMAIL_UNAVAILABLE : 'This code cannot be used. Choose a different one.',
    );
  }
}

/** An update that sets what has a value and removes what is null. Null when there is nothing to do. */
function updateOf(values: object): { $set?: object; $unset?: object } | null {
  const entries = Object.entries(values).filter(([, value]) => value !== undefined);
  const set = entries.filter(([, value]) => value !== null);
  const unset = entries.filter(([, value]) => value === null).map(([key]) => [key, 1]);
  if (!entries.length) return null;
  return {
    ...(set.length ? { $set: Object.fromEntries(set) } : {}),
    ...(unset.length ? { $unset: Object.fromEntries(unset) } : {}),
  };
}

/**
 * There is no email provider, so the link is the answer: shown once, for the
 * institute to pass on (accounts/accountLinks).
 */
export interface Invite {
  link: string;
  expiresAt: Date;
}

async function inviteTo(id: unknown, actorId: string): Promise<Invite> {
  const { link, expiresAt } = await issueInvite(id, actorId);
  return { link, expiresAt };
}

export async function createStudent(
  input: NewStudent,
  access: NewStudentAccess,
  actorId: string,
): Promise<{ student: StudentDetail; invite?: Invite }> {
  const { classLevel, batch, academicYearId, ...person } = input;
  const placement = await placeStudent({ classLevel, batch, academicYearId });
  if (academicYearId === undefined) placement.academicYearId = await currentYearId();
  await refuseTakenKeys(person);

  // Counted and created as one step, inside the plan's limit: a student on
  // record holds a seat whether or not they have been invited.
  const created = await withCapacity({
    orgId: currentTenantOrgId(),
    resource: 'students',
    run: () =>
      savingKeys(() =>
        User.create({
          ...updateOf({ ...person, ...placement })?.$set,
          role: 'student',
          status: 'approved',
          registrationSource: 'admin',
          password: unusablePassword(),
          ...notInvitedYet(),
        }),
      ),
  });
  const id = String(created._id);
  const invite = access === 'invite' ? await inviteTo(id, actorId) : undefined;
  return { student: await getStudent(id), ...(invite ? { invite } : {}) };
}

/**
 * The older results sheets know a student by name and class only, so a new name
 * has to be given to them too. Not when a classmate shares the old name: whose
 * results those are cannot be told, and moving the wrong ones cannot be undone.
 */
async function renameOfflineResults(student: StudentRecord, name: string): Promise<void> {
  const { _id, name: oldName, classLevel } = student;
  if (await User.exists({ ...mine('rename'), name: oldName, classLevel, _id: { $ne: _id } })) return;
  await OfflineResult.updateMany(
    { ...requireTenantScope('students:rename'), name: oldName, class: classLevel },
    { $set: { name } },
  );
}

export async function updateStudent(id: string, changes: StudentChanges): Promise<StudentDetail> {
  const student = await load(id, 'update');
  const { classLevel, batch, academicYearId, ...person } = changes;
  const placement = await placeStudent({ classLevel, batch, academicYearId }, student);
  await refuseTakenKeys(
    {
      email: person.email === student.email ? undefined : person.email,
      empCode: person.empCode === student.empCode ? undefined : person.empCode,
    },
    id,
  );

  const update = updateOf({ ...person, ...placement });
  if (!update) return detailOf(student);
  const saved = await savingKeys(() =>
    User.findOneAndUpdate({ _id: id, ...mine('update') }, update, { new: true, runValidators: true })
      .select(DETAIL_FIELDS)
      .lean<StudentRecord>(),
  );
  if (!saved) throw notFound();
  if (person.name && person.name !== student.name) await renameOfflineResults(student, person.name);
  return detailOf(saved);
}

/* ── Leaving and coming back ─────────────────────────────────────────────── */

type Ids = Types.ObjectId[];

/** Close these accounts: every session, open connection and registered phone. */
async function close(ids: Ids, actorId: string, reason: StudentLeftStatus = 'inactive'): Promise<number> {
  const { modifiedCount } = await User.updateMany(
    { _id: { $in: ids }, ...mine('archive'), status: 'approved', archivedAt: null },
    {
      $set: { archivedAt: new Date(), archivedBy: actorId, studentStatus: reason },
      $inc: { tokenVersion: 1 },
      $unset: { pushToken: 1 },
    },
  );
  await PushDevice.deleteMany({ ...requireTenantScope('students:archive'), userId: { $in: ids } });
  socketService.disconnectUsers(ids.map(String));
  return modifiedCount;
}

/** Correct why they left. When, and who archived them, stays. */
async function changeReason(ids: Ids, reason: StudentLeftStatus): Promise<number> {
  const { matchedCount } = await User.updateMany(
    { _id: { $in: ids }, ...mine('archive'), archivedAt: { $ne: null } },
    { $set: { studentStatus: reason } },
  );
  return matchedCount;
}

/** Reopen these accounts, all with one placement. Call it with their seats reserved. */
async function reopen(ids: Ids, placement: Placement): Promise<number> {
  const { modifiedCount } = await User.updateMany(
    { _id: { $in: ids }, ...mine('restore'), archivedAt: { $ne: null } },
    { ...updateOf({ ...placement, archivedAt: null, archivedBy: null, studentStatus: null }) },
  );
  return modifiedCount;
}

/**
 * Where a returning student goes: where they were, if it still exists. Their
 * batch may have been deleted while they were away, and nobody would set
 * homework for a batch that is gone. A student who never had a class has none.
 */
async function placementOnReturn(student: { classLevel?: string; batch?: string }): Promise<Placement> {
  if (!student.classLevel) return {};
  try {
    return await classAndBatch(student.classLevel, student.batch ?? '');
  } catch (error) {
    if (!(error instanceof StudentError)) throw error;
    throw new StudentError(
      409,
      error.code,
      `${error.message}. Change this student’s class or batch, then restore them.`,
      error.details,
    );
  }
}

/** Archiving someone who already is changes nothing, except the reason when a new one is given. */
export async function archiveStudent(
  id: string,
  actorId: string,
  reason?: StudentLeftStatus,
): Promise<StudentSummary> {
  const student = await load(id, 'archive');
  if (student.archivedAt) {
    if (reason) await changeReason([student._id], reason);
  } else if (student.status === 'approved') {
    await close([student._id], actorId, reason);
  } else {
    throw new StudentError(
      409,
      'STUDENT_NOT_ENROLLED',
      student.status === 'pending'
        ? 'This registration is waiting for an answer. Approve or reject it instead.'
        : 'This registration was rejected, so there is nothing to archive.',
    );
  }
  return summaryOf(id);
}

export async function restoreStudent(id: string): Promise<StudentSummary> {
  const student = await load(id, 'restore');
  if (student.archivedAt) {
    const placement = await placementOnReturn(student);
    await withCapacity({
      orgId: currentTenantOrgId(),
      resource: 'students',
      subjectId: id,
      run: () => reopen([student._id], placement),
    });
  }
  return summaryOf(id);
}

export async function deleteStudent(id: string): Promise<void> {
  const student = await load(id, 'delete');
  if (!student.archivedAt && student.status !== 'rejected') {
    throw new StudentError(
      409,
      'STUDENT_NOT_ARCHIVED',
      student.status === 'pending'
        ? 'Reject this registration before deleting it.'
        : 'Archive this student before deleting them.',
    );
  }
  const records = await recordsOf(student);
  if (Object.keys(records).length) {
    throw new StudentError(
      409,
      'STUDENT_HAS_RECORDS',
      'This student has work, results or a parent here. They can be archived, not deleted.',
      { records },
    );
  }
  // Still archived or rejected: someone may have restored them just now.
  const { deletedCount } = await User.deleteOne({
    _id: id,
    ...mine('delete'),
    $or: [{ archivedAt: { $ne: null } }, { status: 'rejected' }],
  });
  if (!deletedCount) {
    throw new StudentError(409, 'STUDENT_NOT_ARCHIVED', 'This student was restored just now. Look again first.');
  }
  await deleteBelongings(student);
}

/* ── Many at once ────────────────────────────────────────────────────────── */

export type SkipCode =
  | 'NOT_FOUND'
  | 'CLASS_UNKNOWN'
  | 'BATCH_NOT_IN_CLASS'
  | 'STUDENT_NOT_ENROLLED'
  | 'STUDENT_ARCHIVED'
  | 'STUDENT_NOT_ARCHIVED'
  | 'ALREADY_ACTIVE';

export interface BulkResult {
  updated: number;
  skipped: { id: string; code: SkipCode }[];
  invites?: ({ id: string; name: string } & Invite)[];
}

type BulkRow = Pick<
  StudentRecord,
  '_id' | 'name' | 'classLevel' | 'batch' | 'status' | 'archivedAt' | 'inviteTokenHash'
>;

/** Invitations written at the same time. */
const INVITES_AT_ONCE = 25;

/**
 * One action on up to 500 students. Those it cannot apply to are skipped and
 * named, each with the reason; an id nobody has and an id of another institute's
 * student are both NOT_FOUND. Only two things stop the whole request: a target
 * that does not exist, and a plan without room for everyone being restored.
 */
export async function bulkStudents(request: BulkRequest, actorId: string): Promise<BulkResult> {
  const rows = await User.find({
    _id: { $in: request.ids.filter((id) => /^[0-9a-f]{24}$/i.test(id)) },
    ...mine('bulk'),
  })
    .select('name classLevel batch status archivedAt inviteTokenHash')
    .lean<BulkRow[]>();
  const found = new Set(rows.map((row) => String(row._id)));
  const skipped: BulkResult['skipped'] = request.ids
    .filter((id) => !found.has(id.toLowerCase()))
    .map((id) => ({ id, code: 'NOT_FOUND' }));
  const skip = (list: BulkRow[], code: SkipCode) =>
    skipped.push(...list.map((row) => ({ id: String(row._id), code })));
  const idsOf = (list: BulkRow[]): Ids => list.map((row) => row._id);

  /** Students who share a class and batch are placed together: one check and one write for each group. */
  const placeGroups = async (list: BulkRow[], place: (now: BulkRow) => Promise<Placement>) => {
    const groups = new Map<string, BulkRow[]>();
    for (const row of list) {
      const key = JSON.stringify([row.classLevel ?? '', row.batch ?? '']);
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const placed: { ids: Ids; placement: Placement }[] = [];
    for (const group of groups.values()) {
      try {
        placed.push({ ids: idsOf(group), placement: await place(group[0]) });
      } catch (error) {
        const code = error instanceof StudentError ? error.code : null;
        if (code !== 'CLASS_UNKNOWN' && code !== 'BATCH_NOT_IN_CLASS') throw error;
        skip(group, code);
      }
    }
    return placed;
  };

  if (request.action === 'move') {
    const { classLevel, batch, academicYearId } = request;
    // A class that was chosen is the same for everyone, and wrong for everyone.
    const moves =
      classLevel === undefined
        ? await placeGroups(rows, (now) => placeStudent({ batch, academicYearId }, now))
        : [{ ids: idsOf(rows), placement: await placeStudent({ classLevel, batch, academicYearId }) }];
    let updated = 0;
    for (const { ids, placement } of moves) {
      const update = updateOf(placement);
      // Already there: nothing to write, and nothing that was skipped.
      updated += update
        ? (await User.updateMany({ _id: { $in: ids }, ...mine('move') }, update)).matchedCount
        : ids.length;
    }
    return { updated, skipped };
  }

  const archived = rows.filter((row) => row.archivedAt);
  const enrolled = rows.filter((row) => !row.archivedAt && row.status === 'approved');
  const registrations = rows.filter((row) => !row.archivedAt && row.status !== 'approved');

  if (request.action === 'restore') {
    skip([...enrolled, ...registrations], 'STUDENT_NOT_ARCHIVED');
    const returning = await placeGroups(archived, placementOnReturn);
    const count = returning.reduce((sum, { ids }) => sum + ids.length, 0);
    if (!count) return { updated: 0, skipped };
    const updated = await withCapacity({
      orgId: currentTenantOrgId(),
      resource: 'students',
      count,
      run: async () => {
        let reopened = 0;
        for (const { ids, placement } of returning) reopened += await reopen(ids, placement);
        return reopened;
      },
    });
    return { updated, skipped };
  }

  skip(registrations, 'STUDENT_NOT_ENROLLED');

  if (request.action === 'archive') {
    let updated = enrolled.length ? await close(idsOf(enrolled), actorId, request.reason) : 0;
    if (request.reason) updated += archived.length ? await changeReason(idsOf(archived), request.reason) : 0;
    else skip(archived, 'STUDENT_ARCHIVED');
    return { updated, skipped };
  }

  // Invite.
  skip(archived, 'STUDENT_ARCHIVED');
  const invitable = enrolled.filter((row) => row.inviteTokenHash);
  skip(
    enrolled.filter((row) => !row.inviteTokenHash),
    'ALREADY_ACTIVE',
  );
  const invites: NonNullable<BulkResult['invites']> = [];
  for (let i = 0; i < invitable.length; i += INVITES_AT_ONCE) {
    const some = invitable
      .slice(i, i + INVITES_AT_ONCE)
      .map(async (row) => ({ id: String(row._id), name: row.name, ...(await inviteTo(row._id, actorId)) }));
    invites.push(...(await Promise.all(some)));
  }
  return { updated: invites.length, skipped, invites };
}
