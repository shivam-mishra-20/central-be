import mongoose, { Document, Schema } from 'mongoose';

/**
 * One punch, exactly as the machine gave it.
 *
 * ── Never changed ───────────────────────────────────────────────────────────
 * A punch is written once and then only read. What an administrator decides
 * about it (ignore it, add a missing one) is a record of its own, in
 * AttendanceCorrection, so the machine's account of a day can always be shown
 * beside the corrected one. The hooks below refuse every update and delete.
 *
 * ── Once ────────────────────────────────────────────────────────────────────
 * `_id` is made from the organization, the employee code and the second of the
 * punch, so the same punch fetched again is refused by the collection itself,
 * also where the unique index below has not been built.
 *
 * Kept for teachers on four punches a day. Everyone else's punches are read and
 * grouped as before (EtimeService).
 */
export interface IAttendancePunch extends Document<string> {
  _id: string;
  orgId?: string | null;
  teacherId: mongoose.Types.ObjectId;
  /** The employee code on the machine. */
  machineUserId: string;
  timestamp: Date;
  /** "YYYY-MM-DD" in IST. */
  dateKey: string;
  source: 'device' | 'manual';
  /** The machine it was made on, where the service names it. eTimeOffice does not. */
  deviceId: string | null;
  createdAt: Date;
}

const attendancePunchSchema = new Schema<IAttendancePunch>(
  {
    _id: { type: String, required: true },
    teacherId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    machineUserId: { type: String, required: true },
    timestamp: { type: Date, required: true },
    dateKey: { type: String, required: true },
    source: {
      type: String,
      enum: ['device', 'manual'],
      default: 'device',
      required: true,
    },
    deviceId: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

attendancePunchSchema.index(
  { orgId: 1, machineUserId: 1, timestamp: 1 },
  { unique: true },
);
attendancePunchSchema.index({ orgId: 1, teacherId: 1, dateKey: 1 });

/** Refuses every way of changing or removing what is already stored. */
export function keepAsWritten(schema: Schema, what: string): void {
  const refuse = () => {
    throw new Error(`${what} are never changed or deleted.`);
  };
  for (const op of [
    'updateOne',
    'updateMany',
    'replaceOne',
    'findOneAndUpdate',
    'findOneAndReplace',
    'findOneAndDelete',
    'deleteOne',
    'deleteMany',
  ])
    schema.pre(op as never, refuse);
  schema.pre('save', function (this: Document) {
    if (!this.isNew) refuse();
  });
}
keepAsWritten(attendancePunchSchema, 'Attendance punches');

export function punchId(
  orgId: string | null | undefined,
  machineUserId: string,
  timestamp: Date,
): string {
  return `${orgId || '-'}:${machineUserId}:${Math.floor(timestamp.getTime() / 1000)}`;
}

export default mongoose.model<IAttendancePunch>(
  'AttendancePunch',
  attendancePunchSchema,
);
