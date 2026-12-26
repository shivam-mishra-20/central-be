import mongoose, { Document, Schema } from 'mongoose';

/**
 * One person in one chat. A row of its own, not a list inside the
 * conversation: forty students opening a class group at once each write only
 * their own read time.
 */
export interface IChatMember extends Document {
  conversation: mongoose.Types.ObjectId;
  user: mongoose.Types.ObjectId;
  /** Groups only: may rename the group and choose who is in it. Always staff. */
  isAdmin: boolean;
  joinedAt: Date;
  lastReadAt?: Date | null;
  muted: boolean;
}

const chatMemberSchema = new Schema<IChatMember>({
  conversation: { type: Schema.Types.ObjectId, ref: 'ChatConversation', required: true },
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  isAdmin: { type: Boolean, default: false },
  joinedAt: { type: Date, default: Date.now },
  lastReadAt: { type: Date, default: null },
  muted: { type: Boolean, default: false },
});

chatMemberSchema.index({ conversation: 1, user: 1 }, { unique: true });
chatMemberSchema.index({ user: 1 });

export default mongoose.model<IChatMember>('ChatMember', chatMemberSchema);
