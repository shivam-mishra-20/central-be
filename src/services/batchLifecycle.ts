/**
 * Renaming and deleting a batch on the platform.
 *
 * Nothing refers to a batch by id. A student carries its NAME, and so does
 * every exam, timetable slot, homework, material and announcement meant for it;
 * who sees what is decided by comparing the two. So a rename that changes only
 * the Batch document cuts its students off from their class, and one that
 * changes only the students cuts them off from everything already assigned.
 * Every place that is matched against a batch name moves together, or none do.
 *
 * Not called by the existing system: its renames change the Batch document
 * alone, as they always have.
 */

import type { ClientSession, Model } from 'mongoose';
import Batch, { type IBatch } from '../models/Batch';
import User from '../models/User';
import Schedule from '../models/Schedule';
import ScheduleDayVersion from '../models/ScheduleDayVersion';
import Exam from '../models/Exam';
import Homework from '../models/Homework';
import Material from '../models/Material';
import TestResult from '../models/TestResult';
import OfflineResult from '../models/OfflineResult';
import Announcement from '../models/Announcement';
import Course from '../models/Course';
import StudyResource from '../models/StudyResource';
import Syllabus from '../models/Syllabus';
import Doubt from '../models/Doubt';
import Attendance from '../models/Attendance';
import EOD from '../models/EOD';
import { inTransaction } from '../core/db/transaction';
import { requireTenantScope } from '../core/tenancy';
import { getOrgConfiguration, resolveClassKey } from '../core/config/orgConfig';
import { isClassToken } from '../utils/audienceTargeting';

interface BatchNameField {
  model: Model<any>;
  path: string;
  /**
   * 'one' name, a 'list' of names, or a name inside each entry of a list, or a
   * list of names inside each entry.
   */
  holds: 'one' | 'list' | 'entries' | 'entry-lists';
}

/**
 * Every field compared with a batch name. scripts/safety/student-wave1.test.ts
 * fails when a model gains one that is in neither this list nor the next.
 */
export const BATCH_NAME_FIELDS: BatchNameField[] = [
  { model: User, path: 'batch', holds: 'one' },
  { model: Schedule, path: 'batch', holds: 'one' },
  { model: Schedule, path: 'batches', holds: 'list' },
  // So that a day restored after the rename still reaches the batch.
  { model: ScheduleDayVersion, path: 'rows.batch', holds: 'entries' },
  { model: ScheduleDayVersion, path: 'rows.batches', holds: 'entry-lists' },
  { model: Exam, path: 'batch', holds: 'one' },
  { model: Exam, path: 'assignedTo.groups', holds: 'list' },
  { model: Homework, path: 'assignedBatches', holds: 'list' },
  { model: Material, path: 'assignedBatches', holds: 'list' },
  { model: TestResult, path: 'batch', holds: 'one' },
  { model: TestResult, path: 'assignedBatches', holds: 'list' },
  { model: OfflineResult, path: 'batch', holds: 'one' },
  { model: Announcement, path: 'targetBatch', holds: 'one' },
  { model: Course, path: 'batch', holds: 'one' },
  { model: StudyResource, path: 'batch', holds: 'one' },
  { model: Syllabus, path: 'batch', holds: 'one' },
  { model: Doubt, path: 'batch', holds: 'one' },
  { model: Attendance, path: 'batch', holds: 'one' },
  { model: EOD, path: 'classes.batch', holds: 'entries' },
];

/** Fields that hold a batch name and that a rename leaves alone, with the reason. */
export const BATCH_NAME_SNAPSHOTS: Record<string, string> = {
  'ClassRequest.batchName': 'the request as it was made; the model says it survives renames',
  'ClassRequest.batchNames': 'the request as it was made',
  'Lead.offer.batch': 'the offer as it was made',
  'RoomAllocation.assignments.batch': 'a printed seating plan',
  'ScholarshipAttempt.batch': 'a public applicant, not a student of the institute',
  'ScholarshipAttempt.scholarshipOffer.batch': 'the AGAT offer as it was approved and sent to the family',
  'OrgPolicy.batch.mergeRules.merge': 'only the existing system merges batches',
  'OrgPolicy.batch.mergeRules.into': 'only the existing system merges batches',
};

export class BatchNameTaken extends Error {}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

async function moveName(from: string, to: string, session?: ClientSession): Promise<Record<string, number>> {
  const scope = requireTenantScope('batches:rename');
  // An exam's groups hold class names as well as batch names. A batch that
  // shares its name with a class must not take the class's exams with it.
  const { classLevels } = await getOrgConfiguration();
  const namesAClass = isClassToken(from) || resolveClassKey(from, classLevels) !== null;

  const moved: Record<string, number> = {};
  // One at a time: a transaction runs its operations in sequence anyway.
  for (const { model, path, holds } of BATCH_NAME_FIELDS) {
    if (path === 'assignedTo.groups' && namesAClass) continue;
    const [list, leaf] = path.split('.');
    const field = {
      one: path,
      list: `${path}.$[item]`,
      entries: `${list}.$[item].${leaf}`,
      'entry-lists': `${list}.$[].${leaf}.$[item]`,
    }[holds];
    const result = await model.updateMany(
      { ...scope, [path]: from },
      { $set: { [field]: to } },
      {
        session,
        // A rename is not an edit of each exam and homework; their dates stay.
        timestamps: false,
        ...(holds === 'one' ? {} : { arrayFilters: [{ [holds === 'entries' ? `item.${leaf}` : 'item']: from }] }),
      },
    );
    if (result.modifiedCount) moved[`${model.modelName}.${path}`] = result.modifiedCount;
  }
  return moved;
}

/**
 * Save a batch's fields and, when its name changes, move everything that uses
 * the old name. Returns null when the batch is not this organization's.
 */
export async function updateBatch(
  id: string,
  fields: Record<string, unknown>,
): Promise<{ batch: IBatch; renamedFrom?: string; moved: Record<string, number> } | null> {
  const scope = requireTenantScope('batches:update');
  const current = await Batch.findOne({ _id: id, ...scope }).select('name').lean();
  if (!current) return null;

  const from = String(current.name);
  const to = typeof fields.name === 'string' ? fields.name : from;

  if (to !== from) {
    // Not left to the unique index: taking another batch's name would merge the
    // two for good, and "Morning" / "morning" are two names to an index.
    const others = await Batch.find({ ...scope, _id: { $ne: id } }).select('name').lean();
    if (others.some((other) => sameName(String(other.name), to))) throw new BatchNameTaken(to);
  }

  const write = async (session?: ClientSession) => {
    const moved = to === from ? {} : await moveName(from, to, session);
    // Last, so that where there are no transactions a failed rename still has
    // its old name, and saving it again finishes the job.
    const batch = await Batch.findOneAndUpdate({ _id: id, ...scope }, fields, { new: true, runValidators: true, session });
    return batch ? { batch: batch as IBatch, ...(to === from ? {} : { renamedFrom: from }), moved } : null;
  };
  return to === from ? write() : inTransaction(write);
}

/**
 * How many students would be left in a batch that no longer exists. Archived
 * ones do not count: restoring a student checks that their batch is still there.
 */
export async function studentsInBatch(name: string): Promise<number> {
  return User.countDocuments({ ...requireTenantScope('batches:in-use'), role: 'student', batch: name, archivedAt: null });
}
