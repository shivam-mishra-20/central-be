/**
 * Chats between any two people of an institute, and groups teachers make.
 *
 * ── Which thread two people talk in ─────────────────────────────────────────
 * A student and a teacher already have one continuing conversation: their
 * doubt thread. The website, older app versions and the teacher activity
 * report all read it, so that pair stays there (`usesDoubtThread`) and is never
 * given a second, separate chat here.
 *
 * ── What a caller can reach ─────────────────────────────────────────────────
 * Membership is the only key. Every function that names a conversation starts
 * from the caller's own ChatMember row, so an id proves nothing by itself, and
 * a conversation the caller is not in answers exactly like one that does not
 * exist.
 */
import mongoose, { Types } from 'mongoose';
import { currentOrgId, tenantScope } from '../../core/tenancy';
import { ownOrg } from '../../core/tenancy/queryScope';
import { resolveFileUrl } from '../../core/storage/storageService';
import ChatBlock from '../../models/ChatBlock';
import ChatConversation, { type IChatConversation } from '../../models/ChatConversation';
import ChatMember, { type IChatMember } from '../../models/ChatMember';
import ChatMessage, { type IChatMessage } from '../../models/ChatMessage';
import Doubt from '../../models/Doubt';
import FileMetadata from '../../models/FileMetadata';
import Notification from '../../models/Notification';
import User from '../../models/User';
import { INSTITUTE_ACCOUNT_CLAUSE } from '../../utils/instituteAudience';

export const MAX_GROUP_MEMBERS = 500;
export const MAX_TEXT = 4000;
export const MAX_ATTACHMENTS = 10;
const PREVIEW = 140;
/** A count above this is shown as "99+", so nobody needs it exact. */
const MAX_UNREAD = 100;

export type ChatRole = 'student' | 'teacher' | 'admin';

/** The signed-in person, as the chat sees them. */
export interface ChatViewer {
  id: string;
  role: ChatRole;
  name: string;
}

/** A request the chat refuses, with the words the app shows. */
export class ChatRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ChatRefused';
  }
}

const notFound = () => new ChatRefused(404, 'This conversation is no longer available.', 'CHAT_NOT_FOUND');

export const isStaff = (role: string): boolean => role === 'teacher' || role === 'admin';

/**
 * Who may start writing to whom: any student or teacher of the institute to any
 * other. Nobody starts a chat with an admin: the office has the Community, and
 * no page for chats. A chat an admin already has goes on.
 * The one place to change if that is ever narrowed (students to students, say).
 */
export function mayMessage(_from: ChatRole, to: ChatRole): boolean {
  return to !== 'admin';
}

/** A student and a member of staff talk in their doubt thread. */
export function usesDoubtThread(a: string, b: string): boolean {
  return (a === 'student' && isStaff(b)) || (b === 'student' && isStaff(a));
}

// ── People ──────────────────────────────────────────────────────────────────

/** Accounts that take part in chat: approved, enrolled here, never a learner or a parent. */
function peopleFilter(): Record<string, unknown> {
  return {
    role: { $in: ['student', 'teacher', 'admin'] },
    status: { $nin: ['pending', 'rejected'] },
    ...INSTITUTE_ACCOUNT_CLAUSE,
    ...tenantScope(),
  };
}

export interface ChatPerson {
  id: string;
  name: string;
  role: ChatRole;
  image: string | null;
  classLevel: string | null;
  batch: string | null;
}

/** A person as everyone in the institute may see them. No email, no phone. */
function personOf(user: Record<string, any>): ChatPerson {
  return {
    id: String(user._id),
    name: user.name || 'Unknown',
    role: user.role,
    image: user.profileImage || null,
    classLevel: user.classLevel ? classLabel(user.classLevel) : null,
    batch: user.batch || null,
  };
}

const PERSON_FIELDS = 'name role profileImage classLevel batch';

/** Those of them a chat can be started with (`mayMessage`). */
const canBeWrittenTo = () => ({ ...peopleFilter(), role: { $in: ['student', 'teacher'] } });

/** Accounts store a class as "11" and as "Class 11". Both are "11" here. */
export function classLabel(value: string): string {
  return String(value).replace(/^class\s*/i, '').trim();
}

const classForms = (label: string) => [label, `Class ${label}`];

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface PeopleQuery {
  q?: string;
  role?: string;
  classLevel?: string;
  batch?: string;
  page: number;
  limit: number;
}

