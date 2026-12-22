import mongoose, { Document, Schema } from 'mongoose';
import bcrypt from 'bcrypt';

/**
 * `parent` reads ONLY what core/guardians exposes about verified wards. It has
 * no RBAC permissions, and authMiddleware refuses a parent token on every route
 * outside the parent allow-list — see PARENT_ALLOWED_PATHS there.
 */
export type UserRole = 'admin' | 'teacher' | 'student' | 'parent';
export type UserStatus = 'pending' | 'approved' | 'rejected';
export type RegistrationSource = 'website' | 'app' | 'admin' | 'unknown';
export type Board = 'CBSE' | 'ICSE' | 'GSEB' | 'IB' | 'IGCSE' | 'Other';
export type TargetExam = 'JEE Main' | 'JEE Advanced' | 'NEET' | 'CET' | 'Board Exams' | 'CUET' | 'Olympiad' | 'Foundation' | 'Other';

/**
 * Discriminates an institute-enrolled student from a self-registered public
 * learner. Both carry `role: 'student'` so that every existing role check in
 * the codebase keeps behaving exactly as before — a new *role* would have
 * required auditing every `['admin','teacher'].includes(role)` permission gate,
 * where a missed site silently denies access. A discriminator fails safe in the
 * other direction: forget it and a learner is merely visible, never privileged.
 *
 * Institute *audience* queries must therefore exclude PUBLIC_LEARNER explicitly.
 * Use the helpers in `src/utils/instituteAudience.ts` — never hand-roll it.
 *
 * Legacy documents have no `accountType` field at all. `{ $ne: 'PUBLIC_LEARNER' }`
 * matches missing fields in MongoDB, so those documents stay inside every
 * institute audience with no backfill migration required.
 */
export type AccountType = 'INSTITUTE_STUDENT' | 'PUBLIC_LEARNER';

/** Where a public learner is in the post-registration personalization flow. */
export type LearnerOnboardingStep = 'BOARD' | 'CLASS' | 'SUBJECTS' | 'DONE';

export const LEARNER_ONBOARDING_STEPS: LearnerOnboardingStep[] = ['BOARD', 'CLASS', 'SUBJECTS', 'DONE'];

/**
 * A public learner's academic selections.
 *
 * These are LEARNING PREFERENCES, not enrollment. They are deliberately kept
 * out of the root `classLevel` / `batch` / `board` fields, which are read by
 * institute rosters, exam audiences, attendance, leaderboards and room
 * allocation. Writing a learner's chosen class into the root field would place
 * them inside institute Class 10 — this nesting is the primary structural
 * defence against that, independent of any query filter.
 */
export interface ILearnerProfile {
  board?: Board;
  /** Normalized digits-only class, e.g. "10". Never written to root classLevel. */
  classLevel?: string;
  subjects?: string[];
  /** Free-text location. Reference data only — never used for any institute
   *  audience query, and deliberately kept inside learnerProfile like the rest
   *  of a learner's self-declared information. */
  state?: string;
  city?: string;
  onboardingStep?: LearnerOnboardingStep;
  onboardingCompletedAt?: Date;
}

/** Why a student left. Set when they are archived, removed when they are restored. */
export const STUDENT_LEFT_STATUSES = ['inactive', 'alumni', 'transferred'] as const;
export type StudentLeftStatus = (typeof STUDENT_LEFT_STATUSES)[number];
export const GENDERS = ['female', 'male', 'other', 'undisclosed'] as const;
export type Gender = (typeof GENDERS)[number];

/**
 * How to reach a student's family, as the institute recorded it. A contact, not
 * an account: what a parent may see is decided by GuardianLink alone. Only staff
 * write it, which is why a parent's phone is checked against it (core/guardians).
 */
export interface IGuardianContact {
  name: string;
  relation?: string;
  phone: string;
  email?: string;
  isPrimary: boolean;
}

