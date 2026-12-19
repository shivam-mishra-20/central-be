import mongoose, { Document, Schema } from 'mongoose';
import { keepAsWritten } from './AttendancePunch';

/**
 * What an administrator decided about a teacher's punches on a date, who
 * decided it, and why.
 *
 *   add     a punch the machine does not have
 *   ignore  a machine punch that should not count
 *   undo    takes back an earlier `add` or `ignore`
 *
 * Only ever added to: undoing is a record as well, so the list is the audit
 * trail of the day. The day itself is worked out again after each one
 * (services/attendance/teacherDays.ts).
 */
export type CorrectionAction = 'add' | 'ignore' | 'undo';

export interface IAttendanceCorrection extends Document {
  orgId?: string | null;
  teacherId: mongoose.Types.ObjectId;
  /** "YYYY-MM-DD" in IST. */
  dateKey: string;
  action: CorrectionAction;
  /** `add`: when the punch was. */
  timestamp?: Date;
  /** `ignore`: the AttendancePunch. */
  punchId?: string;
  /** `undo`: the correction taken back. */
  undoes?: mongoose.Types.ObjectId;
  reason: string;
  createdBy: mongoose.Types.ObjectId;
  createdByName: string;
  createdAt: Date;
}

const attendanceCorrectionSchema = new Schema<IAttendanceCorrection>(
  {
    teacherId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    dateKey: { type: String, required: true },
    action: { type: String, enum: ['add', 'ignore', 'undo'], required: true },
    timestamp: {
      type: Date,
      required: function (this: IAttendanceCorrection) {
        return this.action === 'add';
      },
    },
    punchId: {
      type: String,
      required: function (this: IAttendanceCorrection) {
        return this.action === 'ignore';
      },
    },
    undoes: {
      type: Schema.Types.ObjectId,
      ref: 'AttendanceCorrection',
      required: function (this: IAttendanceCorrection) {
        return this.action === 'undo';
      },
    },
    reason: { type: String, required: true, trim: true, maxlength: 300 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdByName: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

attendanceCorrectionSchema.index({ orgId: 1, teacherId: 1, dateKey: 1 });
keepAsWritten(attendanceCorrectionSchema, 'Attendance corrections');

export default mongoose.model<IAttendanceCorrection>(
  'AttendanceCorrection',
  attendanceCorrectionSchema,
);
