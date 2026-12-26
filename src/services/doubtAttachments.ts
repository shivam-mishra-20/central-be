/**
 * The files on a doubt message: which may be attached, and which may be deleted.
 *
 * A message used to store whatever attachment the client sent, storage path
 * included. The server then signed that path for everyone in the conversation,
 * and deleted it with the message. Naming a path was enough to open, or
 * destroy, any private file: a lecture, a classmate's homework.
 *
 * A client now names an upload by its id, and everything stored about it comes
 * from the server's own record of that upload.
 */
import mongoose from 'mongoose';
import { tenantScope } from '../core/tenancy';
import { isDoubtFolderPath } from '../core/storage/paths';
import type { IAttachment, IMessage } from '../models/Doubt';
import FileMetadata from '../models/FileMetadata';

const MAX_ATTACHMENTS = 10;

/** The message names a file that is not its sender's upload to this doubt. */
export class AttachmentRefused extends Error {
  readonly status = 400;
  readonly code = 'ATTACHMENT_NOT_FOUND';
  constructor(message = 'That file could not be attached. Please upload it again.') {
    super(message);
    this.name = 'AttachmentRefused';
  }
}

/**
 * The attachments to store for the files `sent` names: only files this sender
 * uploaded to this doubt. Anything else is refused.
 */
export async function attachmentsForMessage(
  sent: unknown,
  doubtId: string,
  senderId: string,
): Promise<IAttachment[]> {
  if (sent === undefined || sent === null) return [];
  if (!Array.isArray(sent)) throw new AttachmentRefused();
  if (sent.length === 0) return [];
  if (sent.length > MAX_ATTACHMENTS) {
    throw new AttachmentRefused(`A message can carry up to ${MAX_ATTACHMENTS} files.`);
  }

  const ids = sent.map((a) => String((a as { fileId?: unknown } | null)?.fileId ?? ''));
  if (!ids.every((id) => mongoose.Types.ObjectId.isValid(id))) throw new AttachmentRefused();

  const files = await FileMetadata.find({
    _id: { $in: ids },
    relatedDoubtId: doubtId,
    uploadedBy: senderId,
    ...tenantScope(),
  }).lean();
  const byId = new Map(files.map((f) => [String(f._id), f]));

  return ids.map((id) => {
    const file = byId.get(id);
    if (!file || !isDoubtFolderPath(file.storagePath, doubtId)) throw new AttachmentRefused();
    return {
      fileId: file._id as mongoose.Types.ObjectId,
      fileName: file.fileName,
      fileType: file.fileType,
      fileSize: file.fileSize,
      url: file.url,
      storagePath: file.storagePath,
    };
  });
}

/**
 * The stored files that go when `removed` go: only ones in this doubt's own
 * folder, and none that a message in `kept` still shows. Rows written before
 * attachments were checked can name anything.
 */
export function filesToDelete(
  removed: readonly Pick<IMessage, 'attachments'>[],
  kept: readonly Pick<IMessage, 'attachments'>[],
  doubtId: string,
): string[] {
  const pathsIn = (messages: readonly Pick<IMessage, 'attachments'>[]) =>
    messages.flatMap((m) => (m.attachments ?? []).map((a) => a.storagePath));
  const stillShown = new Set(pathsIn(kept));
  return [...new Set(pathsIn(removed))].filter(
    (path) => isDoubtFolderPath(path, doubtId) && !stillShown.has(path),
  );
}
