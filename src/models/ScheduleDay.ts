import mongoose, { Document, Schema } from 'mongoose';
import { isDateKey } from '../utils/istDate';
import { SCHEDULE_SOURCES, type ScheduleSource } from './Schedule';

/** Where a draft or a published version came from. */
export interface IDaySource {
  type: ScheduleSource;
  fileName?: string;
  sheetName?: string;
  /** SHA-256 of the uploaded file. */
  fileHash?: string;
}

/**
 * The classes an admin is still reviewing for a date. Nobody else sees them
 * until they are published.
 */
export interface IDayDraft {
  /** The rows as the review screen edits them (an import entry each). */
  rows: Record<string, unknown>[];
  /** What was open on the rows when they were last saved; checked again on every read. */
  flags: Record<string, unknown>[];
  source: IDaySource;
  /** What the review screen shows beside the rows: the sheet as a table, or the photo. */
  review?: Record<string, unknown>;
  /** Also the draft's revision: a save or a publish names the one it was made from. */
  updatedAt: Date;
  updatedBy?: mongoose.Types.ObjectId;
}

export const DAY_STATUSES = ['draft', 'published', 'unpublished'] as const;
export type DayStatusName = (typeof DAY_STATUSES)[number];

/**
 * One IST date of an organization's daily schedule: whether it is published,
 * which version, and the draft under review, if any. The classes themselves
 * are the date's active custom rows in `Schedule`; every version of them is
 * kept in ScheduleDayVersion.
 *
 * A published date uses its daily rows alone, even when there are none. Any
 * other date falls back to the weekly timetable (classesForDate.ts).
 */
export interface IScheduleDay extends Document {
  orgId?: string | null;
  /** "YYYY-MM-DD" in IST. */
  dateKey: string;
  /**
   * 'published' from the first publish on, also while a newer draft waits.
   * 'unpublished' once that was withdrawn: its versions are kept, and the next
   * publish is a first one again.
   */
  status: DayStatusName;
  /** The newest version kept, an unpublish included. 0 until the first publish. */
  publishedVersion: number;
  /**
   * The version the date went live with: 1 (also when absent), or a later one
   * after it was unpublished. Any version above it updates what people saw.
   */
  firstVersion?: number;
  /** When, and by whom, `publishedVersion` was made. */
  publishedAt?: Date;
  publishedBy?: mongoose.Types.ObjectId;
  draft?: IDayDraft;
  /**
   * Set only while publishing on a database without transactions: the classes
   * as they were before it began, so a publish cut off half way can be sent
   * again and still tells people what really changed.
   */
  publishing?: { rows: Record<string, unknown>[] };
  createdAt: Date;
  updatedAt: Date;
}

export const daySourceSchema = new Schema<IDaySource>(
  {
    type: { type: String, enum: SCHEDULE_SOURCES, required: true },
    fileName: { type: String, trim: true, maxlength: 255 },
    sheetName: { type: String, trim: true, maxlength: 80 },
    fileHash: { type: String, trim: true, maxlength: 64 },
  },
  { _id: false },
);

const draftSchema = new Schema<IDayDraft>(
  {
    rows: { type: Schema.Types.Mixed, required: true },
    flags: { type: Schema.Types.Mixed, default: [] },
    source: { type: daySourceSchema, required: true },
    review: { type: Schema.Types.Mixed },
    updatedAt: { type: Date, required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: false },
);

const scheduleDaySchema = new Schema<IScheduleDay>(
  {
    dateKey: {
      type: String,
      required: true,
      validate: {
        validator: isDateKey,
        message: 'dateKey must be a real date written YYYY-MM-DD',
      },
    },
    status: { type: String, enum: DAY_STATUSES, default: 'draft' },
    publishedVersion: { type: Number, default: 0, min: 0 },
    firstVersion: { type: Number, min: 1 },
    publishedAt: { type: Date },
    publishedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    draft: { type: draftSchema },
    publishing: { type: Schema.Types.Mixed },
  },
  { timestamps: true },
);

// orgId is added by the global tenant plugin. The existing (legacy) database
// does not build indexes at boot: scripts/schedule-days-backfill.ts
// --build-indexes creates this one there.
scheduleDaySchema.index({ orgId: 1, dateKey: 1 }, { unique: true });

export default mongoose.model<IScheduleDay>('ScheduleDay', scheduleDaySchema);
