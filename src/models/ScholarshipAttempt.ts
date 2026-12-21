import mongoose, { Document, Schema } from 'mongoose';

export interface IScholarshipAttempt extends Document {
  attemptId: string;
  name: string;
  phone: string;
  phoneNormalized?: string;
  attemptAccessKey?: string;
  scholarshipTestId?: string;
  scholarshipTestName?: string;
  scholarshipShareLink?: string;
  resultPublicToken?: string;
  classLevel: number;
  durationMins: number;
  startedAt: Date;
  submittedAt?: Date;
  status: 'in-progress' | 'submitted';
  answers: Array<{
    questionId: string;
    chosenOptionId?: string;
    textAnswer?: string;
    isCorrect?: boolean;
    marks?: number;
    markedForReview?: boolean;
  }>;
  totalScore?: number;
  maxScore?: number;
  resultPublished?: boolean;
  adminReview?: {
    isReviewed: boolean;
    reviewedBy?: string;
    reviewedAt?: Date;
    notes?: string;
  };
  scholarshipAward?: {
    percentage?: number;
    earlyBirdDiscountPercentage?: number;
    amount?: number;
    notes?: string;
    updatedBy?: string;
    updatedAt?: Date;
  };
  batch?: string; // Batch assignment (e.g., "Batch A", "Morning Session", etc.)
  batchAssignedAt?: Date; // When batch was assigned
  batchAssignedBy?: string; // Admin who assigned the batch
  questions: string[]; // Store which questions were in the test
  subjectQuestions: Record<string, string[]>; // Questions per subject
  /** Bank `questions` came from; absent = the main database's class_N bank. */
  questionSource?: 'legacy' | 'pipeline';
  /**
   * Where each question came from, on attempts of a redesigned paper (which
   * can mix banks and class collections). When present it decides; absent =
   * `questionSource` and the attempt's own class, as before.
   */
  questionRefs?: Array<{ id: string; bank: 'legacy' | 'pipeline'; classLevel: number }>;
  /** The scholarship and admission details an admin approved for this result. */
  scholarshipOffer?: {
    status: 'draft' | 'approved';
    scholarshipPercent?: number;
    scholarshipAmount?: number | null;
    tuitionFee?: number | null;
    admissionClass?: number | null;
    stream?: string;
    batch?: string;
    session?: string;
    classStartDate?: string;
    classTimings?: string;
    validUntil?: string;
    familyNote?: string;
    staffNote?: string;
    updatedBy?: string;
    updatedByName?: string;
    updatedAt?: Date;
    approvedBy?: string;
    approvedByName?: string;
    approvedAt?: Date | null;
    sharedAt?: Date | null;
    sharedBy?: string;
    sharedByName?: string;
    shareCount?: number;
  };

  // ── AGTS (Abhigyan Gurukul Test Series) ──────────────────────────────────
  // This collection is the test engine's attempt store and keeps its original
  // name so no migration is needed. AGTS attempts are marked by `program`;
  // everything below is optional, so legacy scholarship attempts are untouched.
  program?: 'agts' | 'scholarship';
  leadId?: mongoose.Types.ObjectId;
  /** Server-computed scoring snapshot (assessmentScoring). Never client input. */
  scoring?: {
    correct: number;
    incorrect: number;
    skipped: number;
    ungraded: number;
    percentage: number;
    accuracy: number;
    timeTakenSec: number;
    gradedAt: Date;
    version: number;
  };
  /** Server-computed report (assessmentAnalytics.analyzeAttempt). */
  analysis?: Record<string, unknown>;
  autoSubmitted?: boolean;
  submitReason?: 'candidate' | 'time-up' | 'expired' | 'focus-violations';
}

