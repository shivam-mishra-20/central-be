/**
 * A doubt message can only carry, show or delete its sender's own uploads.
 *
 * Found in the audit of 2026-12-26: a student could name any storage path as an
 * attachment. The server signed it for them, and deleting the message deleted
 * the file.
 *
 * The REAL /api/doubts router over a real socket, in-memory models, and a
 * bucket that records which paths were signed and deleted.
 *
 *   npm run safety:doubt-files
 */

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import {
  bootRoutes,
  check,
  finish,
  section,
  seedUser,
  type Harness,
  type TestUser,
} from './scheduleRouteHarness'; // first: it blanks .env
import { bucketLog } from './fakeBucket';
import mongoose from 'mongoose';
import { rowsIn, seed } from './memoryModels';

const id = () => new mongoose.Types.ObjectId();

function eq(label: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return check(label, a === e, `expected ${e}\n      got      ${a}`);
}

const LECTURE = 'legacy/lectures/paid/chapter-1.mp4';

function seedDoubt(student: TestUser, teacher: TestUser | null, messages: any[] = []): string {
  const [doubt] = seed('Doubt', [
    {
      student: student._id,
      ...(teacher ? { teacher: teacher._id } : {}),
      subject: 'Physics',
      question: 'Why?',
      status: 'pending',
      messages: messages.map((m) => ({ _id: id(), createdAt: new Date(), message: 'hi', attachments: [], ...m })),
    },
  ]);
  return String(doubt._id);
}

const messagesOf = (doubtId: string): any[] =>
  rowsIn('Doubt').find((d) => String(d._id) === doubtId)!.messages;

const attachment = (storagePath: string, fileId = String(id())) => ({
  fileId,
  fileName: 'photo.jpg',
  fileType: 'image/jpeg',
  fileSize: 10,
  url: storagePath,
  storagePath,
});

/** What the app does: ask for a path, (upload), save the record. */
async function upload(h: Harness, user: TestUser, doubtId: string) {
  const asked = await h.call('POST', '/api/doubts/upload-url', user, {
    fileName: 'photo.jpg', fileType: 'image/jpeg', doubtId,
  });
  if (asked.status !== 200) return asked;
  return h.call('POST', '/api/doubts/save-file-metadata', user, {
    fileName: 'photo.jpg', fileType: 'image/jpeg', fileSize: 10, doubtId, storagePath: asked.body.storagePath,
  });
}

