import mongoose, { Document, Schema } from 'mongoose';

/**
 * A chat that is not a doubt: two people, or a group a teacher made.
 *
 * A student and a teacher talk in their doubt thread (models/Doubt.ts), which
 * the website and older app versions also show. Everything else is here:
 * classmates, colleagues, and groups. Who is in it is ChatMember; what was said
 * is ChatMessage.
 */
export type ChatKind = 'direct' | 'group';

export interface IChatLastMessage {
  messageId: mongoose.Types.ObjectId;
  sender?: mongoose.Types.ObjectId;
  senderName?: string;
  text: string;
  at: Date;
}

export interface IChatPinned {
  messageId: mongoose.Types.ObjectId;
  senderName: string;
  text: string;
  pinnedBy: mongoose.Types.ObjectId;
  at: Date;
}

export interface IChatConversation extends Document {
  kind: ChatKind;
  /** Direct chats only: both user ids, sorted. One chat per pair. */
  directKey?: string;
  name?: string;
  description?: string;
  /** Groups only: students read, teachers write. */
  onlyTeachersPost: boolean;
  createdBy: mongoose.Types.ObjectId;
  memberCount: number;
  lastMessage?: IChatLastMessage;
  /** What the list sorts by. A direct chat with none was opened, never used. */
  lastMessageAt?: Date;
  pinned?: IChatPinned | null;
  createdAt: Date;
  updatedAt: Date;
}

const chatConversationSchema = new Schema<IChatConversation>(
  {
    kind: { type: String, enum: ['direct', 'group'], required: true },
    directKey: { type: String },
    name: { type: String, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 300 },
    onlyTeachersPost: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    memberCount: { type: Number, default: 0 },
    lastMessage: {
      type: {
        messageId: { type: Schema.Types.ObjectId, ref: 'ChatMessage' },
        sender: { type: Schema.Types.ObjectId, ref: 'User' },
        senderName: { type: String },
        text: { type: String },
        at: { type: Date },
      },
      required: false,
      _id: false,
    },
    lastMessageAt: { type: Date },
    pinned: {
      type: {
        messageId: { type: Schema.Types.ObjectId, ref: 'ChatMessage' },
        senderName: { type: String },
        text: { type: String },
        pinnedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        at: { type: Date },
      },
      required: false,
      _id: false,
    },
  },
  { timestamps: true },
);

// One chat per pair, per organization. Groups have no key and are not limited.
chatConversationSchema.index(
  { orgId: 1, directKey: 1 },
  { unique: true, partialFilterExpression: { directKey: { $type: 'string' } } },
);
chatConversationSchema.index({ lastMessageAt: -1 });

export default mongoose.model<IChatConversation>('ChatConversation', chatConversationSchema);
