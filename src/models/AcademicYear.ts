import mongoose, { Document, Schema } from 'mongoose';

/**
 * One of an institute's academic years. Optional: an institute that has created
 * none works exactly as it did before they existed, and no student needs one.
 *
 * Exactly one may be current. New students are placed in it.
 */

export const ACADEMIC_YEAR_STATUSES = ['planned', 'active', 'closed'] as const;
export type AcademicYearStatus = (typeof ACADEMIC_YEAR_STATUSES)[number];

export interface IAcademicYear extends Document<mongoose.Types.ObjectId> {
  orgId: string;
  /** The institute's short name for it: "2026-27". */
  key: string;
  label: string;
  startDate: Date;
  endDate: Date;
  status: AcademicYearStatus;
  isCurrent: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const academicYearSchema = new Schema<IAcademicYear>(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    status: { type: String, enum: ACADEMIC_YEAR_STATUSES, required: true, default: 'planned' },
    isCurrent: { type: Boolean, required: true, default: false },
  },
  // Built by scripts/student-indexes.ts: starting a server never changes a
  // database's indexes for this collection.
  { timestamps: true, autoIndex: false, autoCreate: false },
);

academicYearSchema.index({ orgId: 1, key: 1 } as never, { unique: true, name: 'orgId_1_key_1' });
academicYearSchema.index(
  { orgId: 1 } as never,
  { unique: true, partialFilterExpression: { isCurrent: true }, name: 'one_current_year_per_org' },
);

export default mongoose.model<IAcademicYear>('AcademicYear', academicYearSchema);
