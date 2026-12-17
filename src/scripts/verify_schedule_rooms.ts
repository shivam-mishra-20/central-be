/**
 * Regression checks for schedule rooms and room occupancy.
 *
 *     npm run verify:schedule-rooms
 *
 * No database and no framework. Pins the rules that keep existing classes in
 * the right room while rooms are renamed, added, switched off or removed
 * (core/config/scheduleRooms.ts), the room checks every write path uses
 * (clampRoomNumber), photo-import room parsing, and the occupancy assembly
 * (services/schedule/roomOccupancy.ts).
 */
import {
  bookableRoomNumbers,
  parseStoredRoomList,
  planRoomListSave,
  roomLabel,
  roomsFromConfiguration,
  type ScheduleRoomList,
} from '../core/config/scheduleRooms';
import { assembleRoomOccupancy } from '../services/schedule/roomOccupancy';
import { clampRoomNumber } from '../services/schedule/scheduleValidator';
import { splitCellText } from '../services/scheduleImageParsers';

let failures = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures += 1;
    console.log(`FAIL  ${name}\n      expected ${e}\n      actual   ${a}`);
  } else {
    console.log(`ok    ${name}`);
  }
}

// ── Default list: exactly today's Room 1..11 ────────────────────────────────
const legacy = roomsFromConfiguration(
  Array.from({ length: 11 }, (_, i) => ({ name: `Room ${i + 1}`, capacity: 20 })),
);
check('default has 11 rooms numbered 1..11', legacy.rooms.map((r) => r.number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
check('default names unchanged', legacy.rooms[3].name, 'Room 4');
check('default next number is 12', legacy.nextNumber, 12);
check('default is not customized', legacy.customized, false);

// ── Rename + add ────────────────────────────────────────────────────────────
const edited = legacy.rooms.map((r) => ({ number: r.number, name: r.name, capacity: r.capacity, active: true }));
edited[3] = { ...edited[3], name: 'Physics Lab' };
const renamePlan = planRoomListSave(legacy, [...edited, { name: 'Hall A' }, { name: 'Room 13 ' }]);
check('rename + add is accepted', renamePlan.ok, true);
if (renamePlan.ok) {
  check('renamed room keeps its number', renamePlan.rooms.find((r) => r.name === 'Physics Lab')?.number, 4);
  check('new rooms take 12 and 13', renamePlan.added, [12, 13]);
  check('new room name is trimmed', renamePlan.rooms.find((r) => r.number === 13)?.name, 'Room 13');
  check('nothing removed', renamePlan.removed, []);
  check('next number advances to 14', renamePlan.nextNumber, 14);
}

// ── Numbers are never reused ────────────────────────────────────────────────
const afterAdd: ScheduleRoomList = renamePlan.ok
  ? { rooms: renamePlan.rooms, nextNumber: renamePlan.nextNumber, customized: true }
  : legacy;
const dropHall = planRoomListSave(
  afterAdd,
  afterAdd.rooms.filter((r) => r.number !== 12).concat([{ name: 'Library', number: undefined } as never]),
);
check('removing room 12 is planned', dropHall.ok && dropHall.removed, [12]);
check('a later new room does not reuse 12', dropHall.ok && dropHall.added, [14]);

// ── Refusals ────────────────────────────────────────────────────────────────
check('empty list refused', planRoomListSave(legacy, []).ok, false);
check('blank name refused', planRoomListSave(legacy, [{ name: '  ' }]).ok, false);
check(
  'duplicate names refused (case-insensitive)',
  planRoomListSave(legacy, [...edited, { name: 'physics lab' }]).ok,
  false,
);
check('unknown number refused', planRoomListSave(legacy, [{ number: 99, name: 'Ghost' }]).ok, false);
check(
  'same number twice refused',
  planRoomListSave(legacy, [
    { number: 1, name: 'A' },
    { number: 1, name: 'B' },
  ]).ok,
  false,
);
check(
  'all rooms switched off refused',
  planRoomListSave(legacy, [{ number: 1, name: 'Room 1', active: false }]).ok,
  false,
);
check('over-long name refused', planRoomListSave(legacy, [{ name: 'x'.repeat(41) }]).ok, false);

// ── Stored value round trip ─────────────────────────────────────────────────
const stored = parseStoredRoomList({
  rooms: [
    { number: 4, name: 'Physics Lab', capacity: 30, active: true },
    { number: 12, name: 'Hall A', active: false },
    { number: 12, name: 'Duplicate', active: true },
    { number: 'x', name: 'Bad' },
  ],
  nextNumber: 5,
});
check('stored list drops bad + duplicate rows', stored?.rooms.map((r) => r.number), [4, 12]);
check('stored next number never below highest + 1', stored?.nextNumber, 13);
check('garbage stored value is ignored', parseStoredRoomList({ rooms: 'nope' }), null);

// ── Labels and booking ──────────────────────────────────────────────────────
const rooms = stored?.rooms ?? [];
check('label uses the room name', roomLabel(rooms, 4), 'Physics Lab');
check('label falls back to Room N', roomLabel(rooms, 7), 'Room 7');
check('switched-off room is not bookable', Array.from(bookableRoomNumbers(rooms)), [4]);
check('an edited class may keep its switched-off room', Array.from(bookableRoomNumbers(rooms, 12)).sort(), [12, 4]);
check('keep ignores a number that is no room', Array.from(bookableRoomNumbers(rooms, 99)), [4]);

const bookable = bookableRoomNumbers(afterAdd.rooms);
check('room 12 is accepted once it exists', clampRoomNumber(12, bookable), 12);
check('room 12 string is accepted', clampRoomNumber('12', bookable), 12);
check('room 14 (not created) is refused', clampRoomNumber(14, bookable), null);
check('missing room is refused', clampRoomNumber(null, bookable), null);
check('without a list the old 1..11 range still applies', clampRoomNumber(12), null);
check('without a list room 11 is still fine', clampRoomNumber(11), 11);

// ── Photo import ────────────────────────────────────────────────────────────
check('parser default unchanged for 15', splitCellText('Nitesh sir 15').roomNumber, null);
check('parser reads room 12 once it exists', splitCellText('Nitesh sir 12', (n) => bookable.has(n)), {
  teacherName: 'Nitesh sir',
  roomNumber: 12,
  note: '',
});
check('parser leaves a non-room number in the name', splitCellText('Nitesh sir 14', (n) => bookable.has(n)).roomNumber, null);

// ── Occupancy ───────────────────────────────────────────────────────────────
const occRooms = [
  { number: 1, name: 'Room 1', capacity: 20, active: true },
  { number: 4, name: 'Physics Lab', capacity: 30, active: true },
  { number: 12, name: 'Hall A', capacity: 0, active: true },
];
const occ = assembleRoomOccupancy({
  dateKey: '2026-12-15',
  dayOfWeek: 2,
  rooms: occRooms,
  schedules: [
    // Combined session: 11th B1 + B2 together in Physics Lab → one occupancy.
    { _id: 'a', type: 'class', subject: 'Physics', classLevel: '11', batches: ['JEE B1'], roomNumber: 4, startTimeSlot: '15:30', endTimeSlot: '16:30', teacherName: 'Archit sir', scheduleType: 'regular' },
    { _id: 'b', type: 'class', subject: 'Physics', classLevel: '11', batches: ['JEE B2'], roomNumber: 4, startTimeSlot: '15:30', endTimeSlot: '16:30', teacherName: 'Archit sir', scheduleType: 'regular' },
    // Same session twice (weekly + custom copy) → counted once.
    { _id: 'c', type: 'class', subject: 'Maths', classLevel: '12', batches: ['NEET'], roomNumber: 1, startTimeSlot: '16:30', endTimeSlot: '17:30', teacherName: 'Priya', scheduleType: 'regular' },
    { _id: 'd', type: 'class', subject: 'Maths', classLevel: '12', batches: ['NEET'], roomNumber: 1, startTimeSlot: '16:30', endTimeSlot: '17:30', teacherName: 'Priya', scheduleType: 'custom' },
    // Clash: a different class overlapping in Hall A.
    { _id: 'e', type: 'class', subject: 'Chemistry', classLevel: '9', batches: ['A'], roomNumber: 12, startTimeSlot: '17:30', endTimeSlot: '19:30', teacherName: 'Rahul', scheduleType: 'custom' },
    { _id: 'f', type: 'exam', subject: 'Test', classLevel: '10', batches: ['B'], roomNumber: 12, startTimeSlot: '18:30', endTimeSlot: '19:30', teacherName: 'tba', scheduleType: 'custom' },
    // No room, and a holiday marker that occupies nothing.
    { _id: 'g', type: 'class', subject: 'Bio', classLevel: '8', batches: [], roomNumber: null, startTimeSlot: '15:30', endTimeSlot: '16:30', scheduleType: 'custom' },
    { _id: 'h', type: 'holiday', subject: 'Off', classLevel: '7', roomNumber: 1, startTimeSlot: '09:00', endTimeSlot: '10:00', scheduleType: 'custom' },
  ],
  holidays: [],
});
check('occupancy keeps 4 occupancies + 1 no-room', occ.sessions.length, 5);
const lab = occ.sessions.find((s) => s.roomNumber === 4);
check('combined batches merge into one occupancy', lab?.batches, ['JEE B1', 'JEE B2']);
check('combined occupancy carries both ids', lab?.ids.sort(), ['a', 'b']);
check('combined is not a clash', lab?.clash, false);
const maths = occ.sessions.filter((s) => s.roomNumber === 1);
check('weekly + custom copy counted once', maths.length, 1);
check('custom copy wins the merge', maths[0]?.scheduleType, 'custom');
const hall = occ.sessions.filter((s) => s.roomNumber === 12);
check('overlapping classes in one room are clashes', hall.map((s) => s.clash), [true, true]);
check('placeholder teacher becomes TBA', hall.find((s) => s.kind === 'exam')?.teacherName, 'TBA');
check('no-room class is kept, sorted last', occ.sessions[occ.sessions.length - 1]?.roomNumber, null);
check('holiday markers occupy nothing', occ.sessions.some((s) => s.ids.includes('h')), false);

// Combined or clash: the teacher decides, as when a class is saved.
const at = {
  type: 'class',
  subject: 'X',
  startTimeSlot: '16:30',
  endTimeSlot: '17:30',
  scheduleType: 'custom',
};
const shared = assembleRoomOccupancy({
  dateKey: '2026-12-15',
  dayOfWeek: 2,
  rooms: occRooms,
  schedules: [
    {
      ...at,
      _id: 'p',
      classLevel: '9',
      batches: ['Sanyam'],
      roomNumber: 1,
      teacherId: 't1',
      teacherName: 'Priyanshu Rao',
    },
    {
      ...at,
      _id: 'q',
      classLevel: '10',
      batches: ['ICSE'],
      roomNumber: 1,
      teacherId: 't1',
      teacherName: 'Priyanshu sir',
    },
    {
      ...at,
      _id: 'r',
      classLevel: '9',
      batches: ['Sanyam'],
      roomNumber: 4,
      teacherId: 't2',
      teacherName: 'Govind Patel',
    },
    {
      ...at,
      _id: 's',
      classLevel: '9',
      batches: ['ICSE'],
      roomNumber: 4,
      teacherId: 't3',
      teacherName: 'Chandan Singh',
    },
  ],
  holidays: [],
});
check(
  'one teacher with two classes in one room is no clash',
  shared.sessions.filter((s) => s.roomNumber === 1).map((s) => s.clash),
  [false, false],
);
check(
  'two teachers with one class in one room are',
  shared.sessions.filter((s) => s.roomNumber === 4).map((s) => s.clash),
  [true, true],
);
check(
  'the payload holds no teacher ids',
  'teachers' in shared.sessions[0],
  false,
);

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll schedule room checks passed');
