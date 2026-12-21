import mongoose from 'mongoose';

const scholarshipTestSchema = new mongoose.Schema(
  {
    testName: {
      type: String,
      required: true,
    },
    description: {
      type: String,
      default: '',
    },
    eligibleClasses: {
      type: [Number],
      required: true,
      enum: [7, 8, 9, 10, 11, 12],
    },
    /**
     * Papers made before the redesign: Math, Science, English or History (the
     * old builder's four, enforced in scholarshipService.normalizeSubjects).
     * Redesigned papers: the subjects of their questions, as the banks name
     * them ("Mathematics", "Physics", …), for display only.
     */
    subjects: {
      type: [String],
      required: true,
    },
    durationMins: {
      type: Number,
      required: true,
      default: 60,
    },
    questionsPerSubject: {
      type: Number,
      required: true,
      default: 15,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    createdBy: {
      type: String,
      default: 'admin',
    },
    shareLink: {
      type: String,
      unique: true,
      sparse: true,
    },
    totalAttempts: {
      type: Number,
      default: 0,
    },
    /**
     * Which bank new attempts on this paper draw questions from.
     * Absent (every paper made before the pipeline bank) = the `class_N`
     * banks of the main database, filtered to the Scholarship/AGTS board — as
     * before. 'pipeline' = the question pipeline bank (QUESTION_DATABASE_URI).
     * Each attempt records its own source, so changing this never affects an
     * attempt already started.
     */
    questionSource: {
      type: String,
      enum: ['legacy', 'pipeline'],
      required: false,
    },
    /**
     * Who can find this paper.
     * Absent or 'public' (every paper made before this option) = listed on
     * the AGAT page, as before. 'private' = never listed and never picked
     * automatically; it opens ONLY through its share link, which then carries
     * an unguessable suffix (the database id does not open it).
     */
    visibility: {
      type: String,
      enum: ['public', 'private'],
      required: false,
    },

    // ── Redesigned papers (services/agat/paperRules) ─────────────────────────
    // Absent on every paper made before 2026-12-21, which keep choosing their
    // questions by `questionSource` + `subjects` × `questionsPerSubject`.
    /** 'fixed' = the admin picked the questions; 'random' = drawn per candidate from `pool`. */
    paperMode: { type: String, enum: ['fixed', 'random'], required: false },
    /** fixed: the questions, each with the bank and class collection it lives in. */
    fixedQuestions: {
      type: [
        new mongoose.Schema(
          {
            id: { type: String, required: true },
            bank: { type: String, enum: ['legacy', 'pipeline'], required: true },
            classLevel: { type: Number, required: true, min: 1, max: 12 },
            subject: { type: String, default: '' },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    /** random: how many questions of each subject. */
    sections: {
      type: [
        new mongoose.Schema(
          { subject: { type: String, required: true }, count: { type: Number, required: true, min: 1 } },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    /** random: where they are drawn from. Empty boards = any; empty classes = the candidate's own class. */
    pool: {
      type: new mongoose.Schema(
        {
          banks: { type: [String], default: [] },
          boards: { type: [String], default: [] },
          classes: { type: [Number], default: [] },
        },
        { _id: false }
      ),
      default: undefined,
    },
    /** Shuffle the question order for each candidate (default on). */
    shuffleQuestions: { type: Boolean, required: false },
    /** Questions on a redesigned paper (old papers: subjects × questionsPerSubject). */
    questionCount: { type: Number, required: false },
    createdByName: { type: String, required: false },
  },
  { timestamps: true }
);

export interface IScholarshipTest extends mongoose.Document {
  testName: string;
  description?: string;
  eligibleClasses: number[];
  subjects: string[];
  durationMins: number;
  questionsPerSubject: number;
  isActive: boolean;
  createdBy: string;
  shareLink?: string;
  totalAttempts: number;
  questionSource?: 'legacy' | 'pipeline';
  visibility?: 'public' | 'private';
  paperMode?: 'fixed' | 'random';
  fixedQuestions?: Array<{ id: string; bank: 'legacy' | 'pipeline'; classLevel: number; subject: string }>;
  sections?: Array<{ subject: string; count: number }>;
  pool?: { banks: string[]; boards: string[]; classes: number[] };
  shuffleQuestions?: boolean;
  questionCount?: number;
  createdByName?: string;
  createdAt: Date;
  updatedAt: Date;
}

export default mongoose.model<IScholarshipTest>('ScholarshipTest', scholarshipTestSchema);
