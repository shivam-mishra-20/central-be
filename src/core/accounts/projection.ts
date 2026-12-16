/**
 * Which account fields an answer may carry.
 *
 * Screens that list people never need the fields that act as credentials: a
 * push token lets its holder send to that phone, the hashes belong to one-time
 * links, and tokenVersion and firebaseUid identify sessions and sign-ins.
 *
 * The platform leaves them out. The existing system's apps have always been
 * sent everything but the password, and keep it until each has been checked.
 */

import { serviceRealm } from '../realm/realm';

export const CREDENTIAL_FIELDS = [
  'pushToken',
  'inviteTokenHash',
  'passwordResetToken',
  'passwordResetExpires',
  'firebaseUid',
  'tokenVersion',
] as const;

/**
 * 409 from the account endpoints that predate archiving. They know nothing of
 * it, and approving, editing or inviting an archived student would half undo it.
 */
export const STUDENT_ARCHIVED = {
  message: 'This student is archived. Restore them first.',
  code: 'STUDENT_ARCHIVED',
} as const;

/** For `.select()` on accounts returned to a client. */
export function accountFields(): string {
  const hidden = serviceRealm() === 'platform' ? ['password', ...CREDENTIAL_FIELDS] : ['password'];
  return hidden.map((field) => `-${field}`).join(' ');
}
