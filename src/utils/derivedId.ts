import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { currentOrgId } from '../core/tenancy';

/**
 * The id of the record about `parts`, in this organization. The same parts are
 * always the same id, so creating it a second time (a retry after a lost
 * answer) fails on the `_id` index instead of making a second record.
 */
export function derivedId(...parts: string[]): Types.ObjectId {
  const key = [currentOrgId() ?? '', ...parts].join('\u0000');
  return new Types.ObjectId(createHash('sha256').update(key).digest('hex').slice(0, 24));
}
