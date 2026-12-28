/**
 * The Community: one feed of work updates, messages and tasks for the teachers
 * and admins of an institute.
 *
 * ── What a person can reach ─────────────────────────────────────────────────
 * Every function that names a post starts from `visibleTo(viewer)`, so a post
 * someone may not see answers exactly like one that does not exist.
 *
 * ── Unread ──────────────────────────────────────────────────────────────────
 * A post is unread until the person is in its `readBy`. Their own posts never
 * are, nor what they caused themselves, nor anything older than a month or from
 * before they joined: a new teacher does not start with a hundred unread.
 */
import { createHash } from 'crypto';
import { Types, type Document } from 'mongoose';
import { currentOrgId, requireTenantScope } from '../../core/tenancy';
import { ownOrg } from '../../core/tenancy/queryScope';
import CommunityPost, {
  POST_AUDIENCES,
  POST_PRIORITIES,
  POST_TYPES,
  TASK_STATUSES,
  type ICommunityPost,
  type PostAudience,
  type PostPriority,
  type PostType,
  type TaskStatus,
} from '../../models/CommunityPost';
import Notification from '../../models/Notification';
import User from '../../models/User';
import { isDateKey } from '../../utils/istDate';
import { communityStaff, type CommunityViewer } from './communityPeople';

export const MAX_TITLE = 160;
export const MAX_BODY = 4000;
export const MAX_PINNED = 20;
/** A count above this is shown as "99+", so nobody needs it exact. */
const MAX_UNREAD = 100;
const UNREAD_FOR_MS = 30 * 24 * 60 * 60 * 1000;

/** A request the Community refuses, with the words the app shows. */
export class CommunityRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'CommunityRefused';
  }
}

const notFound = () => new CommunityRefused(404, 'This post is no longer available.', 'POST_NOT_FOUND');
const invalid = (message: string, code: string) => new CommunityRefused(400, message, code);

/** A post as it is stored, without the document around it. */
type Row = Omit<ICommunityPost, keyof Document> & { _id: Types.ObjectId };

// ── Identity ────────────────────────────────────────────────────────────────

/** The id of the post about `parts`, in this organization. The same parts are always the same post. */
export function postIdFor(...parts: string[]): Types.ObjectId {
  const key = [currentOrgId() ?? '', ...parts].join('\u0000');
  return new Types.ObjectId(createHash('sha256').update(key).digest('hex').slice(0, 24));
}

export type NewPost = Pick<ICommunityPost, '_id' | 'type' | 'audience' | 'title' | 'body'> &
  Partial<Pick<ICommunityPost, 'priority' | 'author' | 'authorName' | 'actor' | 'eventType' | 'entity' | 'task'>>;

/** Save a post, or find the one that is already there under its id. */
export async function savePost(post: NewPost): Promise<{ post: Row; created: boolean }> {
  try {
    const saved = await CommunityPost.create({ ...post, ...ownOrg() });
    return { post: saved.toObject() as unknown as Row, created: true };
  } catch (error) {
    if ((error as { code?: number })?.code !== 11000) throw error;
    const existing = await CommunityPost.findOne({ _id: post._id, ...requireTenantScope('community') }).lean();
    if (!existing) throw error;
    return { post: existing as unknown as Row, created: false };
  }
}

// ── Seeing ──────────────────────────────────────────────────────────────────

/** `allowedToSee` in communityPeople is the same rule for a list of people. */
function visibleTo(viewer: CommunityViewer): Record<string, unknown> {
  return {
    ...requireTenantScope('community'),
    deletedAt: null,
    ...(viewer.admin ? {} : { $or: [{ audience: 'everyone' }, { author: viewer.id }] }),
  };
}

const unreadSince = (viewer: CommunityViewer) =>
  new Date(Math.max(Date.now() - UNREAD_FOR_MS, new Types.ObjectId(viewer.id).getTimestamp().getTime()));

const unreadBy = (viewer: CommunityViewer) => ({
  author: { $ne: viewer.id },
  actor: { $ne: viewer.id },
  readBy: { $ne: viewer.id },
  createdAt: { $gte: unreadSince(viewer) },
});

