/**
 * One date's whole life, end to end, over HTTP through the real routers
 * (scheduleRouteHarness.ts) with the 16-12-2026 fixture sheet: the go-live
 * check of the schedule import (final phase, task 12).
 *
 *   1. import the sheet: its two 5:30 PM clashes are found, nothing is sent
 *   2. publishing is refused while they stand
 *   3. fix them, confirm the past date, publish: everyone is sent their day
 *   4. change one room and publish again: only that class's people are told
 *   5. unpublish: everyone told about the date hears it was withdrawn, and
 *      the weekly timetable shows on it again
 *   6. publish it once more: a first publish again, the whole day for everyone
 *
 * At each step it checks, and prints, who is told what. The run's printout is
 * the record asked for in docs/schedule-go-live.md's smoke test.
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-day-lifecycle.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  bootScheduleRouter,
  check,
  finish,
  section,
  seedUser,
  sent,
} from './scheduleRouteHarness'; // first
import { rowsIn, seed } from './memoryModels';
import {
  SHEET_DATE,
  SHEET_TAB,
  buildDailyScheduleWorkbook,
} from './fixtures/make-schedule-workbook';
import {
  BATCHES,
  ROOMS,
  SUBJECTS,
  TEACHERS,
  firstName,
} from './fixtures/schedule-sheet-institute';
import { todayKey } from '../../src/utils/istDate';

const j = (v: unknown) => JSON.stringify(v);
const eq = (label: string, actual: unknown, expected: unknown) =>
  check(
    label,
    j(actual) === j(expected),
    `expected ${j(expected)}\n      got      ${j(actual)}`,
  );

/** How the sheet's date reads in every message. */
const DAY_NAME = 'Wed 16 Dec';