export async function listPeople(viewer: ChatViewer, query: PeopleQuery) {
  const filter: Record<string, unknown> = { ...canBeWrittenTo(), _id: { $ne: viewer.id } };
  if (query.role === 'student') filter.role = 'student';
  if (query.role === 'staff') filter.role = 'teacher';
  if (query.q?.trim()) filter.name = { $regex: escapeRegex(query.q.trim().slice(0, 60)), $options: 'i' };
  if (query.classLevel) filter.classLevel = { $in: classForms(classLabel(query.classLevel)) };
  if (query.batch) filter.batch = query.batch;

  const [users, total] = await Promise.all([
    User.find(filter)
      .select(PERSON_FIELDS)
      .sort({ name: 1, _id: 1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    User.countDocuments(filter),
  ]);
  return { people: users.map(personOf), total, page: query.page, hasMore: query.page * query.limit < total };
}

/** The classes there are students in, for choosing a whole class at once. */
export async function listClasses(): Promise<string[]> {
  const raw = (await User.distinct('classLevel', { ...peopleFilter(), role: 'student' })) as string[];
  return [...new Set(raw.filter(Boolean).map(classLabel))].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
}

async function peopleByIds(ids: string[]): Promise<Map<string, ChatPerson>> {
  const valid = [...new Set(ids)].filter((id) => Types.ObjectId.isValid(id));
  if (!valid.length) return new Map();
  // No status clause: someone who has left still has a name on what they said.
  const users = await User.find({ _id: { $in: valid }, ...tenantScope() })
    .select(PERSON_FIELDS)
    .lean();
  return new Map(users.map((u: any) => [String(u._id), personOf(u)]));
}

/** The people `ids` names who can be put in a group. Anyone else is dropped. */
async function reachable(ids: unknown): Promise<ChatPerson[]> {
  if (!Array.isArray(ids)) return [];
  const valid = [...new Set(ids.map(String))].filter((id) => Types.ObjectId.isValid(id));
  if (!valid.length) return [];
  if (valid.length > MAX_GROUP_MEMBERS) {
    throw new ChatRefused(400, `A group can have up to ${MAX_GROUP_MEMBERS} people.`, 'TOO_MANY_PEOPLE');
  }
  const users = await User.find({ ...canBeWrittenTo(), _id: { $in: valid } }).select(PERSON_FIELDS).lean();
  return users.map(personOf);
}

const mayNotWrite = () => new ChatRefused(403, 'Messages go to teachers and students. You cannot write to this person.', 'NOT_ALLOWED');

// ── Access ──────────────────────────────────────────────────────────────────

export interface ChatAccess {
  conversation: IChatConversation;
  member: IChatMember;
  /** May rename the group and choose who is in it. */
  canManage: boolean;
  canPost: boolean;
}

export async function accessTo(viewer: ChatViewer, conversationId: string): Promise<ChatAccess> {
  if (!Types.ObjectId.isValid(conversationId)) throw notFound();
  const [conversation, member] = await Promise.all([
    ChatConversation.findOne({ _id: conversationId, ...tenantScope() }),
    ChatMember.findOne({ conversation: conversationId, user: viewer.id }),
  ]);
  if (!conversation || !member) throw notFound();
  const staff = isStaff(viewer.role);
  return {
    conversation,
    member,
    canManage: conversation.kind === 'group' && staff && (member.isAdmin || viewer.role === 'admin'),
    canPost: staff || !conversation.onlyTeachersPost,
  };
}

async function isMember(conversationId: string, userId: string): Promise<boolean> {
  if (!Types.ObjectId.isValid(conversationId)) return false;
  return Boolean(await ChatMember.exists({ conversation: conversationId, user: userId }));
}

/** Between these two people: did the viewer block the other, did either block. */
async function blocksWith(viewerId: string, otherIds: string[]): Promise<{ byViewer: Set<string>; either: Set<string> }> {
  const byViewer = new Set<string>();
  const either = new Set<string>();
  if (!otherIds.length) return { byViewer, either };
  const rows = await ChatBlock.find({
    $or: [
      { user: viewerId, blocked: { $in: otherIds } },
      { user: { $in: otherIds }, blocked: viewerId },
    ],
  }).lean();
  for (const row of rows) {
    const mine = String(row.user) === viewerId;
    const other = String(mine ? row.blocked : row.user);
    either.add(other);
    if (mine) byViewer.add(other);
  }
  return { byViewer, either };
}

const otherIn = (conversation: { directKey?: string }, viewerId: string) =>
  String(conversation.directKey ?? '')
    .split(':')
    .find((id) => id !== viewerId);

/** A one-to-one chat takes messages only while neither has blocked the other. */
export async function refuseIfBlocked(viewer: ChatViewer, conversation: IChatConversation): Promise<void> {
  const other = conversation.kind === 'direct' ? otherIn(conversation, viewer.id) : undefined;
  if (!other) return;
  const { byViewer, either } = await blocksWith(viewer.id, [other]);
  if (byViewer.has(other)) {
    throw new ChatRefused(403, 'You blocked this person. Unblock them to send a message.', 'YOU_BLOCKED');
  }
  if (either.has(other)) throw new ChatRefused(403, 'You cannot message this person.', 'NOT_ALLOWED');
}

export async function memberIdsOf(conversationId: unknown): Promise<string[]> {
  const rows = await ChatMember.find({ conversation: conversationId }).select('user').lean();
  return rows.map((r) => String(r.user));
}

/** Members who have not muted this chat, besides `exceptId`. */
export async function idsToNotify(conversationId: unknown, exceptId: string): Promise<string[]> {
  const rows = await ChatMember.find({
    conversation: conversationId,
    muted: { $ne: true },
    user: { $ne: exceptId },
  })
    .select('user')
    .lean();
  return rows.map((r) => String(r.user));
}

// ── What the app receives ───────────────────────────────────────────────────

export interface ChatMessageView {
  id: string;
  conversationId: string;
  kind: 'text' | 'event';
  sender: { id: string; name: string; role: ChatRole; image: string | null };
  text: string;
  attachments: { fileId: string; fileName: string; fileType: string; fileSize: number; url: string }[];
  replyTo: { id: string; senderName: string; text: string } | null;
  reactions: { userId: string; emoji: string }[];
  clientId: string | null;
  deleted: boolean;
  createdAt: Date;
}

async function messageView(message: Record<string, any>, people: Map<string, ChatPerson>): Promise<ChatMessageView> {
  const senderId = String(message.sender);
  const orgId = currentOrgId();
  const attachments = message.deletedAt
    ? []
    : await Promise.all(
        (message.attachments ?? []).map(async (a: any) => ({
          fileId: String(a.fileId),
          fileName: a.fileName,
          fileType: a.fileType,
          fileSize: a.fileSize,
          // One file that cannot be signed shows as missing; the thread still opens.
          url: (await resolveFileUrl(a.storagePath, { orgId }).catch(() => null)) ?? '',
        })),
      );
  return {
    id: String(message._id),
    conversationId: String(message.conversation),
    kind: message.kind ?? 'text',
    sender: {
      id: senderId,
      name: people.get(senderId)?.name ?? message.senderName,
      role: message.senderRole,
      image: people.get(senderId)?.image ?? null,
    },
    text: message.deletedAt ? '' : (message.text ?? ''),
    attachments,
    replyTo:
      message.replyTo?.messageId && !message.deletedAt
        ? {
            id: String(message.replyTo.messageId),
            senderName: message.replyTo.senderName,
            text: message.replyTo.text,
          }
        : null,
    reactions: message.deletedAt
      ? []
      : (message.reactions ?? []).map((r: any) => ({ userId: String(r.user), emoji: r.emoji })),
    clientId: message.clientId ?? null,
    deleted: Boolean(message.deletedAt),
    createdAt: message.createdAt,
  };
}

async function viewsOf(messages: Record<string, any>[]): Promise<ChatMessageView[]> {
  const people = await peopleByIds(messages.map((m) => String(m.sender)));
  return Promise.all(messages.map((m) => messageView(m, people)));
}

function unreadFilter(member: Pick<IChatMember, 'conversation' | 'user' | 'lastReadAt' | 'joinedAt'>) {
  return {
    conversation: member.conversation,
    kind: 'text',
    deletedAt: null,
    sender: { $ne: member.user },
    createdAt: { $gt: member.lastReadAt ?? member.joinedAt ?? new Date(0) },
  };
}

export interface ChatConversationView {
  id: string;
  kind: 'direct' | 'group';
  name: string;
  description: string;
  image: string | null;
  /** Direct chats: the other person. */
  person: ChatPerson | null;
  memberCount: number;
  onlyTeachersPost: boolean;
  canManage: boolean;
  canPost: boolean;
  /** Direct chats: the viewer blocked this person. */
  blocked: boolean;
  muted: boolean;
  unread: number;
  lastMessage: { text: string; senderId: string | null; senderName: string; at: Date } | null;
  lastMessageAt: Date;
  pinned: { messageId: string; senderName: string; text: string; at: Date } | null;
  createdAt: Date;
}

function conversationView(
  viewer: ChatViewer,
  conversation: Record<string, any>,
  member: Pick<IChatMember, 'isAdmin' | 'muted'>,
  other: ChatPerson | null,
  unread: number,
  blocks: { byViewer: Set<string>; either: Set<string> },
): ChatConversationView {
  const staff = isStaff(viewer.role);
  const last = conversation.lastMessage;
  const pinned = conversation.pinned;
  return {
    id: String(conversation._id),
    kind: conversation.kind,
    name: conversation.kind === 'group' ? conversation.name || 'Group' : (other?.name ?? 'Unknown'),
    description: conversation.description ?? '',
    image: other?.image ?? null,
    person: conversation.kind === 'direct' ? other : null,
    memberCount: conversation.memberCount ?? 0,
    onlyTeachersPost: Boolean(conversation.onlyTeachersPost),
    canManage: conversation.kind === 'group' && staff && (member.isAdmin || viewer.role === 'admin'),
    canPost: (staff || !conversation.onlyTeachersPost) && !(other && blocks.either.has(other.id)),
    blocked: Boolean(other && blocks.byViewer.has(other.id)),
    muted: Boolean(member.muted),
    unread,
    lastMessage: last?.at
      ? {
          text: last.text ?? '',
          senderId: last.sender ? String(last.sender) : null,
          senderName: last.senderName ?? '',
          at: last.at,
        }
      : null,
    lastMessageAt: conversation.lastMessageAt ?? conversation.createdAt,
    pinned: pinned?.messageId
      ? { messageId: String(pinned.messageId), senderName: pinned.senderName, text: pinned.text, at: pinned.at }
      : null,
    createdAt: conversation.createdAt,
  };
}

/** Everyone else in these direct chats, by conversation id. */
async function othersIn(conversations: Record<string, any>[], viewerId: string): Promise<Map<string, ChatPerson>> {
  const otherId = (c: Record<string, any>) => otherIn(c, viewerId);
  const direct = conversations.filter((c) => c.kind === 'direct');
  const people = await peopleByIds(direct.map(otherId).filter((id): id is string => Boolean(id)));
  const out = new Map<string, ChatPerson>();
  for (const c of direct) {
    const person = people.get(otherId(c) ?? '');
    if (person) out.set(String(c._id), person);
  }
  return out;
}

// ── The list ────────────────────────────────────────────────────────────────

export async function listConversations(viewer: ChatViewer): Promise<ChatConversationView[]> {
  const memberships = await ChatMember.find({ user: viewer.id }).lean();
  if (!memberships.length) return [];
  const byConversation = new Map(memberships.map((m) => [String(m.conversation), m]));

  const conversations = (await ChatConversation.find({
    _id: { $in: memberships.map((m) => m.conversation) },
    ...tenantScope(),
  })
    .sort({ lastMessageAt: -1, _id: -1 })
    .limit(300)
    .lean()) as Record<string, any>[];

  // A direct chat somebody opened and never wrote in is not a conversation yet.
  const shown = conversations.filter((c) => c.kind === 'group' || c.lastMessageAt);
  const others = await othersIn(shown, viewer.id);
  const blocks = await blocksWith(viewer.id, [...others.values()].map((p) => p.id));

  return Promise.all(
    shown.map(async (c) => {
      const member = byConversation.get(String(c._id))!;
      const seen = member.lastReadAt ?? member.joinedAt;
      const nothingNew = !c.lastMessageAt || (seen && new Date(c.lastMessageAt) <= new Date(seen));
      const unread = nothingNew ? 0 : await ChatMessage.countDocuments(unreadFilter(member)).limit(MAX_UNREAD);
      return conversationView(viewer, c, member, others.get(String(c._id)) ?? null, unread, blocks);
    }),
  );
}

export interface ChatMemberView extends ChatPerson {
  isAdmin: boolean;
}

export async function conversationDetail(viewer: ChatViewer, conversationId: string) {
  const { conversation, member } = await accessTo(viewer, conversationId);
  const rows = await ChatMember.find({ conversation: conversation._id }).lean();
  const people = await peopleByIds(rows.map((r) => String(r.user)));
  const members: ChatMemberView[] = rows
    .map((r) => {
      const person = people.get(String(r.user));
      return person ? { ...person, isAdmin: Boolean(r.isAdmin) } : null;
    })
    .filter((m): m is ChatMemberView => m !== null)
    // Staff first, then by name: a class group's teachers are not lost in it.
    .sort((a, b) => Number(isStaff(b.role)) - Number(isStaff(a.role)) || a.name.localeCompare(b.name));
  const other = conversation.kind === 'direct' ? (members.find((m) => m.id !== viewer.id) ?? null) : null;
  return {
    conversation: conversationView(
      viewer,
      conversation.toObject(),
      member,
      other,
      0,
      await blocksWith(viewer.id, other ? [other.id] : []),
    ),
    members,
    readAt: readByAll(rows, viewer.id),
  };
}

/** When everyone else had read up to. Null while anyone has not opened it. */
function readByAll(rows: { user: unknown; lastReadAt?: Date | null }[], viewerId: string): Date | null {
  const others = rows.filter((r) => String(r.user) !== viewerId);
  if (!others.length || others.some((r) => !r.lastReadAt)) return null;
  return new Date(Math.min(...others.map((r) => new Date(r.lastReadAt!).getTime())));
}

// ── Starting a chat ─────────────────────────────────────────────────────────

const directKeyOf = (a: string, b: string) => [a, b].sort().join(':');

/** `doubtId` is null while the two have never written to each other. */
export type DirectTarget = { thread: 'doubt'; doubtId: string | null } | { thread: 'chat'; conversationId: string };

/** The chat between the viewer and `userId`, made if they have none yet. */
export async function openDirect(viewer: ChatViewer, userId: unknown): Promise<DirectTarget> {
  const found = Types.ObjectId.isValid(String(userId))
    ? await User.findOne({ ...peopleFilter(), _id: String(userId) }).select(PERSON_FIELDS).lean()
    : null;
  const person = found ? personOf(found) : null;
  if (!person || person.id === viewer.id) {
    throw new ChatRefused(404, 'That person could not be found.', 'PERSON_NOT_FOUND');
  }
  const mayStart = mayMessage(viewer.role, person.role);
  if (usesDoubtThread(viewer.role, person.role)) {
    const pair =
      viewer.role === 'student'
        ? { student: viewer.id, teacher: person.id }
        : { student: person.id, teacher: viewer.id };
    const doubt = await Doubt.findOne({ ...pair, ...tenantScope() }).select('_id').lean();
    if (!doubt && !mayStart) throw mayNotWrite();
    return { thread: 'doubt', doubtId: doubt ? String(doubt._id) : null };
  }

  const directKey = directKeyOf(viewer.id, person.id);
  let conversation = await ChatConversation.findOne({ directKey, ...tenantScope() });
  // A chat somebody opened and never wrote in is not a conversation yet.
  if (!mayStart && !conversation?.lastMessageAt) throw mayNotWrite();
  if (!conversation) {
    try {
      conversation = await ChatConversation.create({
        kind: 'direct',
        directKey,
        createdBy: viewer.id,
        memberCount: 2,
        ...ownOrg(),
      });
    } catch (error) {
      // Both people opened it in the same moment; the other one's row stands.
      if ((error as { code?: number }).code !== 11000) throw error;
      conversation = await ChatConversation.findOne({ directKey, ...tenantScope() });
    }
  }
  if (!conversation) throw notFound();
  // Also mends a chat whose second row was lost between the two writes.
  await addMembers(conversation._id, [viewer.id, person.id], []);
  return { thread: 'chat', conversationId: String(conversation._id) };
}

async function addMembers(conversationId: unknown, userIds: string[], adminIds: string[]): Promise<void> {
  await Promise.all(
    userIds.map((user) =>
      ChatMember.updateOne(
        { conversation: conversationId, user },
        {
          $setOnInsert: {
            isAdmin: adminIds.includes(user),
            joinedAt: new Date(),
            lastReadAt: null,
            muted: false,
            ...ownOrg(),
          },
        },
        { upsert: true },
      ),
    ),
  );
}

async function recount(conversationId: unknown): Promise<number> {
  const memberCount = await ChatMember.countDocuments({ conversation: conversationId });
  await ChatConversation.updateOne({ _id: conversationId }, { $set: { memberCount } });
  return memberCount;
}

function groupName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw new ChatRefused(400, 'Give the group a name.', 'NAME_REQUIRED');
  if (name.length > 80) throw new ChatRefused(400, 'Keep the name under 80 characters.', 'NAME_TOO_LONG');
  return name;
}

function groupDescription(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 300) : '';
}

