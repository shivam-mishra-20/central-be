import mongoose, { Document, Schema } from 'mongoose';

export interface IChatAttachment {
  fileId: mongoose.Types.ObjectId;
  fileName: string;
  fileType: string;
  fileSize: number;
  storagePath: string;
}

export interface IChatReply {
  messageId: mongoose.Types.ObjectId;
  senderName: string;
  text: string;
}

export interface IChatReaction {
  user: mongoose.Types.ObjectId;
  emoji: string;
}

export interface IChatMessage extends Document {
  conversation: mongoose.Types.ObjectId;
  /** `event` is a line the server wrote: who made the group, who was added. */
  kind: 'text' | 'event';
  sender: mongoose.Types.ObjectId;
  senderName: string;
  senderRole: 'student' | 'teacher' | 'admin';
  text: string;
  attachments: IChatAttachment[];
  replyTo?: IChatReply;
  reactions: IChatReaction[];
  /** The app's own id for this message, so a retry is not a second message. */
  clientId?: string;
  /** Deleted: the row stays so the thread keeps its place, its content goes. */
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const chatMessageSchema = new Schema<IChatMessage>(
  {
    conversation: { type: Schema.Types.ObjectId, ref: 'ChatConversation', required: true },
    kind: { type: String, enum: ['text', 'event'], default: 'text' },
    sender: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    senderName: { type: String, required: true },
    senderRole: { type: String, enum: ['student', 'teacher', 'admin'], required: true },
    text: { type: String, default: '', maxlength: 4000 },
    attachments: [
      new Schema<IChatAttachment>(
        {
          fileId: { type: Schema.Types.ObjectId, ref: 'FileMetadata', required: true },
          fileName: { type: String, required: true },
          fileType: { type: String, required: true },
          fileSize: { type: Number, required: true },
          storagePath: { type: String, required: true },
        },
        { _id: false },
      ),
    ],
    replyTo: {
      type: {
        messageId: { type: Schema.Types.ObjectId, ref: 'ChatMessage' },
        senderName: { type: String },
        text: { type: String },
      },
      required: false,
      _id: false,
    },
    reactions: [
      new Schema<IChatReaction>(
        {
          user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          emoji: { type: String, required: true },
        },
        { _id: false },
      ),
    ],
    clientId: { type: String },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// A page of one chat, newest first; also the unread count.
chatMessageSchema.index({ conversation: 1, createdAt: -1, _id: -1 });
chatMessageSchema.index(
  { conversation: 1, sender: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } },
);

export default mongoose.model<IChatMessage>('ChatMessage', chatMessageSchema);
