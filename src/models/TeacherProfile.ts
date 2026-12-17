import mongoose, { Document, Schema } from 'mongoose';

/**
 * What one organization's timetable knows about one of its teachers.
 *
 * Kept apart from User, which is shared by every app and by sign-in: a short
 * name such as "govind" means something only on this organization's sheet.
 * A teacher with no row here simply has no short names and no default subject.
 */
export interface ITeacherProfile extends Document {
  orgId?: string | null;
  /** The teacher's User id. A string, as in `Schedule.teacherId`. */
  teacherId: string;
  /** Short names as `teacherKey` writes them: no honorific, lowercase ("govind"). */
  aliases: string[];
  /** The subject a class of theirs is in when the sheet names only the teacher. */
  defaultSubjectId?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const teacherProfileSchema = new Schema<ITeacherProfile>(
  {
    teacherId: { type: String, required: true, trim: true },
    aliases: [{ type: String, trim: true }],
    defaultSubjectId: {
      type: Schema.Types.ObjectId,
      ref: 'Subject',
      default: null,
    },
  },
  { timestamps: true },
);

// orgId is added by the global tenant plugin.
teacherProfileSchema.index({ orgId: 1, teacherId: 1 }, { unique: true });
// One short name means one teacher. Partial for the same reason as on Batch.
teacherProfileSchema.index(
  { orgId: 1, aliases: 1 },
  { unique: true, partialFilterExpression: { aliases: { $type: 'string' } } },
);

export default mongoose.model<ITeacherProfile>(
  'TeacherProfile',
  teacherProfileSchema,
);
