import * as bcrypt from 'bcryptjs';
import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { UserStatus } from '../users/entities/user.entity';

describe('AuthService sign-in lockout and code guessing', () => {
  let user: any;
  let service: AuthService;
  const hash = bcrypt.hashSync('right-password', 4);

  beforeEach(() => {
    user = { id: 'u1', email: 'a@b.c', passwordHash: hash, status: UserStatus.ACTIVE, metadata: { keep: 1 } };
    service = Object.create(AuthService.prototype) as AuthService;
    (service as any).usersService = {
      findByEmail: async () => user,
      update: async (_id: string, patch: any) => Object.assign(user, patch),
    };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('counts wrong passwords and locks on the fifth', async () => {
    for (let i = 0; i < 4; i++) await expect(service.validateUser('a@b.c', 'nope')).resolves.toBeNull();
    expect(user.metadata.security.failedLogins).toBe(4);
    await expect(service.validateUser('a@b.c', 'nope')).rejects.toBeInstanceOf(UnauthorizedException);
    // Locked: even the right password is refused.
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

  it('voids a one-time code after five wrong guesses', async () => {
    user.metadata = { loginOTP: '123456', loginOTPExpiry: new Date(Date.now() + 600_000).toISOString(), loginOTPAttempts: 0 };
    for (let i = 0; i < 4; i++) {
      expect((await service.verifyOTP('a@b.c', '000000')).message).toBe('Invalid OTP code');
    }
    const fifth = await service.verifyOTP('a@b.c', '000000');
    expect(fifth.success).toBe(false);
    expect(user.metadata.loginOTP).toBeNull();
    // The right code no longer works either; a new one must be requested.
    expect((await service.verifyOTP('a@b.c', '123456')).success).toBe(false);
  });
});
