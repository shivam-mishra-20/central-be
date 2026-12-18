/**
 * Schedule rooms, per organization — the rooms a class can be timetabled into.
 *
 * ── Identity: a permanent number, an editable name ──────────────────────────
 * `Schedule.roomNumber` has always been a NUMBER, and every consumer of it (the
 * apps, the website, notifications, the staffroom, EOD) reads it as one. So a
 * room keeps a permanent number for life and carries a separate, editable name:
 *
 *   - Renaming "Room 4" to "Physics Lab" changes the name only. Every class
 *     already booked into room 4 follows it, with no data migration.
 *   - A new room takes the next unused number (12, 13, …). A number is never
 *     handed out twice, even after its room is removed, so an old class can
 *     never be relabelled as a different room.
 *   - A room that still has classes cannot be removed — only switched off,
 *     which hides it from the pickers while keeping every label intact.
 *
 * This is NOT position-in-a-list (`index + 1`), which is what `/rooms` used to
 * return: there, deleting or reordering one room silently moved every class
 * booked after it into a different room.
 *
 * ── Where the list comes from ───────────────────────────────────────────────
 * One `AppSetting` row (`SCHEDULE_ROOMS`), scoped like the time slots. With no
 * row saved, the list is derived from the organization's configured rooms with
 * numbers 1..n — for Abhigyan that is "Room 1".."Room 11", numbers 1..11,
 * exactly what every existing class already points at:
 *
 *     Absent configuration must mean "as before", never "nothing".
 *
 * Exam seating (Test Room Allocation) keeps its own room list; it is not read
 * from here.
 */

import { currentOrgId, tenantScope } from '../tenancy';
import { getOrgConfiguration } from './orgConfig';
import { ALIAS_MAX, aliasList, normalizeLabel } from '../../utils/labels';

export const SCHEDULE_ROOMS_KEY = 'SCHEDULE_ROOMS';
export const ROOM_NAME_MAX = 40;
export const ROOM_LIMIT = 200;
const ROOM_CAPACITY_MAX = 10_000;

export interface ScheduleRoom {
  /** Permanent. What `Schedule.roomNumber` stores. */
  number: number;
  name: string;
  /** Seats. Informational; 0 means "not recorded". */
  capacity: number;
  /** Switched-off rooms keep their label but cannot be booked. */
  active: boolean;
  /** Other names the timetable uses ("staff room p"), as `normalizeLabel` writes them. Absent when none. */
  aliases?: string[];
}

export interface ScheduleRoomList {
  /** In the organization's display order. */
  rooms: ScheduleRoom[];
  /** The number the next new room will take. Never reused. */
  nextNumber: number;
  /** False while the list is the derived default (nothing saved yet). */
  customized: boolean;
}

// ── Pure helpers (exercised by scripts/verify_schedule_rooms.ts) ─────────────

function cleanName(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanCapacity(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, ROOM_CAPACITY_MAX);
}

const withRoomAliases = (aliases: string[]): { aliases?: string[] } =>
  aliases.length ? { aliases } : {};

function isRoomNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** The default list: the configured rooms, numbered 1..n in their order. */
export function roomsFromConfiguration(configured: { name: string; capacity?: number }[]): ScheduleRoomList {
  const rooms = configured.map((room, index) => ({
    number: index + 1,
    name: cleanName(room.name) || `Room ${index + 1}`,
    capacity: cleanCapacity(room.capacity),
    active: true,
  }));
  return { rooms, nextNumber: rooms.length + 1, customized: false };
}

