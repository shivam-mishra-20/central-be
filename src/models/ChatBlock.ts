import mongoose, { Document, Schema } from 'mongoose';

/** One person who does not want direct messages from another. */
export interface IChatBlock extends Document {
  user: mongoose.Types.ObjectId;
  blocked: mongoose.Types.ObjectId;
  createdAt: Date;
}

const chatBlockSchema = new Schema<IChatBlock>({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  blocked: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  createdAt: { type: Date, default: Date.now },
});

chatBlockSchema.index({ user: 1, blocked: 1 }, { unique: true });

export default mongoose.model<IChatBlock>('ChatBlock', chatBlockSchema);