export interface IUser extends Document {
  name: string;
  email: string;
  password: string;
  role: UserRole;
  /**
   * Assigned Role documents. Empty for every existing Abhigyan account, which
   * is exactly why resolveUserPermissions() falls back to the legacy `role`
   * string — see core/rbac/resolve.ts.
   */
  roleIds?: unknown[];
  /**
   * Admin features an administrator has granted this teacher (Staff access).
   * Keys from core/rbac/adminFeatures.ts; ignored on any account that is not a
   * teacher. Absent on every account until an admin grants something.
   */
  adminFeatures?: string[];
  /** Bumped to revoke every outstanding token for this user. */
  tokenVersion?: number;
  accountType?: AccountType;
  learnerProfile?: ILearnerProfile;
  status: UserStatus;
  registrationSource?: RegistrationSource;
  /** The public registration record that created this account, if any. */
  registrationId?: mongoose.Types.ObjectId;
  phone?: string;
  empCode?: string; // For EtimeOffice mapping
  bio?: string; // Teacher/student bio
  pushToken?: string; // Expo push token
  // Student-specific fields
  board?: Board;
  targetExams?: TargetExam[];
  studyGoals?: string[];
  profileImage?: string;
  // Optional Firebase link and student metadata
  firebaseUid?: string;
  classLevel?: string;
  batch?: string;
  authProvider?: 'local' | 'firebase';
  // ── Student records on the platform (core/students). Absent everywhere else. ──
  /**
   * Set while a student is archived: no sign-in, no seat, in no class list or
   * audience — and nothing deleted. This one field decides all of it;
   * `studentStatus` only says why.
   */
  archivedAt?: Date | null;
  archivedBy?: string;
  studentStatus?: StudentLeftStatus;
  /** The academic year of the current class and batch. */
  academicYearId?: mongoose.Types.ObjectId;
  dateOfBirth?: Date;
  gender?: Gender;
  guardians?: IGuardianContact[];
  // Password reset
  passwordResetToken?: string;
  passwordResetExpires?: Date;
  // Invitation: the account exists, and its holder sets the password through a
  // one-time link. Only the SHA-256 of the link's token is stored.
  inviteTokenHash?: string;
  inviteExpiresAt?: Date;
  invitedBy?: string;
  invitedAt?: Date;
  // Onboarding
  welcomeTutorialCompleted?: boolean;
  // User settings
  settings?: {
    pushNotifications?: boolean;
    emailNotifications?: boolean;
    examReminders?: boolean;
    doubtAlerts?: boolean;
    scheduleUpdates?: boolean;
    materialUpdates?: boolean;
    notesUpdates?: boolean;
    autoSave?: boolean;
    language?: string;
  };
  comparePassword(password: string): Promise<boolean>;
}

const userSchema = new Schema<IUser>({
  name: { type: String, required: true },
  email: { type: String, unique: true, required: true, lowercase: true, trim: true },
  password: { type: String, required: true },
  role: { type: String, enum: ['admin', 'teacher', 'student', 'parent'], default: 'student', index: true },
  // Additive: absent on all 158 existing accounts, which keeps them on the
  // legacy-role permission mapping and therefore behaving exactly as today.
  roleIds: [{ type: Schema.Types.ObjectId, ref: 'Role' }],
  // Additive, like roleIds: no default, so no existing document changes until
  // an administrator grants a teacher something (routes/api/staffAccessRoutes).
  adminFeatures: { type: [String], default: undefined },
  tokenVersion: { type: Number, default: 0 },
  // Defaults to INSTITUTE_STUDENT so any account created by an existing code
  // path (admin creation, institute registration, firebase sync) stays inside
  // the institute exactly as before. Only the learner-register endpoint sets
  // PUBLIC_LEARNER. Inert for teacher/admin rows.
  accountType: {
    type: String,
    enum: ['INSTITUTE_STUDENT', 'PUBLIC_LEARNER'],
    default: 'INSTITUTE_STUDENT',
    index: true,
  },
  learnerProfile: {
    type: {
      board: { type: String, enum: ['CBSE', 'ICSE', 'GSEB', 'IB', 'IGCSE', 'Other'] },
      classLevel: { type: String },
      subjects: [{ type: String }],
      state: { type: String },
      city: { type: String },
      onboardingStep: { type: String, enum: LEARNER_ONBOARDING_STEPS, default: 'BOARD' },
      onboardingCompletedAt: { type: Date },
    },
    // No schema-level default: institute accounts must not carry an empty
    // learner profile, and its absence is what marks a row as institute-only.
    required: false,
    _id: false,
  },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'approved', index: true },
  registrationSource: { type: String, enum: ['website', 'app', 'admin', 'unknown'], default: 'unknown', index: true },
  // The public registration that created this account, when one did. The
  // record lives in the application's own registration collection (see
  // core/registration); only its id is kept here, never the collection name,
  // because admin screens return user documents and a storage name is not
  // something any client needs to see.
  registrationId: { type: Schema.Types.ObjectId, index: true, sparse: true },
  phone: { type: String },
  // Unique within an organization — see USER_CODE_INDEX below.
  empCode: { type: String },
  bio: { type: String },
  pushToken: { type: String },
  board: { type: String, enum: ['CBSE', 'ICSE', 'GSEB', 'IB', 'IGCSE', 'Other'], index: true },
  targetExams: [{ type: String, enum: ['JEE Main', 'JEE Advanced', 'NEET', 'CET', 'Board Exams', 'CUET', 'Olympiad', 'Foundation', 'Other'] }],
  studyGoals: [{ type: String }],
  profileImage: { type: String },
  firebaseUid: { type: String, index: true },
  classLevel: { type: String, index: true },
  batch: { type: String, index: true },
  authProvider: { type: String, enum: ['local', 'firebase'], default: 'local' },
  // No defaults: an account that has none of these reads exactly as before.
  archivedAt: { type: Date },
  archivedBy: { type: String, select: false },
  studentStatus: { type: String, enum: STUDENT_LEFT_STATUSES },
  academicYearId: { type: Schema.Types.ObjectId, ref: 'AcademicYear' },
  // Personal details are loaded only by code that asks for them by name, so the
  // many places that return a whole account cannot start returning these.
  dateOfBirth: { type: Date, select: false },
  gender: { type: String, enum: GENDERS, select: false },
  guardians: {
    type: [
      {
        _id: false,
        name: { type: String, required: true },
        relation: { type: String },
        phone: { type: String, required: true },
        email: { type: String },
        isPrimary: { type: Boolean, default: false },
      },
    ],
    default: undefined,
    select: false,
  },
  passwordResetToken: { type: String },
  passwordResetExpires: { type: Date },
  inviteTokenHash: { type: String, index: { sparse: true } },
  inviteExpiresAt: { type: Date },
  invitedBy: { type: String },
  invitedAt: { type: Date },
  welcomeTutorialCompleted: { type: Boolean, default: false },
  settings: {
    type: {
      pushNotifications: { type: Boolean, default: true },
      emailNotifications: { type: Boolean, default: true },
      examReminders: { type: Boolean, default: true },
      doubtAlerts: { type: Boolean, default: true },
      scheduleUpdates: { type: Boolean, default: true },
      materialUpdates: { type: Boolean, default: true },
      notesUpdates: { type: Boolean, default: true },
      autoSave: { type: Boolean, default: true },
      language: { type: String, default: 'English' },
    },
    default: () => ({
      pushNotifications: true,
      emailNotifications: true,
      examReminders: true,
      doubtAlerts: true,
      scheduleUpdates: true,
      materialUpdates: true,
      notesUpdates: true,
      autoSave: true,
      language: 'English',
    }),
  },
}, { timestamps: true });

