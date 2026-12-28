/**
 * Who the Community is for: active teachers and admins. The one rule for
 * opening it, for being given a task in it and for being notified about it.
 */
import { requireTenantScope } from '../../core/tenancy';
import { resolveUserPermissions } from '../../core/rbac/resolve';
import { effectiveLegacyRole } from '../../middlewares/authMiddleware';
import User from '../../models/User';
import { INSTITUTE_ACCOUNT_CLAUSE } from '../../utils/instituteAudience';
import type { PostAudience } from '../../models/CommunityPost';

/** The signed-in person, as the Community sees them. */
export interface CommunityViewer {
  id: string;
  name: string;
  /** A full admin: a narrowed custom role on an admin account is not one. */
  admin: boolean;
}

export interface CommunityPerson {
  id: string;
  name: string;
  role: 'teacher' | 'admin';
  image: string | null;
  admin: boolean;
  /** Leave names a teacher by this on older accounts. Never sent to a client. */
  firebaseUid: string | null;
}

const activeStaff = () => ({
  role: { $in: ['teacher', 'admin'] },
  status: { $nin: ['pending', 'rejected'] },
  ...INSTITUTE_ACCOUNT_CLAUSE,
  ...requireTenantScope('community people'),
});

export async function isActiveStaff(userId: string): Promise<boolean> {
  return Boolean(await User.exists({ ...activeStaff(), _id: userId }));
}

async function isFullAdmin(user: Record<string, any>): Promise<boolean> {
  if (user.role !== 'admin') return false;
  if (!user.roleIds?.length) return true;
  return effectiveLegacyRole('admin', await resolveUserPermissions(user)) === 'admin';
}

/** Everyone the Community is for, by name. */
export async function communityStaff(): Promise<CommunityPerson[]> {
  const users = (await User.find(activeStaff())
    .select('name role roleIds orgId profileImage firebaseUid')
    .sort({ name: 1, _id: 1 })
    .lean()) as Record<string, any>[];
  return Promise.all(
    users.map(async (user) => ({
      id: String(user._id),
      name: user.name || 'Unknown',
      role: user.role,
      image: user.profileImage || null,
      admin: await isFullAdmin(user),
      firebaseUid: user.firebaseUid || null,
    })),
  );
}

/** Of these people, the ones who may see a post. `visibleTo` in communityService is the same rule as a query. */
export function allowedToSee(
  people: CommunityPerson[],
  post: { audience: PostAudience; author: unknown },
): CommunityPerson[] {
  if (post.audience === 'everyone') return people;
  return people.filter((person) => person.admin || person.id === String(post.author));
}