/** A saved row's value, or null when it is not a usable room list. */
export function parseStoredRoomList(value: unknown): ScheduleRoomList | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { rooms?: unknown; nextNumber?: unknown };
  if (!Array.isArray(raw.rooms) || raw.rooms.length === 0) return null;

  const seen = new Set<number>();
  const rooms: ScheduleRoom[] = [];
  for (const entry of raw.rooms as any[]) {
    if (!entry || !isRoomNumber(entry.number) || seen.has(entry.number)) continue;
    const name = cleanName(entry.name);
    if (!name) continue;
    seen.add(entry.number);
    rooms.push({
      number: entry.number,
      name,
      capacity: cleanCapacity(entry.capacity),
      active: entry.active !== false,
      ...withRoomAliases(aliasList(entry.aliases)),
    });
  }
  if (!rooms.length) return null;

  const highest = Math.max(...rooms.map((room) => room.number));
  const stored = Number(raw.nextNumber);
  const nextNumber = Number.isInteger(stored) && stored > highest ? stored : highest + 1;
  return { rooms, nextNumber, customized: true };
}

export type RoomSavePlan =
  | { ok: true; rooms: ScheduleRoom[]; nextNumber: number; added: number[]; removed: number[] }
  | { ok: false; error: string };

/**
 * Validate an edited room list against the current one.
 *
 * Input rows carry `number` for an existing room and no number for a new one.
 * The caller still has to refuse `removed` rooms that have classes — that needs
 * the database, and this function does not touch it.
 */
export function planRoomListSave(current: ScheduleRoomList, input: unknown): RoomSavePlan {
  if (!Array.isArray(input)) return { ok: false, error: 'rooms must be a list.' };
  if (input.length === 0) return { ok: false, error: 'Keep at least one room.' };
  if (input.length > ROOM_LIMIT) return { ok: false, error: `At most ${ROOM_LIMIT} rooms.` };

  const known = new Map(current.rooms.map((room) => [room.number, room]));
  const usedNumbers = new Set<number>();
  const usedNames = new Map<string, string>();
  let nextNumber = current.nextNumber;
  const rooms: ScheduleRoom[] = [];
  const added: number[] = [];

  for (const [index, entry] of (input as any[]).entries()) {
    const row = index + 1;
    const name = cleanName(entry?.name);
    if (!name) return { ok: false, error: `Room ${row} needs a name.` };
    if (name.length > ROOM_NAME_MAX) {
      return { ok: false, error: `"${name.slice(0, 20)}…" is too long — keep room names to ${ROOM_NAME_MAX} characters.` };
    }
    const nameKey = name.toLowerCase();
    if (usedNames.has(nameKey)) return { ok: false, error: `Two rooms are called "${name}". Room names must be different.` };
    usedNames.set(nameKey, name);

    let number: number;
    const hasNumber = entry?.number !== undefined && entry?.number !== null && entry?.number !== '';
    if (hasNumber) {
      const requested = Number(entry.number);
      if (!Number.isInteger(requested) || !known.has(requested)) {
        // A number the server never issued: a stale screen, or a hand-made
        // request. Refused rather than silently renumbered.
        return { ok: false, error: `"${name}" refers to a room that no longer exists. Reload the room list and try again.` };
      }
      if (usedNumbers.has(requested)) return { ok: false, error: `"${name}" is listed twice.` };
      number = requested;
    } else {
      number = nextNumber;
      nextNumber += 1;
      added.push(number);
    }
    usedNumbers.add(number);

    rooms.push({
      number,
      name,
      capacity: cleanCapacity(entry?.capacity ?? known.get(number)?.capacity),
      active: entry?.active !== false,
      // A screen that does not know about short names sends none: keep them.
      ...withRoomAliases(
        entry?.aliases === undefined
          ? (known.get(number)?.aliases ?? [])
          : aliasList(entry.aliases).filter(
              (alias) => alias !== normalizeLabel(name),
            ),
      ),
    });
  }

  // A short name means one room, whatever else that room is called.
  for (const room of rooms) {
    for (const alias of room.aliases ?? []) {
      if (alias.length > ALIAS_MAX) {
        return {
          ok: false,
          error: `Keep short names to ${ALIAS_MAX} characters ("${alias.slice(0, 20)}…").`,
        };
      }
      const owner = rooms.find(
        (other) =>
          other !== room &&
          (String(other.number) === alias ||
            normalizeLabel(other.name) === alias ||
            other.aliases?.includes(alias)),
      );
      if (owner) {
        return {
          ok: false,
          error: `"${alias}" is a short name of "${room.name}" but already means "${owner.name}".`,
        };
      }
    }
  }

  if (!rooms.some((room) => room.active)) return { ok: false, error: 'Keep at least one room switched on.' };

  const removed = current.rooms.map((room) => room.number).filter((number) => !usedNumbers.has(number));
  return { ok: true, rooms, nextNumber, added, removed };
}

