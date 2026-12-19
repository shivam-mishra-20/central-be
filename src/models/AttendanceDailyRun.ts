import mongoose, { Document, Schema } from 'mongoose';

/**
 * One organization's attendance run of one date: the 4:00 PM fetch with its
 * retries, and the 4:30 PM notifications (services/attendance/dailyRun.ts).
 *
 * The record is also what keeps two servers, or a restarted one, from doing
 * anything twice: each attempt and the sending are CLAIMED on it with one
 * atomic update before they start. `_id` is the organization and the date, so
 * there can only be one per day, also where no index has been built.
 */
export type RunSyncStatus =
  | 'pending'
  | 'running'
  | 'success'
  | 'failed'
  | 'skipped';
export type RunNotifyStatus = 'pending' | 'sending' | 'sent' | 'skipped';

export interface IRunAttempt {
  /** The time of day it was due, "16:05". */
  slot: string;
  startedAt: Date;
  finishedAt?: Date | null;
  ok?: boolean | null;
  error?: string | null;
  punchesImported?: number;
}

export interface IRunCounts {
  teachers: number;
  punchedIn: number;
  late: number;
  lunchOverrun: number;
  notPunchedIn: number;
  needsReview: number;
  onLeave: number;
  /** Notifications sent to teachers about their own day, and to the office. */
  teacherNotices: number;
  officeNotices: number;
}

export interface IAttendanceDailyRun extends Document<string> {
  _id: string;
  orgId?: string | null;
  /** "YYYY-MM-DD" in IST. */
  dateKey: string;
  syncStatus: RunSyncStatus;
  syncStartedAt?: Date | null;
  syncFinishedAt?: Date | null;
  attempts: IRunAttempt[];
  /** New punches the day's fetches brought in. */
  punchesImported: number;
  lastError?: string | null;
  notifyStatus: RunNotifyStatus;
  /** 'day': everyone their own day. 'failure': the office, that the fetch failed. */
  notifyKind?: 'day' | 'failure' | null;
  notifiedAt?: Date | null;
  /** Who has been sent the office's notification. */
  officeSentTo: string[];
  /** Anything the log should say: why it was skipped, codes nobody has. */
  note?: string | null;
  counts?: Partial<IRunCounts> | null;
  /** Until when the current claim holds; after that another server may go on. */
  leaseUntil?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const attendanceDailyRunSchema = new Schema<IAttendanceDailyRun>(
  {
    _id: { type: String, required: true },
    dateKey: { type: String, required: true },
    syncStatus: {
      type: String,
      enum: ['pending', 'running', 'success', 'failed', 'skipped'],
      default: 'pending',
    },
    syncStartedAt: { type: Date, default: null },
    syncFinishedAt: { type: Date, default: null },
    attempts: {
      type: [
        {
          _id: false,
          slot: { type: String, required: true },
          startedAt: { type: Date, required: true },
          finishedAt: { type: Date, default: null },
          ok: { type: Boolean, default: null },
          error: { type: String, default: null },
          punchesImported: { type: Number, default: 0 },
        },
      ],
      default: [],
    },
    punchesImported: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    notifyStatus: {
      type: String,
      enum: ['pending', 'sending', 'sent', 'skipped'],
      default: 'pending',
    },
    notifyKind: { type: String, default: null },
    notifiedAt: { type: Date, default: null },
    officeSentTo: { type: [String], default: [] },
    note: { type: String, default: null },
    counts: { type: Schema.Types.Mixed, default: null },
    leaseUntil: { type: Date, default: null },
  },
  { timestamps: true },
);

attendanceDailyRunSchema.index({ orgId: 1, dateKey: 1 }, { unique: true });

export function dailyRunId(
  orgId: string | null | undefined,
  dateKey: string,
): string {
  return `${orgId || '-'}:${dateKey}`;
}

export default mongoose.model<IAttendanceDailyRun>(
  'AttendanceDailyRun',
  attendanceDailyRunSchema,
);
