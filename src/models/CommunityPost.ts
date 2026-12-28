/**
 * One entry of the Community: the feed teachers and admins share.
 *
 * ── No duplicates without an index ──────────────────────────────────────────
 * `_id` is worked out from what the post is about (services/community), so the
 * same event, or the same tap sent twice, is the same document and the second
 * insert fails. The existing database builds no index at boot, so a unique key
 * on another field would protect nothing there.
 */
import mongoose, { Document, Schema, type Types } from 'mongoose';

export const POST_TYPES = ['update', 'message', 'task'] as const;
export const POST_AUDIENCES = ['everyone', 'admin_only'] as const;
export const POST_PRIORITIES = ['normal', 'urgent'] as const;
export const TASK_STATUSES = ['open', 'in_progress', 'done'] as const;
export const COMMUNITY_EVENTS = ['leave_approved', 'schedule_published'] as const;

export type PostType = (typeof POST_TYPES)[number];
export type PostAudience = (typeof POST_AUDIENCES)[number];
export type PostPriority = (typeof POST_PRIORITIES)[number];
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type CommunityEventType = (typeof COMMUNITY_EVENTS)[number];

export interface ICommunityTask {
  assignees: Types.ObjectId[];
  /** "YYYY-MM-DD" in IST: a day, not a moment. */
  dueDate?: string | null;
  status: TaskStatus;
  completedBy?: Types.ObjectId | null;
  completedAt?: Date | null;
}

export interface ICommunityPost extends Document<Types.ObjectId> {
  type: PostType;
  audience: PostAudience;
  priority: PostPriority;
  /** Null on an automatic update. */
  author: Types.ObjectId | null;
  /** The author's name when they wrote it; still there once they have left. */
  authorName?: string | null;
  /** Who did the thing an automatic update is about. Never sent to a client. */
  actor?: Types.ObjectId | null;
  title: string;
  body: string;
  eventType?: CommunityEventType | null;
  /** What it is about, for opening it: a leave, a day of the schedule. */
  entity?: { kind: 'leave' | 'schedule_day'; id: string } | null;
  task?: ICommunityTask | null;
  readBy: Types.ObjectId[];
  pinnedAt?: Date | null;
  pinnedBy?: Types.ObjectId | null;
  /** Set once, by whichever request sends the notices. */
  notifiedAt?: Date | null;
  deletedAt?: Date | null;
  deletedBy?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const user = { type: Schema.Types.ObjectId, ref: 'User' };

const communityPostSchema = new Schema<ICommunityPost>(
  {
    type: { type: String, enum: POST_TYPES, required: true },
    audience: { type: String, enum: POST_AUDIENCES, required: true },
    priority: { type: String, enum: POST_PRIORITIES, default: 'normal' },
    author: { ...user, default: null },
    authorName: { type: String, default: null },
    actor: { ...user, default: null },
    title: { type: String, default: '', maxlength: 160 },
    body: { type: String, default: '', maxlength: 4000 },
    eventType: { type: String, enum: [...COMMUNITY_EVENTS, null], default: null },
    entity: {
      type: new Schema({ kind: { type: String, enum: ['leave', 'schedule_day'], required: true }, id: { type: String, required: true } }, { _id: false, id: false }),
      default: null,
    },
    task: {
      type: new Schema<ICommunityTask>(
        {
          assignees: [user],
          dueDate: { type: String, default: null },
          status: { type: String, enum: TASK_STATUSES, default: 'open' },
          completedBy: { ...user, default: null },
          completedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    readBy: [user],
    pinnedAt: { type: Date, default: null },
    pinnedBy: { ...user, default: null },
    notifiedAt: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
    deletedBy: { ...user, default: null },
  },
  { timestamps: true },
);

// A page of the feed, newest first; also the unread count.
communityPostSchema.index({ createdAt: -1, _id: -1 });

export default mongoose.model<ICommunityPost>('CommunityPost', communityPostSchema);
