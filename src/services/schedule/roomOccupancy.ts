/**
 * Room occupancy for one date — which room holds which class, and when.
 *
 * Sessions are loaded with the SAME rules as the staffroom view
 * (staffAvailability.ts): weekly classes for that weekday inside their validity
 * window, plus that date's custom classes. So the room report and the staffroom
 * never disagree about what is happening on a day.
 *
 * Within a room:
 *   - one class's batches sitting together (a combined session, per the
 *     schedule policy) is ONE occupancy carrying every batch;
 *   - the same session seen twice (a weekly row and an identical custom row)
 *     counts once;
 *   - anything else that overlaps is a CLASH — flagged, never hidden.
 *
 * The payload is slot-agnostic. Occupied / vacant per time slot is drawn by the
 * client against whichever slot set the admin is viewing.
 */
import type { ScheduleRoom } from '../../core/config/scheduleRooms';
import { getScheduleRooms } from '../../core/config/scheduleRooms';
import { timeToMinutes, toYMD } from '../dailyHoursService';
import { getSchedulePolicy, type SchedulePolicy } from './schedulePolicy';
import { type ScheduleSession, isCombinedBatchSession, isSameSession } from './scheduleValidator';

export interface OccupancySession {
  /** Every schedule id this occupancy stands for (several when combined). */
  ids: string[];
  /** Null when the class has no usable room; the client lists those apart. */
  roomNumber: number | null;
  start: string;
  end: string;
  subject: string;
  kind: 'class' | 'exam' | 'event';
  classLevel: string;
  batches: string[];
  teacherName: string;
  scheduleType: 'regular' | 'custom';
  /** Overlaps another, different class in the same room. */
  clash: boolean;
}

export interface RoomOccupancy {
  date: string;
  dayOfWeek: number;
  holiday: { name: string; type: string } | null;
  rooms: ScheduleRoom[];
  sessions: OccupancySession[];
  generatedAt: string;
}

const PLACEHOLDER_NAMES = new Set(['', 'tba', 'tbd', 'n/a', 'na', 'none', '-']);