const ScholarshipAttemptSchema = new Schema(
  {
    attemptId: { type: String, unique: true, required: true, index: true },
    name: { type: String, required: true },
    phone: { type: String, required: true },
    phoneNormalized: { type: String, index: true },
    attemptAccessKey: { type: String, default: '', index: true },
    scholarshipTestId: { type: String, index: true },
    scholarshipTestName: { type: String, default: '' },
    scholarshipShareLink: { type: String, default: '', index: true },
    resultPublicToken: { type: String, default: '', index: true },
    classLevel: { type: Number, required: true, min: 7, max: 12 },
    durationMins: { type: Number, default: 60 },
    startedAt: { type: Date, default: Date.now },
    submittedAt: { type: Date, default: null },
    status: { type: String, enum: ['in-progress', 'submitted'], default: 'in-progress' },
    answers: [
      {
        questionId: String,
        chosenOptionId: String,
        textAnswer: String,
        isCorrect: Boolean,
        marks: Number,
        markedForReview: Boolean,
      },
    ],
    totalScore: { type: Number, default: 0 },
    maxScore: { type: Number, default: 0 },
    resultPublished: { type: Boolean, default: false },
    adminReview: {
      isReviewed: { type: Boolean, default: false },
      reviewedBy: { type: String, default: '' },
      reviewedAt: { type: Date, default: null },
      notes: { type: String, default: '' },
    },
    scholarshipAward: {
      percentage: { type: Number, default: 0 },
      earlyBirdDiscountPercentage: { type: Number, default: 0 },
      amount: { type: Number, default: 0 },
      notes: { type: String, default: '' },
      updatedBy: { type: String, default: '' },
      updatedAt: { type: Date, default: null },
    },
    batch: { type: String, default: null, index: true },
    batchAssignedAt: { type: Date, default: null },
    batchAssignedBy: { type: String, default: '' },
    questions: [String],
    subjectQuestions: { type: Map, of: [String], default: new Map() },
    // The bank `questions` were drawn from — fixed when the attempt starts.
    // Absent on every attempt made before the pipeline bank = the main
    // database's class_N bank.
    questionSource: { type: String, enum: ['legacy', 'pipeline'], required: false },
    questionRefs: {
      type: [
        new Schema(
          {
            id: { type: String, required: true },
            bank: { type: String, enum: ['legacy', 'pipeline'], required: true },
            classLevel: { type: Number, required: true, min: 1, max: 12 },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    scholarshipOffer: {
      type: new Schema(
        {
          status: { type: String, enum: ['draft', 'approved'], default: 'draft' },
          scholarshipPercent: { type: Number, default: 0 },
          scholarshipAmount: { type: Number, default: null },
          tuitionFee: { type: Number, default: null },
          admissionClass: { type: Number, default: null },
          stream: { type: String, default: '' },
          batch: { type: String, default: '' },
          session: { type: String, default: '' },
          classStartDate: { type: String, default: '' },
          classTimings: { type: String, default: '' },
          validUntil: { type: String, default: '' },
          familyNote: { type: String, default: '' },
          staffNote: { type: String, default: '' },
          updatedBy: { type: String, default: '' },
          updatedByName: { type: String, default: '' },
          updatedAt: { type: Date, default: null },
          approvedBy: { type: String, default: '' },
          approvedByName: { type: String, default: '' },
          approvedAt: { type: Date, default: null },
          sharedAt: { type: Date, default: null },
          sharedBy: { type: String, default: '' },
          sharedByName: { type: String, default: '' },
          shareCount: { type: Number, default: 0 },
        },
        { _id: false }
      ),
      default: undefined,
    },

    program: { type: String, enum: ['agts', 'scholarship'], index: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', index: true },
    scoring: {
      type: new Schema(
        {
          correct: Number,
          incorrect: Number,
          skipped: Number,
          ungraded: Number,
          percentage: Number,
          accuracy: Number,
          timeTakenSec: Number,
          gradedAt: Date,
          version: Number,
        },
        { _id: false }
      ),
      default: undefined,
    },
    analysis: { type: Schema.Types.Mixed, default: undefined },
    autoSubmitted: { type: Boolean },
    submitReason: { type: String, enum: ['candidate', 'time-up', 'expired', 'focus-violations'] },
  },
  { timestamps: true }
);

// Enforce: only one attempt per phone per scholarship test (for non-legacy records).
// Partial index keeps legacy attempts (missing scholarshipTestId/phoneNormalized) unaffected.
ScholarshipAttemptSchema.index(
  { phoneNormalized: 1, scholarshipTestId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      phoneNormalized: { $exists: true, $ne: '' },
      scholarshipTestId: { $exists: true, $ne: '' },
    },
  }
);

export default mongoose.model<IScholarshipAttempt>('ScholarshipAttempt', ScholarshipAttemptSchema);
