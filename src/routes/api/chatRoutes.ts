/**
 * Chats between any two people of the institute, and groups. Mounted at
 * /api/chat. The rules are in services/chat/chatService.ts; a student and a
 * teacher talk in their doubt thread (doubtRoutes.ts), not here.
 */
import { Router, Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { bucket } from '../../config/firebase';
import { ALLOWED_MIME_TYPES } from '../../controllers/fileController';
import { putTenantFile, resolveFileUrl } from '../../core/storage/storageService';
import { currentOrgId } from '../../core/tenancy';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { messageLimiter, uploadLimiter } from '../../middlewares/rateLimiter';
import { upload } from '../../middlewares/upload';
import FileMetadata from '../../models/FileMetadata';
import SocketService from '../../services/SocketService';
import { createAndSendNotification, sendChatNotification } from '../../services/notificationService';
import {
  ChatRefused,
  accessTo,
  addPeople,
  conversationDetail,
  createGroup,
  deleteGroup,
  deleteMessage,
  idsToNotify,
  listClasses,
  listConversations,
  listMessages,
  listPeople,
  markRead,
  memberIdsOf,
  openDirect,
  previewOf,
  readTimes,
  refuseIfBlocked,
  removePerson,
  sendMessage,
  setGroupAdmin,
  setMuted,
  setPinned,
  setReaction,
  updateGroup,
  type ChatMessageView,
  type ChatRole,
  type ChatViewer,
} from '../../services/chat/chatService';
import { blockPerson, closeReport, listReports, reportChat, unblockPerson } from '../../services/chat/chatSafety';
import User from '../../models/User';

const router = Router();
const MAX_FILE_SIZE = 10 * 1024 * 1024;

type Handler = (viewer: ChatViewer, req: Request, res: Response) => Promise<unknown>;

/** Run a handler as the signed-in person; a refusal is answered in its own words. */
const as =
  (handler: Handler) =>
  async (req: Request, res: Response): Promise<void> => {
    const user = (req as Request & { user?: Record<string, any> }).user;
    const id = String(user?._id ?? user?.id ?? '');
    const role = user?.role as ChatRole | undefined;
    // Parents and learners have no place in the institute's chats.
    if (!id || (role !== 'student' && role !== 'teacher' && role !== 'admin')) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    try {
      await handler({ id, role, name: user?.name || 'Someone' }, req, res);
    } catch (error) {
      if (error instanceof ChatRefused) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      console.error(`[chat] ${req.method} ${req.path}`, error);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  };

const numberIn = (value: unknown, fallback: number, max: number) =>
  Math.min(max, Math.max(1, Math.floor(Number(value)) || fallback));

const textIn = (value: unknown) => (typeof value === 'string' ? value : undefined);

/** Everyone in the chat hears it, on every device, whatever screen is open. */
async function tellMembers(conversationId: string, event: string, data: unknown): Promise<void> {
  SocketService.emitToUsers(await memberIdsOf(conversationId), event, data);
}

async function announce(conversationId: string, message: ChatMessageView | null): Promise<void> {
  if (message) await tellMembers(conversationId, 'chat_message', message);
  await tellMembers(conversationId, 'chat_updated', { conversationId });
}

/** The stored files are gone from the database; a failure here only leaves a stray object. */
async function removeFiles(paths: string[]): Promise<void> {
  await Promise.all(
    paths.map((path) =>
      bucket
        .file(path)
        .delete({ ignoreNotFound: true })
        .catch((error: unknown) => console.error('[chat] could not delete a file', path, error)),
    ),
  );
}

router.use(authMiddleware);

// ── People ──────────────────────────────────────────────────────────────────

router.get(
  '/people',
  as(async (viewer, req, res) => {
    res.json(
      await listPeople(viewer, {
        q: textIn(req.query.q),
        role: textIn(req.query.role),
        classLevel: textIn(req.query.classLevel),
        batch: textIn(req.query.batch),
        page: numberIn(req.query.page, 1, 10_000),
        limit: numberIn(req.query.limit, 50, 500),
      }),
    );
  }),
);

router.get(
  '/classes',
  as(async (_viewer, _req, res) => {
    res.json({ classes: await listClasses() });
  }),
);

// ── Conversations ───────────────────────────────────────────────────────────

router.get(
  '/conversations',
  as(async (viewer, _req, res) => {
    res.json({ conversations: await listConversations(viewer) });
  }),
);

// Open the chat with one person. `thread: 'doubt'` means their doubt thread is it.
router.post(
  '/direct',
  as(async (viewer, req, res) => {
    res.json(await openDirect(viewer, req.body?.userId));
  }),
);

router.post(
  '/groups',
  messageLimiter,
  as(async (viewer, req, res) => {
    const { conversation, event } = await createGroup(viewer, req.body ?? {});
    const id = String(conversation._id);
    await announce(id, event);
    void sendChatNotification(await idsToNotify(id, viewer.id), {
      title: conversation.name ?? 'New group',
      body: `${viewer.name} added you to this group`,
      conversationId: id,
    });
    res.status(201).json(await conversationDetail(viewer, id));
  }),
);

router.get(
  '/conversations/:id',
  as(async (viewer, req, res) => {
    res.json(await conversationDetail(viewer, req.params.id));
  }),
);

router.patch(
  '/conversations/:id',
  as(async (viewer, req, res) => {
    const { event } = await updateGroup(viewer, req.params.id, req.body ?? {});
    await announce(req.params.id, event);
    res.json(await conversationDetail(viewer, req.params.id));
  }),
);

router.delete(
  '/conversations/:id',
  as(async (viewer, req, res) => {
    const { memberIds, paths } = await deleteGroup(viewer, req.params.id);
    SocketService.emitToUsers(memberIds, 'chat_deleted', { conversationId: req.params.id });
    SocketService.leaveChat(memberIds, req.params.id);
    void removeFiles(paths);
    res.json({ success: true });
  }),
);

router.post(
  '/conversations/:id/members',
  as(async (viewer, req, res) => {
    const { conversation, event, added } = await addPeople(viewer, req.params.id, req.body?.userIds);
    await announce(req.params.id, event);
    void sendChatNotification(added, {
      title: conversation.name ?? 'New group',
      body: `${viewer.name} added you to this group`,
      conversationId: req.params.id,
    });
    res.json(await conversationDetail(viewer, req.params.id));
  }),
);

router.delete(
  '/conversations/:id/members/:userId',
  as(async (viewer, req, res) => {
    const { id, userId } = req.params;
    const { event } = await removePerson(viewer, id, userId);
    SocketService.leaveChat([userId], id);
    SocketService.emitToUsers([userId], 'chat_deleted', { conversationId: id });
    await announce(id, event);
    res.json(userId === viewer.id ? { success: true } : await conversationDetail(viewer, id));
  }),
);

router.put(
  '/conversations/:id/members/:userId',
  as(async (viewer, req, res) => {
    await setGroupAdmin(viewer, req.params.id, req.params.userId, req.body?.isAdmin === true);
    await announce(req.params.id, null);
    res.json(await conversationDetail(viewer, req.params.id));
  }),
);

router.put(
  '/conversations/:id/mute',
  as(async (viewer, req, res) => {
    const muted = req.body?.muted === true;
    await setMuted(viewer, req.params.id, muted);
    res.json({ success: true, muted });
  }),
);

router.put(
  '/conversations/:id/read',
  as(async (viewer, req, res) => {
    const read = await markRead(viewer, req.params.id);
    // Each member's ticks wait for everyone but themselves, so each gets their own.
    for (const [userId, readAt] of await readTimes(read.conversationId)) {
      SocketService.emitToUsers([userId], 'chat_read', {
        conversationId: read.conversationId,
        userId: viewer.id,
        readAt,
      });
    }
    res.json({ success: true, readAt: read.readAt });
  }),
);

router.put(
  '/conversations/:id/pin',
  as(async (viewer, req, res) => {
    const pinned = await setPinned(viewer, req.params.id, textIn(req.body?.messageId) ?? null);
    await tellMembers(req.params.id, 'chat_updated', { conversationId: req.params.id, pinned });
    res.json({ pinned });
  }),
);

// ── Messages ────────────────────────────────────────────────────────────────

router.get(
  '/conversations/:id/messages',
  as(async (viewer, req, res) => {
    res.json(
      await listMessages(viewer, req.params.id, textIn(req.query.before), numberIn(req.query.limit, 30, 100)),
    );
  }),
);

router.post(
  '/conversations/:id/messages',
  messageLimiter,
  as(async (viewer, req, res) => {
    const { message, repeated, conversation } = await sendMessage(viewer, req.params.id, req.body ?? {});
    if (!repeated) {
      await announce(req.params.id, message);
      const text = previewOf(message as never);
      void sendChatNotification(await idsToNotify(req.params.id, viewer.id), {
        title: conversation.kind === 'group' ? (conversation.name ?? 'Group') : viewer.name,
        body: conversation.kind === 'group' ? `${viewer.name}: ${text}` : text,
        conversationId: req.params.id,
      });
    }
    res.status(repeated ? 200 : 201).json({ message });
  }),
);

router.delete(
  '/conversations/:id/messages/:messageId',
  as(async (viewer, req, res) => {
    const { paths, conversationId } = await deleteMessage(viewer, req.params.id, req.params.messageId);
    await tellMembers(conversationId, 'chat_message_deleted', {
      conversationId,
      messageId: req.params.messageId,
    });
    await tellMembers(conversationId, 'chat_updated', { conversationId });
    void removeFiles(paths);
    res.json({ success: true });
  }),
);

router.put(
  '/conversations/:id/messages/:messageId/reaction',
  as(async (viewer, req, res) => {
    const result = await setReaction(viewer, req.params.id, req.params.messageId, req.body?.emoji);
    await tellMembers(result.conversationId, 'chat_reaction', result);
    res.json(result);
  }),
);

// ── Blocking and reporting ──────────────────────────────────────────────────

router.put(
  '/blocks/:userId',
  as(async (viewer, req, res) => {
    await blockPerson(viewer, req.params.userId);
    res.json({ success: true });
  }),
);

router.delete(
  '/blocks/:userId',
  as(async (viewer, req, res) => {
    await unblockPerson(viewer, req.params.userId);
    res.json({ success: true });
  }),
);

/** Never the words themselves: a notice shows on a locked phone. */
async function tellAdmins(reportedName: string, reporterId: string): Promise<void> {
  const admins = await User.find({ role: 'admin', _id: { $ne: reporterId } }).select('_id').lean();
  await Promise.all(
    admins.map((admin) =>
      createAndSendNotification({
        userId: String(admin._id),
        type: 'general',
        title: 'A message was reported',
        body: `Someone reported ${reportedName}. Please take a look.`,
        priority: 'high',
        data: { type: 'chat_report', role: 'admin', screen: '/(teacher)/more/reported-messages' },
      }),
    ),
  );
}

router.post(
  '/reports',
  messageLimiter,
  as(async (viewer, req, res) => {
    const report = await reportChat(viewer, req.body ?? {});
    void tellAdmins(report.reportedName, viewer.id).catch((error) => console.error('[chat] report notice', error));
    res.status(201).json({ success: true });
  }),
);

router.get(
  '/reports',
  as(async (viewer, req, res) => {
    res.json({ reports: await listReports(viewer, textIn(req.query.status)) });
  }),
);

router.put(
  '/reports/:id/close',
  as(async (viewer, req, res) => {
    await closeReport(viewer, req.params.id);
    res.json({ success: true });
  }),
);

// ── Files ───────────────────────────────────────────────────────────────────

/** multer's own refusals (too large, wrong type) as an answer the app can show. */
const oneFile = (req: Request, res: Response, next: NextFunction) =>
  upload.single('file')(req, res, (error: unknown) => {
    if (error) {
      res.status(422).json({ error: 'You can send photos and PDF files up to 10 MB.', code: 'BAD_FILE' });
      return;
    }
    next();
  });

router.post(
  '/conversations/:id/files',
  uploadLimiter,
  oneFile,
  as(async (viewer, req, res) => {
    const { conversation, canPost } = await accessTo(viewer, req.params.id);
    if (!canPost) throw new ChatRefused(403, 'Only teachers can send messages here.', 'ONLY_TEACHERS_POST');
    await refuseIfBlocked(viewer, conversation);
    const file = (req as Request & { file?: Express.Multer.File }).file;
    if (!file || !ALLOWED_MIME_TYPES.includes(file.mimetype) || file.size > MAX_FILE_SIZE) {
      throw new ChatRefused(422, 'You can send photos and PDF files up to 10 MB.', 'BAD_FILE');
    }
    const entityId = String(conversation._id);
    const stored = await putTenantFile({
      buffer: file.buffer,
      fileName: file.originalname,
      contentType: file.mimetype,
      module: 'chat',
      entityId,
    });
    const saved = await FileMetadata.create({
      url: stored.storagePath,
      storagePath: stored.storagePath,
      module: 'chat',
      entityType: 'chat',
      entityId,
      fileName: file.originalname,
      fileType: file.mimetype,
      fileSize: file.size,
      uploadedBy: new mongoose.Types.ObjectId(viewer.id),
    });
    res.status(201).json({
      file: {
        fileId: String(saved._id),
        fileName: saved.fileName,
        fileType: saved.fileType,
        fileSize: saved.fileSize,
        url: (await resolveFileUrl(stored.storagePath, { orgId: currentOrgId() })) ?? '',
      },
    });
  }),
);

export default router;