async function main() {
  const h = await bootRoutes({ '/api/doubts': require('../../src/routes/api/doubtRoutes').default });
  const asha = seedUser({ name: 'Asha', role: 'student' });
  const dev = seedUser({ name: 'Dev', role: 'student' });
  const rao = seedUser({ name: 'Rao', role: 'teacher' });
  const doubt = seedDoubt(asha, rao);
  const devsDoubt = seedDoubt(dev, rao);

  section('What the app does still works');
  const mine = await upload(h, asha, doubt);
  eq('the student uploads a photo to their doubt', mine.status, 201);
  const file = mine.body.file;
  const sendFile = (f: any) => ({
    message: '📎 Image',
    attachments: [{ fileId: f.id, fileName: f.fileName, fileType: f.fileType, fileSize: f.fileSize, url: f.url, storagePath: f.storagePath }],
  });
  const sent = await h.call('POST', `/api/doubts/${doubt}/messages`, asha, sendFile(file));
  eq('and sends it', sent.status, 201);
  eq('it comes back as a link that opens', sent.body.messages?.[0]?.attachments?.[0]?.url, `https://signed.example/${file.storagePath}`);
  eq('what is stored is the path', messagesOf(doubt)[0].attachments[0].storagePath, file.storagePath);
  eq('saving the same upload twice is answered, not duplicated',
    [(await h.call('POST', '/api/doubts/save-file-metadata', asha, { fileName: 'photo.jpg', fileType: 'image/jpeg', fileSize: 10, doubtId: doubt, storagePath: file.storagePath })).body.file?.id, rowsIn('FileMetadata').length],
    [file.id, 1]);
  const teachers = await upload(h, rao, doubt);
  eq('the teacher sends one back', (await h.call('PUT', `/api/doubts/${doubt}/reply`, rao, { reply: 'See this', attachments: sendFile(teachers.body.file).attachments })).status, 200);
  eq('a message without files', (await h.call('POST', `/api/doubts/${doubt}/messages`, asha, { message: 'Thanks' })).status, 201);

  section('Naming a path is not enough');
  bucketLog.clear();
  const before = messagesOf(doubt).length;
  const made = await h.call('POST', `/api/doubts/${doubt}/messages`, asha, { message: 'x', attachments: [attachment(LECTURE)] });
  eq('a made-up attachment is refused', [made.status, made.body.code], [400, 'ATTACHMENT_NOT_FOUND']);
  const swapped = await h.call('POST', `/api/doubts/${doubt}/messages`, asha, {
    message: 'x', attachments: [{ ...sendFile(file).attachments[0], url: LECTURE, storagePath: LECTURE }],
  });
  eq('a real upload with its path swapped keeps its own path', [swapped.status, messagesOf(doubt)[before].attachments[0].storagePath], [201, file.storagePath]);
  check('the lecture was never signed', !bucketLog.signed.includes(LECTURE));
  eq("the teacher's file cannot be sent as the student's own",
    (await h.call('POST', `/api/doubts/${doubt}/messages`, asha, sendFile(teachers.body.file))).status, 400);
  eq("a file from another conversation cannot be sent here",
    (await h.call('POST', `/api/doubts/${devsDoubt}/messages`, dev, sendFile(file))).status, 400);
  eq('attachments that are not a list', (await h.call('POST', `/api/doubts/${doubt}/messages`, asha, { message: 'x', attachments: 'all' })).status, 400);
  eq('more than ten files', (await h.call('POST', `/api/doubts/${doubt}/messages`, asha, { message: 'x', attachments: Array(11).fill(sendFile(file).attachments[0]) })).status, 400);
  eq('a message that is not text', (await h.call('POST', `/api/doubts/${doubt}/messages`, asha, { message: { $gt: '' } })).status, 400);

  section("Uploading to somebody else's conversation");
  eq('no upload link', (await h.call('POST', '/api/doubts/upload-url', dev, { fileName: 'a.jpg', fileType: 'image/jpeg', doubtId: doubt })).status, 403);
  eq('no record', (await h.call('POST', '/api/doubts/save-file-metadata', dev, { fileName: 'a.jpg', fileType: 'image/jpeg', doubtId: doubt, storagePath: `legacy/doubts/${doubt}/a.jpg` })).status, 403);
  eq("claiming the other side's file as one's own upload", (await h.call('POST', '/api/doubts/save-file-metadata', asha, { fileName: 'a.jpg', fileType: 'image/jpeg', doubtId: doubt, storagePath: teachers.body.file.storagePath })).status, 403);
  eq('a type that is not a photo or PDF', (await h.call('POST', '/api/doubts/save-file-metadata', asha, { fileName: 'a.html', fileType: 'text/html', doubtId: doubt, storagePath: `legacy/doubts/${doubt}/a.html` })).status, 422);

  section('Messages stored before this was checked');
  const planted = { _id: id(), sender: asha._id, senderRole: 'student', attachments: [attachment(LECTURE)] };
  const old = seedDoubt(asha, rao, [planted]);
  bucketLog.clear();
  const read = await h.call('GET', `/api/doubts/${old}`, asha);
  eq('the conversation opens, the planted file does not', [read.status, read.body.messages?.[0]?.attachments?.[0]?.url], [200, '']);
  check('it was not signed', !bucketLog.signed.includes(LECTURE), bucketLog.signed.join());
  eq('deleting the message', (await h.call('DELETE', `/api/doubts/${old}/messages/${planted._id}`, asha)).status, 200);
  eq('does not delete the file it names', bucketLog.deleted, []);
  const old2 = seedDoubt(asha, rao, [{ ...planted, _id: id() }]);
  await h.call('DELETE', `/api/doubts/${old2}/permanent`, rao);
  eq('nor does deleting the conversation', bucketLog.deleted, []);

  section('Deleting');
  const own = `legacy/doubts/${doubt}/`;
  const rows = messagesOf(doubt);
  bucketLog.clear();
  await h.call('DELETE', `/api/doubts/${doubt}/messages/${rows[0]._id}`, asha);
  eq('a file another message still shows stays', bucketLog.deleted, []);
  const last = messagesOf(doubt).find((m) => String(m.attachments?.[0]?.storagePath) === file.storagePath);
  await h.call('DELETE', `/api/doubts/${doubt}/messages/${last._id}`, asha);
  eq('the last message that shows it takes it along', bucketLog.deleted, [file.storagePath]);
  check("both were in this doubt's folder", file.storagePath.startsWith(own), file.storagePath);
  bucketLog.clear();
  eq('the whole conversation', (await h.call('DELETE', `/api/doubts/${doubt}/permanent`, rao)).status, 200);
  eq('takes its own files along', bucketLog.deleted, [teachers.body.file.storagePath]);

  await h.close();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
