/**
 * What a phone and an inbox are given, so that a tap opens the exact page:
 * leave, chats, results, the office's notices, and what a person switched off.
 *
 *   npm run safety:notifications
 *
 * No database, no network, no Firebase, no Expo (scheduleRouteHarness).
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
import { bootRoutes, check, finish, realNotifications, realPushDelivery, section, seedUser } from './scheduleRouteHarness'; // first
import './fakeBucket';
import mongoose from 'mongoose';
import { rowsIn, seed } from './memoryModels';

const SocketService = require('../../src/services/SocketService').default;
const notificationService = require('../../src/services/notificationService');
const pushDelivery = require('../../src/services/pushDelivery');

const pushed: any[] = [];
const live: { to: string; data: any }[] = [];
realPushDelivery.__setExpoClient({
  chunkPushNotifications: (messages: any[]) => [messages],
  sendPushNotificationsAsync: async (messages: any[]) => { pushed.push(...messages); return messages.map(() => ({ status: 'ok' })); },
});
pushDelivery.pushNotifications = realPushDelivery.pushNotifications;
for (const name of ['sendStaffNotifications', 'sendStudentNotifications', 'sendChatNotification', 'createAndSendNotification']) notificationService[name] = realNotifications[name];
SocketService.emitToUser = (to: string, event: string, data: any) => { if (event === 'notification') live.push({ to, data }); };
SocketService.emitToUsers = () => undefined;

const id = (u: { _id: unknown }) => String(u._id);
const j = (v: unknown) => JSON.stringify(v);
/** Notices go out after the answer. */
const phones = async () => { await new Promise((resolve) => setTimeout(resolve, 40)); return pushed.splice(0); };
const to = (messages: any[]) => messages.map((m) => m.to.slice(18, -1)).sort().join();