userSchema.pre('save', async function (next) {
  const user = this as unknown as IUser;
  if (!this.isModified('password')) return next();
  user.password = await bcrypt.hash(user.password, 10);
  // However the password was set, an invitation to set it is now over: its link
  // must not be able to replace the one its holder has chosen.
  if (!this.isNew && user.inviteTokenHash) {
    user.inviteTokenHash = undefined;
    user.inviteExpiresAt = undefined;
  }
  next();
});

userSchema.methods.comparePassword = function (password: string): Promise<boolean> {
  return bcrypt.compare(password, (this as IUser).password);
};

/**
 * Tenant-local email uniqueness.
 *
 * ── Why this is ADDED and the global one is NOT yet dropped ─────────────────
 * One person may legitimately exist at two organizations — a teacher who
 * consults for a second institute, a student who moved. Global uniqueness on
 * `email` makes that impossible.
 *
 * But the two constraints are deliberately allowed to coexist for now. Dropping
 * the global index in the same change would leave a window during which NEITHER
 * is enforced if the new one fails to build, and duplicate accounts created in
 * that window cannot be un-created. Order is: build the compound index, verify
 * it, and only then drop the global one — as a separate, reversible step.
 *
 * While both exist the stricter (global) constraint wins, so behaviour for
 * Org 001 is unchanged. Nothing depends on cross-org duplicates until Org 002
 * has a user sharing an email with Org 001, which is a deployment-window
 * concern rather than a code one.
 */
userSchema.index({ orgId: 1, email: 1 }, { unique: true, sparse: true });

/**
 * Student and employee codes are unique WITHIN an organization.
 *
 * ── Why this is not `userSchema.index(…)` ───────────────────────────────────
 * Mongoose builds every declared index when the platform starts, so declaring
 * it would migrate the live platform database as a side effect of a deploy. It
 * is built by scripts/student-code-index.ts instead: a deliberate, checked step,
 * which then drops the old platform-wide `empCode_1`. Until that has run the old
 * index still stands and is simply the stricter of the two.
 *
 * ── And why `empCode_1` is no longer declared ───────────────────────────────
 * The next start would build it again, and one institute's "S-101" would once
 * more block every other institute's. The existing system's database is never
 * indexed from here: it keeps the `empCode_1` it has, which for a single
 * institute is the same rule.
 */
export const USER_CODE_INDEX = {
  key: { orgId: 1, empCode: 1 },
  name: 'orgId_1_empCode_1',
  unique: true,
  partialFilterExpression: { empCode: { $exists: true } },
} as const;

/**
 * An institute's student list, filtered by class and batch. Built by
 * scripts/student-indexes.ts, not declared, for the same reason as above.
 */
export const STUDENT_LIST_INDEX = {
  key: { orgId: 1, role: 1, archivedAt: 1, classLevel: 1, batch: 1, name: 1 },
  name: 'student_list',
} as const;

export default mongoose.model<IUser>('User', userSchema);
