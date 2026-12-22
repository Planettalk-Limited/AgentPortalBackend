import { AgentsService } from './agents.service';
import { AgentStatus } from './entities/agent.entity';
import { ReferralUsageStatus } from './entities/referral-usage.entity';

describe('AgentsService.useReferralCode (public, unauthenticated form)', () => {
  it('records a pending lead and creates no commission or referral stats', async () => {
    const agent: any = { agentCode: 'PTA0001', status: AgentStatus.ACTIVE, totalReferrals: 3, activeReferrals: 2, user: { firstName: 'A', lastName: 'B' } };
    const saved: any[] = [];
    const service = Object.create(AgentsService.prototype) as any;
    service.agentsRepository = { findOne: async () => agent, save: jest.fn() };
    service.referralUsageRepository = { create: (x: any) => x, save: async (x: any) => (saved.push(x), { ...x, id: 'u1' }) };
    service.createAgentCodeEarnings = jest.fn();

    const result = await service.useReferralCode('PTA0001', { fullName: 'C D', phoneNumber: '+10000000000' });

    expect(saved[0].status).toBe(ReferralUsageStatus.PENDING);
    expect(saved[0].confirmedAt).toBeUndefined();
    expect(service.createAgentCodeEarnings).not.toHaveBeenCalled();
    expect(service.agentsRepository.save).not.toHaveBeenCalled();
    expect(agent.totalReferrals).toBe(3);
    expect(result.status).toBe('pending');
  });
});
