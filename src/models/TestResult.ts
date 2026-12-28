import mongoose, { Document, Schema } from 'mongoose';

export interface IStudentResult {
  studentId: string;
  studentName: string;
  marksObtained: number;
  percentage: number;
  grade: string;
  remarks?: string;
  isAbsent?: boolean;
}

// Assignment targeting — mirrors the Homework module so the same StudentSelector
// UI, /api/teacher/students filters and notification fan-out can be reused.
export type TestAssignmentType = 'all' | 'class' | 'batch' | 'students';

/**
 * The staff note on a test. Staff only: no student or parent reader selects
 * it (they read named fields, see offlineResultsRoutes.ts and writtenTests.ts).
 */
export interface ITestNote {
  text: string;
  updatedBy: string;
  updatedByName: string;
  updatedAt: Date;
}

export type CheckingStatus = 'assigned' | 'checking' | 'checked' | 'marks_uploaded';

/**
 * Paper checking given to one teacher, with a deadline (an instant; shown in
 * IST). `assignmentId` changes whenever the teacher or the deadline changes, so
 * a reminder claimed for one assignment can never be sent for the next.
 */
export interface ITestChecking {
  assignmentId: string;
  teacherId: string;
  teacherName: string;
  deadline: Date;
  status: CheckingStatus;
  assignedBy: string;
  assignedByName: string;
  assignedAt: Date;
  statusUpdatedAt: Date;
  statusUpdatedBy: string;
  /** When each notice went out (or was passed over); null while still due. */
  reminders: {
    before24hAt: Date | null;
    before3hAt: Date | null;
    before1hAt: Date | null;
    overdueAt: Date | null;
  };
}

/**
 * The question paper: one private PDF. Staff only. `select: false` leaves it
 * out of every read that does not ask for it (`+questionPaper`), so a student
 * or parent reader cannot carry even its name. `storagePath` stays on the
 * server: staff get presentPaper() (services/offlineTests/questionPaper.ts).
 */
export interface IQuestionPaper {
  storagePath: string;
  fileName: string;
  size: number;
  uploadedBy: string;
  uploadedByName: string;
  uploadedAt: Date;
}

export type CheckingHistoryAction =
  | 'assigned'
  | 'reassigned'
  | 'deadline_changed'
  | 'status_changed'
  | 'removed';

export interface ICheckingHistoryEntry {
  at: Date;
  action: CheckingHistoryAction;
  byId: string;
  byName: string;
  teacherId?: string;
  teacherName?: string;
  previousTeacherId?: string;
  previousTeacherName?: string;
  deadline?: Date;
  previousDeadline?: Date;
  status?: CheckingStatus;
  previousStatus?: CheckingStatus;
}

export interface ITestResult extends Document {
  testName: string;
  testDate: string; // yyyy-mm-dd format
  class: string;
  batch?: string;
  subject: string;
  maxMarks: number;
  studentResults: IStudentResult[];
  // Assignment targeting (optional for backward compatibility — legacy tests
  // behave as assignmentType: 'class' scoped to `class` + `batch`).
  assignmentType: TestAssignmentType;
  assignedClasses: string[];
  assignedBatches: string[];
  assignedStudents: mongoose.Types.ObjectId[];
  // Notification guards so students aren't spammed on every edit.
  notifiedUpcoming: boolean;
  resultsNotifiedStudentIds: string[];
  /**
   * When marks were first saved, which is when results are declared (saving
   * releases them to students). Null while no marks are saved. Tests from
   * before this field have none until scripts/offline-tests-backfill.ts runs.
   */
  resultsDeclaredAt?: Date | null;
  note?: ITestNote | null;
  checking?: ITestChecking | null;
  checkingHistory: ICheckingHistoryEntry[];
  /** Only on a test read with `+questionPaper`. */
  questionPaper?: IQuestionPaper | null;
  createdBy: string; // Teacher who created the test
  createdAt: Date;
  updatedAt: Date;
}

const CHECKING_STATUS_VALUES: CheckingStatus[] = ['assigned', 'checking', 'checked', 'marks_uploaded'];

const noteSchema = new Schema<ITestNote>(
  {
    text: { type: String, required: true, trim: true, maxlength: 500 },
    updatedBy: { type: String, required: true },
    updatedByName: { type: String, default: '' },
    updatedAt: { type: Date, required: true },
  },
  { _id: false },
);

const checkingSchema = new Schema<ITestChecking>(
  {
    assignmentId: { type: String, required: true },
    teacherId: { type: String, required: true },
    teacherName: { type: String, default: '' },
    deadline: { type: Date, required: true },
    status: { type: String, enum: CHECKING_STATUS_VALUES, required: true, default: 'assigned' },
    assignedBy: { type: String, required: true },
    assignedByName: { type: String, default: '' },
    assignedAt: { type: Date, required: true },
    statusUpdatedAt: { type: Date, required: true },
    statusUpdatedBy: { type: String, required: true },
    reminders: {
      before24hAt: { type: Date, default: null },
      before3hAt: { type: Date, default: null },
      before1hAt: { type: Date, default: null },
      overdueAt: { type: Date, default: null },
    },
  },
  { _id: false },
);

