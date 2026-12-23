import { ExecutionContext, ForbiddenException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AgentOwnerGuard } from './agent-owner.guard';
import { AgentsController } from '../agents.controller';
import { UserRole } from '../../users/entities/user.entity';

const OWN_AGENT = 'agent-own';
const OTHER_AGENT = 'agent-other';

function makeGuard() {
  const agents = {
    findOne: jest.fn(async ({ where }) => (where.userId === 'user-1' ? { id: OWN_AGENT } : null)),
  };
  const payouts = {
    findOne: jest.fn(async ({ where }) =>
      ({ 'payout-own': { id: 'payout-own', agentId: OWN_AGENT }, 'payout-other': { id: 'payout-other', agentId: OTHER_AGENT } })[
        where.id
      ] ?? null,
    ),
  };
  return new AgentOwnerGuard(agents as any, payouts as any);
}

function ctx(user: any, params: Record<string, string>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => ({ user, params }) }) } as any;
}

const partner = { id: 'user-1', role: UserRole.AGENT };

describe('AgentOwnerGuard', () => {
  it('lets a partner use their own agent id', async () => {
    await expect(makeGuard().canActivate(ctx(partner, { agentId: OWN_AGENT }))).resolves.toBe(true);
  });

  it("refuses another partner's agent id", async () => {
    await expect(makeGuard().canActivate(ctx(partner, { agentId: OTHER_AGENT }))).rejects.toThrow(ForbiddenException);
  });

  it('lets a partner read their own payout', async () => {
    await expect(makeGuard().canActivate(ctx(partner, { id: 'payout-own' }))).resolves.toBe(true);
  });

  it("answers 404 for another partner's payout, the same as a missing one", async () => {
    await expect(makeGuard().canActivate(ctx(partner, { id: 'payout-other' }))).rejects.toThrow(NotFoundException);
    await expect(makeGuard().canActivate(ctx(partner, { id: 'nope' }))).rejects.toThrow(NotFoundException);
  });

  it('refuses a user with no agent record', async () => {
    const stranger = { id: 'user-2', role: UserRole.AGENT };
    await expect(makeGuard().canActivate(ctx(stranger, { agentId: OWN_AGENT }))).rejects.toThrow(ForbiddenException);
  });

  it('lets admins through', async () => {
    for (const role of [UserRole.ADMIN, UserRole.PT_ADMIN]) {
      await expect(makeGuard().canActivate(ctx({ id: 'admin', role }, { agentId: OTHER_AGENT }))).resolves.toBe(true);
    }
  });
});

describe('AgentsController', () => {
  // Every route that takes an agent or payout id must carry the ownership guard.
  const proto = AgentsController.prototype as any;
  const routes = Object.getOwnPropertyNames(proto).filter(
    (name) => name !== 'constructor' && typeof proto[name] === 'function',
  );

  it.each(routes.filter((name) => name !== 'getCurrentUserAgent'))('%s carries AgentOwnerGuard', (name) => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, proto[name]) ?? [];
    expect(guards).toContain(AgentOwnerGuard);
  });
});
