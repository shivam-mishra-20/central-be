/**
 * Which classes the Daily Working Hours report counts on a past date
 * ("history" mode of getClassesForDate), through the real report over the
 * in-memory models, with days published and unpublished through the real API:
 *
 *   1. a retired weekly class counts only for dates inside its
 *      effectiveFrom..effectiveTo window;
 *   2. a published day replaces the weekly classes on its date;
 *   3. an unpublished date falls back to the weekly classes;
 *   4. a co-teacher is credited the whole class.
 *
 * Attendance is the one stub: its aggregation is not something the in-memory
 * models run, so every teacher is given the same full day of punches.
 *
 *   npx ts-node --transpile-only scripts/safety/daily-hours-history.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import {
  CONFIRMED,
  bootScheduleRouter,
  check,
  finish,
  section,
  seedUser,
} from './scheduleRouteHarness'; // first
import { seed } from './memoryModels';
import { ROOMS } from './fixtures/schedule-sheet-institute';
import {
  buildDailyHoursReport,
  parseDateOnly,
} from '../../src/services/dailyHoursService';

const j = (v: unknown) => JSON.stringify(v);
const eq = (label: string, actual: unknown, expected: unknown) =>
  check(
    label,
    j(actual) === j(expected),
    `expected ${j(expected)}\n      got      ${j(actual)}`,
  );

/** Wednesdays, all in the past. */
const BEFORE_WINDOW = '2026-10-28';
const IN_WINDOW = '2026-11-18';
const LAST_DAY_OF_WINDOW = '2026-11-25';
const AFTER_WINDOW = '2026-12-02';
const PUBLISHED = '2026-12-09';
const UNPUBLISHED = '2026-12-16';

async function main() {
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const govind = seedUser({ name: 'Govind Patel', role: 'teacher' });
  const garima = seedUser({ name: 'Garima Shah', role: 'teacher' });
  seed('AppSetting', [
    { key: 'SCHEDULE_ROOMS', value: { rooms: ROOMS, nextNumber: 20 } },
  ]);
  const weekly = (over: Record<string, unknown>) => ({
    scheduleType: 'regular',
    dayOfWeek: 3,
    classLevel: '9',
    batch: 'Sanyam',
    batches: ['Sanyam'],
    teacherId: String(govind._id),
    teacherName: 'Govind Patel',
    roomNumber: 1,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    ...over,
  });
  seed('Schedule', [
    // Ran every Wednesday in November, then was retired.
    weekly({
      subject: 'Retired Maths',
      startTimeSlot: '15:30',
      endTimeSlot: '16:30',
      isActive: false,
      effectiveFrom: new Date('2026-11-01T00:00:00+05:30'),
      effectiveTo: new Date('2026-11-25T23:59:59.999+05:30'),
    }),
    // Every Wednesday from December on.
    weekly({
      subject: 'Weekly Physics',
      startTimeSlot: '17:30',
      endTimeSlot: '18:30',
      isActive: true,
      effectiveFrom: new Date('2026-12-01T00:00:00+05:30'),
    }),
  ]);

  // Everyone punched in at 09:00 and out at 19:00 on every day asked about.
  const Attendance = require('../../src/models/Attendance').default;
  Attendance.aggregate = async (pipeline: any[]) => {
    const match = pipeline[0].$match;
    const out: any[] = [];
    for (const id of match.studentId.$in) {
      for (
        let day = new Date(match.date.$gte);
        day <= match.date.$lte;
        day = new Date(day.getTime() + 86_400_000)
      )
        out.push({
          studentId: id,
          date: new Date(day),
          clockIn: '09:00',
          lastPunchClockIn: '19:00',
          actualClockOut: '19:00',
          punchCount: 2,
        });
    }
    return out;
  };

  const api = await bootScheduleRouter();
  const day = (dateKey: string, path: string) =>
    `/api/schedule/days/${dateKey}${path}`;
  const publish = async (dateKey: string, rows: unknown[]) => {
    await api.call('PUT', day(dateKey, '/draft'), admin, {
      rows,
      source: { type: 'manual' },
      replace: true,
    });
    return api.call('POST', day(dateKey, '/publish'), admin, {
      confirmed: CONFIRMED,
    });
  };
  const chemistry = {
    tempId: 'chem',
    classLevel: '9',
    batches: ['Sanyam'],
    subject: 'Daily Chemistry',
    startTimeSlot: '15:30',
    endTimeSlot: '17:00',
    teacherId: String(govind._id),
    teacherName: 'Govind Patel',
    coTeachers: [{ teacherId: String(garima._id), teacherName: 'Garima Shah' }],
    roomNumber: 1,
  };

  /** What the report counts for a teacher on each date: subjects and class minutes. */
  const report = async () => {
    const { rows } = await buildDailyHoursReport({
      from: parseDateOnly(BEFORE_WINDOW, false) as Date,
      to: parseDateOnly(UNPUBLISHED, true) as Date,
    });
    return (teacher: any, dateKey: string) => {
      const row = rows.find(
        (r) => r.userId === String(teacher._id) && r.date === dateKey,
      );
      return row
        ? {
            subjects: row.classes.map((c) => c.subject),
            classMinutes: row.classMinutes,
            coTaughtMinutes: row.coTaughtMinutes,
          }
        : null;
    };
  };

  try {
    section('A retired weekly class');
    let counted = await report();
    eq('not before its window', counted(govind, BEFORE_WINDOW)?.subjects, []);
    eq('inside it', counted(govind, IN_WINDOW)?.subjects, ['Retired Maths']);
    eq('on the last day of it', counted(govind, LAST_DAY_OF_WINDOW)?.subjects, [
      'Retired Maths',
    ]);
    eq(
      'not after it: the class that replaced it is counted instead',
      counted(govind, AFTER_WINDOW)?.subjects,
      ['Weekly Physics'],
    );

    section('A published day');
    let r = await publish(PUBLISHED, [chemistry]);
    check('published', r.status === 200, j(r.body));
    r = await publish(UNPUBLISHED, [chemistry]);
    check('the other date too', r.status === 200, j(r.body));
    counted = await report();
    eq('replaces the weekly classes on its date', counted(govind, PUBLISHED), {
      subjects: ['Daily Chemistry'],
      classMinutes: 90,
      coTaughtMinutes: 90,
    });
    eq(
      'and its co-teacher is credited the whole class',
      counted(garima, PUBLISHED),
      { subjects: ['Daily Chemistry'], classMinutes: 90, coTaughtMinutes: 90 },
    );
    eq(
      'other dates keep their weekly classes',
      counted(govind, AFTER_WINDOW)?.subjects,
      ['Weekly Physics'],
    );

    section('An unpublished date');
    r = await api.call('POST', day(UNPUBLISHED, '/unpublish'), admin, {});
    check('unpublished', r.status === 200, j(r.body));
    counted = await report();
    eq('falls back to the weekly classes', counted(govind, UNPUBLISHED), {
      subjects: ['Weekly Physics'],
      classMinutes: 60,
      coTaughtMinutes: 0,
    });
    eq(
      'and its daily class counts for nobody',
      counted(garima, UNPUBLISHED)?.subjects,
      [],
    );
    eq(
      'the date still published is untouched',
      counted(govind, PUBLISHED)?.subjects,
      ['Daily Chemistry'],
    );
  } finally {
    await api.close();
  }
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
