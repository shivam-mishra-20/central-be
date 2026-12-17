import { isLegacyDataOwnerRequest } from '../../middlewares/orgScopeGates';
import { staffHolds } from '../../middlewares/requirePermission';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import { Router, Request, Response } from 'express';
import multer from 'multer';
import Schedule from '../../models/Schedule';
import Batch from '../../models/Batch';
import User from '../../models/User';
import Leave from '../../models/Leave';
import AppSetting from '../../models/AppSetting';
import { authMiddleware, requireRole } from '../../middlewares/authMiddleware';
import { aiLimiter, uploadLimiter } from '../../middlewares/rateLimiter';
import { sendScheduleNotification, sendTeacherNotification } from '../../services/notificationService';
import { initFirebaseAdmin, uploadToFirebase } from '../../services/firebaseService';
import { cacheMiddleware, invalidateCacheOn } from '../../utils/cacheHelpers';
import {
  getStudentBatchConfigFromDatabase,
  matchBatchName,
} from '../../services/batchConfigService';
import {
  addBatchAlias,
  assertBatchNameIsNoAlias,
  removeBatchAlias,
} from '../../services/batchAliases';
import {
  loadTimetableTeachers,
  saveTeacherProfile,
} from '../../services/schedule/teacherProfiles';
import {
  resolveSubject,
  SubjectValidationError,
} from '../../services/subjectService';
import { AliasError, normalizeLabel } from '../../utils/labels';
import { BatchNameTaken, studentsInBatch, updateBatch } from '../../services/batchLifecycle';
import { cacheService } from '../../config/redis';
import { serviceRealm } from '../../core/realm/realm';
import { logAudit } from '../../utils/logger';
import { getSchedulePolicy } from '../../services/schedule/schedulePolicy';
import {
  ROOM_REJECTED_MESSAGE,
  ScheduleSession,
  ValidationIssue,
  clampRoomNumber,
  findSessionConflicts,
  hasBlockingIssue,
  isValidTimeString,
  sessionTeachers,
  validateSessionSet,
} from '../../services/schedule/scheduleValidator';
import { tenantScope } from '../../core/tenancy';
import { currentOrgId } from '../../core/tenancy/context';
import { preservingTenantContext } from '../../core/tenancy/requestContext';
import { checkEntryBatches } from '../../services/schedule/scheduleBatchResolver';
import { ScheduleExtractionError, extractScheduleFromImage } from '../../services/schedule/scheduleExtractionService';
import { importScheduleWorkbook } from '../../services/schedule/scheduleExcelImport';
import { SheetReadError } from '../../services/schedule/scheduleExcelReader';
import {
  checkSheetRows,
  unknownRoomText,
} from '../../services/schedule/sheetRowChecks';
import { cancelTimetableJob, getTimetableJob, startTimetableJob } from '../../services/aiJobs/timetableJobs';
import { JobRejected, wantsAsync } from '../../services/aiJobs/aiJobService';
import { requireAiPolicySwitch } from '../../core/ai/featureGate';
import {
  SLOT_KEYS,
  invalidateSlotCache,
  timeSlotsForOrg,
  type TimeSlot,
} from '../../core/config/timeSlots';
import { getOrgConfiguration, matchClassLevel } from '../../core/config/orgConfig';
import {
  type ScheduleRoom,
  bookableRoomNumbers,
  getScheduleRooms,
  planRoomListSave,
  roomLabel,
  saveScheduleRooms,
} from '../../core/config/scheduleRooms';
import { loadRoomOccupancy } from '../../services/schedule/roomOccupancy';
import { putTenantFile } from '../../core/storage/storageService';
import { INSTITUTE_ACCOUNT_CLAUSE } from '../../utils/instituteAudience';
import { loadStaffAvailability, resolveAvailabilityDate } from '../../services/schedule/staffAvailability';
import {
  andClauses,
  customDateClause,
  customDateFields,
  customOnOrAfterClause,
  customRangeClause,
  customRowDateKey,
  getClassesForDate,
  loadLiveSchedule,
} from '../../services/schedule/classesForDate';
import { escapeRegExp, teacherAudienceClause } from '../../services/schedule/scheduleAudience';
import {
  formatDateKey,
  isDateKey,
  istEndOfDay,
  istStartOfDay,
  nowMinutesIST,
  parseDateInput,
  sessionPhase,
  todayKey,
  weekdayOf,
} from '../../utils/istDate';

// Initialize Firebase Admin on module load
let firebaseAdmin: any = null;
function getFirebaseAdmin() {
  if (!firebaseAdmin) {
    try {
      firebaseAdmin = require('firebase-admin');
      initFirebaseAdmin();
    } catch (e) {
      console.warn('Firebase Admin SDK not available');
    }
  }
  return firebaseAdmin;
}

const router = Router();

// ── Who may change the timetable ────────────────────────────────────────────
// Adding, editing or removing a class is the same authority as importing a
// whole timetable: `schedule.manage` AND `classes.manage`. Teachers hold the
// first by default but not the second, so they read the timetable and cannot
// change it — before, any teacher could edit or cancel any class, and every
// delete told that class's students it was cancelled. A custom role that holds
// both (e.g. a timetable coordinator) may. Checked before cache invalidation,
// so a refused request changes nothing at all.
const requireTimetableEditor = requireStaffPermission('schedule.manage', 'classes.manage');


const UNKNOWN_SUBJECT_MESSAGE =
  'That subject no longer exists. Reload and choose another.';

const DAYS_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// ========================
// UTILITY FUNCTIONS
// ========================