function isUnread(post: Row, viewer: CommunityViewer): boolean {
  const is = (id: unknown) => String(id) === viewer.id;
  return !is(post.author) && !is(post.actor) && !(post.readBy ?? []).some(is) && post.createdAt >= unreadSince(viewer);
}

export interface PersonView {
  id: string;
  name: string;
  role: 'teacher' | 'admin';
  image: string | null;
}

export interface PostView {
  id: string;
  type: PostType;
  audience: PostAudience;
  priority: PostPriority;
  author: PersonView | null;
  title: string;
  body: string;
  eventType: string | null;
  entity: { kind: string; id: string } | null;
  pinned: boolean;
  unread: boolean;
  createdAt: Date;
  task: {
    assignees: PersonView[];
    dueDate: string | null;
    status: TaskStatus;
    completedBy: PersonView | null;
    completedAt: Date | null;
  } | null;
  can: { delete: boolean; pin: boolean; setStatus: boolean };
}

/** Rows as this person may see them: names filled in, and what they may do. */
async function viewsOf(viewer: CommunityViewer, posts: Row[]): Promise<PostView[]> {
  const ids = new Set<string>();
  for (const { author, task } of posts)
    for (const id of [author, task?.completedBy, ...(task?.assignees ?? [])]) if (id) ids.add(String(id));
  // Someone who has left still has a name on what they said.
  const users = ids.size
    ? ((await User.find({ _id: { $in: [...ids] }, ...requireTenantScope('community names') })
        .select('name role profileImage')
        .lean()) as Record<string, any>[])
    : [];
  const byId = new Map(users.map((user) => [String(user._id), user]));
  const person = (id: unknown, name?: string | null): PersonView | null => {
    if (!id) return null;
    const found = byId.get(String(id));
    return {
      id: String(id),
      name: found?.name || name || 'Former colleague',
      role: found?.role === 'admin' ? 'admin' : 'teacher',
      image: found?.profileImage || null,
    };
  };

  return posts.map((post) => {
    const mine = String(post.author) === viewer.id;
    const task = post.type === 'task' ? post.task : null;
    return {
      id: String(post._id),
      type: post.type,
      audience: post.audience,
      priority: post.priority,
      author: person(post.author, post.authorName),
      title: post.title,
      body: post.body,
      eventType: post.eventType ?? null,
      // A leave record holds the reason, so its id is only for those who decide leave.
      entity: post.entity && (viewer.admin || post.entity.kind !== 'leave') ? { kind: post.entity.kind, id: post.entity.id } : null,
      pinned: Boolean(post.pinnedAt),
      unread: isUnread(post, viewer),
      createdAt: post.createdAt,
      task: task
        ? {
            assignees: task.assignees.map((id) => person(id)).filter((p): p is PersonView => p !== null),
            dueDate: task.dueDate ?? null,
            status: task.status,
            completedBy: person(task.completedBy),
            completedAt: task.completedAt ?? null,
          }
        : null,
      can: { delete: viewer.admin || mine, pin: viewer.admin, setStatus: Boolean(task) && maySetStatus(viewer, post) },
    };
  });
}

const maySetStatus = (viewer: CommunityViewer, post: Row) =>
  viewer.admin || String(post.author) === viewer.id || (post.task?.assignees ?? []).some((id) => String(id) === viewer.id);

export async function viewOf(viewer: CommunityViewer, post: Row): Promise<PostView> {
  return (await viewsOf(viewer, [post]))[0];
}

/** The post, if this person may see it. */
async function postFor(viewer: CommunityViewer, postId: string): Promise<Row> {
  if (!Types.ObjectId.isValid(postId)) throw notFound();
  const post = await CommunityPost.findOne({ ...visibleTo(viewer), _id: postId }).lean();
  if (!post) throw notFound();
  return post as unknown as Row;
}

export async function getPost(viewer: CommunityViewer, postId: string): Promise<PostView> {
  return viewOf(viewer, await postFor(viewer, postId));
}

// ── The feed ────────────────────────────────────────────────────────────────

/** Where the next page starts. Holds the place itself, so deleting the last post seen loses nothing. */
const cursorOf = (post: Row) => `${post.createdAt.getTime()}_${post._id}`;

