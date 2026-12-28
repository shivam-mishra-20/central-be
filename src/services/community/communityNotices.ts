/**
 * Telling people about a post: the open apps at once, and the phones of those
 * it is for. Runs in the background of the request that saved it, and never
 * throws.
 *
 * ── Who is notified ─────────────────────────────────────────────────────────
 *   message   everyone who may see it
 *   task      the people it is for; the others find it in the feed
 *   update    everyone who may see it, quietly
 * Never the author, nor the person who did what an update is about.
 */
import type { Types } from 'mongoose';
import { requireTenantScope } from '../../core/tenancy';
import CommunityPost, { type ICommunityPost } from '../../models/CommunityPost';
import Notification from '../../models/Notification';
import { formatDateKey } from '../../utils/istDate';
import SocketService from '../SocketService';
import { sendCommunityNotification } from '../notificationService';
import type { PushLevel } from '../pushDelivery';
import { allowedToSee, communityStaff, type CommunityPerson } from './communityPeople';

type Post = Pick<ICommunityPost, 'type' | 'audience' | 'priority' | 'author' | 'authorName' | 'actor' | 'title' | 'body' | 'task'> & {
  _id: Types.ObjectId;
};

const PREVIEW = 140;

function preview(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > PREVIEW ? `${line.slice(0, PREVIEW - 1).trimEnd()}…` : line;
}

/** "Wed 16 Dec". Some versions of Node put a comma after the day. */
export const dayText = (dateKey: string) =>
  formatDateKey(dateKey, 'en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');

/** Pure: what the notice of a post says, and how loudly. */
export function noticeFor(post: Post): { title: string; body: string; level: PushLevel; private: boolean } {
  const name = post.authorName || 'A colleague';
  const urgent = post.priority === 'urgent';
  const hidden = post.audience === 'admin_only';
  if (post.type === 'update') return { title: post.title, body: post.body, level: 'quiet', private: hidden };
  if (post.type === 'task') {
    const due = post.task?.dueDate;
    return {
      title: `${urgent ? 'Urgent' : 'New'} task from ${name}`,
      body: due ? `${post.title}. Due ${dayText(due)}` : post.title,
      level: 'urgent',
      private: hidden,
    };
  }
  return {
    title: urgent ? `Urgent: ${name}` : `${name} posted in Community`,
    body: preview(post.body),
    level: urgent ? 'urgent' : 'normal',
    private: hidden,
  };
}

/** Pure: the people to notify, out of the active staff. */
export function recipientsOf(post: Post, staff: CommunityPerson[]): CommunityPerson[] {
  const assigned = post.type === 'task' ? new Set((post.task?.assignees ?? []).map(String)) : null;
  return allowedToSee(staff, post).filter(
    ({ id }) => id !== String(post.author) && id !== String(post.actor) && (!assigned || assigned.has(id)),
  );
}

type Change = 'new' | 'changed' | 'deleted';

/** Only the id: each app asks for the post as its own person. */
function tellOpenApps(post: Post, change: Change, staff: CommunityPerson[]): void {
  SocketService.emitToUsers(
    allowedToSee(staff, post).map(({ id }) => id),
    'community_changed',
    { postId: String(post._id), change },
  );
}

const failed = (error: unknown) => console.error('[community] notice failed:', (error as Error)?.message ?? error);

/**
 * A post was saved. Safe to call again for the same post, which is what a retry
 * does: the notices go out once, from whichever call claims them.
 * `except` leaves out people who are told in another way.
 */
export async function announceNewPost(post: Post, except: (person: CommunityPerson) => boolean = () => false): Promise<void> {
  try {
    const claimed = await CommunityPost.findOneAndUpdate(
      { _id: post._id, notifiedAt: null, deletedAt: null, ...requireTenantScope('community notices') },
      { $set: { notifiedAt: new Date() } },
      { timestamps: false },
    ).lean();
    if (!claimed) return;
    const staff = await communityStaff();
    tellOpenApps(post, 'new', staff);
    const people = recipientsOf(post, staff).filter((person) => !except(person));
    await sendCommunityNotification(
      people.map(({ id, role }) => ({ id, role })),
      { postId: String(post._id), ...noticeFor(post) },
    );
  } catch (error) {
    failed(error);
  }
}

/** A status or a pin changed: shown in open apps, nobody's phone rings. */
export async function announceChange(post: Post): Promise<void> {
  try {
    tellOpenApps(post, 'changed', await communityStaff());
  } catch (error) {
    failed(error);
  }
}

/** A post was deleted: its notices go too, or a tap would open nothing. */
export async function announceDeletion(post: Post): Promise<void> {
  try {
    const staff = await communityStaff();
    tellOpenApps(post, 'deleted', staff);
    await Notification.deleteMany({
      userId: { $in: staff.map(({ id }) => id) },
      'data.type': 'community_post',
      'data.postId': String(post._id),
    });
  } catch (error) {
    failed(error);
  }
}