async function main() {
  const h = await bootRoutes({
    '/api/leaves': require('../../src/routes/api/leaveRoutes').default,
    '/api/chat': require('../../src/routes/api/chatRoutes').default,
    '/api/notifications': require('../../src/routes/api/notificationRoutes').default,
  });
  const person = (name: string, role: string, more: Record<string, unknown> = {}) => seedUser({ name, role, pushToken: `ExponentPushToken[${name.split(' ')[0]}]`, ...more });
  const admin = person('Office Admin', 'admin');
  const second = person('Second Admin', 'admin');
  const neha = person('Neha Verma', 'teacher');
  const vikram = person('Vikram Rao', 'teacher');
  const aarav = person('Aarav Singh', 'student');
  const riya = person('Riya Sharma', 'student');
  const inbox = (u: { _id: unknown }) => rowsIn('Notification').filter((n) => String(n.userId) === id(u));

  section('A leave request reaches the admins');
  const asked = await h.call('POST', '/api/leaves', neha, { leaveType: 'sick', startDate: '2030-12-16T06:00:00Z', endDate: '2030-12-18T06:00:00Z', reason: 'Hospital visit' });
  let rang = await phones();
  check('it is saved', asked.status === 201, j(asked.body));
  check('every admin’s phone rings, and nobody else’s', to(rang) === 'Office,Second', to(rang));
  check('once in each inbox', inbox(admin).length === 1 && inbox(second).length === 1 && inbox(neha).length === 0);
  check('an open app hears it at once', live.map((x) => x.to).sort().join() === [id(admin), id(second)].sort().join());
  check('with who and when', rang[0].body === 'Neha Verma asked for leave from Mon 16 Dec to Wed 18 Dec', rang[0].body);
  check('never the reason or the kind of leave', !/hospital|sick/i.test(j([rang, live, inbox(admin)])));
  check('a tap opens the requests, at this one', rang[0].data.screen === '/(teacher)/more/leave-requests' && rang[0].data.role === 'admin' && rang[0].data.leaveId === String(asked.body._id), j(rang[0].data));
  check('and names the notice, to mark it read', rang.every((m) => rowsIn('Notification').some((n) => String(n._id) === m.data.notificationId)));

  section('The answer reaches the teacher');
  await h.call('PATCH', `/api/leaves/${asked.body._id}/status`, admin, { status: 'approved' });
  rang = (await phones()).filter((m) => m.to.includes('Neha'));
  check('one push and one line in the inbox, not two', rang.length === 1 && inbox(neha).length === 1, j(inbox(neha)));
  check('it opens their own leave', rang[0].data.type === 'leave' && rang[0].data.screen === '/(teacher)/more/leaves' && rang[0].data.leaveId === String(asked.body._id));
  check('with the days', rang[0].body === 'Your leave from Mon 16 Dec to Wed 18 Dec is approved', rang[0].body);
  const other = await h.call('POST', '/api/leaves', vikram, { leaveType: 'personal', startDate: '2030-12-20T06:00:00Z', endDate: '2030-12-20T06:00:00Z', reason: 'Home' });
  await phones();
  await h.call('PATCH', `/api/leaves/${other.body._id}/status`, admin, { status: 'rejected', rejectionReason: 'Exam week' });
  rang = await phones();
  check('turned down: only that teacher, with the reason given', to(rang) === 'Vikram' && rang[0].body === 'Your leave on Fri 20 Dec was not approved. Exam week', j(rang));

  section('A chat');
  const group = (await h.call('POST', '/api/chat/groups', neha, { name: 'Class 10 Physics', memberIds: [aarav, riya, vikram].map(id) })).body.conversation;
  await phones();
  seed('ChatMember', [{ conversation: new mongoose.Types.ObjectId(group.id), user: admin._id, isAdmin: false, joinedAt: new Date(), lastReadAt: null, muted: false }]); // added before admins left the chats
  await h.call('POST', `/api/chat/conversations/${group.id}/messages`, neha, { text: 'Bring your notebook' });
  rang = await phones();
  const of = (name: string) => rang.find((m) => m.to.includes(name));
  check('everyone else in it', to(rang) === 'Aarav,Office,Riya,Vikram', to(rang));
  check('each notice names the chat', rang.every((m) => m.data.conversationId === group.id && m.data.type === 'chat_message'));
  check('and is for the role of who gets it', of('Aarav').data.role === 'student' && of('Aarav').data.screen === '/(student)/doubts' && of('Vikram').data.role === 'teacher' && of('Office').data.role === 'admin' && of('Office').data.screen === '/(teacher)/doubts');
  check('one stack per chat on the phone, each message with an id of its own', rang.every((m) => m.threadId === `chat-${group.id}` && !('tag' in m)), j(rang[0]));
  check('nothing that Firebase would drop for a phone that is offline', rang.every((m) => !('collapseId' in m)));

  section('Results');
  const exam = seed('Exam', [{ title: 'Unit Test 3', owner: neha._id }])[0];
  const attempts = [aarav, riya].map((s, i) => seed('Attempt', [{ examId: exam._id, userId: s._id, submittedAt: new Date(2026, 11, 20 + i), resultPublished: true }])[0]);
  seed('ExamEvaluation', [{ examId: exam._id, resultsNotifiedUserIds: [] }]);
  await require('../../src/services/resultNotifications').notifyPublishedResults(String(exam._id));
  rang = await phones();
  check('each student is told', to(rang) === 'Aarav,Riya', to(rang));
  check('and a tap opens their own result', of('Aarav')?.data.attemptId === String(attempts[0]._id) && of('Riya')?.data.attemptId === String(attempts[1]._id), j(rang.map((m) => m.data)));

  section('The office’s own notices');
  await realNotifications.createAndSendNotification({ userId: id(admin), type: 'general', title: 'New enquiry', body: 'x', data: { type: 'admission_lead', kind: 'new', leadId: 'lead1' } });
  await realNotifications.createAndSendNotification({ userId: id(admin), type: 'general', title: 'New Class Request', body: 'x', data: { type: 'class_request', classRequestId: 'req1' } });
  rang = await phones();
  check('an enquiry names the family, a class request itself', rang[0].data.leadId === 'lead1' && rang[1].data.classRequestId === 'req1', j(rang.map((m) => m.data)));

  section('Switched off in the app');
  const { wantsPush } = realPushDelivery;
  const on = { pushNotifications: true, examReminders: true, doubtAlerts: true, scheduleUpdates: true, materialUpdates: true };
  check('no settings, or all on: it rings', wantsPush({ type: 'exam' }, undefined) && wantsPush({ type: 'homework' }, on));
  check('all off: nothing does', ['exam', 'doubt', 'attendance', 'general'].every((type) => !wantsPush({ type }, { ...on, pushNotifications: false })));
  check('one off: only that', !wantsPush({ type: 'schedule', data: { type: 'schedule_update' } }, { ...on, scheduleUpdates: false }) && wantsPush({ type: 'exam' }, { ...on, scheduleUpdates: false }));
  check('messages, in a chat or a doubt', !wantsPush({ type: 'general', data: { type: 'chat_message' } }, { ...on, doubtAlerts: false }) && !wantsPush({ type: 'doubt', data: { type: 'doubt_message' } }, { ...on, doubtAlerts: false }));
  check('homework goes with exams, as the app says', !wantsPush({ type: 'homework', data: { type: 'homework_graded' } }, { ...on, examReminders: false }));
  const quiet = person('Quiet Kabir', 'student', { settings: { ...on, materialUpdates: false } });
  await realNotifications.sendStudentNotifications([id(quiet), id(aarav)], 'New Study Material', 'Light, Physics', { type: 'material', materialId: 'm1' }, 'material');
  rang = await phones();
  check('their phone stays quiet, others’ do not', to(rang) === 'Aarav', to(rang));
  check('the inbox has it all the same', inbox(quiet).length === 1);

  section('Read');
  const mine = inbox(aarav)[0];
  check('only by who it belongs to', (await h.call('PUT', `/api/notifications/${mine._id}/read`, riya)).status === 404 && (await h.call('PUT', `/api/notifications/${mine._id}/read`, aarav)).status === 200);
  check('and it stays read', inbox(aarav).find((n) => String(n._id) === String(mine._id))?.read === true);

  await h.close();
  finish();
}

main().catch((error) => { console.error(error); process.exit(1); });
