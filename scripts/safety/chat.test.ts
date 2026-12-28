/**
 * Direct messages and groups, over the real routes: who may start one, who may
 * read and write in it, what each person sees, and that nobody outside gets in.
 *
 *   npm run safety:chat
 *
 * No database, no network, no Firebase (scheduleRouteHarness, fakeBucket).
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
import { bootRoutes, check, finish, section, seedUser, sent, realNotifications } from './scheduleRouteHarness';
import { bucketLog } from './fakeBucket';
import { rowsIn, seed } from './memoryModels';

const SocketService = require('../../src/services/SocketService').default;
const emitted: { to: string[]; event: string; data: any }[] = [];
const left: { users: string[]; chat: string }[] = [];
SocketService.emitToUsers = (to: string[], event: string, data: any) => emitted.push({ to, event, data });
SocketService.leaveChat = (users: string[], chat: string) => left.push({ users, chat });

const A_PDF = { field: 'file', name: 'Notes week 3.pdf', content: Buffer.from('%PDF-1.4 test'), type: 'application/pdf' };

async function main() {
  const h = await bootRoutes({
    '/api/chat': require('../../src/routes/api/chatRoutes').default,
    '/api/doubts': require('../../src/routes/api/doubtRoutes').default,
  });

  const neha = seedUser({ name: 'Neha Verma', role: 'teacher' });
  const vikram = seedUser({ name: 'Vikram Rao', role: 'teacher' });
  const admin = seedUser({ name: 'Office Admin', role: 'admin' });
  const aarav = seedUser({ name: 'Aarav Singh', role: 'student', classLevel: '11', batch: 'A', phone: '9000000001' });
  const riya = seedUser({ name: 'Riya Sharma', role: 'student', classLevel: 'Class 11', batch: 'B' });
  const kabir = seedUser({ name: 'Kabir Khan', role: 'student', classLevel: '12', batch: 'A' });
  const waiting = seedUser({ name: 'Not Approved', role: 'student', status: 'pending', classLevel: '11' });
  const learner = seedUser({ name: 'Public Learner', role: 'student', accountType: 'PUBLIC_LEARNER' });
  const parent = seedUser({ name: 'A Parent', role: 'parent' });
  const id = (u: { _id: unknown }) => String(u._id);
  const base = '/api/chat';

  section('Finding people');
  const all = await h.call('GET', `${base}/people`, aarav);
  const names = all.body.people.map((p: any) => p.name);
  check('a student sees teachers and classmates', names.includes('Neha Verma') && names.includes('Riya Sharma'), names.join());
  check('never themselves', !names.includes('Aarav Singh'));
  check('nobody who is not approved, no learner, no parent',
    !names.some((n: string) => ['Not Approved', 'Public Learner', 'A Parent'].includes(n)), names.join());
  check('no email or phone is sent', !/@test\.local|9000000001/.test(JSON.stringify(all.body)));
  const eleven = await h.call('GET', `${base}/people?classLevel=11&role=student`, neha);
  check('a class is found however it was written', eleven.body.people.length === 2, JSON.stringify(eleven.body.people));
  const search = await h.call('GET', `${base}/people?q=riya`, neha);
  check('search by name', search.body.people.length === 1 && search.body.people[0].name === 'Riya Sharma');
  check('a search full of symbols is only text', (await h.call('GET', `${base}/people?q=${encodeURIComponent('.*(')}`, neha)).body.total === 0);
  check('the classes to choose from', JSON.stringify((await h.call('GET', `${base}/classes`, neha)).body.classes) === '["11","12"]');
  check('a parent is refused', (await h.call('GET', `${base}/people`, parent)).status === 403);
  check('a learner is refused', (await h.call('GET', `${base}/people`, learner)).status === 403);
  check('nobody signed out', (await h.call('GET', `${base}/people`, null)).status === 401);

  section('One to one');
  check('student to teacher is their doubt thread',
    (await h.call('POST', `${base}/direct`, aarav, { userId: id(neha) })).body.thread === 'doubt');
  check('teacher to student too',
    (await h.call('POST', `${base}/direct`, neha, { userId: id(aarav) })).body.thread === 'doubt');
  const direct = await h.call('POST', `${base}/direct`, aarav, { userId: id(riya) });
  const dm = direct.body.conversationId;
  check('student to student opens a chat', direct.body.thread === 'chat' && Boolean(dm));
  check('the other person opens the same one',
    (await h.call('POST', `${base}/direct`, riya, { userId: id(aarav) })).body.conversationId === dm);
  check('teacher to teacher opens a chat',
    (await h.call('POST', `${base}/direct`, neha, { userId: id(vikram) })).body.thread === 'chat');
  check('nobody can write to someone not approved',
    (await h.call('POST', `${base}/direct`, aarav, { userId: id(waiting) })).status === 404);
  check('nor to a learner', (await h.call('POST', `${base}/direct`, aarav, { userId: id(learner) })).status === 404);
  check('nor to themselves', (await h.call('POST', `${base}/direct`, aarav, { userId: id(aarav) })).status === 404);
  check('a chat opened and never used is in nobody’s list',
    (await h.call('GET', `${base}/conversations`, riya)).body.conversations.length === 0);

  section('Sending');
  emitted.length = 0; sent.length = 0;
  const first = await h.call('POST', `${base}/conversations/${dm}/messages`, aarav, { text: ' Did you finish Q5? ', clientId: 'c1' });
  check('sent, and trimmed', first.status === 201 && first.body.message.text === 'Did you finish Q5?', JSON.stringify(first.body));
  check('both people hear it live',
    emitted.some((e) => e.event === 'chat_message' && e.to.includes(id(riya)) && e.to.includes(id(aarav)) && e.to.length === 2));
  check('only the other one is notified',
    JSON.stringify(sent.filter((s) => s.fn === 'sendChatNotification').map((s) => s.args[0])) === JSON.stringify([[id(riya)]]));
  const again = await h.call('POST', `${base}/conversations/${dm}/messages`, aarav, { text: 'Did you finish Q5?', clientId: 'c1' });
  check('a retry is not a second message', again.status === 200 && again.body.message.id === first.body.message.id && rowsIn('ChatMessage').length === 1);
  check('nothing to send is refused', (await h.call('POST', `${base}/conversations/${dm}/messages`, aarav, { text: '   ' })).status === 400);
  check('too long is refused', (await h.call('POST', `${base}/conversations/${dm}/messages`, aarav, { text: 'x'.repeat(4001) })).status === 400);
  const riyaList = (await h.call('GET', `${base}/conversations`, riya)).body.conversations;
  check('it shows for the other person, unread',
    riyaList.length === 1 && riyaList[0].name === 'Aarav Singh' && riyaList[0].unread === 1 && riyaList[0].lastMessage.text === 'Did you finish Q5?',
    JSON.stringify(riyaList));
  check('and as read for the sender', (await h.call('GET', `${base}/conversations`, aarav)).body.conversations[0].unread === 0);

  section('Reading');
  check('ticks: not read yet', (await h.call('GET', `${base}/conversations/${dm}`, aarav)).body.readAt === null);
  emitted.length = 0;
  await h.call('PUT', `${base}/conversations/${dm}/read`, riya);
  check('ticks: read, once the other opened it', Boolean((await h.call('GET', `${base}/conversations/${dm}`, aarav)).body.readAt));
  check('the sender hears it live', emitted.some((e) => e.event === 'chat_read' && e.to[0] === id(aarav) && e.data.readAt));
  check('no longer unread', (await h.call('GET', `${base}/conversations`, riya)).body.conversations[0].unread === 0);

  section('Nobody outside gets in');
  const m1 = first.body.message.id;
  for (const [who, user] of [['a classmate', kabir], ['a teacher', neha], ['the admin', admin]] as const) {
    const tries = await Promise.all([
      h.call('GET', `${base}/conversations/${dm}`, user),
      h.call('GET', `${base}/conversations/${dm}/messages`, user),
      h.call('POST', `${base}/conversations/${dm}/messages`, user, { text: 'hello' }),
      h.call('PUT', `${base}/conversations/${dm}/read`, user),
      h.call('PUT', `${base}/conversations/${dm}/pin`, user, { messageId: m1 }),
      h.call('PUT', `${base}/conversations/${dm}/messages/${m1}/reaction`, user, { emoji: '👍' }),
      h.call('DELETE', `${base}/conversations/${dm}/messages/${m1}`, user),
      h.upload(`${base}/conversations/${dm}/files`, user, A_PDF),
    ]);
    check(`${who} who is not in it is refused everywhere`, tries.every((t) => t.status === 404), tries.map((t) => t.status).join());
  }
  check('an id that is not an id', (await h.call('GET', `${base}/conversations/nonsense`, aarav)).status === 404);
  check('the socket asks the same question',
    (await SocketService.mayJoinChat(dm, id(riya), 'student', null)) === true &&
      (await SocketService.mayJoinChat(dm, id(kabir), 'student', null)) === false &&
      (await SocketService.mayJoinChat(dm, id(riya), 'parent', null)) === false);

  section('Groups');
  check('a student cannot make one',
    (await h.call('POST', `${base}/groups`, aarav, { name: 'Mine', memberIds: [id(riya)] })).status === 403);
  check('a group needs a name', (await h.call('POST', `${base}/groups`, neha, { name: ' ', memberIds: [id(riya)] })).status === 400);
  check('and people', (await h.call('POST', `${base}/groups`, neha, { name: 'Empty', memberIds: [id(learner), 'x'] })).status === 400);
  sent.length = 0;
  const made = await h.call('POST', `${base}/groups`, neha, {
    name: 'Class 11 – Physics', memberIds: [id(aarav), id(riya), id(vikram), id(learner), id(waiting)],
  });
  const g = made.body.conversation?.id;
  check('a teacher makes one', made.status === 201 && made.body.conversation.memberCount === 4, JSON.stringify(made.body));
  check('learners and unapproved accounts are left out', made.body.members.length === 4);
  check('everyone added is told, not the teacher',
    ((sent.find((s) => s.fn === 'sendChatNotification')?.args[0] as string[]) ?? []).sort().join() === [id(aarav), id(riya), id(vikram)].sort().join());
  check('the group is in every member’s list at once',
    (await h.call('GET', `${base}/conversations`, riya)).body.conversations.some((c: any) => c.id === g));
  check('and in no one else’s', !(await h.call('GET', `${base}/conversations`, kabir)).body.conversations.length);

  const manage = await Promise.all([
    h.call('PATCH', `${base}/conversations/${g}`, aarav, { name: 'Hacked' }),
    h.call('POST', `${base}/conversations/${g}/members`, aarav, { userIds: [id(kabir)] }),
    h.call('DELETE', `${base}/conversations/${g}/members/${id(riya)}`, aarav),
    h.call('PUT', `${base}/conversations/${g}/members/${id(aarav)}`, aarav, { isAdmin: true }),
    h.call('DELETE', `${base}/conversations/${g}`, aarav),
    h.call('PATCH', `${base}/conversations/${g}`, vikram, { name: 'Vikram’s' }),
  ]);
  check('a student, or a teacher who is not its admin, cannot run it', manage.every((r) => r.status === 403), manage.map((r) => r.status).join());
  check('its admin renames it',
    (await h.call('PATCH', `${base}/conversations/${g}`, neha, { name: 'Physics 11' })).body.conversation.name === 'Physics 11');
  check('and adds someone',
    (await h.call('POST', `${base}/conversations/${g}/members`, neha, { userIds: [id(kabir), id(aarav)] })).body.conversation.memberCount === 5);
  check('a student cannot be made its admin',
    (await h.call('PUT', `${base}/conversations/${g}/members/${id(kabir)}`, neha, { isAdmin: true })).status === 400);
  check('the last admin cannot leave it with nobody in charge',
    (await h.call('DELETE', `${base}/conversations/${g}/members/${id(neha)}`, neha)).body.code === 'LAST_GROUP_ADMIN');
  check('another teacher can be made admin',
    (await h.call('PUT', `${base}/conversations/${g}/members/${id(vikram)}`, neha, { isAdmin: true })).status === 200);
  left.length = 0;
  check('someone removed',
    (await h.call('DELETE', `${base}/conversations/${g}/members/${id(kabir)}`, vikram)).body.conversation.memberCount === 4);
  check('stops hearing it, and can no longer read it',
    left.some((l) => l.users[0] === id(kabir) && l.chat === g) && (await h.call('GET', `${base}/conversations/${g}/messages`, kabir)).status === 404);
  check('a student cannot leave a class group', (await h.call('DELETE', `${base}/conversations/${g}/members/${id(aarav)}`, aarav)).status === 403);

  section('In a group');
  const ask = (await h.call('POST', `${base}/conversations/${g}/messages`, aarav, { text: 'Why is entropy never negative?' })).body.message;
  const reply = (await h.call('POST', `${base}/conversations/${g}/messages`, neha, { text: 'Good question', replyTo: ask.id })).body.message;
  check('a reply quotes what it answers', reply.replyTo?.senderName === 'Aarav Singh' && reply.replyTo.text === 'Why is entropy never negative?');
  check('a message of another chat cannot be quoted',
    (await h.call('POST', `${base}/conversations/${g}/messages`, neha, { text: 'x', replyTo: m1 })).body.message.replyTo === null);
  await h.call('PUT', `${base}/conversations/${g}/messages/${ask.id}/reaction`, neha, { emoji: '🔥' });
  await h.call('PUT', `${base}/conversations/${g}/messages/${ask.id}/reaction`, riya, { emoji: '👍' });
  const changed = await h.call('PUT', `${base}/conversations/${g}/messages/${ask.id}/reaction`, neha, { emoji: '👍' });
  check('one reaction each, changed not added', changed.body.reactions.length === 2 && changed.body.reactions.every((r: any) => r.emoji === '👍'), JSON.stringify(changed.body));
  check('and taken back', (await h.call('PUT', `${base}/conversations/${g}/messages/${ask.id}/reaction`, neha, { emoji: null })).body.reactions.length === 1);
  check('only the reactions on offer', (await h.call('PUT', `${base}/conversations/${g}/messages/${ask.id}/reaction`, neha, { emoji: '<b>' })).status === 400);
  check('a student cannot pin in a group', (await h.call('PUT', `${base}/conversations/${g}/pin`, aarav, { messageId: ask.id })).status === 403);
  check('a teacher can', (await h.call('PUT', `${base}/conversations/${g}/pin`, vikram, { messageId: ask.id })).body.pinned?.text === ask.text);
  check('everyone sees it pinned', (await h.call('GET', `${base}/conversations/${g}`, riya)).body.conversation.pinned?.messageId === ask.id);

  await h.call('PUT', `${base}/conversations/${g}/mute`, riya, { muted: true });
  sent.length = 0;
  await h.call('POST', `${base}/conversations/${g}/messages`, neha, { text: 'Test on Monday' });
  check('someone who muted it is not notified', !(sent[0].args[0] as string[]).includes(id(riya)) && (sent[0].args[0] as string[]).includes(id(aarav)));

  await h.call('PATCH', `${base}/conversations/${g}`, neha, { onlyTeachersPost: true });
  check('teachers only: a student is refused', (await h.call('POST', `${base}/conversations/${g}/messages`, aarav, { text: 'hi' })).body.code === 'ONLY_TEACHERS_POST');
  check('files too', (await h.upload(`${base}/conversations/${g}/files`, aarav, A_PDF)).body.code === 'ONLY_TEACHERS_POST');
  check('a teacher still can', (await h.call('POST', `${base}/conversations/${g}/messages`, vikram, { text: 'hi' })).status === 201);
  await h.call('PATCH', `${base}/conversations/${g}`, neha, { onlyTeachersPost: false });

  section('Blocking');
  const blockUrl = (user: any) => `${base}/blocks/${id(user)}`;
  check('a student cannot block a teacher', (await h.call('PUT', blockUrl(neha), aarav)).body.code === 'CANNOT_BLOCK');
  check('nor a teacher a student', (await h.call('PUT', blockUrl(aarav), neha)).body.code === 'CANNOT_BLOCK');
  check('nor anyone themselves', (await h.call('PUT', blockUrl(riya), riya)).status === 404);
  check('a classmate can be blocked, twice is once',
    (await h.call('PUT', blockUrl(aarav), riya)).status === 200 && (await h.call('PUT', blockUrl(aarav), riya)).status === 200 && rowsIn('ChatBlock').length === 1);
  const stopped = await h.call('POST', `${base}/conversations/${dm}/messages`, aarav, { text: 'hello?' });
  check('the blocked one cannot write, and is not told why', stopped.status === 403 && stopped.body.code === 'NOT_ALLOWED' && !/block/i.test(stopped.body.error), JSON.stringify(stopped.body));
  check('nor send a file', (await h.upload(`${base}/conversations/${dm}/files`, aarav, A_PDF)).status === 403);
  const touch = (what: string, body: any) => h.call('PUT', `${base}/conversations/${dm}/${what}`, aarav, body);
  check('nor react or pin', (await touch(`messages/${m1}/reaction`, { emoji: '👍' })).status === 403 && (await touch('pin', { messageId: m1 })).status === 403);
  check('but can take a reaction back', (await touch(`messages/${m1}/reaction`, { emoji: null })).status === 200);
  check('the one who blocked is told to unblock first',
    (await h.call('POST', `${base}/conversations/${dm}/messages`, riya, { text: 'hi' })).body.code === 'YOU_BLOCKED');
  const riyaDm = (await h.call('GET', `${base}/conversations/${dm}`, riya)).body.conversation;
  const aaravDm = (await h.call('GET', `${base}/conversations`, aarav)).body.conversations.find((c: any) => c.id === dm);
  check('each side sees only its own part', riyaDm.blocked === true && !riyaDm.canPost && aaravDm.blocked === false && !aaravDm.canPost);
  check('other chats are untouched', (await h.call('POST', `${base}/conversations/${g}/messages`, aarav, { text: 'still here' })).status === 201);
  await h.call('DELETE', blockUrl(aarav), riya);
  check('undone, they can write again', (await h.call('POST', `${base}/conversations/${dm}/messages`, aarav, { text: 'thanks' })).status === 201);

  section('Reporting');
  const bad = (await h.call('POST', `${base}/conversations/${dm}/messages`, aarav, { text: 'something rude' })).body.message;
  const report = (user: any, body: any) => h.call('POST', `${base}/reports`, user, body);
  check('a reason is needed', (await report(riya, { conversationId: dm, messageId: bad.id })).status === 400);
  check('a message is reported, twice is once',
    (await report(riya, { conversationId: dm, messageId: bad.id, reason: 'abusive', note: 'Please check' })).status === 201 &&
      (await report(riya, { conversationId: dm, messageId: bad.id, reason: 'abusive' })).status === 201 && rowsIn('ChatReport').length === 1);
  await new Promise((r) => setTimeout(r, 20));
  const told = rowsIn('Notification').filter((n) => n.data?.type === 'chat_report');
  check('the admins are told, without the words',
    told.length > 0 && told.every((n) => String(n.userId) === id(admin)) && !JSON.stringify(told).includes('rude'), JSON.stringify(told));
  check('not your own message', (await report(aarav, { conversationId: dm, messageId: bad.id, reason: 'spam' })).body.code === 'OWN_MESSAGE');
  check('nor one you cannot see', (await report(kabir, { conversationId: dm, messageId: bad.id, reason: 'spam' })).status === 404);
  check('a person, from a one-to-one chat', (await report(riya, { conversationId: dm, reason: 'spam' })).status === 201 && rowsIn('ChatReport').length === 2);
  check('a group needs a message', (await report(riya, { conversationId: g, reason: 'spam' })).body.code === 'MESSAGE_REQUIRED');
  check('only an admin sees them',
    (await h.call('GET', `${base}/reports`, neha)).status === 403 && (await h.call('GET', `${base}/reports`, riya)).status === 403);
  await h.call('DELETE', `${base}/conversations/${dm}/messages/${bad.id}`, aarav);
  const reports = (await h.call('GET', `${base}/reports`, admin)).body.reports;
  const kept = reports.find((r: any) => r.aboutMessage);
  check('the words stay after the sender deletes them',
    kept?.text === 'something rude' && kept.reported.name === 'Aarav Singh' && kept.reporter.name === 'Riya Sharma', JSON.stringify(reports));
  check('a teacher cannot close one', (await h.call('PUT', `${base}/reports/${kept.id}/close`, neha)).status === 403);
  await h.call('PUT', `${base}/reports/${kept.id}/close`, admin);
  check('an admin can',
    (await h.call('GET', `${base}/reports`, admin)).body.reports.length === 1 &&
      (await h.call('GET', `${base}/reports?status=closed`, admin)).body.reports[0].id === kept.id);

  section('Deleting');
  check('not someone else’s', (await h.call('DELETE', `${base}/conversations/${g}/messages/${reply.id}`, aarav)).status === 403);
  check('a group admin can', (await h.call('DELETE', `${base}/conversations/${g}/messages/${ask.id}`, neha)).status === 200);
  const after = (await h.call('GET', `${base}/conversations/${g}/messages`, riya)).body.messages;
  const gone = after.find((m: any) => m.id === ask.id);
  check('its words are gone, its place is kept', gone?.deleted === true && gone.text === '' && gone.reactions.length === 0);
  check('from the quote of it, and from the pinned bar',
    !JSON.stringify(after).includes('entropy') && (await h.call('GET', `${base}/conversations/${g}`, riya)).body.conversation.pinned === null);
  check('and from the database', !JSON.stringify(rowsIn('ChatMessage')).includes('entropy'));

  section('Older messages');
  for (let i = 0; i < 45; i++) {
    seed('ChatMessage', [{
      conversation: rowsIn('ChatConversation').find((c) => String(c._id) === dm)!._id, kind: 'text', sender: riya._id,
      senderName: 'Riya Sharma', senderRole: 'student', text: `old ${i}`, attachments: [], reactions: [], deletedAt: null,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(i / 2))),
    }]);
  }
  const seen = new Set<string>(); let before = ''; let pages = 0; let more = true;
  while (more && pages < 10) {
    const page = (await h.call('GET', `${base}/conversations/${dm}/messages?limit=10${before ? `&before=${before}` : ''}`, aarav)).body;
    for (const m of page.messages) seen.add(m.id);
    before = page.messages[page.messages.length - 1].id; more = page.hasMore; pages++;
  }
  const total = rowsIn('ChatMessage').filter((m) => String(m.conversation) === dm).length;
  check('every message once, page by page, even at the same instant', total > 45 && seen.size === total && pages === Math.ceil(total / 10), `${seen.size} in ${pages}`);
  check('a cursor from another chat is refused', (await h.call('GET', `${base}/conversations/${dm}/messages?before=${reply.id}`, aarav)).status === 400);

  section('Files');
  seed('FileMetadata', [{ module: 'homework', entityId: 'x', storagePath: 'legacy/homework/x/secret.pdf', fileName: 'secret.pdf', fileType: 'application/pdf', fileSize: 5, uploadedBy: riya._id }]);
  const secret = rowsIn('FileMetadata')[0];
  const theirs = seed('FileMetadata', [{ module: 'chat', entityId: dm, storagePath: `legacy/chat/${dm}/r.pdf`, fileName: 'r.pdf', fileType: 'application/pdf', fileSize: 5, uploadedBy: riya._id }])[0];
  const mine = seed('FileMetadata', [{ module: 'chat', entityId: dm, storagePath: `legacy/chat/${dm}/n.pdf`, fileName: 'Notes.pdf', fileType: 'application/pdf', fileSize: 5, uploadedBy: aarav._id }])[0];
  const up = await h.upload(`${base}/conversations/${dm}/files`, aarav, A_PDF);
  const upRow = rowsIn('FileMetadata').find((f) => String(f._id) === up.body.file?.fileId);
  check('a member uploads one, into this chat’s own folder',
    up.status === 201 && upRow?.entityId === dm && String(upRow?.uploadedBy) === id(aarav) && upRow?.storagePath.includes(`/chat/${dm}/`), JSON.stringify(up.body));
  check('and can send it', (await h.call('POST', `${base}/conversations/${dm}/messages`, aarav, { text: 'notes', attachments: [{ fileId: up.body.file?.fileId }] })).status === 201);
  check('a program is not a file you can send',
    (await h.upload(`${base}/conversations/${dm}/files`, aarav, { ...A_PDF, name: 'a.exe', type: 'application/x-msdownload' })).status === 422);
  const attach = (chat: string, file: any) => h.call('POST', `${base}/conversations/${chat}/messages`, aarav, { attachments: [{ fileId: String(file._id), storagePath: 'legacy/homework/x/secret.pdf' }] });
  check('a file that is not a chat upload cannot be sent', (await attach(dm, secret)).status === 400);
  check('nor somebody else’s upload', (await attach(dm, theirs)).status === 400);
  check('nor one from another chat', (await attach(g, mine)).status === 400);
  const file = await attach(dm, mine);
  check('your own can, with no words', file.status === 201 && file.body.message.attachments[0].url.includes(`legacy/chat/${dm}/n.pdf`), JSON.stringify(file.body));
  check('the list says what it was', (await h.call('GET', `${base}/conversations`, riya)).body.conversations.find((c: any) => c.id === dm).lastMessage.text === 'Notes.pdf');
  bucketLog.clear();
  await h.call('DELETE', `${base}/conversations/${dm}/messages/${file.body.message.id}`, aarav);
  await new Promise((r) => setTimeout(r, 20));
  check('deleting the message deletes the file', bucketLog.deleted.join() === `legacy/chat/${dm}/n.pdf`);

  section('Deleting a group');
  check('takes its messages and members with it',
    (await h.call('DELETE', `${base}/conversations/${g}`, neha)).status === 200 &&
      !rowsIn('ChatMessage').some((m) => String(m.conversation) === g) && !rowsIn('ChatMember').some((m) => String(m.conversation) === g));
  check('and leaves other chats alone', rowsIn('ChatMember').some((m) => String(m.conversation) === dm));

  section('The doubt thread');
  const opened = await h.call('POST', '/api/doubts', aarav, { teacherId: id(neha), message: 'Sir, Q3 please' });
  const doubtId = String(opened.body._id);
  const q = rowsIn('Doubt')[0].messages[0];
  await h.call('POST', `/api/doubts/${doubtId}/messages`, neha, { message: 'See page 40', replyTo: String(q._id) });
  const answer = rowsIn('Doubt')[0].messages[1];
  check('the pair’s own thread is found from the person',
    (await h.call('POST', `${base}/direct`, aarav, { userId: id(neha) })).body.doubtId === doubtId &&
      (await h.call('POST', `${base}/direct`, neha, { userId: id(aarav) })).body.doubtId === doubtId &&
      (await h.call('POST', `${base}/direct`, riya, { userId: id(neha) })).body.doubtId === null);
  emitted.length = 0;
  await h.call('PUT', `/api/doubts/${doubtId}/read`, neha);
  check('reading it is heard by both sides', emitted[0]?.event === 'doubt_read' && emitted[0].data.by === 'teacher' && emitted[0].to.includes(id(aarav)));
  check('a reply can quote', answer.replyTo?.senderName === 'Aarav Singh' && answer.replyTo.text === 'Sir, Q3 please', JSON.stringify(answer));
  check('a message without one is stored as before', !('replyTo' in q) || q.replyTo === undefined);
  emitted.length = 0;
  const react = await h.call('PUT', `/api/doubts/${doubtId}/messages/${String(answer._id)}/reaction`, aarav, { emoji: '🙏' });
  check('and be reacted to', react.body.reactions?.length === 1 && emitted[0]?.event === 'doubt_reaction');
  check('not by anyone outside it', (await h.call('PUT', `/api/doubts/${doubtId}/messages/${String(answer._id)}/reaction`, riya, { emoji: '🙏' })).status === 403);
  await h.call('DELETE', `/api/doubts/${doubtId}/messages/${String(q._id)}`, aarav);
  check('a deleted message leaves its quotes too', !JSON.stringify(rowsIn('Doubt')[0].messages).includes('Q3 please'));

  check('a doubt message can be reported by the other person in it',
    (await h.call('POST', `${base}/reports`, aarav, { doubtId, messageId: String(answer._id), reason: 'other' })).status === 201);
  check('and by nobody else',
    (await h.call('POST', `${base}/reports`, riya, { doubtId, messageId: String(answer._id), reason: 'other' })).status === 404);

  section('Notices');
  const notice = (body: string, conversationId = dm) =>
    realNotifications.sendChatNotification([id(riya), id(learner)], { title: 'Aarav Singh', body, conversationId }).catch(() => undefined);
  await notice('one'); await notice('two'); await notice('elsewhere', g);
  const inbox = rowsIn('Notification').filter((n) => String(n.userId) === id(riya));
  check('one unread notice per chat, with the latest words',
    inbox.length === 2 && inbox.some((n) => n.message === 'two') && !inbox.some((n) => n.message === 'one'), JSON.stringify(inbox.map((n) => n.message)));
  check('a learner gets none', !rowsIn('Notification').some((n) => String(n.userId) === id(learner)));
  await h.call('PUT', `${base}/conversations/${dm}/read`, riya);
  check('opening the chat marks its notice read, and only its',
    rowsIn('Notification').filter((n) => n.read).length === 1 && rowsIn('Notification').find((n) => n.read)?.data.conversationId === dm);

  section('Indexes for a database that builds none at boot');
  const { ensureChatIndexes } = require('../../src/services/chat/chatIndexes');
  const built: { name: string; key: any; options: any }[] = [];
  const fakeDb = {
    collection: (name: string) => ({
      indexes: async () => {
        const own = built.filter((index) => index.name === name);
        if (!own.length) throw Object.assign(new Error('ns does not exist'), { code: 26 });
        return own.map((index) => ({ key: index.key, unique: index.options.unique }));
      },
      createIndex: async (key: any, options: any) => { built.push({ name, key, options }); return 'ok'; },
    }),
  };
  const states = async (apply: boolean) => (await ensureChatIndexes(fakeDb, apply)).map((row: any) => row.state);
  const dry = await states(false);
  check('a dry run creates nothing', built.length === 0 && dry.length > 0 && dry.every((s: string) => s === 'absent'), dry.join());
  check('then every missing one is created', (await states(true)).every((s: string) => s === 'created') && built.length === dry.length);
  check('a second run changes nothing', (await states(true)).every((s: string) => s === 'present') && built.length === dry.length);
  const uniqueOn = (fields: string) => built.find((index) => Object.keys(index.key).join() === fields && index.options.unique);
  check('one chat for two people, groups left out',
    uniqueOn('orgId,directKey')?.options.partialFilterExpression?.directKey?.$type === 'string', JSON.stringify(built));
  check('one message for one send, others left out',
    uniqueOn('conversation,sender,clientId')?.options.partialFilterExpression?.clientId?.$type === 'string');
  check('one place in a chat, one block', Boolean(uniqueOn('conversation,user') && uniqueOn('user,blocked')));
  check('only the collections of the chat and the Community', built.every((index) => index.name.startsWith('chat') || index.name === 'communityposts'), built.map((i) => i.name).join());
  built[0].options = {};
  check('an index without its unique rule is reported', (await states(true))[0] === 'not unique');
  const refused = await ensureChatIndexes(
    { collection: () => ({ indexes: async () => { throw Object.assign(new Error('not allowed'), { code: 13 }); }, createIndex: async () => 'no' }) }, true,
  ).then(() => false, () => true);
  check('any other database error stops it', refused);

  section('Admins are not written to');
  const stored = () => ['Doubt', 'ChatConversation', 'ChatMember'].map((m) => rowsIn(m).length).join();
  const untouched = stored();
  for (const [who, user] of [['a student', aarav], ['a teacher', neha], ['an admin', admin]] as const) {
    const lists = await Promise.all(['', '?role=staff', '?q=office', '?role=admin'].map((q) => h.call('GET', `${base}/people${q}`, user)));
    check(`${who} is offered no admin`, lists.every((r) => r.status === 200 && !r.body.people.some((p: any) => p.role === 'admin')), JSON.stringify(lists.map((r) => r.body.people)));
  }
  check('the total leaves them out too', (await h.call('GET', `${base}/people?role=staff`, aarav)).body.total === 2);
  check('and cannot be reached by their id',
    (await Promise.all([aarav, neha].map((u) => h.call('POST', `${base}/direct`, u, { userId: id(admin) })))).every((r) => r.status === 403 && r.body.code === 'NOT_ALLOWED'));
  const toOffice = await h.call('POST', '/api/doubts', aarav, { teacherId: id(admin), message: 'Hello office' });
  check('nor by a new doubt', toOffice.status === 403, JSON.stringify(toOffice.body));
  check('nor in a group', (await h.call('POST', `${base}/groups`, neha, { name: 'Only the office', memberIds: [id(admin)] })).body.code === 'NO_PEOPLE');
  check('nothing was left behind by trying', stored() === untouched);
  const oldDoubt = seed('Doubt', [{ student: aarav._id, teacher: admin._id, subject: 'General', question: 'Fees?', status: 'pending', messages: [], createdAt: new Date(), updatedAt: new Date() }])[0];
  check('a chat they already have still opens', (await h.call('POST', `${base}/direct`, aarav, { userId: id(admin) })).body.doubtId === String(oldDoubt._id));
  const directKey = [id(neha), id(admin)].sort().join(':');
  seed('ChatConversation', [{ kind: 'direct', directKey, createdBy: admin._id, memberCount: 2, lastMessageAt: new Date(), lastMessage: { text: 'Hi', sender: admin._id, senderName: 'Office Admin', at: new Date() }, createdAt: new Date() }]);
  const staffChat = await h.call('POST', `${base}/direct`, neha, { userId: id(admin) });
  check('and so does one between staff', staffChat.status === 200 && staffChat.body.thread === 'chat', JSON.stringify(staffChat.body));
  check('which can go on', (await h.call('POST', `${base}/conversations/${staffChat.body.conversationId}/messages`, neha, { text: 'Thank you' })).status === 201);
  check('an admin may still write first', (await h.call('POST', `${base}/direct`, admin, { userId: id(vikram) })).status === 200);

  await h.close();
  finish();
}

main().catch((error) => { console.error(error); process.exit(1); });