async function main() {
  // ── The institute ─────────────────────────────────────────────────────────
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const people = Object.fromEntries(
    TEACHERS.map((name) => [
      firstName(name),
      seedUser({ name, role: 'teacher' }),
    ]),
  );
  const nameOf = (teacherId: unknown) =>
    Object.values(people).find((p: any) => String(p._id) === teacherId)?.name ??
    String(teacherId);
  const student = seedUser({
    name: 'Asha',
    role: 'student',
    classLevel: '9',
    batch: 'Sanyam',
  });
  const subjects = seed(
    'Subject',
    SUBJECTS.map(([name, aliases], order) => ({
      name,
      aliases,
      order,
      isActive: true,
    })),
  );
  const subjectId = (name: string) =>
    String(subjects.find((s: any) => s.name === name)?._id);
  seed(
    'TeacherProfile',
    Object.entries({
      govind: 'Maths',
      shivam: 'Science',
      abhigyan: 'Maths',
      ayesha: 'English',
      soniya: 'Chemistry',
      priyanshu: 'Maths',
      nitesh: 'Chemistry',
      chandan: 'Biology',
    }).map(([who, subject]) => ({
      teacherId: String(people[who]._id),
      aliases: [],
      defaultSubjectId: subjectId(subject),
    })),
  );
  seed(
    'Batch',
    BATCHES.map(([name, classLevels, aliases]) => ({
      name,
      classLevels,
      aliases,
    })),
  );
  seed('AppSetting', [
    { key: 'SCHEDULE_ROOMS', value: { rooms: ROOMS, nextNumber: 20 } },
  ]);
  // Every Wednesday, for when the date has no daily schedule.
  seed('Schedule', [
    {
      scheduleType: 'regular',
      dayOfWeek: 3,
      classLevel: '9',
      batch: 'Sanyam',
      batches: ['Sanyam'],
      subject: 'Weekly Maths',
      startTimeSlot: '15:30',
      endTimeSlot: '16:30',
      roomNumber: 1,
      isActive: true,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    },
  ]);

  const api = await bootScheduleRouter();
  const day = (path = '') => `/api/schedule/days/${SHEET_DATE}${path}`;
  const saveDraft = (rows: unknown[]) =>
    api.call('PUT', day('/draft'), admin, {
      rows,
      source: { type: 'excel', fileName: 'Daily Schedule.xlsx' },
      replace: true,
    });
  const preview = () => api.call('POST', day('/preview'), admin, {});
  const publish = (confirmed?: string[]) =>
    api.call('POST', day('/publish'), admin, confirmed ? { confirmed } : {});
  const active = () =>
    rowsIn('Schedule').filter(
      (row) => row.dateKey === SHEET_DATE && row.isActive,
    );
  const seenBy = async (user: any) =>
    (
      await api.call('GET', `/api/schedule/day-view?date=${SHEET_DATE}`, user)
    ).body.map((c: any) => `${c.startTimeSlot} ${c.subject}`);
  const updatedAt = async () =>
    (
      await api.call(
        'GET',
        `/api/schedule/day-view?date=${SHEET_DATE}&with=day`,
        student,
      )
    ).body.day.updatedAt;

  /** Everyone told since last asked: "Class 9 Sanyam" or a teacher's name → "title | text". */
  const told = () => {
    const out: Record<string, string[]> = {};
    for (const { fn, args } of sent.splice(0)) {
      const [to, title, body] =
        fn === 'sendTeacherNotification'
          ? [nameOf(args[0]), args[1], args[2]]
          : [`Class ${args[2]} ${args[3] ?? ''}`.trim(), args[0], args[1]];
      (out[String(to)] ??= []).push(`${title} | ${body}`);
    }
    return Object.fromEntries(
      Object.entries(out).sort(([a], [b]) => a.localeCompare(b)),
    );
  };
  /** The step's record: who was told, under which title, and how many lines. */
  const record: string[] = [];
  const note = (step: string, messages: Record<string, string[]>) => {
    const who = Object.keys(messages);
    record.push(
      `${step}: ${who.length ? `${who.length} told` : 'nobody told'}`,
      ...who.map(
        (to) =>
          `    ${to}: ${messages[to]
            .map((m) => {
              const [title, body] = m.split(' | ');
              return `"${title}" (${body.split('\n').length} line${body.includes('\n') ? 's' : ''})`;
            })
            .join(', ')}`,
      ),
    );
  };

  try {
    // ── 1. Import ───────────────────────────────────────────────────────────
    section('1. Import the 16-12-2026 sheet');
    const workbook = await buildDailyScheduleWorkbook();
    let r = await api.upload(
      '/api/schedule/import-excel',
      admin,
      { field: 'file', name: 'Daily Schedule.xlsx', content: workbook },
      { date: SHEET_DATE },
    );
    const sheet = r.body;
    const at = (cell: string) =>
      sheet.entries.find((e: any) => e.sourceCell === `${SHEET_TAB}!${cell}`);
    const errors = sheet.issues.filter((i: any) => i.severity === 'error');
    eq(
      'read from its tab: 28 classes',
      [r.status, sheet.scheduleDate, sheet.tab, sheet.entries.length],
      [200, SHEET_DATE, SHEET_TAB, 28],
    );
    eq(
      'the two 5:30 PM clashes: two teachers in P3, Nitesh sir in two rooms',
      errors
        .map((i: any) => {
          const row = sheet.entries.find((e: any) => e.tempId === i.tempId);
          return `${row.sourceCell.split('!')[1]} ${row.startTimeSlot} ${i.rule}`;
        })
        .sort(),
      [
        'E13 17:30 teacherDoubleBooking',
        'E4 17:30 teacherDoubleBooking',
        'E5 17:30 roomDoubleBooking',
        'E6 17:30 roomDoubleBooking',
      ],
    );
    r = await saveDraft(sheet.entries);
    eq(
      'kept as the date’s draft, not valid yet',
      [r.status, r.body.valid],
      [200, false],
    );
    note('Import and save the draft', told());
    eq(
      'nobody is told about a draft',
      record.at(-1),
      'Import and save the draft: nobody told',
    );

    // ── 2. Refused while the clashes stand ─────────────────────────────────
    section('2. Publishing is refused while they stand');
    r = await publish(['datePast', 'dateFarAhead', 'combinedAcrossClasses']);
    eq(
      'refused (400), nothing published, nobody told',
      [r.status, active().length, sent.length],
      [400, 0, 0],
    );

    // ── 3. Fix, confirm, publish ───────────────────────────────────────────
    section('3. Fix the clashes, confirm, publish');
    const fixes: Record<string, object> = {
      // Chandan sir's 9th ICSE class moves out of P3, into room 4.
      [at('E6').tempId]: { roomNumber: 4 },
      // 12th comm GSEB is taught by Kamal sir, not Nitesh sir.
      [at('E13').tempId]: {
        teacherId: String(people.kamal._id),
        teacherName: people.kamal.name,
      },
    };
    const fixed = sheet.entries.map((e: any) => ({
      ...e,
      ...(fixes[e.tempId] ?? {}),
    }));
    r = await saveDraft(fixed);
    eq('the draft is valid', [r.status, r.body.valid], [200, true]);
    r = await preview();
    const asked = (r.body.confirmations ?? []).map((c: any) => c.rule);
    check(
      'a date that is over is asked about, not refused',
      SHEET_DATE < todayKey() ? asked.includes('datePast') : true,
      j(r.body.confirmations),
    );
    eq(
      'the preview: a first publish of 28 classes',
      [r.body.firstPublish, r.body.summary.added],
      [true, 28],
    );
    r = await publish();
    eq(
      'without the yes: refused (409 CONFIRMATION_NEEDED), naming what to confirm',
      [
        r.status,
        r.body.code,
        (r.body.confirmations ?? []).map((c: any) => c.rule),
        active().length,
        sent.length,
      ],
      [409, 'CONFIRMATION_NEEDED', asked, 0, 0],
    );
    r = await publish(asked);
    eq(
      'published as version 1, a first publish',
      [r.status, r.body.version, r.body.firstPublish, active().length],
      [200, 1, true, 28],
    );
    const first = told();
    note('First publish', first);
    const teachersOnDay = Array.from(
      new Set(
        active().flatMap((row) => [
          ...(row.teacherId ? [nameOf(String(row.teacherId))] : []),
          ...(row.coTeachers ?? []).map((t: any) =>
            nameOf(String(t.teacherId)),
          ),
        ]),
      ),
    ).sort();
    eq(
      'every teacher with a class that day is sent the day, the co-teacher too',
      Object.keys(first).filter((to) => !to.startsWith('Class ')),
      teachersOnDay,
    );
    check(
      'every batch is sent it as well, each message "Schedule for Wed 16 Dec"',
      Object.keys(first).some((to) => to === 'Class 9 Sanyam') &&
        Object.values(first)
          .flat()
          .every((m) => m.startsWith(`Schedule for ${DAY_NAME} |`)),
      j(first).slice(0, 400),
    );
    check(
      'the student sees the sheet’s classes, not the weekly one',
      !(await seenBy(student)).includes('15:30 Weekly Maths') &&
        (await seenBy(student)).length > 0,
      j(await seenBy(student)),
    );
    eq('a first publish is not "Updated at"', await updatedAt(), null);

    // ── 4. Change one room, publish again ──────────────────────────────────
    section('4. Change one room and publish again');
    // 12th Bio ICSE, Soniya ma'am at 4:30 PM: room 8 → room 2.
    const moved = fixed.map((e: any) =>
      e.tempId === at('D14').tempId ? { ...e, roomNumber: 2 } : e,
    );
    r = await saveDraft(moved);
    r = await preview();
    eq(
      'the preview: one class changed, the 12th Bio ICSE batch and Soniya ma’am to be told',
      [
        r.body.firstPublish,
        r.body.summary.changed,
        r.body.messages.batches.map((m: any) => m.label),
        r.body.messages.teachers.map((m: any) => m.name),
      ],
      [false, 1, ['Class 12 Biology ICSE'], ['Soniya Arora']],
    );
    r = await publish((r.body.confirmations ?? []).map((c: any) => c.rule));
    eq(
      'published as version 2',
      [r.status, r.body.version, r.body.firstPublish],
      [200, 2, false],
    );
    const changed = told();
    note('Republish after the room change', changed);
    eq(
      'only that class’s people are told, under "Schedule updated", the new room',
      changed,
      {
        'Class 12 Biology ICSE': [
          `Schedule updated: ${DAY_NAME} | 4:30 PM: Room 2`,
        ],
        'Soniya Arora': [
          `Schedule updated: ${DAY_NAME} | 4:30 PM Class 12 Biology ICSE: Room 2`,
        ],
      },
    );
    check('everyone now sees "Updated at"', (await updatedAt()) !== null);

    // ── 5. Unpublish ───────────────────────────────────────────────────────
    section('5. Unpublish the date');
    r = await api.call('POST', day('/unpublish'), admin, { fromVersion: 1 });
    eq(
      'refused when the date changed since the admin looked (409)',
      [r.status, r.body.code, active().length],
      [409, 'DAY_CHANGED', 28],
    );
    r = await api.call('POST', day('/unpublish'), admin, { fromVersion: 2 });
    eq(
      'withdrawn as version 3: its 28 classes switched off',
      [r.status, r.body.version, r.body.summary.removed, active().length],
      [200, 3, 28, 0],
    );
    const withdrawn = told();
    note('Unpublish', withdrawn);
    eq(
      'everyone told about the date is told once that it was withdrawn',
      Object.keys(withdrawn),
      Object.keys(first),
    );
    check(
      `the message: "The schedule for ${DAY_NAME} was withdrawn."`,
      Object.values(withdrawn).every(
        (m) =>
          j(m) ===
          j([
            `Schedule withdrawn: ${DAY_NAME} | The schedule for ${DAY_NAME} was withdrawn.`,
          ]),
      ),
      j(withdrawn).slice(0, 300),
    );
    eq('the weekly timetable shows on the date again', await seenBy(student), [
      '15:30 Weekly Maths',
    ]);
    r = await api.call('GET', day('/versions'), admin);
    eq(
      'its history is kept, the unpublish recorded in it',
      r.body.map((v: any) => `${v.version} ${v.action}`),
      ['3 unpublish', '2 publish', '1 publish'],
    );

    // ── 6. Publish again ───────────────────────────────────────────────────
    section('6. Publish the date again later');
    await saveDraft(moved);
    r = await preview();
    eq(
      'counted as a first publish',
      [r.body.firstPublish, r.body.summary.added],
      [true, 28],
    );
    r = await publish((r.body.confirmations ?? []).map((c: any) => c.rule));
    eq(
      'published as version 4, a first publish',
      [r.status, r.body.version, r.body.firstPublish, active().length],
      [200, 4, true, 28],
    );
    const again = told();
    note('Publish again after unpublishing', again);
    check(
      'everyone with a class is sent the whole day again',
      Object.keys(again).length === Object.keys(first).length &&
        Object.values(again)
          .flat()
          .every((m) => m.startsWith(`Schedule for ${DAY_NAME} |`)),
      j(Object.keys(again)),
    );
    eq('and it is not "Updated at"', await updatedAt(), null);
  } finally {
    console.log('\nWho was told what, step by step');
    for (const line of record) console.log(`  ${line}`);
  }
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
