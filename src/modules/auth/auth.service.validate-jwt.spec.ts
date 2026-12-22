import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { UserStatus } from '../users/entities/user.entity';

/**
 * Every request re-loads the user (JwtStrategy -> validateJwtPayload), so a status change
 * must take effect on the next request, not when the token expires.
 */
describe('AuthService.validateJwtPayload', () => {
  const serviceWith = (user: any) => {
    const service = Object.create(AuthService.prototype) as AuthService;
    (service as any).usersService = { findById: async () => user };
    return service;
  };
  const payload = { sub: 'user-1', email: 'a@b.c', role: 'admin' } as any;

  it('lets an active user through', async () => {
    const user = { id: 'user-1', status: UserStatus.ACTIVE };
    await expect(serviceWith(user).validateJwtPayload(payload)).resolves.toBe(user);
  });

  it('refuses a suspended user even with a token issued before the suspension', async () => {
    const user = { id: 'user-1', status: UserStatus.SUSPENDED };
    await expect(serviceWith(user).validateJwtPayload(payload)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('refuses a user that no longer exists', async () => {
    await expect(serviceWith(null).validateJwtPayload(payload)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