function namesOf(people: ChatPerson[]): string {
  const names = people.slice(0, 2).map((p) => p.name);
  const rest = people.length - names.length;
  return rest > 0 ? `${names.join(', ')} and ${rest} more` : names.join(' and ');
}

export interface GroupInput {
  name?: unknown;
  description?: unknown;
  memberIds?: unknown;
  onlyTeachersPost?: unknown;
}

export interface GroupChange {
  conversation: IChatConversation;
  event: ChatMessageView | null;
}

export async function createGroup(viewer: ChatViewer, input: GroupInput): Promise<GroupChange> {
  if (!isStaff(viewer.role)) {
    throw new ChatRefused(403, 'Only teachers can create groups.', 'TEACHERS_ONLY');
  }
  const name = groupName(input.name);
  const people = (await reachable(input.memberIds)).filter((p) => p.id !== viewer.id);
  if (!people.length) throw new ChatRefused(400, 'Add at least one person.', 'NO_PEOPLE');

  const conversation = await ChatConversation.create({
    kind: 'group',
    name,
    description: groupDescription(input.description),
    onlyTeachersPost: input.onlyTeachersPost === true,
    createdBy: viewer.id,
    ...ownOrg(),
  });
  await addMembers(conversation._id, [viewer.id, ...people.map((p) => p.id)], [viewer.id]);
  conversation.memberCount = await recount(conversation._id);
  const event = await writeEvent(viewer, conversation._id, `${viewer.name} created this group`);
  return { conversation, event };
}

