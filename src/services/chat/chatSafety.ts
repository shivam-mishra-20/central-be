/**
 * Blocking and reporting.
 *
 * Blocking is for one-to-one chats between two students or two members of
 * staff: neither can write to the other until it is undone. A student and
 * their teacher cannot block each other, because lessons depend on that
 * thread; either can report it. A report goes to the institute's admins and
 * keeps the words it is about.
 */
import { Types } from 'mongoose';
import { tenantScope } from '../../core/tenancy';
import { ownOrg } from '../../core/tenancy/queryScope';
import ChatBlock from '../../models/ChatBlock';
import ChatMember from '../../models/ChatMember';
import ChatMessage from '../../models/ChatMessage';
import ChatReport, { REPORT_REASONS, type IChatReport, type ReportReason } from '../../models/ChatReport';
import Doubt from '../../models/Doubt';
import User from '../../models/User';
import { canAccessDoubt } from '../doubtService';
import { ChatRefused, accessTo, usesDoubtThread, type ChatViewer } from './chatService';

const notThere = () => new ChatRefused(404, 'That person could not be found.', 'PERSON_NOT_FOUND');

const personNamed = async (id: unknown) => {
  if (typeof id !== 'string' || !Types.ObjectId.isValid(id)) return null;
  return User.findOne({ _id: id, ...tenantScope() }).select('name role').lean();
};

// ── Blocking ────────────────────────────────────────────────────────────────

export async function blockPerson(viewer: ChatViewer, userId: string): Promise<void> {
  const person = await personNamed(userId);
  if (!person || String(person._id) === viewer.id) throw notThere();
  if (usesDoubtThread(viewer.role, person.role)) {
    throw new ChatRefused(
      400,
      'Students and teachers cannot block each other. You can report a message instead.',
      'CANNOT_BLOCK',
    );
  }
  await ChatBlock.updateOne(
    { user: viewer.id, blocked: person._id },
    { $setOnInsert: { createdAt: new Date(), ...ownOrg() } },
    { upsert: true },
  );
}

export async function unblockPerson(viewer: ChatViewer, userId: string): Promise<void> {
  if (!Types.ObjectId.isValid(userId)) throw notThere();
  await ChatBlock.deleteOne({ user: viewer.id, blocked: userId });
}

// ── Reporting ───────────────────────────────────────────────────────────────

export interface ReportInput {
  conversationId?: unknown;
  doubtId?: unknown;
  messageId?: unknown;
  reason?: unknown;
  note?: unknown;
}

interface Reported {
  person: string;
  thread: 'doubt' | 'chat';
  threadId: Types.ObjectId;
  threadName: string;
  message?: { _id: unknown; text: string; fileNames: string[]; sentAt: Date };
}

const gone = () => new ChatRefused(404, 'That message is no longer there.', 'MESSAGE_NOT_FOUND');

/** Only what the reporter can open themselves, and never their own words. */
async function reportedIn(viewer: ChatViewer, input: ReportInput): Promise<Reported> {
  const messageId = typeof input.messageId === 'string' ? input.messageId : null;

  if (typeof input.doubtId === 'string' && Types.ObjectId.isValid(input.doubtId)) {
    const doubt = await Doubt.findOne({ _id: input.doubtId, ...tenantScope() }).lean();
    if (!doubt || !canAccessDoubt(doubt as never, viewer)) {
      throw new ChatRefused(404, 'This conversation is no longer available.', 'CHAT_NOT_FOUND');
    }
    const at = { thread: 'doubt' as const, threadId: doubt._id as Types.ObjectId, threadName: 'Doubt' };
    if (!messageId) {
      const other = viewer.role === 'student' ? doubt.teacher : doubt.student;
      if (!other) throw notThere();
      return { ...at, person: String(other) };
    }
    const message = doubt.messages.find((m) => String(m._id) === messageId);
    if (!message) throw gone();
    return {
      ...at,
      person: String(message.sender),
      message: {
        _id: message._id,
        text: message.message,
        fileNames: (message.attachments ?? []).map((a) => a.fileName),
        sentAt: message.createdAt,
      },
    };
  }

  const { conversation } = await accessTo(viewer, String(input.conversationId ?? ''));
  const at = {
    thread: 'chat' as const,
    threadId: conversation._id as Types.ObjectId,
    threadName: conversation.kind === 'group' ? (conversation.name ?? 'Group') : 'Direct message',
  };
  if (!messageId) {
    const other = await ChatMember.findOne({ conversation: conversation._id, user: { $ne: viewer.id } })
      .select('user')
      .lean();
    if (conversation.kind === 'group' || !other) {
      throw new ChatRefused(400, 'Choose the message you want to report.', 'MESSAGE_REQUIRED');
    }
    return { ...at, person: String(other.user) };
  }
  const message = Types.ObjectId.isValid(messageId)
    ? await ChatMessage.findOne({ _id: messageId, conversation: conversation._id, kind: 'text', deletedAt: null }).lean()
    : null;
  if (!message) throw gone();
  return {
    ...at,
    person: String(message.sender),
    message: {
      _id: message._id,
      text: message.text,
      fileNames: (message.attachments ?? []).map((a) => a.fileName),
      sentAt: message.createdAt,
    },
  };
}

