import mongoose, { Document, Schema } from 'mongoose';
import { isDateKey } from '../utils/istDate';
import { SCHEDULE_SOURCES } from './Schedule';
import { daySourceSchema, type IDaySource } from './ScheduleDay';
import type { DayRow } from '../services/schedule/dayRows';

/**
 * How a version came about.
 *   publish   — a draft was published
 *   edit      — one class was added, changed or removed on the Schedule page
 *   clear     — Clear Day
 *   restore   — an earlier version was brought back
 *   existing  — the classes the date already had when versions began
 *   unpublish — the date was withdrawn: no classes, and the weekly timetable again
 */
export const DAY_ACTIONS = [
  'publish',
  'edit',
  'clear',
  'restore',
  'existing',
  'unpublish',
] as const;
export type DayAction = (typeof DAY_ACTIONS)[number];

export interface IChangeSummary {
  added: number;
  changed: number;
  removed: number;
}

/**
 * One published state of a date's daily schedule, or its withdrawal. Written
 * once, never edited.
 */
export interface IScheduleDayVersion extends Document {
  orgId?: string | null;
  dateKey: string;
  version: number;
  /** Every class of the day, as published. Empty for a cleared or withdrawn day. */
  rows: DayRow[];
  action: DayAction;
  /** For a restore: the version it brought back. */
  restoredFrom?: number;
  source: IDaySource;
  summary: IChangeSummary;
  publishedAt: Date;
  publishedBy?: mongoose.Types.ObjectId;
}

const rowSchema = new Schema<DayRow>(
  {
    type: { type: String, default: 'class' },
    title: { type: String },
    description: { type: String },
    subject: { type: String, required: true },
    subjectId: { type: String },
    classLevel: { type: String, required: true },
    batch: { type: String, default: '' },
    batches: [{ type: String }],
    startTimeSlot: { type: String, required: true },
    endTimeSlot: { type: String, required: true },
    roomNumber: { type: Number, default: null },
    teacherId: { type: String },
    teacherName: { type: String },
    coTeachers: [
      {
        _id: false,
        teacherId: { type: String },
        teacherName: { type: String },
      },
    ],
    notes: { type: String },
    students: [{ type: String }],
    source: { type: String, enum: SCHEDULE_SOURCES },
    sourceCell: { type: String },
  },
  { _id: false },
);

const scheduleDayVersionSchema = new Schema<IScheduleDayVersion>(
  {
    dateKey: {
      type: String,
      required: true,
      validate: {
        validator: isDateKey,
        message: 'dateKey must be a real date written YYYY-MM-DD',
      },
    },
    version: { type: Number, required: true, min: 1 },
    rows: { type: [rowSchema], default: [] },
    action: { type: String, enum: DAY_ACTIONS, required: true },
    restoredFrom: { type: Number },
    source: { type: daySourceSchema, required: true },
    summary: {
      added: { type: Number, default: 0 },
      changed: { type: Number, default: 0 },
      removed: { type: Number, default: 0 },
    },
    publishedAt: { type: Date, required: true },
    publishedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

// orgId is added by the global tenant plugin. See ScheduleDay about building it.
scheduleDayVersionSchema.index(
  { orgId: 1, dateKey: 1, version: 1 },
  { unique: true },
);

export default mongoose.model<IScheduleDayVersion>(
  'ScheduleDayVersion',
  scheduleDayVersionSchema,
);
