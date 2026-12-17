/**
 * The same teacher under their different ids. A class can name its teacher by
 * account id or by Firebase uid, and a leave is filed under the uid of a
 * teacher who has one, so comparing the stored ids alone misses people.
 */

import Leave, { type ILeave } from '../../models/Leave';
import User from '../../models/User';
import { tenantScope } from '../../core/tenancy';
import { istEndOfDay, istStartOfDay } from '../../utils/istDate';
import type { People } from './dayRows';

/** Every id given, and every other id of the same people → their account id. */
export async function loadPeople(ids: Iterable<string>): Promise<People> {
  const wanted = Array.from(new Set(ids)).filter(Boolean);
  const people = new Map<string, string>();
  if (!wanted.length) return people;
  const users = await User.find({
    ...tenantScope(),
    $or: [
      { _id: { $in: wanted.filter((id) => /^[0-9a-f]{24}$/i.test(id)) } },
      { firebaseUid: { $in: wanted } },
    ],
  })
    .select('_id firebaseUid')
    .lean();
  for (const user of users as unknown as {
    _id: unknown;
    firebaseUid?: string;
  }[]) {
    people.set(String(user._id), String(user._id));
    if (user.firebaseUid) people.set(user.firebaseUid, String(user._id));
  }
  return people;
}

/** Those of `ids` on approved leave on an IST day, with the leave. A half day does not count. */
export async function teachersOnLeave(
  ids: Iterable<string>,
  dateKey: string,
): Promise<Map<string, ILeave>> {
  const wanted = Array.from(new Set(ids)).filter(Boolean);
  const away = new Map<string, ILeave>();
  if (!wanted.length) return away;
  const people = await loadPeople(wanted);
  const leaves = await Leave.find({
    ...tenantScope(),
    teacherId: { $in: [...new Set([...wanted, ...people.keys()])] },
    status: 'approved',
    leaveType: { $ne: 'half_day' },
    startDate: { $lte: istEndOfDay(dateKey) },
    endDate: { $gte: istStartOfDay(dateKey) },
  });
  const person = (id: string) => people.get(id) ?? id;
  for (const id of wanted) {
    const leave = leaves.find(
      (entry) => person(String(entry.teacherId)) === person(id),
    );
    if (leave) away.set(id, leave);
  }
  return away;
}
