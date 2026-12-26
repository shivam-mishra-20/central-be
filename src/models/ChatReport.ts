import mongoose, { Document, Schema } from 'mongoose';

export const REPORT_REASONS = ['abusive', 'inappropriate', 'spam', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/**
 * A message or a person somebody reported, for the admins to look at.
 *
 * The words are copied here: the sender may delete the message, and what was
 * reported must still be readable.
 */
export interface IChatReport extends Document {
  reporter: mongoose.Types.ObjectId;
  reporterName: string;
  reported: mongoose.Types.ObjectId;
  reportedName: string;
  /** A doubt thread, or a chat. */
  thread: 'doubt' | 'chat';
  threadId: mongoose.Types.ObjectId;
  threadName: string;
  messageId?: mongoose.Types.ObjectId;
  text: string;
  fileNames: string[];
  sentAt?: Date;
  reason: ReportReason;
  note: string;
  status: 'open' | 'closed';
  closedBy?: mongoose.Types.ObjectId;
  closedAt?: Date;
  createdAt: Date;
}

const chatReportSchema = new Schema<IChatReport>({
  reporter: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  reporterName: { type: String, required: true },
  reported: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  reportedName: { type: String, required: true },
  thread: { type: String, enum: ['doubt', 'chat'], required: true },
  threadId: { type: Schema.Types.ObjectId, required: true },
  threadName: { type: String, default: '' },
  messageId: { type: Schema.Types.ObjectId },
  text: { type: String, default: '' },
  fileNames: [{ type: String }],
  sentAt: { type: Date },
  reason: { type: String, enum: REPORT_REASONS, required: true },
  note: { type: String, default: '', maxlength: 500 },
  status: { type: String, enum: ['open', 'closed'], default: 'open' },
  closedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  closedAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
});

chatReportSchema.index({ status: 1, createdAt: -1 });

export default mongoose.model<IChatReport>('ChatReport', chatReportSchema);
