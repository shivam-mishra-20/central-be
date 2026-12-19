import mongoose, { Document, Schema } from 'mongoose';

/**
 * What services/attendance/computeDay.ts worked out of a teacher's punches:
 * in, lunch start, lunch end, out. `clockIn` and `clockOut` of the record say the
 * same thing for every older reader: `clockOut` is set only by a real punch-out,
 * never by lunch.
 */
export interface IPunchDay {
  /** IST date, "YYYY-MM-DD". */
  dateKey: string;
  scheduledStart?: Date | null;
  scheduledEnd?: Date | null;
  /** The teacher's stored shift, or the classes of the day. */
  scheduleSource?: 'shift' | 'classes' | null;
  punchIn?: Date | null;
  lunchStart?: Date | null;
  lunchEnd?: Date | null;
  punchOut?: Date | null;
  extraBreaks?: Array<{ start: Date; end: Date }>;
  breakMinutes?: number | null;
  lunchOpen?: boolean;
  lateMinutes?: number;
  overrunMinutes?: number;
  grossMinutes?: number | null;
  netMinutes?: number | null;
  status?: string;
  needsReview?: boolean;
  flags?: string[];
  suggestion?: string | null;
  punchCount?: number;
  /** False while the teacher's one-hour lunch rule is switched off. */
  lunchRule?: boolean;
  /** Work that made a full paid day when this was worked out. */
  fullDayWorkMinutes?: number;
  policyVersion?: number;
  /** The punches known when it was worked out were fetched at this time. */
  asOf?: Date;
  /** Punches and corrections it was worked out from. Only ever grows. */
  rev?: number;
  computedAt?: Date;
  notifiedAt?: Date | null;
  finalizedAt?: Date | null;
}

export interface IAttendance extends Document {
  studentId: mongoose.Types.ObjectId;
  date: Date;
  status: 'present' | 'absent' | 'late' | 'excused';
  classLevel?: string;
  batch?: string;
  subject?: string;
  markedBy: mongoose.Types.ObjectId;
  notes?: string;
  source: 'webhook' | 'manual' | 'sync';
  idempotencyKey?: string;
  metadata?: any;
  clockIn?: string;
  clockOut?: string;
  lateIn?: string;
  earlyOut?: string;
  /** A teacher's day of four punches. Absent on every other record. */
  day?: IPunchDay;
  createdAt: Date;
  updatedAt: Date;
}

const attendanceSchema = new Schema<IAttendance>({
  studentId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  date: { type: Date, required: true, index: true },
  status: { type: String, enum: ['present', 'absent', 'late', 'excused'], required: true },
  classLevel: { type: String, index: true },
  batch: { type: String, index: true },
  subject: { type: String },
  markedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  notes: { type: String },
  source: { type: String, enum: ['webhook', 'manual', 'sync', 'external'], default: 'manual' },
  // NOT `unique` — see the compound { orgId, idempotencyKey } index below.
  idempotencyKey: { type: String, sparse: true, index: true },
  metadata: { type: Schema.Types.Mixed },
  clockIn: { type: String },
  clockOut: { type: String },
  lateIn: { type: String },
  earlyOut: { type: String },
  // No default anywhere inside: a record without `day` has no trace of it.
  day: {
    dateKey: { type: String },
    scheduledStart: { type: Date },
    scheduledEnd: { type: Date },
    scheduleSource: { type: String },
    punchIn: { type: Date },
    lunchStart: { type: Date },
    lunchEnd: { type: Date },
    punchOut: { type: Date },
    extraBreaks: { type: [{ _id: false, start: Date, end: Date }], default: undefined },
    breakMinutes: { type: Number },
    lunchOpen: { type: Boolean },
    lateMinutes: { type: Number },
    overrunMinutes: { type: Number },
    grossMinutes: { type: Number },
    netMinutes: { type: Number },
    status: { type: String },
    needsReview: { type: Boolean },
    flags: { type: [String], default: undefined },
    suggestion: { type: String },
    punchCount: { type: Number },
    lunchRule: { type: Boolean },
    fullDayWorkMinutes: { type: Number },
    policyVersion: { type: Number },
    asOf: { type: Date },
    rev: { type: Number },
    computedAt: { type: Date },
    notifiedAt: { type: Date },
    finalizedAt: { type: Date },
  }
}, { timestamps: true });

// Compound index for efficient queries
//
// ── Tenant-scoped uniqueness ────────────────────────────────────────────────
// The legacy index below is globally unique, which on a shared database means
// this constraint spans every institute on the platform. The compound index is
// the replacement; the legacy one is removed by
// `scripts/safety/drop-legacy-global-indexes.ts` as a separate, supervised
// migration — create replacement, verify, only then remove.
// `idempotencyKey` is `etime-<punchCode>-<date>`, and punch codes come from
// each institute's own eTimeOffice hardware — two organizations both having
// employee "101" is ordinary. Globally unique meant the second one's
// attendance for that day was silently swallowed as a duplicate.
attendanceSchema.index({ orgId: 1, idempotencyKey: 1 }, { unique: true, sparse: true });
attendanceSchema.index({ studentId: 1, date: -1 });
attendanceSchema.index({ date: 1, classLevel: 1, batch: 1 });
// idempotencyKey index is already created via unique: true in schema definition

export default mongoose.model<IAttendance>('Attendance', attendanceSchema);
