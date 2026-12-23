import { stripSecrets } from './strip-secrets.interceptor';

describe('stripSecrets', () => {
  it('removes the hash and one-time secrets from a nested user, keeps everything else', () => {
    const when = new Date('2026-12-22T17:08:41Z');
    const payout = {
      id: 'p1',
      amount: '31.96',
      requestedAt: when,
      metadata: { note: 'kept' },
      agent: {
        id: 'a1',
        metadata: { codeHistory: [1] },
        user: {
          id: 'u1',
          email: 'partner@example.com',
          passwordHash: '$2b$10$hash',
          metadata: {
            resetToken: 'abc',
            resetTokenExpiry: 'x',
            twoFactorEnabled: true,
            twoFactorSecret: 's',
            tempTwoFactorSecret: 's',
            twoFactorBackupCodes: ['1'],
            loginOTP: '123456',
            loginOTPExpiry: 'x',
            emailVerificationOTP: '1',
            emailVerificationOTPExpiry: 'x',
            security: { failedAttempts: 2 },
            welcomeShownCount: 1,
          },
        },
      },
      processor: { id: 'admin', passwordHash: 'h', metadata: { resetToken: 't' } },
    };

    stripSecrets(payout);

    expect(payout.agent.user).not.toHaveProperty('passwordHash');
    expect(payout.agent.user.metadata).toEqual({ twoFactorEnabled: true, welcomeShownCount: 1 });
    expect(payout.processor).toEqual({ id: 'admin', metadata: {} });
    expect(payout.metadata).toEqual({ note: 'kept' });
    expect(payout.agent.metadata).toEqual({ codeHistory: [1] });
    expect(payout.requestedAt).toBe(when);
    expect(payout.amount).toBe('31.96');
  });

  it('walks arrays and survives cycles and primitives', () => {
    const user: any = { id: 'u', passwordHash: 'h' };
    user.self = user;
    const list = stripSecrets([user, null, 3, 'x']);
    expect(list[0]).not.toHaveProperty('passwordHash');
    expect(stripSecrets(null)).toBeNull();
    expect(stripSecrets('s')).toBe('s');
  });
});