function requireManager(access: ChatAccess): void {
  if (access.conversation.kind !== 'group') {
    throw new ChatRefused(400, 'This is not a group.', 'NOT_A_GROUP');
  }
  if (!access.canManage) {
    throw new ChatRefused(403, 'Only a group admin can do this.', 'GROUP_ADMIN_ONLY');
  }
}

export async function updateGroup(viewer: ChatViewer, id: string, input: GroupInput): Promise<GroupChange> {
  const access = await accessTo(viewer, id);
  requireManager(access);
  const { conversation } = access;
  const said: string[] = [];
  const set: Record<string, unknown> = {};

  if (input.name !== undefined) {
    const name = groupName(input.name);
    if (name !== conversation.name) {
      set.name = name;
      said.push(`${viewer.name} renamed the group to “${name}”`);
    }
  }
  if (input.description !== undefined) set.description = groupDescription(input.description);
  if (typeof input.onlyTeachersPost === 'boolean' && input.onlyTeachersPost !== conversation.onlyTeachersPost) {
    set.onlyTeachersPost = input.onlyTeachersPost;
    said.push(input.onlyTeachersPost ? 'Only teachers can send messages now' : 'Everyone can send messages now');
  }
  if (Object.keys(set).length) await ChatConversation.updateOne({ _id: conversation._id }, { $set: set });
  const event = said.length ? await writeEvent(viewer, conversation._id, said.join('. ')) : null;
  return { conversation, event };
}