const checkingHistorySchema = new Schema<ICheckingHistoryEntry>(
  {
    at: { type: Date, required: true },
    action: {
      type: String,
      enum: ['assigned', 'reassigned', 'deadline_changed', 'status_changed', 'removed'],
      required: true,
    },
    byId: { type: String, required: true },
    byName: { type: String, default: '' },
    teacherId: String,
    teacherName: String,
    previousTeacherId: String,
    previousTeacherName: String,
    deadline: Date,
    previousDeadline: Date,
    status: { type: String, enum: CHECKING_STATUS_VALUES },
    previousStatus: { type: String, enum: CHECKING_STATUS_VALUES },
  },
  { _id: false },
);

const questionPaperSchema = new Schema<IQuestionPaper>(
  {
    storagePath: { type: String, required: true },
    fileName: { type: String, required: true, trim: true, maxlength: 200 },
    size: { type: Number, required: true, min: 1 },
    uploadedBy: { type: String, required: true },
    uploadedByName: { type: String, default: '' },
    uploadedAt: { type: Date, required: true },
  },
  { _id: false },
);

const studentResultSchema = new Schema<IStudentResult>({
  studentId: {
    type: String,
    required: true,
    index: true,
  },
  studentName: {
    type: String,
    required: true,
  },
  marksObtained: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
  },
  percentage: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
    max: 100,
  },
  grade: {
    type: String,
    required: true,
    default: 'F',
    enum: ['A+', 'A', 'B+', 'B', 'C', 'D', 'F', 'AB'],
  },
  remarks: {
    type: String,
    trim: true,
  },
  isAbsent: {
    type: Boolean,
    default: false,
  },
}, { _id: false });

const testResultSchema = new Schema<ITestResult>(
  {
    testName: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    testDate: {
      type: String,
      required: true,
      index: true,
      match: /^\d{4}-\d{2}-\d{2}$/, // Validate yyyy-mm-dd format
    },
    class: {
      type: String,
      required: true,
      index: true,
      trim: true,
    },
    batch: {
      type: String,
      index: true,
      trim: true,
    },
    subject: {
      type: String,
      required: true,
      index: true,
      trim: true,
    },
    maxMarks: {
      type: Number,
      required: true,
      min: 1,
    },
    studentResults: {
      type: [studentResultSchema],
      default: [],
    },
    assignmentType: {
      type: String,
      enum: ['all', 'class', 'batch', 'students'],
      default: 'class',
      index: true,
    },
    assignedClasses: { type: [String], default: [] },
    assignedBatches: { type: [String], default: [] },
    assignedStudents: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
    notifiedUpcoming: { type: Boolean, default: false },
    resultsNotifiedStudentIds: { type: [String], default: [] },
    resultsDeclaredAt: { type: Date, default: null },
    note: { type: noteSchema, default: null },
    checking: { type: checkingSchema, default: null },
    checkingHistory: { type: [checkingHistorySchema], default: [] },
    questionPaper: { type: questionPaperSchema, select: false },
    createdBy: {
      type: String,
      required: true,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

// Compound indexes for efficient queries
testResultSchema.index({ class: 1, batch: 1, testDate: -1 });
testResultSchema.index({ class: 1, subject: 1 });
testResultSchema.index({ createdBy: 1, createdAt: -1 });
// Teacher activity report filters and sorts on `testDate` (the day the test
// was actually held), not on when the row was written, so the index above
// does not serve it.
testResultSchema.index({ createdBy: 1, testDate: -1 });
testResultSchema.index({ assignmentType: 1, assignedClasses: 1, testDate: -1 });
testResultSchema.index({ assignmentType: 1, assignedBatches: 1, testDate: -1 });
testResultSchema.index({ assignmentType: 1, assignedStudents: 1, testDate: -1 });
// Admin list (newest first), its "declared this week" count, a teacher's
// checking list, and the reminder job (open assignments by deadline). The
// existing (legacy) database builds no index at boot:
// scripts/offline-tests-backfill.ts --build-indexes creates these there.
testResultSchema.index({ orgId: 1, testDate: -1, createdAt: -1 } as never);
testResultSchema.index({ orgId: 1, resultsDeclaredAt: -1 } as never);
testResultSchema.index({ orgId: 1, 'checking.teacherId': 1, 'checking.deadline': 1 } as never);
testResultSchema.index({ orgId: 1, 'checking.status': 1, 'checking.deadline': 1 } as never);

// Virtual for average performance (absent students excluded)
testResultSchema.virtual('classAverage').get(function() {
  const present = this.studentResults.filter(r => !r.isAbsent);
  if (present.length === 0) return 0;
  const total = present.reduce((sum, r) => sum + r.marksObtained, 0);
  return total / present.length;
});

// Virtual for pass percentage (absent students excluded)
testResultSchema.virtual('passPercentage').get(function() {
  const present = this.studentResults.filter(r => !r.isAbsent);
  if (present.length === 0) return 0;
  const passedCount = present.filter(r => r.percentage >= 40).length;
  return (passedCount / present.length) * 100;
});

// Ensure virtuals are included in JSON
testResultSchema.set('toJSON', { virtuals: true });
testResultSchema.set('toObject', { virtuals: true });

const TestResult = mongoose.model<ITestResult>('TestResult', testResultSchema);

export default TestResult;
