import * as bcrypt from 'bcryptjs';
import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { UserStatus } from '../users/entities/user.entity';
import { afterFailure, cleared, lockedUntil } from './login-lockout';

describe('AuthService sign-in lockout and code guessing', () => {
  let user: any;
  let service: AuthService;
  const hash = bcrypt.hashSync('right-password', 4);

  beforeEach(() => {
    user = { id: 'u1', email: 'a@b.c', passwordHash: hash, status: UserStatus.ACTIVE, metadata: { keep: 1 } };
    service = Object.create(AuthService.prototype) as AuthService;
    // Mirrors UsersService.reserveSignInAttempt / clearSignInFailures (row-locked in the real service).
    (service as any).usersService = {
      findByEmail: async () => user,
      update: async (_id: string, patch: any) => Object.assign(user, patch),
      reserveSignInAttempt: async () => {
        const now = new Date();
        const already = lockedUntil(user.metadata, now);
        if (already) return { lockedUntil: already };
        user.metadata = afterFailure(user.metadata, now);
        return { lockedUntil: null };
      },
      clearSignInFailures: async () => (user.metadata = cleared(user.metadata)),
    };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('counts every attempt before checking, and locks after five wrong passwords', async () => {
    for (let i = 0; i < 5; i++) await expect(service.validateUser('a@b.c', 'nope')).resolves.toBeNull();
    expect(user.metadata.security.failedLogins).toBe(5);
    // Locked: even the right password is refused, without being checked.
    await expect(service.validateUser('a@b.c', 'right-password')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('clears the count after a correct password', async () => {
    await service.validateUser('a@b.c', 'nope');
    const result = await service.validateUser('a@b.c', 'right-password');
    expect(result.id).toBe('u1');
    expect(result.passwordHash).toBeUndefined();
    expect(user.metadata).toEqual({ keep: 1 });
  });

  it('refuses a suspended user with the right password', async () => {
    user.status = UserStatus.SUSPENDED;
    await expect(service.validateUser('a@b.c', 'right-password')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('wrong login codes share the lockout, and a new code does not reset it', async () => {
    const fresh = () => ({ ...user.metadata, loginOTP: '123456', loginOTPExpiry: new Date(Date.now() + 600_000).toISOString() });
    user.metadata = fresh();
    for (let i = 0; i < 3; i++) expect((await service.verifyOTP('a@b.c', '000000')).success).toBe(false);
    user.metadata = fresh(); // attacker asks for a new code
    for (let i = 0; i < 2; i++) expect((await service.verifyOTP('a@b.c', '000000')).success).toBe(false);
    expect(user.metadata.security.failedLogins).toBe(5);
    const right = await service.verifyOTP('a@b.c', '123456');
    expect(right.success).toBe(false);
    expect(right.message).toMatch(/Too many failed/);
  });

  it('the application resubmit path uses the same lockout', async () => {
    for (let i = 0; i < 5; i++) {
      await expect(
        service.resubmitRejectedBusinessPartnerApplication({ email: 'a@b.c', password: 'nope' } as any),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
    expect(user.metadata.security.failedLogins).toBe(5);
    await expect(service.validateUser('a@b.c', 'right-password')).rejects.toThrow(/Too many failed/);
  });
});

describe('AuthService.login2FA lockout', () => {
  it('counts every 2FA code guess and locks after five', async () => {
    const user: any = { id: 'u2', email: 'x@y.z', status: UserStatus.ACTIVE, metadata: { twoFactorEnabled: true, twoFactorSecret: 's' } };
    const service = Object.create(AuthService.prototype) as AuthService;
    (service as any).usersService = {
      findByEmail: async () => user,
      reserveSignInAttempt: async () => {
        const now = new Date();
        const already = lockedUntil(user.metadata, now);
        if (already) return { lockedUntil: already };
        user.metadata = afterFailure(user.metadata, now);
        return { lockedUntil: null };
      },
      clearSignInFailures: async () => (user.metadata = cleared(user.metadata)),
      update: async () => user,
    };
    (service as any).twoFactorService = { verify2FACode: (_s: string, code: string) => code === '111111' };
    (service as any).jwtService = { sign: () => 'token' };
    (service as any).recordWelcomeShown = async () => undefined;
    for (let i = 0; i < 5; i++) {
      await expect(service.login2FA({ email: 'x@y.z', code: '000000' } as any)).rejects.toThrow('Invalid 2FA verification code');
    }
    await expect(service.login2FA({ email: 'x@y.z', code: '111111' } as any)).rejects.toThrow(/Too many failed/);
  });
});
