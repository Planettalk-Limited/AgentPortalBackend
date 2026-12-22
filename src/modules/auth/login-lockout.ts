/**
 * Account lockout after repeated wrong passwords (added after the 22 Dec 2026 incident, where the
 * portal had no limit on password guesses at all).
 *
 * State lives in users.metadata.security so no migration is needed:
 *   { failedLogins: number, lockedUntil: ISO string | null, lastFailedAt: ISO string }
 *
 * 5 wrong passwords in a row lock the account for 15 minutes, 10 for an hour, 15 or more for a day.
 * A correct password (outside a lock) or a password reset clears the count.
 */
export const LOCK_AFTER = 5;
export const MAX_OTP_ATTEMPTS = 5;

export interface LoginSecurity {
  failedLogins?: number;
  lockedUntil?: string | null;
  lastFailedAt?: string;
}

const security = (metadata: any): LoginSecurity => (metadata && metadata.security) || {};

export function lockMinutes(failedLogins: number): number {
  if (failedLogins < LOCK_AFTER) return 0;
  if (failedLogins < 2 * LOCK_AFTER) return 15;
  if (failedLogins < 3 * LOCK_AFTER) return 60;
  return 24 * 60;
}

/** The time the account is locked until, or null when it isn't locked now. */
export function lockedUntil(metadata: any, now: Date): Date | null {
  const until = security(metadata).lockedUntil;
  if (!until) return null;
  const at = new Date(until);
  return at > now ? at : null;
}

/** Metadata after one more wrong password. */
export function afterFailure(metadata: any, now: Date): any {
  const failedLogins = (security(metadata).failedLogins || 0) + 1;
  const minutes = lockMinutes(failedLogins);
  // Lock only when crossing a threshold, so each further wrong guess during a lock doesn't extend it forever.
  const crosses = minutes > 0 && failedLogins % LOCK_AFTER === 0;
  const keep = security(metadata).lockedUntil || null;
  return {
    ...(metadata || {}),
    security: {
      failedLogins,
      lastFailedAt: now.toISOString(),
      lockedUntil: crosses ? new Date(now.getTime() + minutes * 60_000).toISOString() : keep,
    },
  };
}

export function hasFailures(metadata: any): boolean {
  const s = security(metadata);
  return !!(s.failedLogins || s.lockedUntil);
}

/** Metadata with the failure count and any lock removed. */
export function cleared(metadata: any): any {
  const { security: _drop, ...rest } = metadata || {};
  return rest;
}

export const LOCKED_MESSAGE =
  'Too many failed sign-in attempts. Try again later, or reset your password.';