export async function addPeople(viewer: ChatViewer, id: string, userIds: unknown) {
  const access = await accessTo(viewer, id);
  requireManager(access);
  const already = new Set(await memberIdsOf(access.conversation._id));
  const people = (await reachable(userIds)).filter((p) => !already.has(p.id));
  if (!people.length) throw new ChatRefused(400, 'They are already in this group.', 'NO_PEOPLE');
  if (already.size + people.length > MAX_GROUP_MEMBERS) {
    throw new ChatRefused(400, `A group can have up to ${MAX_GROUP_MEMBERS} people.`, 'TOO_MANY_PEOPLE');
  }
  await addMembers(access.conversation._id, people.map((p) => p.id), []);
  await recount(access.conversation._id);
  const event = await writeEvent(viewer, access.conversation._id, `${viewer.name} added ${namesOf(people)}`);
  return { conversation: access.conversation, event, added: people.map((p) => p.id) };
}

/** A group is never left with nobody to run it. */
async function refuseLastAdmin(conversationId: unknown, userId: string): Promise<void> {
  const admins = await ChatMember.find({ conversation: conversationId, isAdmin: true }).select('user').lean();
  if (admins.length === 1 && String(admins[0].user) === userId) {
    throw new ChatRefused(
      409,
      'Make another teacher a group admin first, or delete the group.',
      'LAST_GROUP_ADMIN',
    );
  }
}