function olderThan(cursor: string): Record<string, unknown> {
  const [time, id] = cursor.split('_');
  const at = new Date(Number(time));
  if (Number.isNaN(at.getTime()) || !Types.ObjectId.isValid(id)) throw invalid('This page is not available.', 'BAD_CURSOR');
  return { $or: [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: new Types.ObjectId(id) } }] };
}

export async function listFeed(viewer: CommunityViewer, query: { type?: string; cursor?: string; limit: number }) {
  if (query.type && !POST_TYPES.includes(query.type as PostType)) throw invalid('Unknown type of post.', 'BAD_TYPE');
  const wanted = { ...visibleTo(viewer), ...(query.type ? { type: query.type } : {}) };
  const [pinned, rows] = (await Promise.all([
    // Pinned ones are above the feed, so they come once, with its first page.
    query.cursor
      ? []
      : CommunityPost.find({ ...wanted, pinnedAt: { $ne: null } }).sort({ pinnedAt: -1, _id: -1 }).limit(MAX_PINNED * 2).lean(),
    // `$and`, because the audience is an `$or` too.
    CommunityPost.find({ $and: [{ ...wanted, pinnedAt: null }, ...(query.cursor ? [olderThan(query.cursor)] : [])] })
      .sort({ createdAt: -1, _id: -1 })
      .limit(query.limit + 1)
      .lean(),
  ])) as unknown as [Row[], Row[]];
  const page = rows.slice(0, query.limit);
  const views = await viewsOf(viewer, [...pinned, ...page]);
  return {
    pinned: views.slice(0, pinned.length),
    posts: views.slice(pinned.length),
    nextCursor: rows.length > query.limit ? cursorOf(page[page.length - 1]) : null,
  };
}

export async function unreadCount(viewer: CommunityViewer): Promise<number> {
  return CommunityPost.countDocuments({ ...visibleTo(viewer), ...unreadBy(viewer) }).limit(MAX_UNREAD);
}

/** Read these posts, or with no list everything. Their notices are read with them. */
export async function markRead(viewer: CommunityViewer, postIds?: unknown): Promise<void> {
  const list = Array.isArray(postIds) ? postIds : [];
  const ids = postIds === undefined ? null : list.map(String).filter((id) => Types.ObjectId.isValid(id)).slice(0, 200);
  if (ids && !ids.length) return;
  await Promise.all([
    CommunityPost.updateMany(
      { ...visibleTo(viewer), ...(ids ? { _id: { $in: ids } } : {}), readBy: { $ne: viewer.id } },
      { $addToSet: { readBy: new Types.ObjectId(viewer.id) } },
      { timestamps: false },
    ),
    Notification.updateMany(
      { userId: viewer.id, read: false, 'data.type': 'community_post', ...(ids ? { 'data.postId': { $in: ids } } : {}) },
      { $set: { read: true } },
    ),
  ]);
}

// ── Writing ─────────────────────────────────────────────────────────────────

const textIn = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

function oneOf<T extends string>(list: readonly T[], value: unknown, fallback: T): T {
  if (value === undefined || value === null || value === '') return fallback;
  if (!list.includes(value as T)) throw invalid('This post is not complete.', 'BAD_POST');
  return value as T;
}

/** The people a task is for, checked against who may see it. */
async function assigneesFrom(viewer: CommunityViewer, raw: unknown, audience: PostAudience): Promise<Types.ObjectId[]> {
  const ids = [...new Set(Array.isArray(raw) ? raw.map(String) : [])];
  if (!ids.length) throw invalid('Choose who the task is for.', 'ASSIGNEES_REQUIRED');
  const staff = new Map((await communityStaff()).map((person) => [person.id, person]));
  const people = ids.map((id) => staff.get(id));
  if (people.some((person) => !person)) throw invalid('Someone you chose is no longer available. Please choose again.', 'BAD_ASSIGNEE');
  if (audience === 'admin_only' && people.some((person) => !person!.admin && person!.id !== viewer.id))
    throw invalid('A task only admins can see can only be given to an admin.', 'ASSIGNEE_CANNOT_SEE');
  return ids.map((id) => new Types.ObjectId(id));
}

