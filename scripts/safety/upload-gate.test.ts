/**
 * Who may send the server a file, and how big.
 *
 * Found in the audit of 2026-12-26: study material uploads had no size limit,
 * and the role was checked only after the whole file was in memory. Any signed-in
 * student could take the server down with a few big uploads.
 *
 * REAL routers over a real socket, in-memory models and bucket.
 *
 *   npm run safety:upload-gate
 */

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import { bootRoutes, check, finish, section, seedUser } from './scheduleRouteHarness'; // first: it blanks .env
import { bucketLog } from './fakeBucket';
import { rowsIn, seed } from './memoryModels';

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

const router = (name: string) => require(`../../src/routes/api/${name}`).default;
const MB = 1024 * 1024;

async function main() {
  const h = await bootRoutes({
    '/api/materials': router('materialRoutes'),
    '/api/homework': router('homeworkRoutes'),
    '/api/resources': router('resourceRoutes'),
    '/': require('../../src/middlewares/errorHandler').errorHandler,
  });
  const student = seedUser({ name: 'Asha', role: 'student', classLevel: 'Class 11' });
  const teacher = seedUser({ name: 'Rao', role: 'teacher' });
  const [homework] = seed('Homework', [{ title: 'HW', createdBy: teacher._id, attachments: [], classLevel: 'Class 11', subject: 'Physics' }]);
  const [material] = seed('Material', [{ title: 'Notes', uploadedBy: teacher._id, version: 1, versions: [], subject: 'Physics', classLevel: 'Class 11' }]);

  // A type the file filter turns away: whoever gets that answer had their file read.
  const unread = { field: 'file', name: 'x.exe', content: Buffer.from('MZ') };
  const pdf = (mb: number) => ({ field: 'file', name: 'notes.pdf', content: Buffer.alloc(mb * MB) });
  const fields = { title: 'Notes', subject: 'Physics', classLevel: 'Class 11', assignmentType: 'class', assignedClasses: '["Class 11"]', isPublished: 'false', category: 'notes' };

  section('A student is refused before the file is read');
  for (const path of ['/api/materials/upload', `/api/homework/${homework._id}/upload`, '/api/resources/upload-pdf']) {
    eq(`POST ${path.replace(/[a-f0-9]{24}/, ':id')}`, (await h.upload(path, student, unread)).status, 403);
  }

  section('A teacher uploads as before');
  eq('study material', (await h.upload('/api/materials/upload', teacher, pdf(1), fields)).status, 201);
  eq('homework', (await h.upload(`/api/homework/${homework._id}/upload`, teacher, pdf(1))).status, 200);
  eq('both were stored', bucketLog.saved.length, 2);

  section('There is a limit');
  bucketLog.clear();
  const tooBig = await h.upload('/api/materials/upload', teacher, pdf(51), fields);
  eq('51 MB of study material', [tooBig.status, tooBig.body?.message], [413, 'Uploaded file is too large']);
  eq('nothing was stored', [bucketLog.saved.length, rowsIn('Material').length], [0, 2]);
  void material;

  await h.close();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