export async function removePerson(viewer: ChatViewer, id: string, userId: string) {
  const access = await accessTo(viewer, id);
  if (access.conversation.kind !== 'group') throw new ChatRefused(400, 'This is not a group.', 'NOT_A_GROUP');
  const leaving = userId === viewer.id;
  if (leaving && !isStaff(viewer.role)) {
    throw new ChatRefused(403, 'Ask your teacher to remove you. You can mute this group.', 'TEACHERS_ONLY');
  }
  if (!leaving) requireManager(access);

  const target = Types.ObjectId.isValid(userId)
    ? await ChatMember.findOne({ conversation: access.conversation._id, user: userId })
    : null;
  if (!target) throw new ChatRefused(404, 'They are not in this group.', 'PERSON_NOT_FOUND');
  await refuseLastAdmin(access.conversation._id, userId);

  await ChatMember.deleteOne({ conversation: access.conversation._id, user: userId });
  await recount(access.conversation._id);
  const person = (await peopleByIds([userId])).get(userId);
  const event = await writeEvent(
    viewer,
    access.conversation._id,
    leaving ? `${viewer.name} left` : `${viewer.name} removed ${person?.name ?? 'someone'}`,
  );
  return { conversation: access.conversation, event };
}

export async function setGroupAdmin(viewer: ChatViewer, id: string, userId: string, isAdmin: boolean) {
  const access = await accessTo(viewer, id);
  requireManager(access);
  const person = (await peopleByIds([userId])).get(userId);
  if (!person || !(await isMember(id, userId))) {
    throw new ChatRefused(404, 'They are not in this group.', 'PERSON_NOT_FOUND');
  }
  if (isAdmin && !isStaff(person.role)) {
    throw new ChatRefused(400, 'Only teachers can be group admins.', 'TEACHERS_ONLY');
  }
  if (!isAdmin) await refuseLastAdmin(access.conversation._id, userId);
  await ChatMember.updateOne({ conversation: access.conversation._id, user: userId }, { $set: { isAdmin } });
  return access.conversation;
}

/** Delete a group and everything in it. Returns who was in it and its files. */
export async function deleteGroup(viewer: ChatViewer, id: string): Promise<{ memberIds: string[]; paths: string[] }> {
  const access = await accessTo(viewer, id);
  requireManager(access);
  const conversation = access.conversation._id;
  const memberIds = await memberIdsOf(conversation);
  const files = await FileMetadata.find({ module: 'chat', entityId: String(conversation), ...tenantScope() })
    .select('storagePath')
    .lean();
  await ChatConversation.deleteOne({ _id: conversation });
  await Promise.all([
    ChatMember.deleteMany({ conversation }),
    ChatMessage.deleteMany({ conversation }),
    FileMetadata.deleteMany({ module: 'chat', entityId: String(conversation), ...tenantScope() }),
  ]);
  return { memberIds, paths: files.map((f) => f.storagePath) };
}

// ── Messages ────────────────────────────────────────────────────────────────

export async function listMessages(viewer: ChatViewer, id: string, before: string | undefined, limit: number) {
  const { conversation } = await accessTo(viewer, id);
  const filter: Record<string, unknown> = { conversation: conversation._id };
  if (before) {
    const from = Types.ObjectId.isValid(before)
      ? await ChatMessage.findOne({ _id: before, conversation: conversation._id }).select('createdAt').lean()
      : null;
    if (!from) throw new ChatRefused(400, 'Those messages could not be loaded.', 'BAD_CURSOR');
    // By time and then id: two messages of the same millisecond are both kept.
    filter.$or = [{ createdAt: { $lt: from.createdAt } }, { createdAt: from.createdAt, _id: { $lt: from._id } }];
  }
  const rows = (await ChatMessage.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean()) as Record<string, any>[];
  const hasMore = rows.length > limit;
  return { messages: await viewsOf(rows.slice(0, limit)), hasMore };
}

const shorten = (text: string) => (text.length > PREVIEW ? `${text.slice(0, PREVIEW - 1)}…` : text);

/** One line for the list, the pinned bar and a quoted reply. */
export function previewOf(message: Pick<IChatMessage, 'text' | 'attachments'>): string {
  const text = (message.text ?? '').replace(/\s+/g, ' ').trim();
  if (text) return shorten(text);
  const files = message.attachments ?? [];
  if (!files.length) return '';
  if (files.length > 1) return `${files.length} files`;
  return files[0].fileType.startsWith('image/') ? 'Photo' : files[0].fileName;
}

