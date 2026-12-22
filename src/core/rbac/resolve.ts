/**
 * Resolve the permissions a user actually holds.
 *
 * ── Two sources, one answer ─────────────────────────────────────────────────
 *   1. Assigned Role documents — the new model, used by Org 002's Centre
 *      Manager and Counsellor.
 *   2. The legacy `role` string — used by every one of Abhigyan's 158 users,
 *      none of which has a role document.
 *
 * A user with roles gets the union of their permissions. A user WITHOUT roles
 * falls back to the legacy mapping, which is why converting a route from
 * requireRole() to requirePermission() changes nothing for Org 001.
 *
 * The fallback is only used when there are NO assigned roles at all. A user
 * given a deliberately narrow custom role must not silently keep their old
 * blanket permissions — that would make "Counsellor" a lie.
 *
 * ── System roles follow the catalogue ───────────────────────────────────────
 * A SYSTEM role (seeded from a template, not editable) resolves to its
 * template's CURRENT permissions, not the list copied into the database when
 * the organization was created. Otherwise every permission the platform adds
 * later would be missing from every existing organization's Admin role — and
 * because authorization now reads permissions, those admins would lose access
 * to exactly the features added after them. Custom roles keep their stored
 * list: an organization decides what its own roles grant.
 *
 * ── What "teacher" grants depends on the organization ───────────────────────
 * An institute created with the standard teacher permissions gives them to
 * every teacher, whether the account carries the system Teacher role or only
 * `role: 'teacher'`. An older one keeps the legacy list until its administrator
 * has been told and it is switched over (scripts/teacher-defaults.ts). An
 * account with no organization — the existing system — is always on the legacy
 * list, and nothing is looked up for it.
 *
 * ── Admin features granted to a teacher ─────────────────────────────────────
 * On top of either source, a teacher's staff-access grants (core/rbac/
 * adminFeatures.ts) add their features' permissions and `feature:<key>`
 * markers. Only for an account whose own role is teacher; for anyone else the
 * stored grants are ignored.
 */

import { withoutTenantScope } from '../tenancy/context';
import { orgStateOf } from '../tenancy/orgState';
import { accessFromGrants } from './adminFeatures';
import {
  LEGACY_ROLE_PERMISSIONS,
  permissionsForLegacyRole,
  SYSTEM_ROLE_TEMPLATES,
  teacherPermissionsFor,
  type Permission,
} from './permissions';

export interface ResolvedAccess {
  permissions: Set<string>;
  /** Where they came from — invaluable when an authorization surprises someone. */
  source: 'roles' | 'legacy-role' | 'none';
  roleNames: string[];
  /** Everything "a teacher" may do in this organization — see effectiveLegacyRole. */
  teacherPermissions?: readonly string[];
}

interface RoleRecord {
  name: string;
  key?: string;
  isSystem?: boolean;
  permissions: string[];
  orgId?: string;
}

/** What a teacher may do in this organization. */
export async function teacherPermissionsIn(orgId?: string | null): Promise<readonly Permission[]> {
  return orgId ? teacherPermissionsFor((await orgStateOf(String(orgId))).teacherPermissions) : LEGACY_ROLE_PERMISSIONS.teacher;
}

function permissionsOfRole(role: RoleRecord, teacherPermissions: readonly string[]): readonly string[] {
  if (role.isSystem && role.key) {
    if (role.key === 'teacher') return teacherPermissions;
    const template = SYSTEM_ROLE_TEMPLATES.find((t) => t.key === role.key);
    if (template) return template.permissions;
  }
  return role.permissions ?? [];
}

export async function resolveUserPermissions(user: {
  _id?: unknown;
  id?: unknown;
  role?: string | null;
  /** The account's own role, when `role` has been narrowed by custom roles. */
  accountRole?: string | null;
  roleIds?: unknown[] | null;
  orgId?: string | null;
  /** Staff-access grants (core/rbac/adminFeatures.ts); only a teacher's count. */
  adminFeatures?: unknown;
}): Promise<ResolvedAccess> {
  const roleIds = (user.roleIds ?? []).filter(Boolean);
  const granted = accessFromGrants(user);

  if (roleIds.length > 0) {
    const roles = (await withoutTenantScope('rbac:resolve-roles', async () => {
      // Required lazily so this module loads before models compile.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const Role = require('../../models/Role').default;
      return Role.find({ _id: { $in: roleIds }, isActive: true }).lean();
    })) as RoleRecord[];

    // A role from another organization must never apply, even if a stale
    // assignment references one: the lookup above is deliberately unscoped
    // (roles are resolved before a context exists in some paths), so this is
    // the check that matters. A role with no organization applies to nobody
    // but a user with no organization.
    const own = roles.filter((r) =>
      user.orgId ? String(r.orgId ?? '') === String(user.orgId) : !r.orgId,
    );

    const teacherPermissions = await teacherPermissionsIn(user.orgId);
    const permissions = new Set<string>();
    for (const role of own) for (const p of permissionsOfRole(role, teacherPermissions)) permissions.add(p);
    for (const p of granted) permissions.add(p);

    return { permissions, source: 'roles', roleNames: own.map((r) => r.name), teacherPermissions };
  }

  const legacy = user.role === 'teacher' ? await teacherPermissionsIn(user.orgId) : permissionsForLegacyRole(user.role);
  if (legacy.length > 0) {
    return {
      permissions: new Set<string>([...(legacy as string[]), ...granted]),
      source: 'legacy-role',
      roleNames: [String(user.role)],
    };
  }

  return { permissions: new Set<string>(), source: 'none', roleNames: [] };
}

export function hasPermission(access: ResolvedAccess, permission: Permission | string): boolean {
  return access.permissions.has(permission);
}