/** A room's display name. "Room N" for a number with no room, "No room" for a class without one. */
export function roomLabel(rooms: ScheduleRoom[], number: unknown): string {
  if (number === null || number === undefined || number === '')
    return 'No room';
  const n = Number(number);
  if (!Number.isFinite(n)) return 'Room —';
  return rooms.find((room) => room.number === n)?.name ?? `Room ${n}`;
}

/**
 * The numbers a class may be booked into: every switched-on room, plus `keep`
 * — the room an edited class is ALREADY in — so that changing a class's time
 * does not fail just because its room has since been switched off.
 */
export function bookableRoomNumbers(rooms: ScheduleRoom[], keep?: unknown): Set<number> {
  const numbers = new Set(rooms.filter((room) => room.active).map((room) => room.number));
  const kept = Number(keep);
  if (Number.isInteger(kept) && rooms.some((room) => room.number === kept)) numbers.add(kept);
  return numbers;
}

// ── Database-backed read / write ─────────────────────────────────────────────

const ROOM_CACHE_TTL_MS = 30_000;
const roomCache = new Map<string, { list: ScheduleRoomList; at: number }>();

/** Called after a save, so the next read does not serve the previous list. */
export function invalidateRoomCache(): void {
  roomCache.delete(currentOrgId() ?? '__no_org__');
}

/** The room list for the organization this request belongs to. */
export async function getScheduleRooms(): Promise<ScheduleRoomList> {
  const cacheKey = currentOrgId() ?? '__no_org__';
  const hit = roomCache.get(cacheKey);
  if (hit && Date.now() - hit.at < ROOM_CACHE_TTL_MS) return hit.list;

  let list: ScheduleRoomList | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const AppSetting = require('../../models/AppSetting').default;
    const rows = (await AppSetting.find({ ...tenantScope(), key: SCHEDULE_ROOMS_KEY })
      .limit(2)
      .lean()) as { value: unknown }[];
    // Two rows means the read could not be scoped on a database that holds
    // several organizations — the same ambiguity timeSlots.ts guards against.
    // The configured default is a visible, explainable outcome; another
    // institute's rooms are not.
    if (rows.length === 1) list = parseStoredRoomList(rows[0].value);
  } catch (error) {
    console.error('Failed to load schedule rooms:', error);
  }

  if (!list) {
    const configuration = await getOrgConfiguration();
    list = roomsFromConfiguration(configuration.rooms);
  }

  roomCache.set(cacheKey, { list, at: Date.now() });
  return list;
}

/** Persist a list produced by `planRoomListSave`. */
export async function saveScheduleRooms(
  plan: { rooms: ScheduleRoom[]; nextNumber: number },
  updatedBy?: string,
): Promise<ScheduleRoomList> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const AppSetting = require('../../models/AppSetting').default;
  await AppSetting.findOneAndUpdate(
    { ...tenantScope(), key: SCHEDULE_ROOMS_KEY },
    {
      $set: {
        value: { rooms: plan.rooms, nextNumber: plan.nextNumber },
        description: 'Rooms classes can be scheduled into (number is permanent, name is editable).',
        updatedBy,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  invalidateRoomCache();
  return getScheduleRooms();
}
