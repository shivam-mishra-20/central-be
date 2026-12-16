/**
 * Is an email or a student/employee code free — and what a person is told when
 * it is not.
 *
 * ── Emails ──────────────────────────────────────────────────────────────────
 * Unique across the whole platform, because signing in looks an account up by
 * email before any organization is known. So an institute can be refused an
 * email that belongs to someone at another institute, and the answer must not
 * say so: on the platform every unavailable email gets the same words, whoever
 * holds it. Repeated refusals are limited (accountKeyProbeLimiter), so the
 * refusal itself cannot be used to test a list of addresses.
 *
 * ── Codes ───────────────────────────────────────────────────────────────────
 * Each organization's own. "S-101" at one institute is nobody's business at
 * another, so on the platform only the caller's organization is searched.
 *
 * ── The existing system ─────────────────────────────────────────────────────
 * One institute, one database: both stay unique across it, with the messages
 * its apps have always shown.
 */

import type { Response } from 'express';
import User from '../../models/User';
import { serviceRealm } from '../realm/realm';
import { requireTenantScope, tenantScope, withoutTenantScope } from '../tenancy';

export type AccountKey = 'email' | 'empCode';

export const EMAIL_UNAVAILABLE =
  'This email cannot be used. If this person may already have an account, search for them first; otherwise use a different email.';

const onPlatform = () => serviceRealm() === 'platform';

/** Who holds this email or code, as far as the caller may know; null when it is free. */
export async function takenAnywhere(
  field: AccountKey,
  value: string,
  exceptId?: string,
): Promise<{ name?: string } | null> {
  if (field === 'empCode' && onPlatform()) {
    const holder = (await User.findOne({
      ...requireTenantScope('users:unique-code'),
      empCode: value,
      ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    })
      .select('name')
      .lean()) as { name?: string } | null;
    return holder ? { name: holder.name } : null;
  }

  const found = (await withoutTenantScope(`users:unique-${field}`, async () =>
    User.findOne({ [field]: value }).select('name orgId').lean(),
  )) as { _id: unknown; name?: string; orgId?: string } | null;
  if (!found || (exceptId && String(found._id) === exceptId)) return null;
  // Naming another organization's user would disclose them.
  const mine = await User.exists({ _id: found._id, ...tenantScope() });
  return { name: mine ? found.name : undefined };
}

/** The words for an unavailable email: the existing system's own, or the platform's neutral ones. */
export function emailTakenMessage(existingSystemMessage: string): string {
  return onPlatform() ? EMAIL_UNAVAILABLE : existingSystemMessage;
}

/** Refuse an email or code. The platform also gets a stable `code`, and the refusal is counted. */
export function sendAccountKeyTaken(res: Response, field: AccountKey, status: number, message: string): Response {
  if (!onPlatform()) return res.status(status).json({ message });
  res.locals.accountKeyRefused = true;
  return res.status(status).json(
    field === 'email' ? { message: EMAIL_UNAVAILABLE, code: 'EMAIL_UNAVAILABLE' } : { message, code: 'CODE_TAKEN' },
  );
}

/** Which account key a duplicate-key error is about, if it is one. */
export function duplicateAccountKey(error: unknown): AccountKey | null {
  const { code, keyPattern } = (error ?? {}) as { code?: number; keyPattern?: Record<string, unknown> };
  if (code !== 11000 || !keyPattern) return null;
  if ('empCode' in keyPattern) return 'empCode';
  return 'email' in keyPattern ? 'email' : null;
}

/**
 * The database refused what the check above allowed: two people saved the same
 * value at once, or the platform-wide code index has not been replaced yet
 * (scripts/student-code-index.ts) and another organization holds the code. The
 * answer is the same either way, and says nothing about who holds it.
 *
 * Platform only. Returns false when the error is something else.
 */
export function sendDuplicateAccountKey(res: Response, error: unknown, status: number): boolean {
  const field = onPlatform() ? duplicateAccountKey(error) : null;
  if (!field) return false;
  sendAccountKeyTaken(res, field, status, 'This code cannot be used. Choose a different one.');
  return true;
}
