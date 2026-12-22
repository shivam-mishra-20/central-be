/**
 * Admin features an administrator can hand to a teacher ("Staff access").
 *
 * ── What a grant is ─────────────────────────────────────────────────────────
 * The website's admin panel is a list of features — Manage Users, Offline
 * Tests, Room Allocation and so on. An administrator may give a teacher some or
 * all of them. The teacher keeps everything a teacher already had, and gains
 * exactly the features they were given. A grant is stored on the teacher's own
 * record (`User.adminFeatures`), so nothing else about the account changes and
 * taking it away is one save.
 *
 * ── How a grant reaches the API ─────────────────────────────────────────────
 * Two ways, depending on how the feature's routes are guarded today:
 *
 *   permissions  A feature whose routes check a permission that belongs to it
 *                alone (Room Allocation → `rooms.manage`) adds that permission
 *                to the teacher's resolved permissions (core/rbac/resolve.ts).
 *
 *   feature:key  A feature whose permission is SHARED with other features —
 *                Class Requests, the Admissions desk and AGAT results all check
 *                `enquiries.manage` — cannot add the permission, or granting one
 *                would open all three. Its routes accept the feature's own
 *                marker instead (`requireStaffAnyPermission('enquiries.manage',
 *                'feature:classRequests')`), which only a grant of that feature
 *                adds. Code that checks the account role directly (the offline
 *                tests admin, the Teacher Report's scope) asks
 *                `hasAdminFeature(user, key)`.
 *
 * ── What can never be granted ───────────────────────────────────────────────
 * Managing staff access itself (it needs `roles.update`, which no feature
 * carries), creating or changing admin accounts (core: mayActOn), and anything
 * outside this list. A teacher can therefore never give themselves more.
 *
 * Only teachers hold grants. A grant stored on any other account — a teacher
 * later made a student, say — is ignored.
 */

import type { Permission } from './permissions';

export type AdminFeatureGroup = 'Administration' | 'Staff' | 'Academic';

export interface AdminFeature {
  key: string;
  label: string;
  description: string;
  group: AdminFeatureGroup;
  /** Permissions the grant adds: only ones no other feature relies on. */
  permissions: readonly Permission[];
}

