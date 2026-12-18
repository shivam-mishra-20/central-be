/**
 * What the daily sheet says is what the timetable keeps (schedule-import
 * phase 3): classes without a room, two teachers in one class, notes, tests,
 * where a class came from — and the short names its labels are matched by.
 *
 * Driven over HTTP through the real routers (scheduleRouteHarness.ts).
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-daily-fields.test.ts
 */

// Response bodies and stored rows are untyped JSON.
/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  CONFIRMED,
  bootScheduleRouter,
  check,
  finish,
  section,
  seedRole,
  seedUser,
  sent,
} from './scheduleRouteHarness'; // first
import { rowsIn, seed } from './memoryModels';
import { invalidateRoomCache } from '../../src/core/config/scheduleRooms';
import { setOrganizationConfig } from '../../src/core/platform/organizations';
import {
  listSubjects,
  setSubjectAliases,
} from '../../src/services/subjectService';
import {
  getBatchMatchData,
  matchBatchName,
  resolveStudentClassAndBatch,
} from '../../src/services/batchConfigService';

const DATE = '2026-12-18';
const j = (v: unknown) => JSON.stringify(v);

async function main() {
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const kamal = seedUser({ name: 'Kamal Joshi', role: 'teacher' });
  const soniya = seedUser({ name: 'Soniya Arora', role: 'teacher' });
  const govind = seedUser({ name: 'Govind Patel', role: 'teacher' });
  const student = seedUser({
    name: 'Ravi Kumar',
    role: 'student',
    classLevel: '11',
    batch: 'Commerce CBSE',
  });
  const id = (user: { _id: unknown }) => String(user._id);
  const api = await bootScheduleRouter();

  const eq = (label: string, actual: unknown, expected: unknown) =>
    check(
      label,
      j(actual) === j(expected),
      `expected ${j(expected)}\n      got      ${j(actual)}`,
    );
  const stored = (scheduleId: unknown) =>
    rowsIn('Schedule').find((r) => String(r._id) === String(scheduleId));
  const teachersTold = () =>
    sent
      .filter((n) => n.fn === 'sendTeacherNotification')
      .map((n) => String(n.args[0]))
      .sort();
  const people = (row: any) =>
    (row?.coTeachers ?? []).map((t: any) => [
      t.teacherId ?? '',
      t.teacherName ?? '',
    ]);

  let hour = 8;
  /** A dated class in its own hour, so only the fields under test can clash. */
  const aClass = (over: Record<string, unknown> = {}) => {
    hour += 1;
    const start = String(hour).padStart(2, '0');
    const end = String(hour + 1).padStart(2, '0');
    return {
      scheduleType: 'custom',
      type: 'class',
      dateKey: DATE,
      startTimeSlot: `${start}:00`,
      endTimeSlot: `${end}:00`,
      subject: 'Accounts',
      classLevel: '11',
      batch: 'Commerce CBSE',
      roomNumber: 4,
      teacherId: id(govind),
      ...over,
    };
  };
  const post = (body: unknown) =>
    api.call('POST', '/api/schedule', admin, body);

  try {
    section('A class without a room');
    for (const roomNumber of [undefined, null, ''] as unknown[]) {
      const r = await post(aClass({ roomNumber }));
      check(
        `roomNumber ${j(roomNumber) ?? 'left out'} is saved (201)`,
        r.status === 201,
        `${r.status} ${j(r.body)}`,
      );
      check('with no room', (stored(r.body._id)?.roomNumber ?? null) === null);
    }
    const message = String(
      sent.find((n) => n.fn === 'sendTeacherNotification')?.args[2] ?? '',
    );
    check(
      'its notification names no room',
      message !== '' && !/ in |room/i.test(message),
      message,
    );

    let r = await post(aClass({ roomNumber: 99 }));
    check(
      'a room that is not on the list is still refused (400)',
      r.status === 400 && /room/i.test(r.body.error),
      j(r.body),
    );

    const roomless = aClass({ roomNumber: null, batch: 'Commerce GSEB' });
    await post(roomless);
    r = await post({
      ...roomless,
      classLevel: '12',
      batch: 'JEE',
      teacherId: id(kamal),
    });
    check(
      'two classes without a room do not clash over it',
      r.status === 201,
      j(r.body),
    );
    r = await post({ ...roomless, classLevel: '9', batch: 'ICSE' });
    check(
      'their teacher still can',
      r.status === 400 && /Govind Patel is already assigned/.test(r.body.error),
      j(r.body),
    );

    const inRoom4 = await post(aClass());
    r = await api.call('PUT', `/api/schedule/${inRoom4.body._id}`, admin, {
      roomNumber: null,
    });
    check(
      'an edit can take the room away',
      r.status === 200 && stored(inRoom4.body._id)?.roomNumber === null,
      j(r.body),
    );
    r = await api.call('PUT', `/api/schedule/${inRoom4.body._id}`, admin, {
      subject: 'Accountancy',
    });
    check(
      'and a later edit does not mind',
      r.status === 200 && r.body.subject === 'Accountancy',
      j(r.body),
    );

    section('Adding by hand: one combined class, or a clash');
    const inP4 = aClass({ roomNumber: 6, batch: 'Commerce CBSE' });
    await post(inP4);
    const acrossClasses = { ...inP4, classLevel: '12', batch: 'JEE' };
    const had = rowsIn('Schedule').length;
    r = await post(acrossClasses);
    eq(
      'the same teacher and room for another class: the admin is asked (409)',
      [
        r.status,
        r.body.code,
        r.body.confirmations?.map((c: any) => c.rule),
        rowsIn('Schedule').length - had,
      ],
      [409, 'CONFIRMATION_NEEDED', ['combinedAcrossClasses'], 0],
    );
    r = await post({ ...acrossClasses, confirmed: ['combinedAcrossClasses'] });
    check(
      'confirmed, it is one combined class',
      r.status === 201 && stored(r.body._id)?.confirmed === undefined,
      j(r.body),
    );
    const acrossId = r.body._id;
    r = await api.call('PUT', `/api/schedule/${acrossId}`, admin, {
      subject: 'Accountancy',
    });
    eq(
      'an edit of it asks too',
      [r.status, r.body.code],
      [409, 'CONFIRMATION_NEEDED'],
    );
    r = await api.call('PUT', `/api/schedule/${acrossId}`, admin, {
      subject: 'Accountancy',
      confirmed: ['combinedAcrossClasses'],
    });
    eq(
      'and saves once confirmed',
      [r.status, r.body.subject],
      [200, 'Accountancy'],
    );
    r = await post({
      ...inP4,
      batch: 'Commerce GSEB',
      teacherId: id(kamal),
    });
    check(
      'another teacher in that room is refused, even for the same class',
      r.status === 400 && /is already used by/.test(r.body.error),
      j(r.body),
    );

    section('Two teachers in one class');
    sent.length = 0;
    const shared = aClass({
      teacherId: id(kamal),
      coTeachers: [
        { teacherId: id(soniya), teacherName: 'whatever the client says' },
        { teacherId: id(soniya) },
        { teacherId: id(kamal) },
        { teacherName: 'Zoya' },
        {},
      ],
    });
    r = await post(shared);
    const sharedId = r.body._id;
    check('is saved (201)', r.status === 201, j(r.body));
    eq(
      'each person once, by their account name, the main teacher not repeated',
      people(stored(sharedId)),
      [
        [id(soniya), 'Soniya Arora'],
        ['', 'Zoya'],
      ],
    );
    check(
      'the entries hold nothing else',
      Object.keys(stored(sharedId)?.coTeachers[0]).sort().join() ===
        'teacherId,teacherName',
    );
    eq('both are told', teachersTold(), [id(kamal), id(soniya)].sort());

    r = await post({
      ...shared,
      classLevel: '9',
      batch: 'ICSE',
      roomNumber: 5,
      teacherId: id(soniya),
      coTeachers: [],
    });
    check(
      'the co-teacher is busy',
      r.status === 400 && /Soniya Arora is already assigned/.test(r.body.error),
      j(r.body),
    );
    r = await post({
      ...shared,
      classLevel: '9',
      batch: 'ICSE',
      roomNumber: 5,
      teacherId: id(govind),
      coTeachers: [{ teacherId: id(kamal) }],
    });
    check(
      'and cannot be joined by someone who is',
      r.status === 400 && /Kamal Joshi is already assigned/.test(r.body.error),
      j(r.body),
    );
    const before = rowsIn('Schedule').length;
    r = await post({
      ...shared,
      classLevel: '9',
      batch: 'ICSE',
      roomNumber: 5,
      teacherId: id(govind),
      coTeachers: [],
    });
    check(
      'a free teacher can',
      r.status === 201 && rowsIn('Schedule').length === before + 1,
      j(r.body),
    );

    const view = await api.call(
      'GET',
      `/api/schedule/day-view?date=${DATE}`,
      soniya,
    );
    const mine = view.body.find((c: any) => c._id === sharedId);
    check(
      "the co-teacher's own schedule has the class",
      Boolean(mine),
      j(view.body),
    );
    check(
      'with everyone teaching it',
      mine?.teacherName === 'Kamal Joshi' && mine?.coTeachers.length === 2,
      j(mine),
    );
    check(
      'and only their classes',
      view.body.every(
        (c: any) =>
          c.teacherId === id(soniya) ||
          c.coTeachers.some((t: any) => t.teacherId === id(soniya)),
      ),
    );
    const staff = await api.call(
      'GET',
      `/api/schedule/staff-availability?date=${DATE}`,
      admin,
    );
    const busyAt = (name: string) =>
      staff.body.teachers
        ?.find((t: any) => t.name === name)
        ?.sessions.some(
          (s: any) =>
            s.start === shared.startTimeSlot && s.subject === 'Accounts',
        );
    eq(
      'the staffroom shows both as busy',
      [busyAt('Kamal Joshi'), busyAt('Soniya Arora')],
      [true, true],
    );

    r = await api.call('PUT', `/api/schedule/${sharedId}`, admin, {
      subject: 'Economics',
    });
    eq(
      'an edit that says nothing about them keeps them',
      people(stored(sharedId)).length,
      2,
    );
    r = await api.call('PUT', `/api/schedule/${sharedId}`, admin, {
      teacherId: id(soniya),
    });
    eq(
      'a co-teacher made the main teacher is no longer listed twice',
      people(stored(sharedId)),
      [['', 'Zoya']],
    );
    r = await api.call('PUT', `/api/schedule/${sharedId}`, admin, {
      coTeachers: [],
    });
    eq('an empty list clears them', people(stored(sharedId)), []);

    seed('Leave', [
      {
        teacherId: id(soniya),
        status: 'approved',
        leaveType: 'casual',
        startDate: new Date('2026-12-19T00:00:00+05:30'),
        endDate: new Date('2026-12-19T23:59:59+05:30'),
      },
    ]);
    r = await post(
      aClass({
        dateKey: '2026-12-19',
        coTeachers: [{ teacherId: id(soniya) }],
      }),
    );
    check(
      'a co-teacher on leave is refused by name',
      r.status === 400 &&
        /Soniya Arora is on approved leave/.test(r.body.error),
      j(r.body),
    );

    section('Notes and where a class came from');
    r = await post(
      aClass({
        notes: '  Bring calculators ',
        source: 'excel',
        sourceCell: 'sheet 2!E7',
      }),
    );
    eq(
      'a class made by hand says so, whatever the request says',
      [
        stored(r.body._id)?.source,
        stored(r.body._id)?.sourceCell,
        stored(r.body._id)?.notes,
      ],
      ['manual', undefined, 'Bring calculators'],
    );
    await api.call('PUT', `/api/schedule/${r.body._id}`, admin, {
      source: 'photo',
      notes: 'Room changed',
    });
    eq(
      'an edit changes the note, not the source',
      [stored(r.body._id)?.source, stored(r.body._id)?.notes],
      ['manual', 'Room changed'],
    );

    section('An import: draft, then publish');
    sent.length = 0;
    const row = (over: Record<string, unknown>) => ({
      tempId: 'x',
      classLevel: '11',
      batches: ['Commerce CBSE'],
      startTimeSlot: '15:30',
      endTimeSlot: '16:30',
      teacherId: id(kamal),
      teacherName: 'Kamal Joshi',
      ...over,
    });
    const entries = [
      row({ tempId: 'a', note: 'Extra Class', roomNumber: 4 }),
      row({
        tempId: 'b',
        classLevel: '12',
        batches: ['JEE'],
        startTimeSlot: '16:30',
        endTimeSlot: '17:30',
        coTeachers: [{ teacherId: id(soniya), teacherName: 'Soniya Arora' }],
      }),
      row({
        tempId: 'c',
        classLevel: '9',
        batches: ['ICSE'],
        teacherId: '',
        teacherName: '',
        type: 'exam',
        subject: 'Bio test',
        sourceCell: 'sheet 2!E7',
      }),
    ];
    const other = '2026-12-21';
    const draft = (rows: unknown[]) =>
      api.call('PUT', `/api/schedule/days/${other}/draft`, admin, {
        rows,
        source: { type: 'photo' },
        replace: true,
      });
    r = await draft(entries);
    const roomIssues = r.body.issues.filter(
      (i: any) => i.field === 'roomNumber',
    );
    check(
      'a missing room is a warning, not an error',
      r.body.valid === true,
      j(r.body.issues),
    );
    eq(
      'said for each row without one',
      roomIssues.map((i: any) => [i.tempId, i.severity, i.rule]),
      [
        ['b', 'warning', 'missingRoom'],
        ['c', 'warning', 'missingRoom'],
      ],
    );
    check(
      'in those words',
      roomIssues.every((i: any) => /room missing/i.test(i.message)),
    );
    r = await draft([row({ roomNumber: 45 })]);
    check(
      'a room that does not exist is still an error',
      r.body.valid === false &&
        r.body.issues.some(
          (i: any) => i.rule === 'roomRange' && i.severity === 'error',
        ),
      j(r.body),
    );
    const soniyaAgain = row({
      tempId: 'd',
      classLevel: '10',
      startTimeSlot: '17:00',
      endTimeSlot: '18:00',
      teacherId: id(soniya),
      teacherName: 'Soniya Arora',
    });
    r = await draft([
      { ...entries[1], roomNumber: 4 },
      { ...soniyaAgain, roomNumber: 5 },
    ]);
    check(
      'co-teachers clash inside one import too',
      r.body.valid === false &&
        r.body.issues.some(
          (i: any) =>
            i.rule === 'teacherDoubleBooking' && /Soniya/.test(i.message),
        ),
      j(r.body.issues),
    );
    r = await draft([entries[1], soniyaAgain]);
    check(
      'with no room on either, they may be one class: a warning, not an error',
      r.body.valid === true &&
        r.body.issues.some(
          (i: any) =>
            i.rule === 'teacherSharedWithoutRoom' &&
            i.severity === 'warning' &&
            /Soniya/.test(i.message),
        ),
      j(r.body.issues),
    );

    await draft(entries);
    r = await api.call('POST', `/api/schedule/days/${other}/publish`, admin, {
      confirmed: CONFIRMED,
    });
    check(
      'published',
      r.status === 200 && r.body.summary?.added === 3,
      j(r.body),
    );
    const [a, b, c] = rowsIn('Schedule').filter((x) => x.dateKey === other);
    eq(
      'the note is a note, not part of the subject',
      [a?.subject, a?.notes],
      ['Class 11 · Commerce CBSE', 'Extra Class'],
    );
    eq(
      'rows without a room have none',
      [a?.roomNumber, b?.roomNumber ?? null, c?.roomNumber ?? null],
      [4, null, null],
    );
    eq('co-teachers are saved', people(b), [[id(soniya), 'Soniya Arora']]);
    eq(
      'a test is an exam',
      [a?.type, c?.type, c?.subject],
      ['class', 'exam', 'Bio test'],
    );
    eq(
      'the photo import is the source',
      [a?.source, c?.source, c?.sourceCell],
      ['photo', 'photo', 'sheet 2!E7'],
    );
    eq(
      'each teacher is told once',
      teachersTold(),
      [id(kamal), id(soniya)].sort(),
    );
    const told = sent.find(
      (n) => n.fn === 'sendTeacherNotification' && n.args[0] === id(soniya),
    );
    check(
      'with their own classes',
      /^4:30 PM Class 12 JEE, with Kamal Joshi$/.test(String(told?.args[2])),
      j(told),
    );
    const shown = await api.call(
      'GET',
      `/api/schedule/day-view?date=${other}`,
      student,
    );
    eq(
      'students are shown the note',
      shown.body.map((x: any) => [x.subject, x.notes, x.roomName]),
      [['Class 11 · Commerce CBSE', 'Extra Class', 'Room 4']],
    );
    const gov = await api.call(
      'GET',
      `/api/schedule/institute-view?date=${other}`,
      admin,
    );
    eq(
      'a class without a room is shown as "No room"',
      gov.body
        .filter((x: any) => x.roomNumber === null)
        .map((x: any) => x.roomName),
      ['No room', 'No room'],
    );

    section('Batch short names');
    const [comm] = seed('Batch', [
      { name: 'Commerce CBSE', classLevels: ['11'], isDefault: false },
      { name: 'JEE', classLevels: ['11', '12'], isDefault: false },
    ]);
    const aliasUrl = `/api/schedule/batches/${comm._id}/aliases`;
    const aliases = (name = 'Commerce CBSE') =>
      rowsIn('Batch').find((b) => b.name === name)?.aliases ?? [];
    r = await api.call('POST', aliasUrl, govind, { alias: 'x' });
    check(
      'a teacher cannot add one (403)',
      r.status === 403 && aliases().length === 0,
      j(r.body),
    );
    r = await api.call('POST', aliasUrl, admin, {
      alias: ' 11th  Comm (CBSE) ',
    });
    eq(
      'added, normalised',
      [r.status, r.body.aliases, aliases()],
      [200, ['11th comm cbse'], ['11th comm cbse']],
    );
    r = await api.call('POST', aliasUrl, admin, { alias: '11TH COMM CBSE' });
    eq(
      'adding it again changes nothing',
      [r.status, aliases()],
      [200, ['11th comm cbse']],
    );
    r = await api.call('POST', aliasUrl, admin, { alias: 'commerce-cbse' });
    eq(
      "the batch's own name needs no short name",
      [r.status, aliases()],
      [200, ['11th comm cbse']],
    );
    const jee = rowsIn('Batch').find((b) => b.name === 'JEE');
    r = await api.call(
      'POST',
      `/api/schedule/batches/${jee?._id}/aliases`,
      admin,
      { alias: '11th comm cbse' },
    );
    check(
      "another batch's short name is refused (409)",
      r.status === 409 && /Commerce CBSE/.test(r.body.error),
      j(r.body),
    );
    r = await api.call('POST', aliasUrl, admin, { alias: 'jee' });
    check(
      "another batch's name is refused (409)",
      r.status === 409 && /JEE/.test(r.body.error),
      j(r.body),
    );
    r = await api.call('POST', aliasUrl, admin, { alias: ' () ' });
    check('an empty one is refused (400)', r.status === 400, j(r.body));
    r = await api.call(
      'POST',
      '/api/schedule/batches/ffffffffffffffffffffffff/aliases',
      admin,
      { alias: 'q' },
    );
    check('an unknown batch is 404', r.status === 404, j(r.body));
    r = await api.call('POST', '/api/schedule/batches', admin, {
      name: '11th Comm CBSE',
      classLevels: ['11'],
    });
    check(
      'a new batch cannot take a short name as its name (409)',
      r.status === 409 && /short name/.test(r.body.error),
      j(r.body),
    );
    r = await api.call('PUT', `/api/schedule/batches/${jee?._id}`, admin, {
      name: '11th comm-cbse',
    });
    check(
      'nor can a rename (409)',
      r.status === 409 && rowsIn('Batch').some((b) => b.name === 'JEE'),
      j(r.body),
    );
    r = await api.call('PUT', `/api/schedule/batches/${comm._id}`, admin, {
      description: 'Morning',
      aliases: ['jee'],
    });
    eq(
      'an ordinary edit leaves short names alone',
      [r.status, aliases()],
      [200, ['11th comm cbse']],
    );

    // "Advanced" and "Basic" are folded into "Advanced/Basic" by
    // scripts/merge-advanced-basic-batches.ts; a new one would undo that.
    const batchCount = rowsIn('Batch').length;
    for (const name of ['Advanced', ' basic ', 'ADVANCED', 'Ba sic']) {
      r = await api.call('POST', '/api/schedule/batches', admin, {
        name,
        classLevels: ['10'],
      });
      eq(
        `a new batch called "${name}" is refused (400)`,
        [r.status, r.body.error, r.body.code],
        [400, 'Use the existing Advanced/Basic batch.', 'MERGED_BATCH_NAME'],
      );
    }
    eq('none was made', rowsIn('Batch').length, batchCount);
    r = await api.call('PUT', `/api/schedule/batches/${comm._id}`, admin, {
      name: 'Basic',
    });
    eq(
      'nor can a batch be renamed to one (400)',
      [r.status, r.body.error],
      [400, 'Use the existing Advanced/Basic batch.'],
    );
    for (const name of ['Advanced/Basic', 'Advanced Physics']) {
      r = await api.call('POST', '/api/schedule/batches', admin, {
        name,
        classLevels: ['10'],
      });
      eq(`"${name}" is an ordinary name (201)`, r.status, 201);
    }
    const [oldAdvanced] = seed('Batch', [
      { name: 'Advanced', classLevels: ['10'], aliases: [] },
    ]);
    r = await api.call(
      'PUT',
      `/api/schedule/batches/${oldAdvanced._id}`,
      admin,
      { name: 'Advanced', classLevels: ['10', '9'], description: 'Old' },
    );
    eq(
      'an existing "Advanced" is left to the merge script: it can still be edited',
      [r.status, r.body.name, r.body.classLevels],
      [200, 'Advanced', ['9', '10']],
    );

    const data = await getBatchMatchData();
    eq(
      'matching uses it',
      matchBatchName('11th Comm CBSE', [
        { name: 'Commerce CBSE', aliases: data.batchAliases['Commerce CBSE'] },
      ]),
      'Commerce CBSE',
    );
    eq(
      'a student form accepts it and stores the real name',
      (await resolveStudentClassAndBatch('11', '11th comm cbse')).batch,
      'Commerce CBSE',
    );
    r = await api.call(
      'DELETE',
      `${aliasUrl}?alias=${encodeURIComponent('11th Comm CBSE')}`,
      admin,
    );
    eq('removed', [r.status, aliases()], [200, []]);

    section('Teacher short names and default subject');
    const harsh1 = seedUser({ name: 'Harsh Sharma', role: 'teacher' });
    const harsh2 = seedUser({ name: 'Harsh Vyas', role: 'teacher' });
    seedUser({ name: 'Harsh Pending', role: 'teacher', status: 'pending' });
    const profile = (user: any, body: unknown, as = admin) =>
      api.call('PUT', `/api/schedule/teacher-profiles/${id(user)}`, as, body);
    r = await api.call('GET', '/api/schedule/teacher-profiles', govind);
    check('not for a teacher (403)', r.status === 403);
    r = await profile(
      harsh1,
      { aliases: ['Harsh sir', 'HARSH', "Sharma ma'am"] },
      govind,
    );
    check(
      'nor may one change them (403)',
      r.status === 403 && rowsIn('TeacherProfile').length === 0,
    );
    r = await profile(harsh1, { aliases: ['Harsh sir', 'HARSH', 'H. Sharma'] });
    eq(
      'saved without honorifics or repeats',
      [r.status, r.body.aliases],
      [200, ['harsh', 'h sharma']],
    );
    r = await profile(harsh2, { aliases: ['harsh'] });
    check(
      'one short name, one teacher (409)',
      r.status === 409 && /Harsh Sharma/.test(r.body.error),
      j(r.body),
    );
    r = await profile(harsh2, { aliases: ['Kamal Joshi'] });
    check("nor a colleague's full name (409)", r.status === 409, j(r.body));
    const { subjects } = await listSubjects();
    const biology = subjects.find((s) => s.name === 'Biology');
    check(
      'subjects start as the built-in list',
      biology?.id === 'legacy:Biology',
      j(biology),
    );
    r = await profile(harsh1, { defaultSubjectId: biology?.id });
    const saved = rowsIn('Subject').find((s) => s.name === 'Biology');
    eq(
      'choosing one of them stores it',
      [r.status, r.body.defaultSubjectId],
      [200, String(saved?._id)],
    );
    eq('with how the sheet writes it', saved?.aliases, ['bio']);
    eq(
      'and leaves the short names',
      rowsIn('TeacherProfile').map((p) => [p.teacherId, p.aliases]),
      [[id(harsh1), ['harsh', 'h sharma']]],
    );
    r = await profile(harsh1, { defaultSubjectId: 'ffffffffffffffffffffffff' });
    check('an unknown subject is refused (400)', r.status === 400, j(r.body));
    r = await profile(harsh1, { defaultSubjectId: null });
    eq('null clears it', r.body.defaultSubjectId, null);
    r = await profile(student, { aliases: ['ravi'] });
    check('only teachers have one (404)', r.status === 404, j(r.body));
    r = await api.call('GET', '/api/schedule/teacher-profiles', admin);
    check(
      'the list has every teacher with a class to give',
      r.body.length === 5 && !r.body.some((t: any) => /Pending/.test(t.name)),
      j(r.body.map((t: any) => t.name)),
    );
    const office = seedUser({
      name: 'Timetable Office',
      role: 'teacher',
      roleIds: [seedRole('Timetable', ['schedule.manage', 'classes.manage'])],
    });
    r = await profile(harsh2, { aliases: ['vyas'] }, office);
    check(
      'a timetable coordinator may',
      r.status === 200,
      `${r.status} ${j(r.body)}`,
    );

    section('Subject short names');
    const social = (await listSubjects()).subjects.find(
      (s) => s.name === 'Social Studies',
    );
    eq(
      'replaced, normalised',
      (
        await setSubjectAliases(String(social?.id), [
          'S.S.',
          'SS',
          'social studies',
        ])
      ).aliases,
      ['s s', 'ss'],
    );
    let refused = '';
    await setSubjectAliases(String(social?.id), ['Bio']).catch(
      (e: Error) => (refused = e.message),
    );
    check('one short name, one subject', /Biology/.test(refused), refused);

    const socialNow = (await listSubjects()).subjects.find(
      (s) => s.name === 'Social Studies',
    );
    r = await post(
      aClass({
        dateKey: '2026-12-21',
        subject: 'Social Studies',
        subjectId: socialNow?.id,
      }),
    );
    const linked = r.body._id;
    check(
      'a class can name its subject',
      r.status === 201 && String(stored(linked)?.subjectId) === socialNow?.id,
      j(r.body),
    );
    await api.call('PUT', `/api/schedule/${linked}`, admin, {
      subject: 'social studies',
      notes: 'Map work',
    });
    check(
      'an edit that keeps the subject keeps the link',
      String(stored(linked)?.subjectId) === socialNow?.id,
    );
    await api.call('PUT', `/api/schedule/${linked}`, admin, {
      subject: 'Economics',
    });
    check(
      'another subject text drops it',
      (stored(linked)?.subjectId ?? null) === null,
      j(stored(linked)),
    );

    section('Room short names');
    const rooms = (await api.call('GET', '/api/schedule/rooms', admin)).body;
    r = await api.call('PUT', '/api/schedule/rooms', admin, {
      rooms: [
        ...rooms.map((x: any) =>
          x.number === 2 ? { ...x, aliases: ['P2'] } : x,
        ),
        { name: 'P5' },
      ],
    });
    eq(
      'saved with the room list',
      [
        r.status,
        r.body.find((x: any) => x.number === 2)?.aliases,
        r.body.at(-1),
      ],
      [200, ['p2'], { number: 12, name: 'P5', capacity: 0, active: true }],
    );
    r = await api.call('PUT', '/api/schedule/rooms', admin, {
      rooms: rooms.map((x: any) =>
        x.number === 3 ? { ...x, aliases: ['p2'] } : x,
      ),
    });
    check(
      'one short name, one room (400)',
      r.status === 400 && /p2/.test(r.body.error),
      j(r.body),
    );
    invalidateRoomCache();

    section('The platform console saves its lists again');
    const orgId = 'org-console';
    const [neet] = seed('Batch', [
      { name: 'NEET', classLevels: ['12'], aliases: ['12th neet'], orgId },
    ]);
    const [botany] = seed('Subject', [
      {
        name: 'Botany',
        nameLower: 'botany',
        aliases: ['bot'],
        order: 0,
        isActive: true,
        orgId,
      },
    ]);
    await setOrganizationConfig(orgId, {
      batches: [{ name: 'NEET', classLevels: ['11', '12'] }, { name: 'JEE 2' }],
      subjects: [{ name: 'Zoology' }, { name: 'Botany' }],
    });
    // (This harness runs without tenancy, so new rows carry no organization.)
    const ofOrg = (model: string) =>
      rowsIn(model).filter((x) =>
        ['NEET', 'JEE 2', 'Zoology', 'Botany'].includes(x.name),
      );
    eq(
      'a batch that stays keeps its short names',
      ofOrg('Batch').map((b) => [b.name, b.classLevels, b.aliases]),
      [
        ['NEET', ['11', '12'], ['12th neet']],
        ['JEE 2', [], []],
      ],
    );
    check(
      '(it is a new row, as before)',
      String(ofOrg('Batch')[0]._id) !== String(neet._id),
    );
    eq(
      'a subject that stays keeps its id and short names',
      ofOrg('Subject').map((s) => [
        s.name,
        s.aliases,
        String(s._id) === String(botany._id),
      ]),
      [
        ['Zoology', [], false],
        ['Botany', ['bot'], true],
      ],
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
