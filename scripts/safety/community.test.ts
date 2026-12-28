/**
 * The Community over the real routes: who gets in, who sees and may change
 * which post, who is notified and what their phone shows, and that an automatic
 * update is posted once and can never spoil what it is about.
 *
 *   npm run safety:community
 *
 * No database, no network, no Firebase (scheduleRouteHarness). Expo is a
 * recorder: this proves what would be sent, not that a phone rang.
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
import {
  bootRoutes, check, finish, realNotifications, realPushDelivery, section, seedRole, seedUser, sent, type Reply, type TestUser,
} from './scheduleRouteHarness'; // first
import mongoose from 'mongoose';
import { rowsIn, seed } from './memoryModels';

require('../../src/core/tenancy/bootstrap').registerTenancy(); // before the Community's model, which gets its `orgId` from it
const SocketService = require('../../src/services/SocketService').default;
const notificationService = require('../../src/services/notificationService');
const pushDelivery = require('../../src/services/pushDelivery');
const CommunityPost = require('../../src/models/CommunityPost').default;
const User = require('../../src/models/User').default;
const { publishCommunityEvent, updateFor } = require('../../src/services/community/communityEvents');
const { listFeed, createPost, unreadCount, postIdFor } = require('../../src/services/community/communityService');
const { communityStaff } = require('../../src/services/community/communityPeople');
const { runWithTenant } = require('../../src/core/tenancy/context');

const pushed: any[] = [];
const live: { to: string[]; event: string; data: any }[] = [];
let ticketFor: (token: string) => any = () => ({ status: 'ok', id: 'ticket' });
realPushDelivery.__setExpoClient({
  chunkPushNotifications: (messages: any[]) => [messages],
  sendPushNotificationsAsync: async (messages: any[]) => {
    pushed.push(...messages);
    return messages.map((m) => ticketFor(m.to));
  },
  getPushNotificationReceiptsAsync: async (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, id === 'dead-ticket' ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' }])),
});
pushDelivery.pushNotifications = realPushDelivery.pushNotifications;
notificationService.sendCommunityNotification = realNotifications.sendCommunityNotification;
SocketService.emitToUsers = (to: string[], event: string, data: any) => live.push({ to, event, data });

const id = (u: { _id: unknown }) => String(u._id);
const token = (name: string) => `ExponentPushToken[${name}]`;
/** Notices go out after the answer. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
const j = (v: unknown) => JSON.stringify(v);

async function main() {
  const h = await bootRoutes({
    '/api/community': require('../../src/routes/api/communityRoutes').default,
    '/api/leaves': require('../../src/routes/api/leaveRoutes').default,
    '/api/schedule/days': require('../../src/routes/api/scheduleDayRoutes').default,
  });
  const base = '/api/community';

  const person = (name: string, role: string, more: Record<string, unknown> = {}) =>
    seedUser({ name, role, pushToken: token(name.split(' ')[0]), ...more });
  const admin = person('Office Admin', 'admin');
  const second = person('Second Admin', 'admin');
  const neha = person('Neha Verma', 'teacher', { profileImage: 'neha.jpg' });
  const vikram = person('Vikram Rao', 'teacher');
  const farid = person('Farid Khan', 'teacher', { firebaseUid: 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9t' });
  const accountant = person('Narrow Admin', 'admin', { roleIds: [seedRole('Accountant', ['reports.read'])] });
  const student = person('Aarav Singh', 'student');
  const parent = person('Aparent Singh', 'parent');
  const learner = person('Learner One', 'student', { accountType: 'PUBLIC_LEARNER' });
  const waiting = person('Pending Teacher', 'teacher', { status: 'pending' });
  const left = person('Gone Teacher', 'teacher', { archivedAt: new Date() });
  const refused = person('Rejected Teacher', 'teacher', { status: 'rejected' });
  const names = new Map([admin, second, neha, vikram, farid, accountant, student, parent, learner, waiting, left, refused].map((u) => [id(u), u.name]));

  const feed = async (user: TestUser, query = '') => (await h.call('GET', `${base}/posts${query}`, user)).body;
  const bodies = (page: any) => page.posts.map((p: any) => p.title || p.body);
  const post = (user: TestUser, body: object) => h.call('POST', `${base}/posts`, user, body);
  const unread = async (user: TestUser) => (await h.call('GET', `${base}/unread-count`, user)).body.count;
  /** The phones that rang since last asked. */
  const phones = async () => {
    await settle();
    return pushed.splice(0);
  };
  const who = (messages: any[]) => messages.map((m) => m.to.slice(18, -1)).sort().join();
  const inbox = (postId: string) => rowsIn('Notification').filter((n) => n.data?.postId === postId);
  const inboxNames = (postId: string) => inbox(postId).map((n) => names.get(String(n.userId))).sort().join();
  const statuses = (replies: Reply[]) => replies.map((r) => r.status).join();

  section('Who gets in');
  const some = (await post(neha, { type: 'message', body: 'Staff meeting at 5 pm', clientId: 'first' })).body.post;
  const everyRoute = (user: TestUser | null) => Promise.all([
    h.call('GET', `${base}/posts`, user), h.call('GET', `${base}/unread-count`, user), h.call('GET', `${base}/people`, user),
    h.call('GET', `${base}/posts/${some.id}`, user), h.call('PUT', `${base}/read`, user, {}),
    h.call('POST', `${base}/posts`, user, { type: 'message', body: 'hello' }), h.call('PUT', `${base}/posts/${some.id}/status`, user, { status: 'done' }),
    h.call('PUT', `${base}/posts/${some.id}/pin`, user, { pinned: true }), h.call('DELETE', `${base}/posts/${some.id}`, user),
  ]);
  for (const [what, user] of [['a student', student], ['a parent', parent], ['a public learner', learner], ['a teacher not approved yet', waiting]] as const) {
    const replies = await everyRoute(user);
    check(`${what} is refused everywhere`, replies.every((r) => r.status === 403) && !j(replies).includes('Staff meeting'), statuses(replies));
  }
  for (const [what, user] of [['a teacher who left', left], ['a rejected teacher', refused], ['nobody signed in', null]] as const)
    check(`${what} is refused everywhere`, (await everyRoute(user)).every((r) => r.status === 401));
  check('nothing was posted by any of them', rowsIn('CommunityPost').length === 1);
  check('a teacher and an admin get in', bodies(await feed(vikram)).length === 1 && bodies(await feed(admin)).length === 1);
  const people = (await h.call('GET', `${base}/people`, neha)).body.people;
  check('the people are the active staff', people.map((p: any) => p.name).join() === 'Farid Khan,Narrow Admin,Neha Verma,Office Admin,Second Admin,Vikram Rao', j(people));
  check('without email, phone or sign-in ids', !/@test\.local|aB3dE5fG/.test(j(people)));
  check('an admin narrowed by a custom role does not count as one', people.find((p: any) => p.name === 'Narrow Admin').admin === false);

  section('A message to everyone');
  const first = await phones();
  check('everyone else is notified, not the author', who(first) === 'Farid,Narrow,Office,Second,Vikram', who(first));
  check('nobody outside the staff', inboxNames(some.id) === 'Farid Khan,Narrow Admin,Office Admin,Second Admin,Vikram Rao', inboxNames(some.id));
  check('in its own words', first[0].title === 'Neha Verma posted in Community' && first[0].body === 'Staff meeting at 5 pm', j(first[0]));
  check('at normal volume', first.every((m) => m.priority === 'normal' && m.sound === 'default' && m.channelId === 'community'), j(first[0]));
  check('a tap opens this post', first[0].data.postId === some.id && first[0].data.screen === '/(teacher)/community' && first[0].data.type === 'community_post');
  check('an admin’s notice is an admin’s', first.find((m) => m.to === token('Office')).data.role === 'admin' && first.find((m) => m.to === token('Vikram')).data.role === 'teacher');
  check('open apps hear of it, the author’s too', live.some((e) => e.event === 'community_changed' && e.data.postId === some.id && e.to.length === 6 && j(e.data).length < 80), j(live));
  check('the author has a face', some.author.name === 'Neha Verma' && some.author.image === 'neha.jpg');

  section('Sent twice');
  const again = await post(neha, { type: 'message', body: 'Staff meeting at 5 pm', clientId: 'first' });
  check('a retry is the same post', again.status === 200 && again.body.post.id === some.id && rowsIn('CommunityPost').length === 1, j(again));
  check('and rings nobody again', (await phones()).length === 0 && inbox(some.id).length === 5);
  const pair = await Promise.all([1, 2].map(() => post(vikram, { type: 'message', body: 'Two taps', clientId: 'tap' })));
  check('two at the same moment are one', rowsIn('CommunityPost').filter((p) => p.body === 'Two taps').length === 1 && pair[0].body.post.id === pair[1].body.post.id, statuses(pair));
  check('notified once', (await phones()).filter((m) => m.to === token('Neha')).length === 1);
  check('the same id from someone else is another post', (await post(farid, { type: 'message', body: 'Mine', clientId: 'tap' })).status === 201);
  await phones();

  section('Admins only');
  const secret = (await post(neha, { type: 'message', audience: 'admin_only', body: 'My salary slip is wrong', clientId: 'secret' })).body.post;
  const quiet = await phones();
  check('only full admins are notified', who(quiet) === 'Office,Second' && inboxNames(secret.id) === 'Office Admin,Second Admin', who(quiet));
  check('the phone does not show the words', !j(quiet).includes('salary') && quiet[0].body === 'Open the app to read it.', j(quiet[0]));
  check('open apps of others hear nothing', live.filter((e) => e.data.postId === secret.id).every((e) => e.to.length === 3 && !e.to.includes(id(vikram)) && !e.to.includes(id(accountant))));
  check('the author and the admins see it', [neha, admin, second].length === (await Promise.all([neha, admin, second].map((u) => feed(u)))).filter((p) => bodies(p).includes('My salary slip is wrong')).length);
  for (const [what, user] of [['another teacher', vikram], ['a narrowed admin', accountant]] as const) {
    const tries = await Promise.all([
      h.call('GET', `${base}/posts/${secret.id}`, user), h.call('DELETE', `${base}/posts/${secret.id}`, user),
      h.call('PUT', `${base}/posts/${secret.id}/pin`, user, { pinned: true }), h.call('PUT', `${base}/posts/${secret.id}/status`, user, { status: 'done' }),
    ]);
    check(`${what} does not, by any way in`, tries.every((t) => t.status === 404) && !j([await feed(user), await feed(user, '?type=message'), tries]).includes('salary'), statuses(tries));
  }
  await h.call('PUT', `${base}/read`, vikram, { postIds: [secret.id] });
  check('nor can they mark it read', !rowsIn('CommunityPost').find((p) => String(p._id) === secret.id)!.readBy.map(String).includes(id(vikram)));

  section('Tasks');
  const give = (user: TestUser, more: object) => post(user, { type: 'task', title: 'Check the Class 11 papers', assignees: [id(vikram)], dueDate: '2026-12-30', ...more });
  check('what, and for whom, are needed', statuses(await Promise.all([give(admin, { title: ' ' }), give(admin, { assignees: [] }), give(admin, { dueDate: '30/12/2026' }), give(admin, { title: 'x'.repeat(161) })])) === '400,400,400,400');
  const wrong = await Promise.all([student, waiting, left, parent].map((u) => give(admin, { assignees: [id(vikram), id(u)] })));
  check('only active staff can be given one', wrong.every((r) => r.body.code === 'BAD_ASSIGNEE'), statuses(wrong));
  check('an admins-only task needs admins', (await give(admin, { audience: 'admin_only' })).body.code === 'ASSIGNEE_CANNOT_SEE');
  check('a teacher can keep one for themselves and the office', (await give(neha, { audience: 'admin_only', assignees: [id(neha), id(admin)], title: 'Private task' })).status === 201);
  const hidden = await phones();
  check('its title stays off the locked phone', who(hidden) === 'Office' && !j(hidden).includes('Private task'), j(hidden));
  const task = (await give(admin, { clientId: 'task', assignees: [id(vikram), id(farid), id(admin)] })).body.post;
  const rung = await phones();
  check('only the people it is for are notified, not who gave it', who(rung) === 'Farid,Vikram', who(rung));
  check('with who, what and when', rung[0].title === 'New task from Office Admin' && rung[0].body === 'Check the Class 11 papers. Due Wed 30 Dec', j(rung[0]));
  check('loud, with sound', rung.every((m) => m.priority === 'high' && m.sound === 'default' && m.channelId === 'community-urgent'));
  check('everyone finds it in the feed', bodies(await feed(neha, '?type=task')).includes('Check the Class 11 papers'));
  const move = (user: TestUser, status: string) => h.call('PUT', `${base}/posts/${task.id}/status`, user, { status });
  check('someone it is not for cannot change it', (await move(neha, 'done')).status === 403);
  check('nor to anything unknown', (await move(vikram, 'finished')).status === 400);
  check('someone it is for can', (await move(vikram, 'in_progress')).body.post.task.status === 'in_progress');
  const done = (await move(vikram, 'done')).body.post.task;
  check('done, by whom and when', done.completedBy.name === 'Vikram Rao' && Boolean(done.completedAt), j(done));
  const reopened = (await move(second, 'open')).body.post.task;
  check('any admin can open it again', reopened.status === 'open' && reopened.completedBy === null && reopened.completedAt === null);
  const mine = (await give(neha, { title: 'Bring the lab keys' })).body.post;
  check('whoever gave it can close it', (await h.call('PUT', `${base}/posts/${mine.id}/status`, neha, { status: 'done' })).status === 200);
  check('a message has no status', (await h.call('PUT', `${base}/posts/${some.id}/status`, admin, { status: 'done' })).body.code === 'NOT_A_TASK');
  await phones();
  await move(vikram, 'done');
  check('a change of status rings nobody', (await phones()).length === 0);

  section('Urgent');
  await post(admin, { type: 'message', priority: 'urgent', body: 'Gate 2 is closed.\nUse Gate 1.' });
  const loud = await phones();
  check('said in the title, and loud', loud[0].title === 'Urgent: Office Admin' && loud[0].body === 'Gate 2 is closed. Use Gate 1.' && loud[0].priority === 'high' && loud[0].channelId === 'community-urgent', j(loud[0]));
  await post(neha, { type: 'message', body: 'a '.repeat(400) });
  check('a long message is shortened', (await phones())[0].body.length <= 140);
  await give(admin, { priority: 'urgent', dueDate: null });
  const urgentTask = await phones();
  check('an urgent task without a date', urgentTask[0].title === 'Urgent task from Office Admin' && urgentTask[0].body === 'Check the Class 11 papers', j(urgentTask[0]));
  check('no emojis anywhere', ![...loud, ...rung, ...first, ...urgentTask].some((m) => /\p{Extended_Pictographic}/u.test(m.title + m.body)));

  section('Reading');
  const before = await unread(vikram);
  await h.call('PUT', `${base}/read`, vikram, { postIds: [some.id] });
  check('one read, one fewer', before > 1 && (await unread(vikram)) === before - 1);
  check('twice is once', (await h.call('PUT', `${base}/read`, vikram, { postIds: [some.id] })).body.count === before - 1);
  check('its notice is read with it', inbox(some.id).filter((n) => String(n.userId) === id(vikram)).every((n) => n.read) && inbox(some.id).some((n) => !n.read));
  check('it shows as read to them only', (await feed(vikram)).posts.find((p: any) => p.id === some.id).unread === false && (await feed(farid)).posts.find((p: any) => p.id === some.id).unread === true);
  check('your own posts are never unread', (await feed(neha)).posts.filter((p: any) => p.author?.id === id(neha)).every((p: any) => !p.unread));
  const flagged = await feed(farid, '?limit=50');
  check('the count and the marks agree', (await unread(farid)) === [...flagged.pinned, ...flagged.posts].filter((p: any) => p.unread).length);
  await h.call('PUT', `${base}/read`, vikram, { postIds: 'nonsense' });
  check('a list that is not one reads nothing', (await unread(vikram)) === before - 1);
  check('everything at once', (await h.call('PUT', `${base}/read`, vikram, {})).body.count === 0 && (await unread(farid)) > 0);

  section('Pinning and deleting');
  const pin = (user: TestUser, postId: string, pinned = true) => h.call('PUT', `${base}/posts/${postId}/pin`, user, { pinned });
  check('a teacher cannot pin, not even their own', (await pin(neha, some.id)).status === 403);
  check('an admin can pin anyone’s', (await pin(admin, some.id)).body.post.pinned === true);
  const withPin = await feed(vikram);
  check('it is on top, and not twice', withPin.pinned.length === 1 && withPin.pinned[0].id === some.id && !withPin.posts.some((p: any) => p.id === some.id));
  check('and unpinned', (await pin(admin, some.id, false)).body.post.pinned === false && (await feed(vikram)).pinned.length === 0);
  check('a teacher cannot delete someone else’s', (await h.call('DELETE', `${base}/posts/${task.id}`, neha)).status === 403);
  check('what the app offers is what is allowed', j((await h.call('GET', `${base}/posts/${task.id}`, neha)).body.post.can) === '{"delete":false,"pin":false,"setStatus":false}' &&
    j((await h.call('GET', `${base}/posts/${some.id}`, neha)).body.post.can) === '{"delete":true,"pin":false,"setStatus":false}' &&
    j((await h.call('GET', `${base}/posts/${task.id}`, vikram)).body.post.can) === '{"delete":false,"pin":false,"setStatus":true}');
  check('their own, yes', (await h.call('DELETE', `${base}/posts/${mine.id}`, neha)).status === 200);
  check('an admin any', (await h.call('DELETE', `${base}/posts/${some.id}`, admin)).status === 200);
  await settle();
  check('it is gone for everyone, with its notices', (await h.call('GET', `${base}/posts/${some.id}`, neha)).status === 404 && !bodies(await feed(admin)).includes('Staff meeting at 5 pm') && inbox(some.id).length === 0);
  check('but kept in the database', Boolean(rowsIn('CommunityPost').find((p) => String(p._id) === some.id)?.deletedAt));
  check('a late retry does not bring it back', (await post(neha, { type: 'message', body: 'Staff meeting at 5 pm', clientId: 'first' })).status === 404 && (await phones()).length === 0);

  section('Leave approved');
  const leaveOf = (teacher: TestUser, teacherId: string, more: object = {}) =>
    seed('Leave', [{ teacherId, teacherName: teacher.name, teacherEmail: 'x@test.local', leaveType: 'sick', reason: 'Hospital visit', status: 'pending',
      startDate: new Date('2030-12-16T00:00:00Z'), endDate: new Date('2030-12-16T00:00:00Z'), ...more }])[0];
  const decide = (leave: any, status: string) => h.call('PATCH', `/api/leaves/${leave._id}/status`, admin, { status, rejectionReason: 'Exam week' });
  const updates = () => rowsIn('CommunityPost').filter((p) => p.type === 'update');
  const leave = leaveOf(vikram, id(vikram));
  check('the approval is answered as before', (await decide(leave, 'approved')).status === 200);
  const calm = await phones();
  check('posted with the name and the date', updates().length === 1 && updates()[0].title === 'Leave approved' && updates()[0].body === 'Vikram Rao will be on leave on Mon 16 Dec', j(updates()));
  check('never the reason or the type', !/hospital|sick/i.test(j([await feed(neha), await feed(admin), calm, updates(), inbox(String(updates()[0]._id))])));
  check('quietly', calm.length > 0 && calm.every((m) => m.sound === null && m.priority === 'normal' && m.channelId === 'community-updates' && m.interruptionLevel === 'passive'), j(calm[0]));
  check('not to who approved it, nor to the teacher, who is told directly', who(calm) === 'Farid,Narrow,Neha,Second', who(calm));
  check('it has no author, and does not say who approved it', (await feed(neha)).posts[0].author === null && !j(await feed(neha, '?type=update')).includes(id(admin)));
  check('the leave record itself is for admins', (await feed(neha)).posts[0].entity === null && (await feed(admin)).posts[0].entity.id === String(leave._id));
  const fromFirebase = leaveOf(farid, 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9t', { endDate: new Date('2030-12-18T00:00:00Z') });
  // The models in memory take any id; MongoDB's refuse one that is not an ObjectId.
  const findOne = User.findOne;
  User.findOne = function (filter: any) {
    new mongoose.Query().cast(User, { ...filter });
    return findOne.call(this, filter);
  };
  const answer = await decide(fromFirebase, 'approved');
  User.findOne = findOne;
  check('a teacher filed under a Firebase id is approved without an error', answer.status === 200, j(answer));
  check('several days, and not to that teacher', who(await phones()) === 'Narrow,Neha,Second,Vikram' && updates()[1].body === 'Farid Khan will be on leave from Mon 16 Dec to Wed 18 Dec', j(updates()[1]));
  check('that teacher is told directly, once', j(sent.filter((s) => s.fn === 'sendStaffNotifications' && j(s.args[0]) === j([id(farid)])).map((s) => (s.args[1] as any).title)) === j(['Leave Approved']), j(sent));
  await decide(leaveOf(neha, id(neha)), 'rejected');
  check('a rejected leave is not posted', (await phones()).length === 0 && updates().length === 2 && !j(await feed(admin)).includes('Exam week'));
  const past = { type: 'leave_approved', leaveId: 'x', teacherId: '', teacherName: 'Neha', startDate: new Date('2026-12-01'), endDate: new Date('2026-12-01'), actorId: '' };
  check('approved afterwards', updateFor(past, '2026-12-10').body === 'Neha was on leave on Tue 1 Dec');

  section('The same event again');
  const event = { type: 'leave_approved', leaveId: String(leave._id), teacherId: id(vikram), teacherName: 'Vikram Rao', startDate: leave.startDate, endDate: leave.endDate, actorId: id(admin) };
  await Promise.all([publishCommunityEvent(event), publishCommunityEvent(event), publishCommunityEvent(event)]);
  check('no second post and no second notice', updates().length === 2 && (await phones()).length === 0);
  const fresh = { ...event, leaveId: 'another' };
  await Promise.all([publishCommunityEvent(fresh), publishCommunityEvent(fresh)]);
  check('two at once are one', updates().length === 3 && who(await phones()) === 'Farid,Narrow,Neha,Second');
  const freshId = String(postIdFor('event', 'leave_approved', 'another'));
  await h.call('DELETE', `${base}/posts/${freshId}`, admin);
  await publishCommunityEvent(fresh);
  check('one an admin deleted stays deleted', !(await feed(admin)).posts.some((p: any) => p.id === freshId) && (await phones()).length === 0);
  // Saved, and cut off before anyone was told: the next try tells them.
  const cutOff = { ...event, leaveId: 'cut-off' };
  const sendReal = notificationService.sendCommunityNotification;
  seed('CommunityPost', [{ _id: postIdFor('event', 'leave_approved', 'cut-off'), type: 'update', audience: 'everyone', author: null, title: 'Leave approved', body: 'x', readBy: [], notifiedAt: null, deletedAt: null, createdAt: new Date() }]);
  await publishCommunityEvent(cutOff);
  check('a retry finishes what was cut off', (await phones()).length > 0);

  section('When the Community fails');
  const create = CommunityPost.create;
  CommunityPost.create = async () => { throw new Error('the database is away'); };
  const during = leaveOf(vikram, id(vikram));
  const kept = await decide(during, 'approved');
  check('the leave is still approved', kept.status === 200 && rowsIn('Leave').find((l) => String(l._id) === String(during._id))!.status === 'approved', j(kept));
  check('nothing is thrown at the caller', (await publishCommunityEvent(event).then(() => 'fine', () => 'threw')) === 'fine' && (await publishCommunityEvent({ type: 'nonsense' }).then(() => 'fine', () => 'threw')) === 'fine');
  CommunityPost.create = create;
  notificationService.sendCommunityNotification = async () => { throw new Error('no notices today'); };
  check('a post is saved when its notices fail', (await post(neha, { type: 'message', body: 'Still here' })).status === 201);
  await settle();
  notificationService.sendCommunityNotification = sendReal;

  section('Schedule published');
  const DAY = '2030-12-18';
  const publishes = () => updates().filter((p) => p.eventType === 'schedule_published').map((p) => `${p.title} | ${p.body}`);
  const { publishDay, restoreDay, clearDay, unpublishDay } = require('../../src/services/schedule/scheduleDays');
  check('the schedule’s own functions are the ones tested', [publishDay, restoreDay, clearDay, unpublishDay].every((f) => typeof f === 'function'));
  const day = (path: string, body: object) => h.call('POST', `/api/schedule/days/${DAY}${path}`, admin, { confirmed: ['datePast', 'dateFarAhead', 'combinedAcrossClasses'], ...body });
  const draft = async (startTimeSlot: string, endTimeSlot: string) => {
    const saved = await h.call('PUT', `/api/schedule/days/${DAY}/draft`, admin, {
      rows: [{ classLevel: '11', batches: ['Sanyam'], subject: 'Physics', teacherId: id(neha), teacherName: 'Neha Verma', startTimeSlot, endTimeSlot, roomNumber: null, notes: '' }],
      source: { type: 'manual' },
    });
    return saved;
  };
  seed('Batch', [{ name: 'Sanyam', classLevels: ['11'], aliases: [] }]);
  seed('Subject', [{ name: 'Physics', aliases: [], order: 0, isActive: true }]);
  const drafted = await draft('09:00', '10:00');
  const out = await day('/publish', {});
  await phones();
  check('a day published for the first time', out.status === 200 && j(publishes()) === j(['Schedule published | The schedule for Wed 18 Dec is ready']), j([drafted.status, drafted.body, out.body, publishes()]).slice(0, 900));
  await day('/publish', {});
  check('publishing the same again posts nothing', publishes().length === 1);
  await draft('10:00', '11:00');
  await day('/publish', {});
  await phones();
  check('a changed day says so', publishes()[1] === 'Schedule updated | The schedule for Wed 18 Dec has changed', j(publishes()));
  const dayPost = (await feed(neha, '?type=update')).posts.find((p: any) => p.eventType === 'schedule_published');
  check('and everyone can open that day from it', j(dayPost.entity) === j({ kind: 'schedule_day', id: DAY }), j(dayPost));
  await day('/unpublish', {});
  check('withdrawing it posts nothing', publishes().length === 2, j(publishes()));

  section('The feed');
  const old = Date.now() - 3 * 24 * 3600_000;
  seed('CommunityPost', Array.from({ length: 45 }, (_, i) => ({
    type: 'message', audience: 'everyone', priority: 'normal', author: vikram._id, authorName: 'Vikram Rao', title: '', body: `Old ${i}`, readBy: [], pinnedAt: null, deletedAt: null,
    // Pairs share a moment, so the pages have to break ties.
    createdAt: new Date(old - Math.floor(i / 2) * 60_000), updatedAt: new Date(),
  })));
  const seen: string[] = [];
  let cursor = '';
  let pages = 0;
  do {
    const page = await feed(neha, `?type=message&limit=20${cursor ? `&cursor=${cursor}` : ''}`);
    seen.push(...page.posts.map((p: any) => p.id));
    cursor = page.nextCursor ?? '';
    pages++;
  } while (cursor && pages < 10);
  const expected = rowsIn('CommunityPost').filter((p) => p.type === 'message' && !p.deletedAt).length;
  check('page by page, nothing twice and nothing missed', pages > 2 && new Set(seen).size === seen.length && seen.length === expected, `${pages} pages, ${seen.length} of ${expected}`);
  const top = (await feed(neha)).posts;
  check('newest first', top.every((p: any, i: number) => i === 0 || top[i - 1].createdAt >= p.createdAt));
  for (const type of ['update', 'task', 'message'])
    check(`only ${type}s`, (await feed(neha, `?type=${type}`)).posts.every((p: any) => p.type === type));
  check('a filter or a page that does not exist', statuses(await Promise.all([h.call('GET', `${base}/posts?type=secret`, neha), h.call('GET', `${base}/posts?cursor=abc`, neha)])) === '400,400');
  seed('CommunityPost', [{ type: 'message', audience: 'everyone', author: vikram._id, title: '', body: 'Last year', readBy: [], deletedAt: null, pinnedAt: null, createdAt: new Date(Date.now() - 40 * 24 * 3600_000) }]);
  const wholeCount = await unread(neha);
  await h.call('PUT', `${base}/read`, neha, {});
  check('something from last month is not unread', wholeCount > 0 && (await unread(neha)) === 0);
  check('empty posts and wrong kinds are refused', statuses(await Promise.all([post(neha, { type: 'message', body: '  ' }), post(neha, { type: 'update', body: 'x' }), post(neha, { type: 'message', body: 'x', audience: 'students' }), post(neha, { type: 'message', body: 'x'.repeat(4001) })])) === '400,400,400,400');
  const forged = (await post(neha, { type: 'message', body: 'Forged', author: id(admin), pinnedAt: new Date(), eventType: 'leave_approved', createdAt: '2020-01-01' })).body.post;
  check('nobody can post as someone else, pinned, or as the system', forged.author.id === id(neha) && !forged.pinned && forged.eventType === null);
  await phones();

  section('Two institutes');
  process.env.TENANT_ENFORCEMENT = 'enforce';
  const inOrg = <T>(orgId: string, run: () => Promise<T>): Promise<T> => runWithTenant({ orgId, source: 'session' }, run);
  const [asha] = seed('User', [{ name: 'Asha', role: 'teacher', status: 'approved', orgId: 'org-a' }]);
  const [bela] = seed('User', [{ name: 'Bela', role: 'admin', status: 'approved', orgId: 'org-b' }]);
  const viewer = (u: any) => ({ id: String(u._id), name: u.name, admin: u.role === 'admin' });
  await inOrg('org-a', () => createPost(viewer(asha), { type: 'message', body: 'For institute A' }));
  check('a post stays in its institute', (await inOrg('org-a', () => listFeed(viewer(asha), { limit: 20 }))).posts.length === 1 && (await inOrg('org-b', () => listFeed(viewer(bela), { limit: 20 }))).posts.length === 0, j(rowsIn('CommunityPost').slice(-1)));
  check('and so do the counts and the people', (await inOrg('org-b', () => unreadCount(viewer(bela)))) === 0 && (await inOrg('org-b', () => communityStaff())).map((p: any) => p.name).join() === 'Bela');
  const same = await Promise.all(['org-a', 'org-b'].map((org) => inOrg(org, async () => String(postIdFor('event', 'schedule_published', '2026-12-16', '1')))));
  check('the same day in two institutes is two posts', same[0] !== same[1]);
  process.env.TENANT_ENFORCEMENT = 'off';

  section('Phones that are gone');
  seed('PushDevice', [{ userId: vikram._id, token: token('VikramOld'), platform: 'android', installationId: 'old' }]);
  ticketFor = (to) => (to === token('VikramOld') ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: 'ticket' });
  await post(neha, { type: 'message', body: 'Who is there?' });
  const rang = await phones();
  check('every phone of a person is tried', rang.filter((m) => m.to.includes('Vikram')).length === 2, who(rang));
  check('a dead one is removed, the live one kept', rowsIn('PushDevice').length === 0 && rowsIn('User').find((u) => String(u._id) === id(vikram))!.pushToken === token('Vikram'));
  await realPushDelivery.checkReceipts([{ token: token('Farid'), ticketId: 'dead-ticket' }, { token: token('Vikram'), ticketId: 'ok' }]);
  const tokens = rowsIn('User').filter((u) => u.pushToken).map((u) => u.name);
  check('also when only the receipt says so', !tokens.includes('Farid Khan') && tokens.includes('Vikram Rao'));

  section('Every other notification');
  const usual = realPushDelivery.messagesFor([{ _id: 'n', userId: 'u', title: 'Late today', message: 'You arrived at 9:20', data: { type: 'attendance' } }], new Map([['u', [token('x')]]]))[0].message;
  check('is sent exactly as before', j(usual) === j({ to: token('x'), sound: 'default', priority: 'high', channelId: 'default', title: 'Late today', body: 'You arrived at 9:20', data: { notificationId: 'n', type: 'attendance' } }), j(usual));

  await h.close();
  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
