/**
 * One handler per schedule route (schedule-import phase 2, task 4).
 *
 * `/day-view`, `/institute-view` and `/students` were each registered twice.
 * Express answers with the first and never reaches the second, so the second
 * copies were dead code that looked live — and both day views still carried
 * the unescaped name pattern. This suite fails if any method + path is
 * registered twice again, and checks the one behaviour ported from a deleted
 * copy: the institute view orders classes in one time slot by class and batch.
 *
 *   npx ts-node --transpile-only scripts/safety/schedule-route-table.test.ts
 */

// Express's router stack and response bodies are untyped.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import {
  bootScheduleRouter,
  check,
  finish,
  section,
  seedUser,
} from './scheduleRouteHarness'; // first
import { seed } from './memoryModels';

async function main() {
  section('Route table');
  const router = require('../../src/routes/api/scheduleRoutes').default;
  const seen = new Map<string, number>();
  for (const layer of router.stack as any[]) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      const key = `${method.toUpperCase()} ${layer.route.path}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  const twice = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
  check(
    'no method + path is registered twice',
    twice.length === 0,
    twice.join(', '),
  );
  for (const key of ['GET /day-view', 'GET /institute-view', 'GET /students']) {
    check(
      `${key} is registered once`,
      seen.get(key) === 1,
      `${seen.get(key) ?? 0}`,
    );
  }

  section('Institute view order');
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const row = (
    subject: string,
    start: string,
    classLevel: string,
    batch: string,
    room: number,
  ) => ({
    scheduleType: 'regular',
    type: 'class',
    isActive: true,
    dayOfWeek: 3,
    subject,
    startTimeSlot: start,
    endTimeSlot: start === '09:00' ? '10:00' : '11:00',
    classLevel,
    batch,
    batches: [batch],
    roomNumber: room,
    createdBy: admin._id,
  });
  seed('Schedule', [
    row('C', '10:00', '9', 'A', 1),
    row('B', '09:00', '12', 'A', 2),
    row('A', '09:00', '9', 'B', 3),
    row('D', '09:00', '9', 'A', 4),
    row('E', '09:00', '10', 'A', 5),
  ]);
  const api = await bootScheduleRouter();
  try {
    const r = await api.call(
      'GET',
      '/api/schedule/institute-view?date=2026-12-16',
      admin,
    );
    const order = Array.isArray(r.body)
      ? r.body.map((x: any) => x.subject).join('')
      : JSON.stringify(r.body);
    check(
      'by start time, then class (9 before 10 before 12), then batch',
      r.status === 200 && order === 'DAEBC',
      `${r.status} ${order}`,
    );
  } finally {
    await api.close();
  }
}

main()
  .then(() => finish())
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