async function setLastMessage(conversationId: unknown, message: IChatMessage | Record<string, any>): Promise<void> {
  await ChatConversation.updateOne(
    // Two messages at once finish in either order; the older one must not win.
    { _id: conversationId, $or: [{ lastMessageAt: null }, { lastMessageAt: { $lte: message.createdAt } }] },
    {
      $set: {
        lastMessage: {
          messageId: message._id,
          ...(message.kind === 'event' ? {} : { sender: message.sender, senderName: message.senderName }),
          text: message.deletedAt ? 'This message was deleted' : previewOf(message as IChatMessage),
          at: message.createdAt,
        },
        lastMessageAt: message.createdAt,
      },
    },
  );
}

async function writeEvent(viewer: ChatViewer, conversationId: unknown, text: string): Promise<ChatMessageView> {
  const message = await ChatMessage.create({
    conversation: conversationId,
    kind: 'event',
    sender: viewer.id,
    senderName: viewer.name,
    senderRole: viewer.role,
    text,
    ...ownOrg(),
  });
  await setLastMessage(conversationId, message);
  return (await viewsOf([message.toObject()]))[0];
}

/** Only files this sender uploaded to this chat, whatever the app names. */
async function attachmentsOf(sent: unknown, conversationId: string, senderId: string) {
  if (sent === undefined || sent === null) return [];
  const refuse = (text = 'That file could not be attached. Please upload it again.') =>
    new ChatRefused(400, text, 'ATTACHMENT_NOT_FOUND');
  if (!Array.isArray(sent)) throw refuse();
  if (sent.length > MAX_ATTACHMENTS) throw refuse(`A message can carry up to ${MAX_ATTACHMENTS} files.`);
  const ids = sent.map((a) => String((a as { fileId?: unknown } | null)?.fileId ?? ''));
  if (!ids.every((fileId) => Types.ObjectId.isValid(fileId))) throw refuse();
  const files = await FileMetadata.find({
    _id: { $in: ids },
    module: 'chat',
    entityId: conversationId,
    uploadedBy: senderId,
    ...tenantScope(),
  }).lean();
  const byId = new Map(files.map((f) => [String(f._id), f]));
  return ids.map((fileId) => {
    const file = byId.get(fileId);
    if (!file) throw refuse();
    return {
      fileId: file._id,
      fileName: file.fileName,
      fileType: file.fileType,
      fileSize: file.fileSize,
      storagePath: file.storagePath,
    };
  });
}

export interface SendInput {
  text?: unknown;
  attachments?: unknown;
  replyTo?: unknown;
  clientId?: unknown;
}

export async function sendMessage(viewer: ChatViewer, id: string, input: SendInput) {
  const access = await accessTo(viewer, id);
  if (!access.canPost) {
    throw new ChatRefused(403, 'Only teachers can send messages here.', 'ONLY_TEACHERS_POST');
  }
  await refuseIfBlocked(viewer, access.conversation);
  const conversationId = access.conversation._id as Types.ObjectId;
  const clientId = typeof input.clientId === 'string' ? input.clientId.slice(0, 64) || undefined : undefined;
  const alreadySent = async () =>
    clientId
      ? await ChatMessage.findOne({ conversation: conversationId, sender: viewer.id, clientId }).lean()
      : null;

  const earlier = await alreadySent();
  if (earlier) return { message: (await viewsOf([earlier]))[0], repeated: true, conversation: access.conversation };

  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (text.length > MAX_TEXT) {
    throw new ChatRefused(400, `Keep a message under ${MAX_TEXT} characters.`, 'MESSAGE_TOO_LONG');
  }
  const attachments = await attachmentsOf(input.attachments, String(conversationId), viewer.id);
  if (!text && !attachments.length) throw new ChatRefused(400, 'Write a message first.', 'EMPTY_MESSAGE');

  let replyTo: { messageId: unknown; senderName: string; text: string } | undefined;
  if (typeof input.replyTo === 'string' && Types.ObjectId.isValid(input.replyTo)) {
    const quoted = await ChatMessage.findOne({
      _id: input.replyTo,
      conversation: conversationId,
      kind: 'text',
      deletedAt: null,
    }).lean();
    if (quoted) replyTo = { messageId: quoted._id, senderName: quoted.senderName, text: previewOf(quoted as never) };
  }

  let message: IChatMessage;
  try {
    message = await new ChatMessage({
      conversation: conversationId,
      sender: viewer.id,
      senderName: viewer.name,
      senderRole: viewer.role,
      text,
      attachments,
      ...(replyTo ? { replyTo } : {}),
      ...(clientId ? { clientId } : {}),
      ...ownOrg(),
    }).save();
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const same = await alreadySent();
    if (!same) throw error;
    return { message: (await viewsOf([same]))[0], repeated: true, conversation: access.conversation };
  }
  await Promise.all([
    setLastMessage(conversationId, message),
    ChatMember.updateOne(
      { conversation: conversationId, user: viewer.id },
      { $set: { lastReadAt: message.createdAt } },
    ),
  ]);
  return { message: (await viewsOf([message.toObject()]))[0], repeated: false, conversation: access.conversation };
}

async function messageIn(conversationId: unknown, messageId: string) {
  const message = Types.ObjectId.isValid(messageId)
    ? await ChatMessage.findOne({ _id: messageId, conversation: conversationId, kind: 'text', deletedAt: null }).lean()
    : null;
  if (!message) throw new ChatRefused(404, 'That message is no longer there.', 'MESSAGE_NOT_FOUND');
  return message;
}