/** In the order the website's admin menu shows them. */
export const ADMIN_FEATURES: readonly AdminFeature[] = [
  {
    key: 'users',
    label: 'Manage Users',
    description:
      'Create, edit and remove student and teacher accounts. Admin accounts stay with admins.',
    group: 'Administration',
    permissions: [
      'users.read',
      'students.read',
      'students.create',
      'students.update',
      'students.delete',
      'students.import',
      'teachers.read',
      'teachers.create',
      'teachers.update',
      'teachers.delete',
      'batches.read',
    ],
  },
  {
    key: 'registrations',
    label: 'Registration Records',
    description:
      'Every website and app registration; approve or reject the pending ones.',
    group: 'Administration',
    permissions: ['registrations.review'],
  },
  {
    key: 'oldAdmissionInquiries',
    label: 'Old admission inquiries',
    description: 'Admission enquiries saved by the old website form.',
    group: 'Administration',
    permissions: [],
  },
  {
    key: 'oldQuickEnquiries',
    label: 'Old quick enquiries',
    description: 'Quick enquiries saved by the old website form.',
    group: 'Administration',
    permissions: [],
  },
  {
    key: 'classRequests',
    label: 'Class Requests',
    description:
      'Class requests from the website: review them, assign a teacher, remove spam.',
    group: 'Administration',
    permissions: [],
  },
  {
    key: 'offlineTests',
    label: 'Offline Tests',
    description:
      'Every offline test, staff notes and paper checking; edit or delete any test.',
    group: 'Administration',
    permissions: ['results.read', 'exams.update', 'exams.delete'],
  },
  {
    key: 'roomAllocation',
    label: 'Room Allocation',
    description: 'Allocate exam rooms and publish them to students.',
    group: 'Administration',
    permissions: ['rooms.manage'],
  },
  {
    key: 'studentAnalytics',
    label: 'Student Analytics',
    description: "Any student's results and progress report.",
    group: 'Administration',
    permissions: ['analytics.read', 'students.read', 'results.read'],
  },
  {
    key: 'admissions',
    label: 'Admissions desk',
    description:
      'Admission and AGAT leads: follow-ups, notes, offers, seats and enrolment.',
    group: 'Administration',
    permissions: [],
  },
  {
    key: 'agat',
    label: 'AGAT Tests',
    description:
      'Build AGAT tests, see the results, approve scholarships and send offers.',
    group: 'Administration',
    permissions: ['exams.create', 'exams.delete'],
  },
  {
    key: 'traffic',
    label: 'Traffic Analytics',
    description: 'Website visits and where they came from.',
    group: 'Administration',
    permissions: [],
  },
  {
    key: 'feedbacks',
    label: 'Feedbacks',
    description: 'Student feedback: read it, mark it resolved, delete it.',
    group: 'Administration',
    permissions: [],
  },
  {
    key: 'events',
    label: 'Events',
    description: 'Add, edit and remove the events shown on the website.',
    group: 'Administration',
    permissions: [],
  },
  {
    key: 'attendance',
    label: 'Manage Attendance',
    description:
      "Everyone's attendance, the biometric device sync, teacher punches and attendance rules.",
    group: 'Staff',
    permissions: ['attendance.read', 'attendance.manage'],
  },
  {
    key: 'teacherReport',
    label: 'Teacher Report',
    description:
      "Every teacher's hours, classes, attendance, leave and daily reports (read only).",
    group: 'Staff',
    permissions: ['reports.read'],
  },
  {
    key: 'leaves',
    label: 'Leave approvals',
    description: "Every staff member's leave requests; approve or reject them.",
    group: 'Staff',
    permissions: ['leaves.read', 'leaves.approve'],
  },
  {
    key: 'syllabus',
    label: 'Syllabus for every teacher',
    description:
      "Create a syllabus for any teacher and edit any teacher's syllabus.",
    group: 'Academic',
    permissions: ['syllabus.read', 'syllabus.manage'],
  },
  {
    key: 'classReports',
    label: 'Class reports for every teacher',
    description: "Read every teacher's daily class reports.",
    group: 'Academic',
    permissions: [],
  },
];

export const ADMIN_FEATURE_KEYS: readonly string[] = ADMIN_FEATURES.map(
  (feature) => feature.key,
);

const FEATURE_BY_KEY = new Map(
  ADMIN_FEATURES.map((feature) => [feature.key, feature]),
);

/** The marker a route accepts in place of a shared permission. */
export const FEATURE_PREFIX = 'feature:';

export function featureToken(key: string): string {
  return `${FEATURE_PREFIX}${key}`;
}

export function isAdminFeatureKey(value: unknown): value is string {
  return typeof value === 'string' && FEATURE_BY_KEY.has(value);
}

/**
 * Known keys only, each once, in catalogue order. Anything else — a typo, a
 * key from a newer client, a non-string — is dropped rather than stored.
 */
export function sanitizeAdminFeatures(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const wanted = new Set(values.filter(isAdminFeatureKey));
  return ADMIN_FEATURE_KEYS.filter((key) => wanted.has(key));
}

interface GrantHolder {
  role?: unknown;
  /** The account's own role, when `role` has been narrowed by custom roles. */
  accountRole?: unknown;
  adminFeatures?: unknown;
}

/** The features this account actually holds: a teacher's grants, nobody else's. */
export function grantedFeatures(
  user: GrantHolder | null | undefined,
): string[] {
  if (!user) return [];
  const accountRole = String(user.accountRole ?? user.role ?? '');
  if (accountRole !== 'teacher') return [];
  return sanitizeAdminFeatures(user.adminFeatures);
}

/** Does this account hold the feature by grant? (An admin holds every feature by role.) */
export function hasAdminFeature(
  user: GrantHolder | null | undefined,
  key: string,
): boolean {
  return grantedFeatures(user).includes(key);
}

/** What a teacher's grants add to their resolved permissions: the markers, and the permissions. */
export function accessFromGrants(
  user: GrantHolder | null | undefined,
): string[] {
  const out = new Set<string>();
  for (const key of grantedFeatures(user)) {
    out.add(featureToken(key));
    for (const permission of FEATURE_BY_KEY.get(key)?.permissions ?? [])
      out.add(permission);
  }
  return [...out];
}