export async function createPost(viewer: CommunityViewer, input: Record<string, unknown>) {
  const type = oneOf(['message', 'task'] as const, input.type, 'message');
  const audience = oneOf(POST_AUDIENCES, input.audience, 'everyone');
  const title = type === 'task' ? textIn(input.title) : '';
  const body = textIn(input.body);
  if (type === 'task' && !title) throw invalid('Write what needs to be done.', 'TITLE_REQUIRED');
  if (type === 'message' && !body) throw invalid('Write a message first.', 'BODY_REQUIRED');
  if (title.length > MAX_TITLE) throw invalid(`A task can be up to ${MAX_TITLE} characters. Put the rest in the details.`, 'TITLE_TOO_LONG');
  if (body.length > MAX_BODY) throw invalid(`This is too long. The limit is ${MAX_BODY} characters.`, 'BODY_TOO_LONG');
  const dueDate = type === 'task' && input.dueDate ? input.dueDate : null;
  if (dueDate && !isDateKey(dueDate)) throw invalid('Choose the due date again.', 'BAD_DUE_DATE');

  const clientId = textIn(input.clientId).slice(0, 100);
  const saved = await savePost({
    // Without the app's own id there is nothing to recognise a retry by.
    _id: clientId ? postIdFor('post', viewer.id, clientId) : new Types.ObjectId(),
    type,
    audience,
    priority: oneOf(POST_PRIORITIES, input.priority, 'normal'),
    author: new Types.ObjectId(viewer.id),
    authorName: viewer.name,
    title,
    body,
    task: type === 'task' ? { assignees: await assigneesFrom(viewer, input.assignees, audience), dueDate: dueDate as string | null, status: 'open' } : null,
  });
  if (saved.post.deletedAt) throw notFound();
  return saved;
}

export async function setTaskStatus(viewer: CommunityViewer, postId: string, status: unknown): Promise<Row> {
  const post = await postFor(viewer, postId);
  if (post.type !== 'task') throw invalid('This is not a task.', 'NOT_A_TASK');
  if (!TASK_STATUSES.includes(status as TaskStatus)) throw invalid('Unknown status.', 'BAD_STATUS');
  if (!maySetStatus(viewer, post))
    throw new CommunityRefused(403, 'Only the people this task is for, or whoever gave it, can change it.', 'NOT_YOUR_TASK');
  if (post.task?.status === status) return post;
  const done = status === 'done';
  return changed(viewer, postId, {
    'task.status': status,
    'task.completedBy': done ? new Types.ObjectId(viewer.id) : null,
    'task.completedAt': done ? new Date() : null,
  });
}

export async function setPinned(viewer: CommunityViewer, postId: string, pinned: boolean): Promise<Row> {
  const post = await postFor(viewer, postId);
  if (!viewer.admin) throw new CommunityRefused(403, 'Only an admin can pin a post.', 'ADMIN_ONLY');
  if (Boolean(post.pinnedAt) === pinned) return post;
  if (pinned && (await CommunityPost.countDocuments({ ...visibleTo(viewer), pinnedAt: { $ne: null } })) >= MAX_PINNED)
    throw invalid(`Up to ${MAX_PINNED} posts can be pinned. Unpin one first.`, 'TOO_MANY_PINNED');
  return changed(viewer, postId, { pinnedAt: pinned ? new Date() : null, pinnedBy: pinned ? new Types.ObjectId(viewer.id) : null });
}

async function changed(viewer: CommunityViewer, postId: string, fields: Record<string, unknown>): Promise<Row> {
  const post = await CommunityPost.findOneAndUpdate({ ...visibleTo(viewer), _id: postId }, { $set: fields }, { new: true }).lean();
  if (!post) throw notFound();
  return post as unknown as Row;
}

/** Gone from the feed and from everyone's inbox. The row stays, so a late retry cannot post it again. */
export async function deletePost(viewer: CommunityViewer, postId: string): Promise<Row> {
  const post = await postFor(viewer, postId);
  if (!viewer.admin && String(post.author) !== viewer.id)
    throw new CommunityRefused(403, 'You can delete only your own posts.', 'NOT_YOUR_POST');
  await changed(viewer, postId, { deletedAt: new Date(), deletedBy: new Types.ObjectId(viewer.id), pinnedAt: null });
  return post;
}