function to12HourLabelBE(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

function parseTimeToMinutes(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

/**
 * Takes the organization's slot table rather than reading a module global.
 * "Now" is the IST clock, whatever timezone the server runs in.
 */
function getCurrentTimeSlot(slots: TimeSlot[], now: Date = new Date()): { currentSlot: string | null; nextSlot: string | null } {
  const currentMinutes = nowMinutesIST(now);

  let currentSlot = null;
  let nextSlot = null;

  for (let i = 0; i < slots.length; i++) {
    const slotStart = parseTimeToMinutes(slots[i].start);
    const slotEnd = parseTimeToMinutes(slots[i].end);

    if (currentMinutes >= slotStart && currentMinutes < slotEnd) {
      currentSlot = slots[i].start;
      if (i + 1 < slots.length) {
        nextSlot = slots[i + 1].start;
      }
      break;
    } else if (currentMinutes < slotStart) {
      nextSlot = slots[i].start;
      break;
    }
  }

  return { currentSlot, nextSlot };
}

// Check if string is a valid MongoDB ObjectId
function isValidObjectId(id: string): boolean {
  return /^[0-9a-fA-F]{24}$/.test(id);
}

/**
 * The class keys a batch belongs to, in the organization's class order.
 * Unrecognised classes are dropped, as they always were; 7–12 when the
 * organization has configured none (the existing system).
 */
async function normalizeClassLevels(input: unknown): Promise<string[]> {
  if (!Array.isArray(input)) return [];

  const configuration = await getOrgConfiguration();
  const chosen = new Set(input.map((value) => matchClassLevel(String(value), configuration)?.key));
  return configuration.classLevels.map((level) => level.key).filter((key) => chosen.has(key));
}

/** Filter batches by class, in any spelling the organization recognises. */
async function batchClassFilter(classLevel: string): Promise<unknown> {
  const configuration = await getOrgConfiguration();
  const level = matchClassLevel(classLevel, configuration);
  if (!level) return classLevel;
  // Configured batches may have been saved under the class's label or an alias.
  return configuration.usingDefaults.classLevels
    ? level.key
    : { $in: [...new Set([level.key, level.label, ...level.aliases])] };
}

function normalizeBatchName(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeBatchList(values: unknown, fallback?: unknown): string[] {
  const parsed = Array.isArray(values)
    ? values
    : typeof values === 'string'
      ? values.split(',')
      : [];

  const merged = [...parsed];
  const fallbackBatch = normalizeBatchName(fallback);
  if (fallbackBatch) {
    merged.push(fallbackBatch);
  }

  return Array.from(
    new Set(
      merged
        .map((value) => normalizeBatchName(value))
        .filter(Boolean)
    )
  );
}

function getScheduleBatches(schedule: any): string[] {
  const multi = Array.isArray(schedule?.batches)
    ? schedule.batches
    : [];

  const normalizedMulti = multi
    .map((value: unknown) => normalizeBatchName(value))
    .filter(Boolean);

  if (normalizedMulti.length > 0) {
    return Array.from(new Set(normalizedMulti));
  }

  const single = normalizeBatchName(schedule?.batch);
  return single ? [single] : [];
}

function applyBatchFilter(query: any, batchValue: unknown): void {
  const normalizedBatch = normalizeBatchName(batchValue);
  if (!normalizedBatch) return;

  query.$or = [
    { batch: normalizedBatch },
    { batches: normalizedBatch },
  ];
}

function buildStudentClassAudienceClause(classVariants: string[], userBatch: string) {
  const normalizedBatch = normalizeBatchName(userBatch);
  const classClause: any = {
    classLevel: { $in: classVariants },
  };

  if (normalizedBatch) {
    classClause.$or = [
      { batch: { $in: [normalizedBatch, 'All Batches', 'All'] } },
      { batches: normalizedBatch },
      { batches: { $in: ['All Batches', 'All'] } },
    ];
    return classClause;
  }

  classClause.$or = [
    { batch: { $in: ['', null] } },
    { batch: { $exists: false } },
    { batches: { $size: 0 } },
    { batches: { $exists: false } },
  ];

  return classClause;
}

/**
 * Rows a student attends, as /live and /day-view have always matched them:
 * `strict` is their class and batch (or "All"), plus sessions naming them;
 * `relaxed` also accepts rows with no batch, and is tried for the weekly
 * timetable only when `strict` finds nothing.
 */
function studentAudienceClauses(user: any): { strict: any; relaxed: any } {
  const userClassLevel = String(user.classLevel || '').replace(/^Class\s*/i, '').trim();
  const userBatch = user.batch || '';
  const classLevels = [userClassLevel, `Class ${userClassLevel}`, user.classLevel].filter(Boolean) as string[];
  const batchValues = userBatch ? [userBatch, 'All Batches', 'All', '', null] : ['All Batches', 'All', '', null];
  return {
    strict: {
      $or: [
        buildStudentClassAudienceClause(classLevels, userBatch),
        { students: user.id },
        { students: user.firebaseUid },
      ],
    },
    relaxed: {
      classLevel: { $in: classLevels },
      $or: [
        { batch: { $in: batchValues } },
        { batch: { $exists: false } },
        { batches: { $in: userBatch ? [userBatch, 'All Batches', 'All'] : ['All Batches', 'All'] } },
        { batches: { $size: 0 } },
        { batches: { $exists: false } },
        { students: user.id },
        { students: user.firebaseUid },
      ],
    },
  };
}

/** The `date` query value as an IST date key (today when absent), or null when unreadable. */
function requestedDateKey(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return todayKey();
  return parseDateInput(raw);
}

/**
 * The students a class is assigned to, as the schema stores them (`students`).
 *
 * The admin web form called them `selectedStudents` and sent that name, which
 * the schema does not have — so every pick was silently dropped. The old name
 * is still read when `students` is absent, for a web page that has not
 * reloaded since the fix. `undefined` means "not given" (an edit leaves the
 * stored list alone); an empty list clears it.
 */
function studentsFromBody(body: any): string[] | undefined {
  const raw = Object.prototype.hasOwnProperty.call(body ?? {}, 'students')
    ? body.students
    : Object.prototype.hasOwnProperty.call(body ?? {}, 'selectedStudents')
      ? body.selectedStudents
      : undefined;
  if (raw === undefined) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  return Array.from(new Set(list.map((id) => String(id ?? '').trim()).filter(Boolean)));
}

const isBlank = (value: unknown): boolean =>
  value === undefined || value === null || value === '';

/**
 * The room a class is given: a bookable room's number, null for "no room", or
 * 'rejected' when something was named that is not a room it can have.
 */
function roomFromInput(
  raw: unknown,
  bookable: ReadonlySet<number>,
): number | null | 'rejected' {
  return isBlank(raw) ? null : (clampRoomNumber(raw, bookable) ?? 'rejected');
}

type CoTeacherInput = { teacherId?: string; teacherName?: string };

/**
 * The other teachers of a class. `undefined` means "not given" (an edit leaves
 * the stored list alone); an empty list clears it. Each person once, and never
 * the main teacher again. Someone with only a name (nobody on the roster
 * answered to the sheet's text) is kept by that name.
 */
function coTeachersFromInput(
  raw: unknown,
  mainTeacherId: unknown,
): CoTeacherInput[] | undefined {
  if (raw === undefined) return undefined;
  const seen = new Set([String(mainTeacherId ?? '').trim()]);
  const out: CoTeacherInput[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const teacherId = String(entry?.teacherId ?? '').trim();
    const teacherName = String(entry?.teacherName ?? '').trim();
    const key = teacherId || `name:${teacherName.toLowerCase()}`;
    if ((!teacherId && !teacherName) || seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...(teacherId ? { teacherId } : {}),
      ...(teacherName ? { teacherName } : {}),
    });
  }
  return out;
}

/** The same list with each teacher's name read from their account, as for the main teacher. */
async function withResolvedNames(
  coTeachers: CoTeacherInput[],
): Promise<CoTeacherInput[]> {
  return Promise.all(
    coTeachers.map(async (teacher) =>
      teacher.teacherId
        ? {
            ...teacher,
            teacherName:
              (await resolveTeacherNameAndSync(teacher.teacherId)) ||
              teacher.teacherName,
          }
        : teacher,
    ),
  );
}

async function notifyScheduleAudienceByBatches(
  title: string,
  body: string,
  classLevel: string,
  batches: string[]
) {
  const targets = Array.from(
    new Set(batches.map((batch) => normalizeBatchName(batch)).filter(Boolean))
  );

  if (targets.length === 0) {
    await sendScheduleNotification(title, body, classLevel);
    return;
  }

  await Promise.all(
    targets.map((batch) => sendScheduleNotification(title, body, classLevel, batch))
  );
}

/**
 * Sync a Firebase teacher to MongoDB Users collection
 * This ensures Firebase teachers can receive notifications
 */
// Sync Firebase teacher to MongoDB users collection
async function syncFirebaseTeacherToMongo(firebaseTeacherId: string, teacherName: string) {
  try {
    // Skip if it's already a valid MongoDB ObjectId
    if (isValidObjectId(firebaseTeacherId)) {
      return;
    }
    
    // Check if teacher already exists in MongoDB by firebaseUid
    const existingTeacher = await User.findOne({ firebaseUid: firebaseTeacherId });
    if (existingTeacher) {
      console.log(`Teacher ${firebaseTeacherId} already synced to MongoDB`);
      return;
    }
    
    // Create a new MongoDB user for this Firebase teacher
    const newTeacher = new User({
      name: teacherName || 'Firebase Teacher',
      email: `${firebaseTeacherId.toLowerCase()}@firebase.sync`,
      password: `firebase_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      role: 'teacher',
      status: 'approved',
      firebaseUid: firebaseTeacherId,
      authProvider: 'firebase'
    });
    
    await newTeacher.save();
    console.log(`Synced Firebase teacher ${firebaseTeacherId} to MongoDB with _id ${newTeacher._id}`);
  } catch (error: any) {
    // Ignore duplicate key errors (teacher may have been synced by another request)
    if (error.code !== 11000) {
      console.error(`Failed to sync Firebase teacher ${firebaseTeacherId}:`, error.message);
    }
  }
}

/**
 * Resolve teacher name from ID (Mongo ObjectId, Mongo firebaseUid, or Firebase Doc ID)
 * And sync to MongoDB if found in Firebase but not Mongo
 */
async function resolveTeacherNameAndSync(teacherId: string): Promise<string> {
  let teacherName = '';
  
  // 1. Try MongoDB first (if it's a valid ObjectId)
  try {
    if (isValidObjectId(teacherId)) {
      const teacher = await User.findById(teacherId).select('name');
      return teacher?.name || '';
    }
  } catch { /* not a MongoDB ObjectId */ }
  
  // 2. Try MongoDB by firebaseUid if not found
  try {
    const syncedTeacher = await User.findOne({ firebaseUid: teacherId }).select('name');
    if (syncedTeacher) {
      return syncedTeacher.name;
    }
  } catch (e) { console.error('Error finding teacher by firebaseUid:', e); }

  // 3. If still not found, try Firebase and sync to MongoDB
  // Firestore holds ONE institute's people, with no organization on them: only
    // the organization that owns that data reads it. Everyone else is served
    // from their own MongoDB users below.
    const admin = isLegacyDataOwnerRequest() ? getFirebaseAdmin() : null;
  if (admin) {
    try {
      const db = admin.firestore();
      const doc = await db.collection('Users').doc(teacherId).get();
      if (doc.exists) {
        const data = doc.data();
        const att = data?.attendance || {};
        teacherName = att.name || data?.name || data?.displayName || '';
        
        // Sync Firebase teacher to MongoDB for notifications
        if (teacherName) {
           await syncFirebaseTeacherToMongo(teacherId, teacherName);
        }
      }
    } catch (fbError) {
      console.error('Firebase teacher lookup failed:', fbError);
    }
  }
  
  return teacherName;
}

// ========================
// CONFLICT CHECKING (shared by POST /, PUT /:scheduleId, and bulk import)
// ========================

interface ScheduleConflictInput {
  scheduleType: 'regular' | 'custom';
  startTimeSlot: string;
  endTimeSlot?: string;
  dayOfWeek?: number;
  /** IST date of a custom session, "YYYY-MM-DD". */
  dateKey?: string;
  /** Null when the class has no room. */
  roomNumber: number | null;
  teacherId?: string;
  teacherName?: string;
  coTeachers?: CoTeacherInput[];
  /** Needed by the combined-batch policy rule — without these, two batches of
   *  one class look like two unrelated classes fighting over a room. */
  classLevel?: string;
  batch?: string;
  batches?: string[];
}

type ScheduleConflictResult =
  | { ok: true }
  | { ok: false; status: number; body: { error: string; leaveDetails?: any } };

/** Slot end time, from the row itself or the organization's slot table. */
function resolveEndTimeSlot(slots: TimeSlot[], startTimeSlot: string, explicitEnd?: string): string {
  if (isValidTimeString(explicitEnd)) return explicitEnd;
  const slot = slots.find((s) => s.start === startTimeSlot);
  if (slot?.end) return slot.end;
  // Unknown slot — assume the institute's standard one-hour block rather than
  // silently treating the row as zero-length (which would never overlap).
  const mins = parseTimeToMinutes(startTimeSlot) + 60;
  return `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

function docToSession(slots: TimeSlot[], doc: any): ScheduleSession {
  return {
    id: String(doc._id || ''),
    classLevel: String(doc.classLevel ?? ''),
    batch: doc.batch || '',
    batches: Array.isArray(doc.batches) ? doc.batches : undefined,
    startTimeSlot: doc.startTimeSlot,
    endTimeSlot: resolveEndTimeSlot(slots, doc.startTimeSlot, doc.endTimeSlot),
    roomNumber: doc.roomNumber ?? null,
    teacherId: doc.teacherId ? String(doc.teacherId) : undefined,
    teacherName: doc.teacherName || undefined,
    coTeachers: Array.isArray(doc.coTeachers) ? doc.coTeachers : undefined,
  };
}

const CONFLICT_CANDIDATE_FIELDS =
  'classLevel batch batches startTimeSlot endTimeSlot roomNumber teacherId teacherName coTeachers';

/**
 * Room/teacher double-booking + teacher-leave overlap for the single-entry
 * create/update routes. The RULES live in scheduleValidator.ts — this function
 * only decides which existing rows are candidates and turns the first blocking
 * issue into an HTTP response, so the manual routes and the bulk importer can
 * never again disagree about what a conflict is.
 */
async function checkScheduleConflict(
  input: ScheduleConflictInput,
  opts: { excludeId?: string } = {}
): Promise<ScheduleConflictResult> {
  const policy = getSchedulePolicy();

  const conflictQuery: any = { isActive: true };
  if (opts.excludeId) conflictQuery._id = { $ne: opts.excludeId };

  if (input.scheduleType === 'regular') {
    conflictQuery.scheduleType = 'regular';
    conflictQuery.dayOfWeek = input.dayOfWeek;
  } else {
    conflictQuery.scheduleType = 'custom';
    // The session's IST day (by `dateKey`, and by `date` for rows written
    // before it existed), not an exact timestamp: two rows on the same day are
    // compared whatever time-of-day their `date` carries.
    if (!isDateKey(input.dateKey)) {
      return { ok: false, status: 400, body: { error: 'A valid date (YYYY-MM-DD) is required for a dated class' } };
    }
  }

  // Candidates are fetched by day (not by exact start time) so the engine can
  // apply proper overlap detection — the same rule the bulk importer uses.
  const existingDocs = await Schedule.find(
    andClauses(
      { ...tenantScope() },
      conflictQuery,
      input.scheduleType === 'regular' ? null : customDateClause(input.dateKey as string),
    ),
  )
    .select(CONFLICT_CANDIDATE_FIELDS)
    .lean();

  // Resolved once per call, for this organization, and threaded through
  // everything below — the slot table is no longer a module global.
  const { combined: slots } = await timeSlotsForOrg();

  const { rooms: roomList } = await getScheduleRooms();
  const candidate: ScheduleSession = {
    classLevel: String(input.classLevel ?? ''),
    batch: input.batch,
    batches: input.batches,
    startTimeSlot: input.startTimeSlot,
    endTimeSlot: resolveEndTimeSlot(slots, input.startTimeSlot, input.endTimeSlot),
    roomNumber: input.roomNumber,
    roomName: roomLabel(roomList, input.roomNumber),
    teacherId: input.teacherId ? String(input.teacherId) : undefined,
    teacherName: input.teacherName,
    coTeachers: input.coTeachers,
  };

  // This screen has no review step to show a warning on, so a possible clash
  // stops the save here too. Only 'info' (a combined class) passes.
  const blocking = findSessionConflicts(candidate, existingDocs.map((doc) => docToSession(slots, doc)), policy)
    .find((i) => i.severity !== 'info');
  if (blocking) {
    return { ok: false, status: 400, body: { error: blocking.message } };
  }

  const teachers = sessionTeachers(candidate);
  if (
    policy.teacherOnApprovedLeave !== 'off' &&
    teachers.length &&
    input.scheduleType === 'custom' &&
    isDateKey(input.dateKey)
  ) {
    // Any approved full-day leave overlapping the session's IST day.
    const teacherLeave = await Leave.findOne({
      teacherId: { $in: teachers.map((teacher) => teacher.id) },
      status: 'approved',
      leaveType: { $ne: 'half_day' },
      startDate: { $lte: istEndOfDay(input.dateKey) },
      endDate: { $gte: istStartOfDay(input.dateKey) },
    });
    if (teacherLeave) {
      return {
        ok: false,
        status: 400,
        body: {
          error: `${teachers.find((teacher) => teacher.id === String(teacherLeave.teacherId))?.name || 'This teacher'} is on approved leave on ${formatDateKey(input.dateKey)}`,
          leaveDetails: {
            startDate: teacherLeave.startDate,
            endDate: teacherLeave.endDate,
            leaveType: teacherLeave.leaveType,
          },
        },
      };
    }
  }

  return { ok: true };
}

// ========================
// BATCH MANAGEMENT
// ========================

/**
 * The fields a client may set on a batch. Never `orgId` (the organization is
 * the caller's, stamped by the tenancy plugin) and never `_id` or timestamps:
 * spreading the body let a request name another organization, which the plugin
 * then refused with a 500 rather than simply ignoring.
 */
function batchFields(body: unknown): Record<string, unknown> {
  const input = (body ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof input.name === 'string') out.name = input.name.trim();
  if (typeof input.isDefault === 'boolean') out.isDefault = input.isDefault;
  if (typeof input.description === 'string') out.description = input.description;
  return out;
}

/** A batch name already used by this organization (unique per organization). */
function isDuplicateBatchName(error: unknown): boolean {
  return (error as { code?: number })?.code === 11000;
}

// Get all batches. Read-only: the Advanced + Basic merge that used to run here
// on every read is scripts/merge-advanced-basic-batches.ts.

router.get('/batches', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { classLevel } = req.query;
    
    const query: any = tenantScope();
    if (classLevel) {
      query.classLevels = await batchClassFilter(String(classLevel));
    }
    
    const batches = await Batch.find(query).sort({ name: 1 });
    res.json(batches);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create new batch
router.post('/batches', authMiddleware, async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'batches.manage'))) {
      return res.status(403).json({ error: 'Only admins can create batches' });
    }

    const normalizedClassLevels = await normalizeClassLevels(req.body?.classLevels);
    if (!req.body?.name || normalizedClassLevels.length === 0) {
      return res.status(400).json({ error: 'Batch name and valid class levels are required' });
    }
    
    await assertBatchNameIsNoAlias(req.body.name);
    const batch = new Batch({
      ...batchFields(req.body),
      classLevels: normalizedClassLevels,
    });
    await batch.save();
    res.status(201).json(batch);
  } catch (error: any) {
    if (error instanceof AliasError)
      return res.status(error.status).json({ error: error.message });
    if (isDuplicateBatchName(error)) {
      return res.status(409).json({ error: 'A batch with this name already exists' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Update batch
router.put('/batches/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'batches.manage'))) {
      return res.status(403).json({ error: 'Only admins can update batches' });
    }

    const updatePayload: Record<string, unknown> = batchFields(req.body);

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'classLevels')) {
      const normalizedClassLevels = await normalizeClassLevels(req.body?.classLevels);
      if (normalizedClassLevels.length === 0) {
        return res.status(400).json({ error: 'At least one valid class level is required' });
      }
      updatePayload.classLevels = normalizedClassLevels;
    }

      if (updatePayload.name)
        await assertBatchNameIsNoAlias(updatePayload.name, req.params.id);

    if (serviceRealm() === 'platform') {
      if (updatePayload.name === '') return res.status(400).json({ error: 'Batch name is required' });
      const result = await updateBatch(req.params.id, updatePayload);
      if (!result) return res.status(404).json({ error: 'Batch not found' });
      if (result.renamedFrom) {
        const { batch, renamedFrom, moved } = result;
        await logAudit((req as any).user?.id, 'batch.rename', String(batch._id), { from: renamedFrom, to: batch.name, moved });
        // What its students are shown is cached by person, for a few minutes.
        // Not awaited, like every other invalidation: the rename is already saved.
        for (const key of ['schedule', 'assigned-exams', 'courses']) void cacheService.delPattern(`*${key}*`);
      }
      return res.json(result.batch);
    }

    // Scoped by organization as well as by id: an id is guessable and a bare
    // findByIdAndUpdate would let one institute rename another's batch.
    const updatedBatch = await Batch.findOneAndUpdate(
      { _id: req.params.id, ...tenantScope() },
      updatePayload,
      { new: true, runValidators: true },
    );

    if (!updatedBatch) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    return res.json(updatedBatch);
  } catch (error: any) {
      if (error instanceof AliasError)
        return res.status(error.status).json({ error: error.message });
    if (error instanceof BatchNameTaken || isDuplicateBatchName(error)) {
      return res.status(409).json({ error: 'A batch with this name already exists' });
    }
    return res.status(500).json({ error: error.message });
  }
});

/**
 * Another name the timetable uses for this batch ("10th adv(GSEB)").
 * Body: `{ alias }`. Answers the batch; adding one it already has is fine.
 * The import review calls this when an admin picks a batch for an unknown
 * label and asks to remember it.
 */
router.post(
  '/batches/:id/aliases',
  authMiddleware,
  async (req: Request, res: Response) => {
    try {
      if (!(await staffHolds(req, 'batches.manage'))) {
        return res
          .status(403)
          .json({ error: 'Only admins can update batches' });
      }
      const { batch, added } = await addBatchAlias(
        req.params.id,
        req.body?.alias,
      );
      if (added) {
        await logAudit(
          (req as any).user?.id,
          'batch.alias.add',
          String(batch._id),
          { batch: batch.name, alias: req.body.alias },
        );
      }
      return res.json(batch);
    } catch (error: any) {
      if (error instanceof AliasError)
        return res.status(error.status).json({ error: error.message });
      return res.status(500).json({ error: error.message });
    }
  },
);

// Forget one: `?alias=10th adv gseb`.
router.delete(
  '/batches/:id/aliases',
  authMiddleware,
  async (req: Request, res: Response) => {
    try {
      if (!(await staffHolds(req, 'batches.manage'))) {
        return res
          .status(403)
          .json({ error: 'Only admins can update batches' });
      }
      const batch = await removeBatchAlias(req.params.id, req.query.alias);
      await logAudit(
        (req as any).user?.id,
        'batch.alias.remove',
        String(batch._id),
        { batch: batch.name, alias: req.query.alias },
      );
      return res.json(batch);
    } catch (error: any) {
      if (error instanceof AliasError)
        return res.status(error.status).json({ error: error.message });
      return res.status(500).json({ error: error.message });
    }
  },
);

// Delete batch
router.delete('/batches/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'batches.manage'))) {
      return res.status(403).json({ error: 'Only admins can delete batches' });
    }
    
    if (serviceRealm() === 'platform') {
      const batch = await Batch.findOne({ _id: req.params.id, ...tenantScope() }).select('name').lean();
      if (!batch) return res.status(404).json({ error: 'Batch not found' });
      const students = await studentsInBatch(batch.name);
      if (students) {
        return res.status(409).json({
          error: `${students === 1 ? '1 student is' : `${students} students are`} still in "${batch.name}". Move them to another batch first.`,
          code: 'BATCH_IN_USE',
          students,
        });
      }
    }

    const removed = await Batch.findOneAndDelete({ _id: req.params.id, ...tenantScope() });
    if (!removed) return res.status(404).json({ error: 'Batch not found' });
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================
// FIREBASE DATA ENDPOINTS
// ========================

// Get students from Firebase Users collection
router.get('/firebase/students', authMiddleware, async (req: Request, res: Response) => {
  try {
    // A roster with emails: staff only, like GET /students. It answered any
    // signed-in account, so a student or parent could list every student.
    if (!(await staffHolds(req, 'students.read'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const { classLevel, batch } = req.query;
    // Firestore holds ONE institute's people, with no organization on them: only
    // the organization that owns that data reads it. Everyone else is served
    // from their own MongoDB users below.
    const admin = isLegacyDataOwnerRequest() ? getFirebaseAdmin() : null;
    
    if (!admin) {
      // Fallback to MongoDB users
      const mongoQuery: any = { role: 'student', ...INSTITUTE_ACCOUNT_CLAUSE, ...tenantScope() };
      if (classLevel) mongoQuery.classLevel = classLevel;
      if (batch) mongoQuery.batch = batch;

      const mongoStudents = await User.find(mongoQuery)
        .select('_id name email classLevel batch')
        .sort({ name: 1 });
      
      return res.json(mongoStudents.map((s: any) => ({
        id: s._id.toString(),
        name: s.name,
        email: s.email,
        classLevel: s.classLevel,
        batch: s.batch,
        source: 'mongodb'
      })));
    }
    
    // Fetch from Firebase
    const db = admin.firestore();
    const snapshot = await db.collection('Users').get();
    
    const students: any[] = [];
    snapshot.forEach((doc: any) => {
      const data = doc.data();
      const att = data.attendance || {};
      const res = data.results || {};
      
      // Role is in results.role
      const role = res.role || data.role || '';
      
      // Skip teachers and admins
      if (role === 'teacher' || role === 'Teacher' || role === 'admin' || role === 'Admin') {
        return;
      }
      
      // Class is at top level, format: "Class 11"
      const rawClass = data.Class || data.classLevel || '';
      // Extract just the number (e.g., "Class 11" -> "11")
      const studentClass = String(rawClass).replace(/^Class\s*/i, '').trim();
      
      // Batch is in attendance.batch
      const studentBatch = att.batch || data.batch || '';
      
      // Name is in attendance.name
      const studentName = att.name || data.name || data.displayName || '';
      
      // Email is in attendance.email
      const studentEmail = att.email || data.email || '';
      
      // Skip if no class (not a student)
      if (!studentClass) {
        return;
      }
      
      // Filter by class level if query param provided
      if (classLevel) {
        const queryClass = String(classLevel).replace(/^Class\s*/i, '').trim();
        if (studentClass !== queryClass) {
          return;
        }
      }
      
      // Filter by batch if query param provided
      if (batch && studentBatch && studentBatch !== batch) {
        return;
      }
      
      students.push({
        id: doc.id,
        name: studentName || 'Unknown',
        email: studentEmail,
        classLevel: studentClass,
        batch: studentBatch,
        phone: att.phone || data.phone,
        source: 'firebase'
      });
    });
    
    // Sort by name
    students.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    
    console.log(`Firebase students: Found ${students.length} students for class=${classLevel}, batch=${batch}`);
    
    res.json(students);
  } catch (error: any) {
    console.error('Error fetching Firebase students:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get teachers from Firebase Users collection
router.get('/firebase/teachers', authMiddleware, async (req: Request, res: Response) => {
  try {
    // Staff contact details: staff only.
    if (!(await staffHolds(req, 'teachers.read'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    // Firestore holds ONE institute's people, with no organization on them: only
    // the organization that owns that data reads it. Everyone else is served
    // from their own MongoDB users below.
    const admin = isLegacyDataOwnerRequest() ? getFirebaseAdmin() : null;
    
    if (!admin) {
      // Fallback to MongoDB teachers
      const mongoTeachers = await User.find({ role: 'teacher' })
        .select('_id name email')
        .sort({ name: 1 });
      
      return res.json(mongoTeachers.map((t: any) => ({
        id: t._id.toString(),
        name: t.name,
        email: t.email,
        source: 'mongodb'
      })));
    }
    
    // Fetch from Firebase
    const db = admin.firestore();
    const snapshot = await db.collection('Users').get();
    
    const teachers: any[] = [];
    snapshot.forEach((doc: any) => {
      const data = doc.data();
      const role = data.role || data.results?.role;
      
      // Only include teachers
      if (role === 'teacher' || role === 'Teacher') {
        teachers.push({
          id: doc.id,
          name: data.name || 'Unknown Teacher',
          email: data.email,
          phone: data.phone,
          subject: data.subject,
          source: 'firebase'
        });
      }
    });
    
    // Sort by name
    teachers.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    
    res.json(teachers);
  } catch (error: any) {
    console.error('Error fetching Firebase teachers:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get unique batches from MongoDB only (Firebase removed due to auth issues)
router.get('/firebase/batches', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { classLevel } = req.query;

    // Fetch this organization's batches from MongoDB (read-only, as above)
    const query: any = tenantScope();
    if (classLevel) {
      query.classLevels = await batchClassFilter(String(classLevel));
    }
    
    const batches = await Batch.find(query).sort({ name: 1 }).lean();
    
    res.json(batches);
  } catch (error: any) {
    console.error('Error fetching batches:', error);
    res.status(500).json({ error: error.message || 'Internal server error fetching batches' });
  }
});

// Get students from MongoDB only (Firebase removed due to auth issues)
router.get('/students', authMiddleware, async (req: Request, res: Response) => {
  try {
    // A roster with phone numbers: staff only. The later duplicate of this
    // route carried the check, but this one answers first.
    if (!(await staffHolds(req, 'students.read'))) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const { classLevel, batch } = req.query;
    
    // Build query for MongoDB - handle both "9" and "Class 9" formats
    const mongoQuery: any = { role: 'student', status: 'approved', ...INSTITUTE_ACCOUNT_CLAUSE };

    if (classLevel) {
      // Try to match both "9" and "Class 9" formats
      mongoQuery.$or = [
        { classLevel: classLevel },
        { classLevel: `Class ${classLevel}` },
        { classLevel: { $regex: new RegExp(`^Class\\s*${escapeRegExp(String(classLevel))}$`, 'i') } }
      ];
    }
    
    if (batch) {
      mongoQuery.batch = batch;
    }
    
    // Fetch students from MongoDB
    const mongoStudents = await User.find(mongoQuery)
      .select('_id name email classLevel batch phone')
      .sort({ name: 1 })
      .lean();
    
    // Format response
    const students = mongoStudents.map((s: any) => ({
      id: s._id.toString(),
      name: s.name,
      email: s.email,
      classLevel: s.classLevel,
      batch: s.batch,
      phone: s.phone,
      source: 'mongodb'
    }));
    
    console.log(`Students: Found ${students.length} students for class=${classLevel}, batch=${batch}`);
    console.log(`Query used:`, JSON.stringify(mongoQuery));
    res.json(students);
  } catch (error: any) {
    console.error('Error fetching students:', error);
    res.status(500).json({ error: error.message });
  }
});

// ========================
// TEACHERS & ROOMS
// ========================

// Get all teachers
router.get('/teachers', authMiddleware, async (req: Request, res: Response) => {
  try {
    // Scoped explicitly, for the same reason as the batch endpoints above:
    // reads are unfiltered under `warn`, and the P6 end-to-end suite caught
    // "Abhigyan Gurukull Teacher" being offered in ABC Coaching's schedule
    // form. Staff names are not a cosmetic leak.
    const teachers = await User.find({ role: 'teacher', ...tenantScope() })
      .select('_id name email firebaseUid')
      .sort({ name: 1 });
    res.json(teachers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * How the timetable knows each teacher: the short names the sheet uses for
 * them and the subject they teach by default. Same authority as the timetable.
 */
router.get(
  '/teacher-profiles',
  authMiddleware,
  requireTimetableEditor,
  async (_req: Request, res: Response) => {
    try {
      res.json(await loadTimetableTeachers());
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  },
);

// Body: `{ aliases?: string[], defaultSubjectId?: string | null }`. An absent field is left alone.
router.put(
  '/teacher-profiles/:teacherId',
  authMiddleware,
  requireTimetableEditor,
  async (req: Request, res: Response) => {
    try {
      const { aliases, defaultSubjectId } = req.body || {};
      const teacher = await saveTeacherProfile(req.params.teacherId, {
        aliases,
        defaultSubjectId,
      });
      await logAudit(
        (req as any).user?.id,
        'schedule.teacher-profile.update',
        teacher.id,
        {
          aliases: teacher.aliases,
          defaultSubjectId: teacher.defaultSubjectId,
        },
      );
      res.json(teacher);
    } catch (error: any) {
      if (error instanceof AliasError)
        return res.status(error.status).json({ error: error.message });
      if (error instanceof SubjectValidationError)
        return res.status(400).json({ error: error.message });
      res.status(500).json({ error: error.message });
    }
  },
);

/**
 * The rooms classes can be scheduled into — see core/config/scheduleRooms.ts.
 *
 * Each room has a PERMANENT `number` (what `Schedule.roomNumber` stores) and an
 * editable `name`. Until an admin saves a list this is the configured rooms
 * numbered 1..n — for Abhigyan, "Room 1".."Room 11" as numbers 1..11, which is
 * what every existing class points at.
 *
 * Switched-off rooms are included (`active: false`) so an old class can still
 * be labelled; pickers offer only active ones. `?usage=1` adds `classCount`,
 * the number of live classes booked into each room, for the Manage Rooms screen.
 */
router.get('/rooms', authMiddleware, async (req: Request, res: Response) => {
  try {
    const list = await getScheduleRooms();
    let counts = new Map<number, number>();
    if (req.query.usage === '1' && (await staffHolds(req, 'schedule.manage', 'classes.manage'))) {
      counts = await liveClassCountsByRoom(list.rooms.map((room) => room.number));
    }
    res.json(
      list.rooms.map((room) => ({
        ...room,
        ...(req.query.usage === '1' ? { classCount: counts.get(room.number) ?? 0 } : {}),
      })),
    );
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Live (active) classes per room number, scoped to this organization. */
async function liveClassCountsByRoom(numbers: number[]): Promise<Map<number, number>> {
  if (!numbers.length) return new Map();
  const rows = (await Schedule.aggregate([
    { $match: { ...tenantScope(), isActive: true, roomNumber: { $in: numbers } } },
    { $group: { _id: '$roomNumber', count: { $sum: 1 } } },
  ])) as { _id: number; count: number }[];
  return new Map(rows.map((row) => [Number(row._id), row.count]));
}

/**
 * Save the room list: rename, add, switch off, reorder, or remove.
 *
 * Body: `{ rooms: [{ number?, name, capacity?, active?, aliases? }] }` in display
 * order. `aliases` are other names the timetable uses; left out, they are kept.
 * A row without `number` is a new room and takes the next unused number. A
 * room that still has live classes cannot be removed — the response says which
 * and how many, so the admin can switch it off or move those classes first.
 */
router.put('/rooms', authMiddleware, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    if (!(await staffHolds(req, 'schedule.manage', 'classes.manage'))) {
      return res.status(403).json({ error: 'Only admins can change rooms' });
    }

    const current = await getScheduleRooms();
    const plan = planRoomListSave(current, req.body?.rooms);
    if (plan.ok === false) return res.status(400).json({ error: plan.error });

    if (plan.removed.length) {
      const counts = await liveClassCountsByRoom(plan.removed);
      const blocked = plan.removed.filter((number) => (counts.get(number) ?? 0) > 0);
      if (blocked.length) {
        const detail = blocked
          .map((number) => `${roomLabel(current.rooms, number)} (${counts.get(number)} class${counts.get(number) === 1 ? '' : 'es'})`)
          .join(', ');
        return res.status(409).json({
          error: `Can't remove ${detail} — classes are still booked there. Switch the room off instead, or move those classes first.`,
          inUse: blocked.map((number) => ({ number, classCount: counts.get(number) })),
        });
      }
    }

    const saved = await saveScheduleRooms(plan, (req as any).user?.id);
    await logAudit((req as any).user?.id, 'schedule.rooms.update', 'schedule-rooms', {
      added: plan.added,
      removed: plan.removed,
      total: saved.rooms.length,
      active: saved.rooms.filter((room) => room.active).length,
    });
    res.json(saved.rooms);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Room occupancy for one date: every room, and every class sitting in it.
 *
 * Same session rules as the staffroom view (weekly classes inside their
 * validity window, plus that date's custom classes). The grid itself —
 * occupied / vacant per time slot — is drawn by the client against whichever
 * slot set the admin is viewing, so this stays one small, slot-agnostic payload.
 */
router.get('/room-occupancy', authMiddleware, requireRole('teacher', 'admin'), async (req: Request, res: Response) => {
  try {
    const day = resolveAvailabilityDate(req.query.date);
    if (!day) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    res.json(await loadRoomOccupancy(day));
  } catch (error: any) {
    console.error('Error building room occupancy:', error);
    res.status(500).json({ error: 'Could not load room occupancy' });
  }
});

// Get time slots — this organization's, or the platform defaults.
router.get('/timeslots', authMiddleware, async (req: Request, res: Response) => {
  const slots = await timeSlotsForOrg();
  const { view } = req.query;
  if (view === 'morning') return res.json(slots.morning);
  if (view === 'morning2') return res.json(slots.morning2);
  if (view === 'all') return res.json(slots.combined);
  res.json(slots.evening); // Default
});

// Update time slots
router.put('/timeslots', authMiddleware, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    if (!(await staffHolds(req, 'schedule.manage', 'classes.manage'))) {
      return res.status(403).json({ error: 'Only admins can update time slots' });
    }

    const { morningSlots, morning2Slots, eveningSlots } = req.body;

    // Scoped, so one institute saving its timetable cannot overwrite another's
    // row — which is exactly what a globally-unique `key` used to guarantee.
    const scope = tenantScope();
    const saves: Array<[string, unknown]> = [
      [SLOT_KEYS.morning, morningSlots],
      [SLOT_KEYS.morning2, morning2Slots],
      [SLOT_KEYS.evening, eveningSlots],
    ];
    for (const [key, value] of saves) {
      if (!Array.isArray(value)) continue;
      await AppSetting.findOneAndUpdate(
        { ...scope, key },
        { $set: { value, updatedBy: user?.id } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
    }

    invalidateSlotCache();
    const slots = await timeSlotsForOrg();

    res.json({
      success: true,
      morningSlots: slots.morning,
      morning2Slots: slots.morning2,
      eveningSlots: slots.evening,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================
// TIMETABLE GRID
// ========================

// Get timetable grid for a class/batch
router.get('/timetable', authMiddleware, async (req: Request, res: Response) => {
  try {
    // Resolved first so the grid keys and the response are consistent, and so
    // they belong to the organization asking rather than to whoever saved last.
    const { combined: orgSlots } = await timeSlotsForOrg();

    const { classLevel, batch, dayOfWeek } = req.query;

    // Accept both "11" and "Class 11" formats so nothing is missed
    const rawClass = classLevel as string | undefined;
    const classVariants = rawClass
      ? Array.from(new Set([
          rawClass.trim(),
          `Class ${rawClass.trim().replace(/^Class\s*/i, '')}`,
          rawClass.trim().replace(/^Class\s*/i, ''),
        ])).filter(Boolean)
      : [];

    const query: any = { scheduleType: 'regular', isActive: true };
    if (classVariants.length > 0) query.classLevel = { $in: classVariants };
    if (dayOfWeek !== undefined) query.dayOfWeek = Number(dayOfWeek);

    // Batch filter: include exact batch + "All Batches" / no-batch schedules
    if (batch) {
      const nb = normalizeBatchName(batch as string);
      if (nb) {
        query.$or = [
          { batch: nb },
          { batches: nb },
          { batch: { $in: ['All Batches', 'All', '', null] } },
          { batches: { $in: ['All Batches', 'All'] } },
          { batches: { $size: 0 } },
          { batch: { $exists: false } },
        ];
      }
    }

    const schedules = await Schedule.find(query)
      .populate('teacherId', 'name')
      .sort({ dayOfWeek: 1, startTimeSlot: 1 });

    console.log(`[Timetable] query classVariants=${JSON.stringify(classVariants)} batch=${batch} → ${schedules.length} schedules`);

    // Build grid: initialise all day×slot cells to null, then fill with schedule data
    const grid: any = {};
    DAYS_OF_WEEK.forEach((_day, index) => {
      grid[index] = {};
      orgSlots.forEach(slot => { grid[index][slot.start] = null; });
    });

    schedules.forEach(schedule => {
      if (schedule.dayOfWeek === undefined) return;
      // Ensure the cell exists even if the slot wasn't in TIME_SLOTS
      if (!grid[schedule.dayOfWeek]) grid[schedule.dayOfWeek] = {};
      grid[schedule.dayOfWeek][schedule.startTimeSlot] = {
        _id: schedule._id,
        title: schedule.title,
        subject: schedule.subject,
        scheduleType: schedule.scheduleType,
        type: schedule.type,
        dayOfWeek: schedule.dayOfWeek,
        startTimeSlot: schedule.startTimeSlot,
        endTimeSlot: schedule.endTimeSlot,
          roomNumber: schedule.roomNumber ?? null,
          notes: schedule.notes || '',
          coTeachers: coTeachersOf(schedule),
        teacherName: schedule.teacherName || (schedule.teacherId as any)?.name,
        teacherId: typeof schedule.teacherId === 'object' && schedule.teacherId !== null
          ? (schedule.teacherId as any)._id?.toString() || (schedule.teacherId as any).id?.toString()
          : schedule.teacherId,
        batch: normalizeBatchName((schedule as any).batch),
        batches: getScheduleBatches(schedule),
        batchLabel: getScheduleBatches(schedule).join(', ') || normalizeBatchName((schedule as any).batch) || '',
        classLevel: schedule.classLevel,
        students: schedule.students || [],
      };
    });

    // Build schedule-derived time slots so the frontend can always render occupied columns
    const scheduleTimeSlots = schedules
      .filter(s => s.startTimeSlot && s.endTimeSlot)
      .map(s => ({ start: s.startTimeSlot, end: s.endTimeSlot, label: `${to12HourLabelBE(s.startTimeSlot)} - ${to12HourLabelBE(s.endTimeSlot)}` }));

    res.json({
      grid,
      timeSlots: orgSlots,
      scheduleTimeSlots,   // extra: actual slots used by schedules
      days: DAYS_OF_WEEK
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================
// LIVE SCHEDULE
// ========================

// Staff availability — every teacher's classes and free slots for one day.
// Staff only: colleagues' timetables and leave status are not student data.
// Cached per viewer (the payload marks "you"), and any schedule write clears it
// through the existing `schedule` invalidation pattern; leave changes age out
// within the TTL.
router.get(
  '/staff-availability',
  authMiddleware,
  requireRole('teacher', 'admin'),
  cacheMiddleware({
    ttl: 60,
    keyFn: (req) => `schedule-staff-availability:user:${(req as any).user.id}:${String(req.query.date || 'today')}`,
  }),
  async (req: Request, res: Response) => {
    try {
      const day = resolveAvailabilityDate(req.query.date);
      if (!day) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      const payload = await loadStaffAvailability({ ...day, viewerId: (req as any).user?.id });
      res.json(payload);
    } catch (error: any) {
      console.error('Error building staff availability:', error);
      res.status(500).json({ error: 'Could not load staff availability' });
    }
  }
);

// Get institute-wide view of all classes for a specific date
/** Ordered by start time, then class, then batch, numbers compared as numbers. Stable. */
function byClassWithinSlot<T extends Record<string, any>>(rows: T[]): T[] {
  const text = (v: unknown) => String(v ?? '');
  return rows
    .map((row, index) => ({ row, index }))
    .sort(
      (a, b) =>
        text(a.row.startTimeSlot).localeCompare(text(b.row.startTimeSlot), 'en', { numeric: true }) ||
        text(a.row.classLevel).localeCompare(text(b.row.classLevel), 'en', { numeric: true }) ||
        text(a.row.batch).localeCompare(text(b.row.batch), 'en', { numeric: true }) ||
        a.index - b.index,
    )
    .map(({ row }) => row);
}

router.get('/institute-view', authMiddleware, async (req: Request, res: Response) => {
  try {
    // The IST date asked for, or today in IST.
    const dateKey = requestedDateKey(req.query.date);
    if (!dateKey) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });

    // The date's daily schedule if it has one, else the weekly timetable.
    // Every class in the institute, so within one time slot they are ordered
    // by class and batch ("9" before "10") — kept from the route's deleted
    // duplicate, which sorted the same way.
    const day = await getClassesForDate({ dateKey });
    res.json(byClassWithinSlot(day.classes).map(await scheduleFormatter({ dateKey })));
  } catch (error: any) {
    console.error('Error fetching institute view:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get current and next class for a user - Cached per user for 1 minute (keep status fresh)
router.get('/live', authMiddleware, cacheMiddleware({ ttl: 60, keyFn: (req) => `schedule-live:user:${(req as any).user.id}` }), async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    // Fetch full user details from DB to get classLevel and batch
    const user = await User.findById(authUser.id);
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    const now = new Date();
    const { combined: liveSlots } = await timeSlotsForOrg();
    let { currentSlot, nextSlot } = getCurrentTimeSlot(liveSlots, now);

    // Normalize class level (remove "Class " prefix if present)
    const userClassLevel = String(user.classLevel || '').replace(/^Class\s*/i, '').trim();
    const userBatch = user.batch || '';

    // Whose classes: a student's class and batch, a teacher's own classes;
    // anyone else sees the whole institute.
    let match: any;
    let fallbackMatch: any;
    if (user.role === 'student') {
      const audience = studentAudienceClauses(user);
      match = audience.strict;
      fallbackMatch = audience.relaxed;
    } else if (user.role === 'teacher') {
      match = teacherAudienceClause(user);
    }

    // Today's classes in IST (the daily schedule if today has one, else the
    // weekly timetable) and where the IST clock falls in them.
    const live = await loadLiveSchedule({ now, match, fallbackMatch });
    const startSlotOf = (s: any) => s?.startTimeSlot || s?.startTimeslot || null;
    if (live.currentClass) currentSlot = startSlotOf(live.currentClass) || currentSlot;
    if (live.nextClass) nextSlot = startSlotOf(live.nextClass) || nextSlot;

    console.log(
      `[Schedule Live] User: ${user.name}, Class: ${userClassLevel}, Batch: ${userBatch}, Date: ${live.dateKey} (${live.source}), ${live.classes.length} classes`
    );

    const format = await scheduleFormatter({ dateKey: live.dateKey, now });
    res.json({
      currentClass: live.currentClass ? format(live.currentClass) : null,
      nextClass: live.nextClass ? format(live.nextClass) : null,
      todaySchedule: live.classes.map(format),
      currentTime: now.toISOString(),
      dateKey: live.dateKey,
      dayOfWeek: live.weekday,
      source: live.source,
      currentSlot,
      nextSlot,
      debug: {
        userClass: userClassLevel,
        userBatch,
        userRole: user.role,
        baseQuery: JSON.stringify(match ?? {})
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** The other teachers of a stored class, as clients receive them. */
function coTeachersOf(
  schedule: any,
): { teacherId: string; teacherName: string }[] {
  return (Array.isArray(schedule?.coTeachers) ? schedule.coTeachers : []).map(
    (teacher: any) => ({
      teacherId: String(teacher?.teacherId || ''),
      teacherName: String(teacher?.teacherName || ''),
    }),
  );
}

interface FormatContext {
  /** The IST date being viewed; weekly rows are placed on it. */
  dateKey?: string;
  now?: Date;
}

/** `formatScheduleResponse` bound to this organization's room names, for `.map()`. */
async function scheduleFormatter(
  context: FormatContext = {}
): Promise<(schedule: any) => ReturnType<typeof formatScheduleResponse>> {
  const { rooms } = await getScheduleRooms();
  return (schedule: any) => formatScheduleResponse(schedule, rooms, context);
}

function formatScheduleResponse(schedule: any, rooms: ScheduleRoom[] = [], context: FormatContext = {}) {
  // Handle casing for startTimeSlot/startTimeslot
  const startTime = schedule.startTimeSlot || schedule.startTimeslot || '00:00';
  const endTime = schedule.endTimeSlot || schedule.endTimeslot || '23:59';

  // The IST day this occurrence is on: a dated row's own day, or the day being
  // viewed for a weekly row. With neither (a plain listing of the weekly
  // timetable), status is read against today, as it always was.
  const rowDateKey = schedule.scheduleType === 'custom' ? customRowDateKey(schedule) : null;
  const occurrenceKey = rowDateKey || context.dateKey || null;
  const phase = sessionPhase(occurrenceKey || todayKey(context.now), startTime, endTime, context.now);
  // 'past' | 'ongoing' | 'upcoming', by the IST clock.
  const status = phase === 'completed' ? 'past' : phase === 'ongoing' ? 'ongoing' : 'upcoming';

  const batches = getScheduleBatches(schedule);

  return {
    _id: schedule._id,
    title: schedule.title,
    type: schedule.type,
    subject: schedule.subject,
    subjectId: schedule.subjectId || undefined,
    scheduleType: schedule.scheduleType,
    startTimeSlot: startTime,
    endTimeSlot: endTime,
    // Null for a class with no room; `roomName` then reads "No room".
    roomNumber: schedule.roomNumber ?? null,
    // The room's current name ("Physics Lab", or "Room 4" by default). Clients
    // should show this rather than building "Room <number>" themselves, so a
    // renamed room reads the same everywhere.
    roomName: roomLabel(rooms, schedule.roomNumber),
    classLevel: schedule.classLevel,
    batch: normalizeBatchName(schedule.batch),
    batches,
    batchLabel: batches.length > 0 ? batches.join(', ') : 'No Batch',
    teacherName: schedule.teacherName || 'TBA',
    teacherId: schedule.teacherId,
    coTeachers: coTeachersOf(schedule),
    notes: schedule.notes || '',
    source: schedule.source || undefined,
    sourceCell: schedule.sourceCell || undefined,
    students: schedule.students || [],
    dayOfWeek: schedule.dayOfWeek,
    date: schedule.date,
    // IST "YYYY-MM-DD": a dated row's own day, or the day being viewed.
    dateKey: occurrenceKey || undefined,
    status // 'past', 'ongoing', 'upcoming'
  };
}

// ========================
// DAY VIEW - Student's personalized schedule for a specific date
// ========================

// Get schedules for the logged-in user for a specific day (used by "My Schedule" in the app)
router.get('/day-view', authMiddleware, async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const user = await User.findById(authUser.id);
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    // The IST date asked for, or today in IST.
    const dateKey = requestedDateKey(req.query.date);
    if (!dateKey) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });

    // Normalize class level (remove "Class " prefix if present)
    const userClassLevel = String(user.classLevel || '').replace(/^Class\s*/i, '').trim();
    const userBatch = user.batch || '';

    // Whose classes: a student's class and batch (relaxed batch match for the
    // weekly timetable when the strict one finds nothing), a teacher's own
    // classes; anyone else sees the whole institute.
    let match: any;
    let fallbackMatch: any;
    if (user.role === 'student') {
      const audience = studentAudienceClauses(user);
      match = audience.strict;
      fallbackMatch = audience.relaxed;
    } else if (user.role === 'teacher') {
      match = teacherAudienceClause(user);
    }

    // The date's daily schedule if it has one, else the weekly timetable.
    const day = await getClassesForDate({ dateKey, match, fallbackMatch });

    console.log(
      `[Day View] User: ${user.name}, Class: ${userClassLevel}, Batch: ${userBatch}, Date: ${dateKey} (${day.source}), ${day.classes.length} classes`
    );

    res.json(day.classes.map(await scheduleFormatter({ dateKey })));
  } catch (error: any) {
    console.error('Error in day-view:', error);
    res.status(500).json({ error: error.message });
  }
});

// ========================
// SCHEDULE CRUD
// ========================

// Get schedules (with filters)
router.get('/', authMiddleware, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const { scheduleType, classLevel, batch, startDate, endDate } = req.query;
    
    const query: any = { isActive: true };

    if (scheduleType) query.scheduleType = scheduleType;

    // Accept both "11" and "Class 11" formats
    if (classLevel) {
      const raw = (classLevel as string).trim();
      const stripped = raw.replace(/^Class\s*/i, '');
      query.classLevel = { $in: Array.from(new Set([raw, `Class ${stripped}`, stripped])) };
    }

    applyBatchFilter(query, batch);

    // Date range for custom schedules: IST days, both ends included. Rows
    // without a date (the weekly timetable) never fall in a range, as before.
    let dateRange: any = null;
    if (startDate && endDate) {
      const fromKey = parseDateInput(startDate);
      const toKey = parseDateInput(endDate);
      if (!fromKey || !toKey) {
        return res.status(400).json({ error: 'startDate and endDate must be YYYY-MM-DD' });
      }
      dateRange = customRangeClause(fromKey, toKey);
    }

    // Filter for students
    if (user.role === 'student') {
      const normalizedUserBatch = normalizeBatchName(user.batch);
      query.$or = [
        {
          classLevel: user.classLevel,
          $or: normalizedUserBatch
            ? [
                { batch: normalizedUserBatch },
                { batches: normalizedUserBatch },
              ]
            : [
                { batch: { $in: ['', null] } },
                { batches: { $size: 0 } },
              ]
        },
        { students: user.id }
      ];
    } else if (user.role === 'teacher') {
      // Match by teacherId OR teacherName (case-insensitive)
      // Note: Some schedules store teacher name in teacherId field
      query.$or = teacherAudienceClause(user).$or;
    }

    const schedules = await Schedule.find(andClauses(query, dateRange))
      .populate('teacherId', 'name')
      .sort({ dayOfWeek: 1, startTimeSlot: 1 });

    res.json(schedules.map(await scheduleFormatter()));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create schedule - Invalidates schedule caches
router.post('/', authMiddleware, requireTimetableEditor, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;

      const {
        teacherId,
        batches: rawBatches,
        coTeachers: rawCoTeachers,
        ...scheduleData
      } = req.body;
    delete scheduleData.selectedStudents; // the form's name for `students`, never a field
      delete scheduleData.sourceCell;
      scheduleData.source = 'manual';
    const students = studentsFromBody(req.body);
    if (students !== undefined) scheduleData.students = students;
    const normalizedBatches = normalizeBatchList(rawBatches, scheduleData.batch);
    const primaryBatch = normalizedBatches[0] || '';

      // No room, or one of the institute's switched-on rooms. This used to be
      // left to the schema's `max: 11`, which is what made room 12 impossible.
    const { rooms: roomList } = await getScheduleRooms();
      const roomNumber = roomFromInput(
        scheduleData.roomNumber,
        bookableRoomNumbers(roomList),
      );
      if (roomNumber === 'rejected')
        return res.status(400).json({ error: ROOM_REJECTED_MESSAGE });
      if (roomNumber === null) delete scheduleData.roomNumber;
      else scheduleData.roomNumber = roomNumber;

      if (isBlank(scheduleData.subjectId)) delete scheduleData.subjectId;
      else {
        const subject = await resolveSubject(String(scheduleData.subjectId));
        if (!subject)
          return res.status(400).json({ error: UNKNOWN_SUBJECT_MESSAGE });
        scheduleData.subjectId = subject.id;
        scheduleData.subject = scheduleData.subject || subject.name;
    }

    // A dated (custom) class is on one IST day: `dateKey`, with `date` kept in
    // step for older readers. Accepts "YYYY-MM-DD" or an older client's
    // timestamp, read as the IST day it falls on.
    let dateKey: string | undefined;
    if (scheduleData.scheduleType === 'custom') {
      dateKey = parseDateInput(scheduleData.dateKey ?? scheduleData.date) ?? undefined;
      if (!dateKey) {
        return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required for a dated class' });
      }
      Object.assign(scheduleData, customDateFields(dateKey));
    } else {
      delete scheduleData.dateKey;
    }

    // Get teacher name for denormalization (try MongoDB first, then Firebase)
    let teacherName = '';
    if (teacherId) {
      teacherName = await resolveTeacherNameAndSync(teacherId);
    }
      const coTeachers = await withResolvedNames(
        coTeachersFromInput(rawCoTeachers, teacherId) ?? [],
      );

    // Check for conflicts (room + teacher double-booking, teacher leave) — shared helper
    const conflictResult = await checkScheduleConflict({
      scheduleType: scheduleData.scheduleType,
      startTimeSlot: scheduleData.startTimeSlot,
      endTimeSlot: scheduleData.endTimeSlot,
      dayOfWeek: scheduleData.dayOfWeek,
      dateKey,
        roomNumber,
      teacherId,
      teacherName,
        coTeachers,
      classLevel: scheduleData.classLevel,
      batch: primaryBatch,
      batches: normalizedBatches,
    });
    if (conflictResult.ok === false) {
      return res.status(conflictResult.status).json(conflictResult.body);
    }

    // For regular schedules: also check for clashes with future custom schedules
    // on the same day of week. Evaluated through the same rule engine, so the
    // combined-batch policy applies here too — a regular 11th B1 slot must not
    // be rejected by a custom 11th B2 session sharing its room.
    if (scheduleData.scheduleType === 'regular') {
      // Dated classes from today (IST) on that fall on this weekday (IST).
      const fromKey = todayKey();
      const weekday = Number(scheduleData.dayOfWeek);
      const futureCustomDocs = (
        await Schedule.find(
          andClauses(
            { ...tenantScope() },
            { isActive: true, scheduleType: 'custom' },
            customOnOrAfterClause(fromKey),
          ),
        )
          .select(`${CONFLICT_CANDIDATE_FIELDS} dateKey date`)
          .lean()
      ).filter((doc) => {
        const key = customRowDateKey(doc);
        return key !== null && key >= fromKey && weekdayOf(key) === weekday;
      });

      const { combined: slots } = await timeSlotsForOrg();

      const candidate: ScheduleSession = {
        classLevel: String(scheduleData.classLevel ?? ''),
        batch: primaryBatch,
        batches: normalizedBatches,
        startTimeSlot: scheduleData.startTimeSlot,
        endTimeSlot: resolveEndTimeSlot(slots, scheduleData.startTimeSlot, scheduleData.endTimeSlot),
          roomNumber,
          roomName: roomLabel(roomList, roomNumber),
        teacherId: teacherId ? String(teacherId) : undefined,
        teacherName,
          coTeachers,
      };

      for (const doc of futureCustomDocs) {
        const blocking = findSessionConflicts(candidate, [docToSession(slots, doc)]).find(
          (i) => i.severity !== 'info'
        );
        if (blocking) {
          const d = formatDateKey(customRowDateKey(doc) as string);
          return res.status(400).json({
            error: `${blocking.message} That is a custom class on ${d} — remove or reschedule it first.`,
          });
        }
      }
    }

    // Teacher-leave overlap for custom schedules is already covered by checkScheduleConflict above.

    const schedule = new Schedule({
      ...scheduleData,
      batch: primaryBatch,
      batches: normalizedBatches,
      teacherId,
      teacherName,
        coTeachers,
      createdBy: user.id
    });
    
    await schedule.save();
    
    // Send notifications
    const dayName = scheduleData.dayOfWeek !== undefined ? DAYS_OF_WEEK[scheduleData.dayOfWeek] : '';
    const { combined: labelSlots } = await timeSlotsForOrg();
    const timeLabel = labelSlots.find(t => t.start === scheduleData.startTimeSlot)?.label || scheduleData.startTimeSlot;
    
    const notificationTitle = `New Class: ${schedule.subject}`;
      const roomText =
        roomNumber === null ? '' : ` in ${roomLabel(roomList, roomNumber)}`;
    const notificationBody = schedule.scheduleType === 'regular'
          ? `${schedule.subject} class scheduled every ${dayName} at ${timeLabel}${roomText}`
          : `${schedule.subject} class on ${formatDateKey(dateKey as string)} at ${timeLabel}${roomText}`;
    
    // Notify students
    notifyScheduleAudienceByBatches(
      notificationTitle,
      notificationBody,
      schedule.classLevel,
      getScheduleBatches(schedule)
    ).catch(err => console.error('Schedule notification failed:', err));
    
    // Notify everyone teaching it
      for (const teacher of sessionTeachers({ teacherId, coTeachers })) {
      sendTeacherNotification(
          teacher.id,
        `New Class Assigned: ${schedule.subject}`,
        notificationBody
      ).catch(err => console.error('Teacher notification failed:', err));
    }
    
    res.status(201).json(schedule);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Update schedule - Invalidates schedule caches
router.put('/:scheduleId', authMiddleware, requireTimetableEditor, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
      const {
        teacherId,
        batches: rawBatches,
        coTeachers: rawCoTeachers,
        ...updateData
      } = req.body;
    delete updateData.selectedStudents; // the form's name for `students`, never a field
      // Where a class came from is a fact about its creation, not a field to edit.
      delete updateData.source;
      delete updateData.sourceCell;
    const students = studentsFromBody(req.body);
    if (students !== undefined) updateData.students = students;

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'batches') || Object.prototype.hasOwnProperty.call(req.body || {}, 'batch')) {
      const normalizedBatches = normalizeBatchList(rawBatches, updateData.batch);
      updateData.batches = normalizedBatches;
      updateData.batch = normalizedBatches[0] || '';
    }

    // Get teacher name if changed
    let resolvedTeacherName = '';
    if (teacherId) {
      resolvedTeacherName = await resolveTeacherNameAndSync(teacherId);
      updateData.teacherName = resolvedTeacherName || '';
      updateData.teacherId = teacherId;
    }

    // Fetch current document to fill in any fields not present in updateData
    const existing = await Schedule.findOne({ _id: req.params.scheduleId, ...tenantScope() });
    if (!existing) {
      return res.status(404).json({ error: 'Schedule not found' });
    }

    // A changed room must be a switched-on room; the room the class is ALREADY
    // in stays allowed, so editing a class's time does not fail just because
    // its room has since been switched off.
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'roomNumber')) {
      const { rooms: roomList } = await getScheduleRooms();
        const roomNumber = roomFromInput(
          updateData.roomNumber,
          bookableRoomNumbers(roomList, existing.roomNumber),
        );
        if (roomNumber === 'rejected')
          return res.status(400).json({ error: ROOM_REJECTED_MESSAGE });
        // Null is stored: the class no longer has a room.
      updateData.roomNumber = roomNumber;
    }

      if (Object.prototype.hasOwnProperty.call(updateData, 'subjectId')) {
        const subject = isBlank(updateData.subjectId)
          ? null
          : await resolveSubject(String(updateData.subjectId));
        if (!subject && !isBlank(updateData.subjectId))
          return res.status(400).json({ error: UNKNOWN_SUBJECT_MESSAGE });
        updateData.subjectId = subject ? subject.id : null;
      } else if (
        existing.subjectId &&
        updateData.subject !== undefined &&
        normalizeLabel(updateData.subject) !== normalizeLabel(existing.subject)
      ) {
        // The text now names another subject, so the link to the old one goes.
        updateData.subjectId = null;
      }

      // The other teachers: the list the edit sends, else the stored one — less
      // the person who has just become the main teacher.
      const givenCoTeachers = coTeachersFromInput(
        rawCoTeachers,
        teacherId || existing.teacherId,
      );
      if (givenCoTeachers)
        updateData.coTeachers = await withResolvedNames(givenCoTeachers);
      else if (teacherId && existing.coTeachers?.length) {
        updateData.coTeachers = coTeachersFromInput(
          coTeachersOf(existing),
          teacherId,
        );
      }

    const effectiveStart = updateData.startTimeSlot || existing.startTimeSlot;
    const effectiveType: string = updateData.scheduleType || existing.scheduleType;
    const effectiveDayOfWeek = updateData.dayOfWeek ?? existing.dayOfWeek;

    // A dated (custom) class's IST day: the one the update names (written as
    // `dateKey` with `date` in step — this is a query update, so the model's
    // hook does not run), else the row's own. A row that stops being dated
    // loses its `dateKey`.
    let effectiveDateKey: string | undefined;
    if (effectiveType === 'custom') {
      const named = updateData.dateKey ?? updateData.date;
      if (named !== undefined && named !== null && named !== '') {
        const key = parseDateInput(named);
        if (!key) {
          return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required for a dated class' });
        }
        Object.assign(updateData, customDateFields(key));
        effectiveDateKey = key;
      } else {
        effectiveDateKey = customRowDateKey(existing) ?? undefined;
      }
    } else {
      delete updateData.dateKey;
      if (existing.dateKey) updateData.$unset = { dateKey: 1 };
    }
      const effectiveRoom =
        updateData.roomNumber === undefined
          ? (existing.roomNumber ?? null)
          : updateData.roomNumber;
    const effectiveTeacherId = teacherId || existing.teacherId;
    const effectiveEnd = updateData.endTimeSlot || existing.endTimeSlot;
    const effectiveClassLevel = updateData.classLevel ?? existing.classLevel;
    const effectiveBatches =
      updateData.batches ?? (Array.isArray(existing.batches) ? existing.batches : undefined);
    const effectiveBatch = updateData.batch ?? existing.batch;

    // Conflict check (room + teacher double-booking, teacher leave) — exclude self, shared helper.
    // Note: this now also enforces the teacher-leave check for custom schedules, which PUT
    // previously lacked (POST already had it) — an intentional fix, not just a refactor.
    const conflictResult = await checkScheduleConflict(
      {
        scheduleType: effectiveType as 'regular' | 'custom',
        startTimeSlot: effectiveStart,
        endTimeSlot: effectiveEnd,
        dayOfWeek: effectiveDayOfWeek,
        dateKey: effectiveDateKey,
        roomNumber: effectiveRoom,
        teacherId: effectiveTeacherId,
        teacherName: resolvedTeacherName || existing.teacherName,
          coTeachers: updateData.coTeachers ?? coTeachersOf(existing),
        classLevel: effectiveClassLevel,
        batch: effectiveBatch,
        batches: effectiveBatches,
      },
      { excludeId: req.params.scheduleId }
    );
    if (conflictResult.ok === false) {
      return res.status(conflictResult.status).json(conflictResult.body);
    }

    const schedule = await Schedule.findOneAndUpdate(
      { _id: req.params.scheduleId, ...tenantScope() },
      updateData,
      { new: true }
    );

    if (!schedule) {
      return res.status(404).json({ error: 'Schedule not found' });
    }
    
    // Send update notification
    notifyScheduleAudienceByBatches(
      `Schedule Updated: ${schedule.subject}`,
      'Class schedule has been updated. Please check the timetable for details.',
      schedule.classLevel,
      getScheduleBatches(schedule)
    ).catch(err => console.error('Update notification failed:', err));
    
    res.json(schedule);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Delete schedule - Invalidates schedule caches
/**
 * Clear every class scheduled for ONE date. Silently.
 *
 * ── Why this is its own route ───────────────────────────────────────────────
 * Deleting twenty-odd sessions one at a time fires twenty-odd "Class
 * Cancelled" pushes at every affected student, for a day that is usually being
 * cleared precisely because it was entered wrong — a bad photo import, a
 * duplicated day. The notification is the problem, not a side effect of it, so
 * this route sends NONE. That is the whole reason it exists rather than the UI
 * looping over `DELETE /:scheduleId`.
 *
 * ── What it touches, and what it deliberately does not ──────────────────────
 * CUSTOM sessions on that date only. A regular slot is a WEEKLY commitment that
 * merely happens to fall on the date being cleared; retiring it here would
 * silently cancel every future Tuesday because one Tuesday was wrong. Weekly
 * slots are ended from their own row, where the consequence is visible.
 *
 * ── Retire, not erase ───────────────────────────────────────────────────────
 * Same rule as the single delete: rows are deactivated, not dropped, so a day
 * that genuinely ran stays in the history every report reads. Every live view
 * filters `isActive`, and so does conflict validation — so a cleared date is
 * immediately free to re-import, which is the common next step. `?hard=true`
 * erases instead, for a day that never ran and should leave no trace.
 */
router.delete('/date/:date', authMiddleware, requireTimetableEditor, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;

    const date = String(req.params.date || '').trim();
    if (!isDateKey(date)) {
      return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required' });
    }

    const hard = String(req.query.hard || '') === 'true';
    // Every custom row on that IST day — by `dateKey`, and by `date` for rows
    // written before it existed (which an exact `date` match used to miss when
    // they carried a time of day).
    const scope = andClauses(
      {
        ...tenantScope(),
        scheduleType: 'custom' as const,
        ...(hard ? {} : { isActive: true }),
      },
      customDateClause(date),
    );

    if (hard) {
      const result = await Schedule.deleteMany(scope);
      console.log(`[schedule] ${user.id} hard-cleared ${result.deletedCount ?? 0} custom session(s) on ${date}`);
      return res.json({ success: true, cleared: result.deletedCount ?? 0, date, mode: 'deleted' });
    }

    const result = await Schedule.updateMany(scope, { $set: { isActive: false } });
    const cleared = result.modifiedCount ?? 0;
    console.log(`[schedule] ${user.id} cleared ${cleared} custom session(s) on ${date} (no notifications sent)`);

    // No notification, by design. See the header.
    res.json({ success: true, cleared, date, mode: 'deactivated' });
  } catch (error: any) {
    console.error('[schedule] clear-date failed:', error);
    res.status(500).json({ error: error.message });
  }
});

router.delete('/:scheduleId', authMiddleware, requireTimetableEditor, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    const schedule = await Schedule.findOne({ _id: req.params.scheduleId, ...tenantScope() });
    if (!schedule) {
      return res.status(404).json({ error: 'Schedule not found' });
    }

    // ── Retire, don't erase ───────────────────────────────────────────────
    // A weekly slot that has been running for months is not undone by being
    // removed today. Hard-deleting it erased every past occurrence from every
    // historical report — a class that was genuinely taught in July silently
    // stopped having been scheduled. So the default is retirement: the row is
    // deactivated and given an end date, which keeps it out of every live view
    // (they all filter `isActive`) while leaving history intact.
    //
    // `effectiveTo` defaults to TODAY rather than yesterday: on the day of
    // removal we cannot know whether the class had already run. Keeping it
    // risks one explainable "uncovered class" flag that the timeline makes
    // obvious; dropping it would silently delete a lesson the teacher taught
    // this morning. Callers who know better can pass an explicit date.
    //
    // `?hard=true` is the escape hatch for a row created in error, which never
    // ran and should not appear in any report.
    const hard = String(req.query.hard || '') === 'true';
    if (hard) {
      await Schedule.findOneAndDelete({ _id: req.params.scheduleId, ...tenantScope() });
    } else {
      // The last instant of that IST day (today in IST by default), whatever
      // timezone the server runs in.
      const requested = String(req.query.effectiveTo || '').trim();
      const endDate = istEndOfDay(isDateKey(requested) ? requested : todayKey());

      schedule.isActive = false;
      // Custom sessions carry their own single date; an end date on them would
      // be noise, and a session removed before its date should simply not count.
      if (schedule.scheduleType === 'regular') {
        schedule.effectiveTo = endDate;
      }
      await schedule.save();
    }

    // Notify about cancellation
    notifyScheduleAudienceByBatches(
      `Class Cancelled: ${schedule.subject}`,
      `The ${schedule.subject} class has been cancelled.`,
      schedule.classLevel,
      getScheduleBatches(schedule)
    ).catch(err => console.error('Cancel notification failed:', err));
    
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================
// SCHEDULE IMAGE IMPORT (AI extraction → review → bulk save)
// ========================
//
// Flow: POST /extract-image (vision read, nothing persisted) → admin reviews/edits
// client-side, calling POST /bulk/validate as they go → POST /bulk (re-validates,
// then Schedule.insertMany + one consolidated notification per affected batch/teacher).
// The existing single-entry POST/PUT above are completely untouched by this section.

const scheduleImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
  fileFilter: (_req: any, file: any, cb: any) => {
    const okTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
    if (okTypes.includes(file.mimetype)) return cb(null, true);
    return cb(new Error('Only image files (PNG/JPEG/WEBP) are allowed'));
  },
});

// The extraction itself (prompt, vision call, structural validation) lives in
// services/schedule/scheduleExtractionService.ts.

// Extract entries from an uploaded schedule photo. Nothing is written to Mongo here.
router.post(
  '/extract-image',
  authMiddleware,
  requireTimetableEditor,
  requireAiPolicySwitch('timetable'),
  aiLimiter,
  uploadLimiter,
  // ── Why the upload middleware is wrapped ──────────────────────────────
  // multer consumes the request STREAM and resumes the chain from the
  // socket's async context, where the AsyncLocalStorage tenant context no
  // longer exists — so without this the handler below runs with no
  // organization and `putTenantFile` refuses the write. `uploadLimiter`
  // ahead of it does the same thing through its Redis socket. The wrapper
  // re-enters the context stashed by `tenantContextMiddleware`, which is the
  // same verified context the request started in — nothing is re-derived and
  // nothing client-supplied is consulted.
  preservingTenantContext(scheduleImageUpload.single('image')),
  async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No image uploaded' });
      }

      // Background job requested (?async=1 or async=true in the form): the
      // photo is staged and a persistent job answers later. If it cannot be
      // staged, the request is served synchronously exactly as before.
      if (wantsAsync(req)) {
        const accepted = await startTimetableJob({
          ownerId: String((req as any).user?.id || (req as any).user?._id || ''),
          orgId: currentOrgId(),
          buffer: req.file.buffer,
          mimeType: req.file.mimetype,
          originalName: req.file.originalname,
          dateHint: req.body?.dateHint,
          idempotencyKey: req.get('Idempotency-Key') || undefined,
        });
        if (accepted) {
          res.setHeader('Location', `/api/schedule/extract-jobs/${accepted.view.jobId}`);
          return res.status(accepted.created ? 202 : 200).json({ success: true, ...accepted.view });
        }
      }

      res.json(await extractScheduleFromImage({
        buffer: req.file.buffer,
        mimeType: req.file.mimetype,
        dateHint: req.body?.dateHint,
      }));
    } catch (error: any) {
      if (error instanceof ScheduleExtractionError) return res.status(error.status).json(error.body);
      if (error instanceof JobRejected) return res.status(error.status).json({ error: error.message, code: error.code });
      console.error('[schedule/extract-image] error:', error);
      res.status(500).json({ error: 'Failed to process the uploaded schedule image.' });
    }
  }
);

// The background form of /extract-image (?async=1). The owner polls until
// `jobState` is completed (the `result` is exactly the synchronous response)
// or failed/cancelled (`error.message` is what to show).
router.get(
  '/extract-jobs/:jobId',
  authMiddleware,
  requireTimetableEditor,
  async (req: Request, res: Response) => {
    try {
      const view = await getTimetableJob(req.params.jobId, String((req as any).user?.id || (req as any).user?._id || ''));
      if (!view) return res.status(404).json({ error: 'No such extraction job.' });
      res.json({ success: true, ...view });
    } catch (error) {
      console.error('[schedule/extract-jobs] read failed:', error);
      res.status(500).json({ error: 'Failed to read the extraction job.' });
    }
  },
);

// Cancel: a waiting job is removed; a running one stops after its current AI call.
router.delete(
  '/extract-jobs/:jobId',
  authMiddleware,
  requireTimetableEditor,
  async (req: Request, res: Response) => {
    try {
      const view = await cancelTimetableJob(req.params.jobId, String((req as any).user?.id || (req as any).user?._id || ''));
      if (!view) return res.status(404).json({ error: 'No such extraction job.' });
      res.json({ success: true, ...view });
    } catch (error) {
      console.error('[schedule/extract-jobs] cancel failed:', error);
      res.status(500).json({ error: 'Failed to cancel the extraction job.' });
    }
  },
);

// ========================
// SCHEDULE EXCEL IMPORT (.xlsx → review → the same bulk save)
// ========================

const WORKBOOK_MAX_BYTES = 10 * 1024 * 1024; // 10MB

const scheduleWorkbookUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: WORKBOOK_MAX_BYTES, files: 1 },
  // The name here, the content in the reader (assertXlsxContent). The type a
  // browser sends is not checked: for .xlsx it depends on what is installed.
  fileFilter: (_req, file, cb) =>
    /\.xlsx$/i.test(String(file.originalname || ''))
      ? cb(null, true)
      : cb(
          new SheetReadError(
            'NOT_XLSX',
            'Only Excel workbooks (.xlsx) can be imported here.',
          ),
        ),
});

/** The upload, with a refusal answered in the words the admin should read. */
function receiveScheduleWorkbook(
  req: Request,
  res: Response,
  next: (err?: unknown) => void,
) {
  scheduleWorkbookUpload.single('file')(req, res, (error: unknown) => {
    if (!error) return next();
    if (error instanceof SheetReadError) {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    if (
      error instanceof multer.MulterError &&
      error.code === 'LIMIT_FILE_SIZE'
    ) {
      return res.status(413).json({
        error:
          'This workbook is larger than 10 MB. Copy the day’s tab into a new workbook and upload that.',
        code: 'FILE_TOO_LARGE',
      });
    }
    console.error('[schedule/import-excel] upload failed:', error);
    return res
      .status(400)
      .json({ error: 'The upload was interrupted. Please try again.' });
  });
}

/**
 * Read the day's workbook for the review screen. Nothing is saved, and no AI is
 * involved: the rows come from the sheet's own text, so this answers at once.
 *
 *   file  the .xlsx
 *   date  the day to import, "YYYY-MM-DD" (today in IST when left out)
 *   tab   the tab to read, once the admin has had to pick one
 *
 * Answers `status: 'choose-tab'` with the tabs when the date does not settle it,
 * else `status: 'ready'` with the rows, what is open on each (`issues`, the same
 * checks the save runs) and the tab as a table.
 */
router.post(
  '/import-excel',
  authMiddleware,
  requireTimetableEditor,
  uploadLimiter,
  preservingTenantContext(receiveScheduleWorkbook),
  async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No workbook uploaded' });
      }
      const date = String(req.body?.date ?? '').trim() || todayKey();
      if (!isDateKey(date)) {
        return res
          .status(400)
          .json({ error: 'A valid schedule date (YYYY-MM-DD) is required.' });
      }
      const tab =
        typeof req.body?.tab === 'string' && req.body.tab
          ? req.body.tab
          : undefined;

      const result = await importScheduleWorkbook({
        buffer: req.file.buffer,
        dateKey: date,
        tab,
      });
      if (result.status === 'choose-tab') return res.json(result);

      const { issues } = await validateBulkEntries(date, result.entries, {
        source: 'excel',
      });
      const open = new Set(
        issues
          .filter((i) => i.tempId && i.severity !== 'info')
          .map((i) => i.tempId),
      );
      res.json({
        ...result,
        issues,
        summary: {
          ...result.summary,
          needsReview: open.size,
          resolved: result.entries.length - open.size,
        },
      });
    } catch (error: unknown) {
      if (error instanceof SheetReadError) {
        const status =
          error.code === 'FILE_UNREADABLE' || error.code === 'NO_SCHEDULE_FOUND'
            ? 422
            : 400;
        return res
          .status(status)
          .json({ error: error.message, code: error.code });
      }
      console.error('[schedule/import-excel] error:', error);
      res.status(500).json({ error: 'Failed to read the uploaded workbook.' });
    }
  },
);

/**
 * The batches an incoming review-screen entry names, normalized.
 *
 * Accepts both shapes: `batches: []` from the multi-select, and the older
 * single `batch`. Deduped, blanks dropped, order preserved — the first survives
 * into `Schedule.batch` for the many queries that still read it.
 */
function entryBatches(entry: any): string[] {
  const raw = [
    ...(Array.isArray(entry?.batches) ? entry.batches : []),
    entry?.batch,
  ];
  return Array.from(
    new Set(raw.map((b) => String(b ?? '').trim()).filter(Boolean)),
  );
}

/** Re-exported shape for the bulk routes; the engine owns the definition. */
type BulkValidationIssue = ValidationIssue;

/**
 * Shared by /bulk/validate (dry-run) and /bulk (commit). This function now only
 * marshals data — every rule, including the institute's combined-batch policy,
 * is evaluated by scheduleValidator against schedulePolicy. Rows of the Excel
 * import also go through sheetRowChecks: unlike a photo, a sheet has no
 * uncertain text, so a name it uses that matches nothing is an error.
 */
async function validateBulkEntries(
  date: unknown,
  entries: unknown,
  options: {
    bookable?: ReadonlySet<number>;
    /** 'excel': the rows came from the daily sheet, which is checked more strictly. */
    source?: unknown;
  } = {},
): Promise<{
  valid: boolean;
  issues: BulkValidationIssue[];
  batchRules?: Record<string, string[]>;
}> {
  const issues: BulkValidationIssue[] = [];
  // The institute's switched-on rooms — the same set the commit uses — and
  // their names, so a clash reads "Hall A is already used…".
  const roomList = (await getScheduleRooms()).rooms;
  const rooms = options.bookable ?? bookableRoomNumbers(roomList);
  const fromSheet = options.source === 'excel';
  // An IST calendar day, written exactly "YYYY-MM-DD" (and a real date).
  const dateStr = typeof date === 'string' ? date.trim() : '';

  if (!isDateKey(dateStr)) {
    issues.push({ severity: 'error', rule: 'dateRequired', message: 'A valid schedule date (YYYY-MM-DD) is required.' });
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    issues.push({ severity: 'error', rule: 'entriesRequired', message: 'At least one schedule entry is required.' });
    return { valid: false, issues };
  }

  const sessions: ScheduleSession[] = (entries as any[]).map((entry) => {
    const room = roomFromInput(entry?.roomNumber, rooms);
    return {
      tempId: entry?.tempId,
      classLevel: String(entry?.classLevel ?? ''),
      batch: String(entry?.batch ?? ''),
      batches: Array.isArray(entry?.batches) ? entry.batches : undefined,
      startTimeSlot: isValidTimeString(entry?.startTimeSlot)
        ? entry.startTimeSlot
        : '',
      endTimeSlot: isValidTimeString(entry?.endTimeSlot)
        ? entry.endTimeSlot
        : '',
      roomNumber: room === 'rejected' ? null : room,
      // A room that is not on the list is not the same as no room at all.
      roomRejected: room === 'rejected',
      roomName: roomLabel(roomList, entry?.roomNumber),
      teacherId: entry?.teacherId || undefined,
      teacherName: entry?.teacherName || undefined,
      coTeachers: coTeachersFromInput(entry?.coTeachers, entry?.teacherId),
      type: entry?.type === 'exam' ? 'exam' : 'class',
      needsReview: !fromSheet && !!entry?.needsReview,
      ...(fromSheet
        ? {
            sourceCell:
              typeof entry?.sourceCell === 'string'
                ? entry.sourceCell
                : undefined,
            roomText: unknownRoomText(entry ?? {}),
          }
        : {}),
    };
  });

  // Existing CUSTOM schedules for this date, fetched once so every entry is
  // compared against an identical DB snapshot (no mid-batch drift) and so the
  // whole check is one query rather than one per row.
  // Matched on the IST day (`dateKey`, or `date` for older rows), not an exact
  // `date`, which missed rows saved with a time of day.
  let existing: ScheduleSession[] = [];
  if (isDateKey(dateStr)) {
    const existingDocs = await Schedule.find(
      andClauses({ ...tenantScope() }, { scheduleType: 'custom', isActive: true }, customDateClause(dateStr)),
    )
      .select(CONFLICT_CANDIDATE_FIELDS)
      .lean();
    const { combined: validationSlots } = await timeSlotsForOrg();
    existing = existingDocs.map((doc) => docToSession(validationSlots, doc));
  }

  const sheetIssues = fromSheet
    ? checkSheetRows((entries as any[]).map((entry) => entry ?? {}))
    : [];
  issues.push(
    // "Kept as free text" is true of the other imports; a sheet row's batch is
    // settled before it can be saved.
    ...validateSessionSet(sessions, existing).filter(
      (i) => !(fromSheet && i.rule === 'missingBatch'),
    ),
    ...sheetIssues,
  );

  // Saving adds classes and replaces none, so a corrected sheet uploaded again
  // would leave the day with both versions.
  const alreadySaved = existing.filter((session) => session.classLevel).length;
  if (fromSheet && alreadySaved) {
    issues.push({
      severity: 'warning',
      rule: 'dayHasClasses',
      message:
        `This day already has ${alreadySaved} saved ${alreadySaved === 1 ? 'class' : 'classes'}. ` +
        'Saving adds these to them. To replace them, use Clear Day first.',
    });
  }

  // ── Batch identity, checked against the organization's own records ───────
  // The review screen refuses to submit an unresolved entry, but a client
  // check is a convenience, not a control: this endpoint accepts whatever JSON
  // it is posted. This is what actually makes "the timetable image is not the
  // batch master" true — a name that is not one of the organization's existing
  // batches for that class cannot be written, whatever the caller sends.
  //
  // Skipped without an organization context, where there is no authoritative
  // list to check against; the tenancy layer already refuses the write itself.
  // The Excel import always has that list: it refuses to run where it has none.
  let batchRules: Record<string, string[]> | undefined;
  if (currentOrgId() || fromSheet) {
    ({ batchRules } = await getStudentBatchConfigFromDatabase());
    // Already said for these rows, in the sheet's own words.
    const said = new Set(
      sheetIssues.filter((i) => i.rule === 'unknownBatch').map((i) => i.tempId),
    );
    issues.push(
      ...checkEntryBatches(entries as any[], batchRules).filter(
        (i) => !(i.rule === 'batchSelectionRequired' && said.has(i.tempId)),
      ),
    );
  }

  return { valid: !hasBlockingIssue(issues), issues, batchRules };
}

// Dry-run validation, called live as the admin edits the review screen. Never writes.
router.post('/bulk/validate', authMiddleware, requireTimetableEditor, async (req: Request, res: Response) => {
  try {
    const { date, entries, source } = req.body || {};
    const { valid, issues } = await validateBulkEntries(date, entries, { source });
    res.json({ valid, issues });
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Validation failed' });
  }
});

// Confirm & Save Schedule — the only place a bulk import actually writes to Mongo.
router.post('/bulk', authMiddleware, requireTimetableEditor, invalidateCacheOn(['schedule']), async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
      const { date, entries, source } = req.body || {};

    // Resolved once and handed to both the check and the write, so the rooms
    // validated are exactly the rooms saved.
    const bookable = bookableRoomNumbers((await getScheduleRooms()).rooms);
    const validation = await validateBulkEntries(date, entries, { bookable, source });
    if (!validation.valid) {
      return res.status(400).json({ error: 'Validation failed', issues: validation.issues });
    }

    // Validated above as a real "YYYY-MM-DD" IST day.
    const dateKey = String(date).trim();
    const dateFields = customDateFields(dateKey);

      // Only subjects this organization has; a link to anything else is dropped,
      // the subject's text is kept either way.
      const subjectIds = new Set<string>();
      for (const id of new Set(
        (entries as any[])
          .map((entry) => String(entry.subjectId || ''))
          .filter(Boolean),
      )) {
        if (await resolveSubject(id)) subjectIds.add(id);
      }

    const docs = (entries as any[]).map((entry) => {
        // As the organization spells them: a class saved under any other spelling
        // is one its students would never be shown.
        const allowed =
          validation.batchRules?.[String(entry.classLevel ?? '').trim()] ?? [];
        const batches = Array.from(
          new Set(
            entryBatches(entry).map(
              (name) => matchBatchName(name, allowed) ?? name,
            ),
          ),
        );
        const notes = String(entry.notes ?? entry.note ?? '')
          .trim()
          .slice(0, 500);
      return {
          scheduleType: 'custom' as const,
          // A test is an exam; everything else on the sheet is a class.
          type: entry.type === 'exam' ? ('exam' as const) : ('class' as const),
          // `dateKey` is what every reader matches; `date` (UTC midnight of the
          // same day) is kept for readers not yet moved to it.
          dateKey: dateFields.dateKey,
          date: dateFields.date,
          subject:
            (entry.subject && String(entry.subject).trim()) ||
            `Class ${entry.classLevel}${batches[0] ? ' · ' + batches[0] : ''}`,
          ...(subjectIds.has(String(entry.subjectId))
            ? { subjectId: String(entry.subjectId) }
            : {}),
          classLevel: entry.classLevel,
          // ── A session may belong to SEVERAL batches ────────────────────────
          // `batches` is the real audience; `batch` is kept as its first element
          // because a great deal of existing code still queries the single field.
          // Both are matched on read — `applyBatchFilter` and
          // `buildStudentClassAudienceClause` already `$or` across the two — so a
          // combined session reaches every selected batch's students.
          batch: batches[0] || '',
          batches,
          startTimeSlot: entry.startTimeSlot,
          endTimeSlot: entry.endTimeSlot,
          // Absent when the row has no room: a room that was named but is not on
          // the list was refused by validateBulkEntries above.
          roomNumber: clampRoomNumber(entry.roomNumber, bookable) ?? undefined,
          teacherId: entry.teacherId || undefined,
          teacherName: entry.teacherName || undefined,
          coTeachers:
            coTeachersFromInput(entry.coTeachers, entry.teacherId) ?? [],
          notes: notes || undefined,
          source: source === 'excel' ? ('excel' as const) : ('photo' as const),
          sourceCell:
            typeof entry.sourceCell === 'string'
              ? entry.sourceCell.slice(0, 80)
              : undefined,
          createdBy: user.id,
          isActive: true,
      };
    });

    const created = await Schedule.insertMany(docs);

    // One consolidated push per affected batch, and one per affected teacher — never
    // one per row (a day's import can be 20-30+ rows). Fire-and-forget, same convention
    // as the existing single-entry POST/PUT/DELETE routes above.
    const byBatch = new Map<string, { classLevel: string; batch: string; count: number }>();
    const byTeacher = new Map<string, { teacherName: string; count: number }>();

    for (const doc of created) {
      // Every batch the session belongs to, not just the first. Keying on
      // `doc.batch` alone meant the second batch of a combined session was
      // never told its class had been scheduled.
      const docBatches = getScheduleBatches(doc);
      for (const batch of docBatches.length ? docBatches : ['']) {
        const batchKey = `${doc.classLevel}|${batch}`;
        const batchGroup = byBatch.get(batchKey);
        if (batchGroup) batchGroup.count += 1;
        else byBatch.set(batchKey, { classLevel: doc.classLevel, batch, count: 1 });
      }

        for (const teacher of sessionTeachers(doc)) {
          const teacherGroup = byTeacher.get(teacher.id);
        if (teacherGroup) teacherGroup.count += 1;
          else
            byTeacher.set(teacher.id, {
              teacherName: teacher.name || 'Teacher',
              count: 1,
            });
      }
    }

    const dateLabel = formatDateKey(dateKey);

    byBatch.forEach((group) => {
      notifyScheduleAudienceByBatches(
        'Schedule Updated',
        `${group.count} class${group.count > 1 ? 'es' : ''} scheduled for you on ${dateLabel}.`,
        group.classLevel,
        group.batch ? [group.batch] : []
      ).catch((err) => console.error('Bulk schedule notification failed:', err));
    });
    byTeacher.forEach((info, teacherId) => {
      sendTeacherNotification(
        teacherId,
        'Schedule Updated',
        `You have ${info.count} class${info.count > 1 ? 'es' : ''} on ${dateLabel}.`
      ).catch((err) => console.error('Bulk teacher notification failed:', err));
    });

    res.status(201).json({
      created,
      counts: {
        created: created.length,
        studentsNotified: byBatch.size,
        teachersNotified: byTeacher.size,
      },
    });
  } catch (error: any) {
    console.error('[schedule/bulk] error:', error);
    res.status(500).json({ error: error.message || 'Failed to save schedule' });
  }
});

export default router;