function clean(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Start/end for a row; a missing or backwards end becomes a one-hour block, as in the staffroom. */
function windowOf(doc: any): { start: string; end: string } | null {
  const s = timeToMinutes(typeof doc?.startTimeSlot === 'string' ? doc.startTimeSlot : null);
  if (s === null) return null;
  const e = timeToMinutes(typeof doc?.endTimeSlot === 'string' ? doc.endTimeSlot : null);
  if (e !== null && e > s) return { start: hhmm(s), end: hhmm(e) };
  return { start: hhmm(s), end: hhmm(Math.min(s + 60, 23 * 60 + 59)) };
}

function batchesOf(doc: any): string[] {
  const list = (Array.isArray(doc?.batches) ? doc.batches : []).map(clean).filter(Boolean);
  if (!list.length && clean(doc?.batch)) list.push(clean(doc.batch));
  return Array.from(new Set(list));
}

function overlaps(a: { start: string; end: string }, b: { start: string; end: string }): boolean {
  return a.start < b.end && b.start < a.end;
}

function asRuleSession(s: OccupancySession): ScheduleSession {
  return {
    classLevel: s.classLevel,
    batch: s.batches[0],
    batches: s.batches,
    startTimeSlot: s.start,
    endTimeSlot: s.end,
    roomNumber: s.roomNumber,
    teacherName: s.teacherName,
  };
}

/** Pure: the occupancy payload from already-loaded rows. */
export function assembleRoomOccupancy(input: {
  dateKey: string;
  dayOfWeek: number;
  rooms: ScheduleRoom[];
  schedules: any[];
  holidays?: { name?: string; type?: string }[];
  policy?: SchedulePolicy;
}): Omit<RoomOccupancy, 'generatedAt'> {
  const policy = input.policy ?? getSchedulePolicy();

  const raw: OccupancySession[] = [];
  for (const doc of input.schedules) {
    const type = String(doc?.type || 'class');
    if (type === 'holiday') continue; // a holiday marker occupies no room
    const window = windowOf(doc);
    if (!window) continue;
    const room = Number(doc?.roomNumber);
    const teacher = clean(doc?.teacherName);
    raw.push({
      ids: [String(doc?._id ?? '')].filter(Boolean),
      roomNumber: Number.isInteger(room) && room >= 1 ? room : null,
      start: window.start,
      end: window.end,
      subject: clean(doc?.subject) || clean(doc?.title) || 'Class',
      kind: type === 'exam' || type === 'event' ? type : 'class',
      classLevel: clean(String(doc?.classLevel ?? '')),
      batches: batchesOf(doc),
      teacherName: PLACEHOLDER_NAMES.has(teacher.toLowerCase()) ? 'TBA' : teacher,
      scheduleType: doc?.scheduleType === 'custom' ? 'custom' : 'regular',
      clash: false,
    });
  }

  // ── Merge within a room ───────────────────────────────────────────────────
  // Custom rows first, so a custom copy of a weekly class wins the merge and
  // the occupancy shows as the day's actual (custom) entry.
  raw.sort((a, b) => (a.scheduleType === b.scheduleType ? 0 : a.scheduleType === 'custom' ? -1 : 1));
  const merged: OccupancySession[] = [];
  for (const session of raw) {
    const twin =
      session.roomNumber === null
        ? undefined
        : merged.find((m) => {
            if (m.roomNumber !== session.roomNumber) return false;
            if (m.start !== session.start || m.end !== session.end) return false;
            const a = asRuleSession(m);
            const b = asRuleSession(session);
            return isSameSession(a, b) || isCombinedBatchSession(a, b, policy);
          });
    if (!twin) {
      merged.push({ ...session, batches: [...session.batches], ids: [...session.ids] });
      continue;
    }
    for (const id of session.ids) if (!twin.ids.includes(id)) twin.ids.push(id);
    for (const b of session.batches) if (!twin.batches.includes(b)) twin.batches.push(b);
    if (twin.teacherName === 'TBA' && session.teacherName !== 'TBA') twin.teacherName = session.teacherName;
  }

  // ── Clashes: two different occupancies overlapping in one room ────────────
  for (let i = 0; i < merged.length; i += 1) {
    for (let j = i + 1; j < merged.length; j += 1) {
      const a = merged[i];
      const b = merged[j];
      if (a.roomNumber === null || a.roomNumber !== b.roomNumber) continue;
      if (overlaps(a, b)) {
        a.clash = true;
        b.clash = true;
      }
    }
  }

  merged.sort(
    (a, b) =>
      (a.roomNumber ?? Number.MAX_SAFE_INTEGER) - (b.roomNumber ?? Number.MAX_SAFE_INTEGER) ||
      a.start.localeCompare(b.start) ||
      a.end.localeCompare(b.end),
  );

  const holiday = (input.holidays ?? []).find((h) => clean(h?.name) || clean(h?.type));
  return {
    date: input.dateKey,
    dayOfWeek: input.dayOfWeek,
    holiday: holiday ? { name: clean(holiday.name) || 'Holiday', type: clean(holiday.type) || 'holiday' } : null,
    rooms: input.rooms,
    sessions: merged,
  };
}

/** Load and assemble the occupancy for one local date, in this organization. */
export async function loadRoomOccupancy(day: { dateKey: string; start: Date; end: Date }): Promise<RoomOccupancy> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Schedule = require('../../models/Schedule').default;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Holiday = require('../../models/Holiday').default;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { tenantScope } = require('../../core/tenancy');

  const scope = tenantScope();
  const { dateKey, start, end } = day;
  const dayOfWeek = start.getDay();
  const fields =
    'title type subject classLevel batch batches roomNumber startTimeSlot endTimeSlot teacherName scheduleType effectiveFrom effectiveTo';

  const [roomList, regular, custom, holidays] = await Promise.all([
    getScheduleRooms(),
    Schedule.find({ ...scope, scheduleType: 'regular', dayOfWeek, isActive: true }).select(fields).lean(),
    Schedule.find({ ...scope, scheduleType: 'custom', date: { $gte: start, $lte: end }, isActive: true })
      .select(fields)
      .lean(),
    Holiday.find({ ...scope, date: { $gte: start, $lte: end } }).select('type name').lean(),
  ]);

  // The staffroom's rule: an explicit validity window is honoured; createdAt is
  // never used as a start (re-uploading a timetable must not blank past days).
  const applies = (doc: any) => {
    if (doc.effectiveFrom && toYMD(doc.effectiveFrom) > dateKey) return false;
    if (doc.effectiveTo && toYMD(doc.effectiveTo) < dateKey) return false;
    return true;
  };

  const assembled = assembleRoomOccupancy({
    dateKey,
    dayOfWeek,
    rooms: roomList.rooms,
    schedules: [...regular.filter(applies), ...custom],
    holidays,
  });
  return { ...assembled, generatedAt: new Date().toISOString() };
}
