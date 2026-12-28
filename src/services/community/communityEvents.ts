/**
 * Automatic updates in the Community: something was done elsewhere, and the
 * feed says so.
 *
 * ── For the caller ──────────────────────────────────────────────────────────
 * Call it after the change is saved, without waiting for it:
 *
 *   void publishCommunityEvent({ type: 'leave_approved', … });
 *
 * It never throws and never rejects, so it cannot undo or hold up what it is
 * about. Calling it again for the same event posts and notifies nothing new.
 *
 * ── What an update may say ──────────────────────────────────────────────────
 * The words are written here, from the few fields each event names. A caller
 * has no way to pass text, so a leave's reason or type cannot get into it.
 * Rejected leave and attendance alerts have no event, and must not get one.
 *
 * ── A new event ─────────────────────────────────────────────────────────────
 * Add its name to COMMUNITY_EVENTS (models/CommunityPost), its fields to
 * `CommunityEvent`, and a case to `updateFor`.
 */
import { Types } from 'mongoose';
import { toDateKey, todayKey } from '../../utils/istDate';
import { announceNewPost, dayText } from './communityNotices';
import { postIdFor, savePost, type NewPost } from './communityService';

export type CommunityEvent =
  | {
      type: 'leave_approved';
      leaveId: string;
      /** The account the leave names, by either of its ids. They are told directly, so not again here. */
      teacherId: string;
      teacherName: string;
      startDate: Date;
      endDate: Date;
      actorId: string;
    }
  | {
      type: 'schedule_published';
      dateKey: string;
      version: number;
      firstPublish: boolean;
      actorId: string;
    };

type Update = Pick<NewPost, 'title' | 'body' | 'entity'> & { key: string[] };

/** Pure: the words of an update, and what makes it the same update again. */
export function updateFor(event: CommunityEvent, today = todayKey()): Update {
  switch (event.type) {
    case 'leave_approved': {
      const from = toDateKey(event.startDate);
      const to = toDateKey(event.endDate);
      const when = from === to ? `on ${dayText(from)}` : `from ${dayText(from)} to ${dayText(to)}`;
      return {
        key: [event.leaveId],
        title: 'Leave approved',
        body: `${event.teacherName} ${to < today ? 'was' : 'will be'} on leave ${when}`,
        entity: { kind: 'leave', id: event.leaveId },
      };
    }
    case 'schedule_published':
      return {
        key: [event.dateKey, String(event.version)],
        title: event.firstPublish ? 'Schedule published' : 'Schedule updated',
        body: `The schedule for ${dayText(event.dateKey)} ${event.firstPublish ? 'is ready' : 'has changed'}`,
        entity: { kind: 'schedule_day', id: event.dateKey },
      };
  }
}

export async function publishCommunityEvent(event: CommunityEvent): Promise<void> {
  try {
    const { key, ...words } = updateFor(event);
    const { post } = await savePost({
      _id: postIdFor('event', event.type, ...key),
      type: 'update',
      audience: 'everyone',
      actor: Types.ObjectId.isValid(event.actorId) ? new Types.ObjectId(event.actorId) : null,
      eventType: event.type,
      ...words,
    });
    const told = event.type === 'leave_approved' ? event.teacherId : null;
    await announceNewPost(post, (person) => told !== null && (person.id === told || person.firebaseUid === told));
  } catch (error) {
    console.error(`[community] ${event?.type} was not posted:`, (error as Error)?.message ?? error);
  }
}