/** The sender, or a group admin keeping their group in order. */
export async function deleteMessage(viewer: ChatViewer, id: string, messageId: string) {
  const access = await accessTo(viewer, id);
  const message = await messageIn(access.conversation._id, messageId);
  if (String(message.sender) !== viewer.id && !access.canManage) {
    throw new ChatRefused(403, 'You can only delete your own messages.', 'NOT_YOUR_MESSAGE');
  }
  const paths = (message.attachments ?? []).map((a) => a.storagePath);
  const deletedAt = new Date();
  await ChatMessage.updateOne(
    { _id: message._id },
    { $set: { deletedAt, text: '', attachments: [], reactions: [] }, $unset: { replyTo: 1 } },
  );
  // A quote of a deleted message would keep its words.
  await ChatMessage.updateMany(
    { conversation: access.conversation._id, 'replyTo.messageId': message._id },
    { $set: { 'replyTo.text': 'This message was deleted' } },
  );
  if (paths.length) {
    await FileMetadata.deleteMany({ module: 'chat', storagePath: { $in: paths }, ...tenantScope() });
  }
  if (String(access.conversation.lastMessage?.messageId ?? '') === String(message._id)) {
    await setLastMessage(access.conversation._id, { ...message, deletedAt });
  }
  if (String(access.conversation.pinned?.messageId ?? '') === String(message._id)) {
    await ChatConversation.updateOne({ _id: access.conversation._id }, { $unset: { pinned: 1 } });
  }
  return { paths, conversationId: String(access.conversation._id) };
}

/** What can be used as a reaction. */
export const REACTIONS = ['👍', '❤️', '😂', '😮', '🙏', '🔥', '👏', '✅'];

export function reactionOf(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !REACTIONS.includes(value)) {
    throw new ChatRefused(400, 'That reaction is not available.', 'BAD_REACTION');
  }
  return value;
}

export async function setReaction(viewer: ChatViewer, id: string, messageId: string, value: unknown) {
  const emoji = reactionOf(value);
  const access = await accessTo(viewer, id);
  // Taking a reaction back is always allowed.
  if (emoji) await refuseIfBlocked(viewer, access.conversation);
  const message = await messageIn(access.conversation._id, messageId);
  const user = new Types.ObjectId(viewer.id);
  await ChatMessage.updateOne({ _id: message._id }, { $pull: { reactions: { user } } });
  if (emoji) await ChatMessage.updateOne({ _id: message._id }, { $push: { reactions: { user, emoji } } });
  const after = await ChatMessage.findOne({ _id: message._id }).select('reactions').lean();
  return {
    conversationId: String(access.conversation._id),
    messageId: String(message._id),
    reactions: (after?.reactions ?? []).map((r) => ({ userId: String(r.user), emoji: r.emoji })),
  };
}

/** Pin one message to the top. In a group, staff only. */
export async function setPinned(viewer: ChatViewer, id: string, messageId: string | null) {
  const access = await accessTo(viewer, id);
  if (access.conversation.kind === 'group' && !isStaff(viewer.role)) {
    throw new ChatRefused(403, 'Only teachers can pin messages in a group.', 'TEACHERS_ONLY');
  }
  if (!messageId) {
    await ChatConversation.updateOne({ _id: access.conversation._id }, { $unset: { pinned: 1 } });
    return null;
  }
  await refuseIfBlocked(viewer, access.conversation);
  const message = await messageIn(access.conversation._id, messageId);
  const pinned = {
    messageId: message._id,
    senderName: message.senderName,
    text: previewOf(message as never),
    pinnedBy: new mongoose.Types.ObjectId(viewer.id),
    at: new Date(),
  };
  await ChatConversation.updateOne({ _id: access.conversation._id }, { $set: { pinned } });
  return {
    messageId: String(message._id),
    senderName: pinned.senderName,
    text: pinned.text,
    at: pinned.at,
  };
}

export async function markRead(viewer: ChatViewer, id: string) {
  const { conversation } = await accessTo(viewer, id);
  const readAt = new Date();
  await Promise.all([
    ChatMember.updateOne({ conversation: conversation._id, user: viewer.id }, { $set: { lastReadAt: readAt } }),
    // Its notice in the inbox has been seen too.
    Notification.updateMany(
      { userId: viewer.id, read: false, 'data.conversationId': String(conversation._id) },
      { $set: { read: true } },
    ),
  ]);
  return { conversationId: String(conversation._id), readAt };
}

/** Whose reading each member's ticks wait for: everyone else's, per member. */
export async function readTimes(conversationId: string): Promise<Map<string, Date | null>> {
  const rows = await ChatMember.find({ conversation: conversationId }).select('user lastReadAt').lean();
  return new Map(rows.map((r) => [String(r.user), readByAll(rows, String(r.user))]));
}

export async function setMuted(viewer: ChatViewer, id: string, muted: boolean): Promise<void> {
  const { conversation } = await accessTo(viewer, id);
  await ChatMember.updateOne({ conversation: conversation._id, user: viewer.id }, { $set: { muted } });
}