export async function reportChat(viewer: ChatViewer, input: ReportInput): Promise<IChatReport> {
  if (!REPORT_REASONS.includes(input.reason as ReportReason)) {
    throw new ChatRefused(400, 'Choose a reason.', 'REASON_REQUIRED');
  }
  const reported = await reportedIn(viewer, input);
  if (reported.person === viewer.id) {
    throw new ChatRefused(400, 'You can delete your own messages instead.', 'OWN_MESSAGE');
  }
  const person = await personNamed(reported.person);

  // Pressing it twice is one report.
  const same = await ChatReport.findOne({
    reporter: viewer.id,
    status: 'open',
    threadId: reported.threadId,
    reported: reported.person,
    messageId: reported.message ? reported.message._id : null,
    ...tenantScope(),
  });
  if (same) return same;

  return ChatReport.create({
    reporter: viewer.id,
    reporterName: viewer.name,
    reported: reported.person,
    reportedName: person?.name ?? 'Unknown',
    thread: reported.thread,
    threadId: reported.threadId,
    threadName: reported.threadName,
    ...(reported.message
      ? {
          messageId: reported.message._id,
          text: reported.message.text,
          fileNames: reported.message.fileNames,
          sentAt: reported.message.sentAt,
        }
      : {}),
    reason: input.reason,
    note: typeof input.note === 'string' ? input.note.trim().slice(0, 500) : '',
    ...ownOrg(),
  } as never) as unknown as Promise<IChatReport>;
}

function requireAdmin(viewer: ChatViewer): void {
  if (viewer.role !== 'admin') {
    throw new ChatRefused(403, 'Only an admin can see reports.', 'ADMINS_ONLY');
  }
}

export async function listReports(viewer: ChatViewer, status: string | undefined) {
  requireAdmin(viewer);
  const rows = await ChatReport.find({ status: status === 'closed' ? 'closed' : 'open', ...tenantScope() })
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();
  return rows.map((r) => ({
    id: String(r._id),
    reporter: { id: String(r.reporter), name: r.reporterName },
    reported: { id: String(r.reported), name: r.reportedName },
    threadName: r.threadName,
    aboutMessage: Boolean(r.messageId),
    text: r.text,
    fileNames: r.fileNames ?? [],
    sentAt: r.sentAt ?? null,
    reason: r.reason,
    note: r.note,
    status: r.status,
    createdAt: r.createdAt,
    closedAt: r.closedAt ?? null,
  }));
}

export async function closeReport(viewer: ChatViewer, id: string): Promise<void> {
  requireAdmin(viewer);
  const result = Types.ObjectId.isValid(id)
    ? await ChatReport.updateOne(
        { _id: id, ...tenantScope() },
        { $set: { status: 'closed', closedBy: viewer.id, closedAt: new Date() } },
      )
    : { matchedCount: 0 };
  if (!result.matchedCount) throw new ChatRefused(404, 'That report is no longer there.', 'REPORT_NOT_FOUND');
}
