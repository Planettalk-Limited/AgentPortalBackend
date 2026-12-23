import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, map } from 'rxjs';

/**
 * Keys never sent to a client, wherever they appear in a response.
 *
 * Many endpoints return entities with their `user` relation loaded (agent.user, payout.agent.user,
 * payout.processor, …). Without this, any of them hands out the bcrypt hash and whatever one-time
 * secrets sit in users.metadata. GET /agents/payouts/:id leaked partners' reset tokens this way on
 * 22 Dec 2026, which was enough to take over their accounts.
 */
const SECRET_KEYS = new Set(['passwordHash']);

/** Keys removed from any `metadata` object (users.metadata holds these). */
const SECRET_METADATA_KEYS = new Set([
  'resetToken',
  'resetTokenExpiry',
  'twoFactorSecret',
  'tempTwoFactorSecret',
  'twoFactorBackupCodes',
  'backupCodes',
  'emailVerificationOTP',
  'emailVerificationOTPExpiry',
  'loginOTP',
  'loginOTPExpiry',
  'verificationCode',
  'security',
]);

export function stripSecrets<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);

  if (Array.isArray(value)) {
    for (const item of value) stripSecrets(item, seen);
    return value;
  }

  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (SECRET_KEYS.has(key)) {
      delete obj[key];
      continue;
    }
    const child = obj[key];
    if (key === 'metadata' && child && typeof child === 'object' && !Array.isArray(child)) {
      for (const metaKey of Object.keys(child)) {
        if (SECRET_METADATA_KEYS.has(metaKey)) delete (child as Record<string, unknown>)[metaKey];
      }
    }
    stripSecrets(child, seen);
  }
  return value;
}

@Injectable()
export class StripSecretsInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(map((body) => stripSecrets(body)));
  }
}
