import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Agent } from '../entities/agent.entity';
import { Payout } from '../entities/payout.entity';
import { UserRole } from '../../users/entities/user.entity';

/**
 * A partner may only touch their own agent record. Use after AuthGuard('jwt').
 *
 * The /agents/:agentId/* and /agents/payouts/:id routes only checked for a login, so any partner
 * could read another partner's earnings and payouts, file payouts on their behalf, and read the
 * payout's agent.user (password hash, reset token). On 22 Dec 2026 that was used to take over
 * partner accounts: request a reset, read the token from GET /agents/payouts/:id, reset, log in.
 *
 * Route params checked: `agentId` (an agent id) and, on payouts/:id, `id` (a payout id).
 * Admins keep access; `request.user` is the user JwtStrategy re-loaded from the database.
 */
@Injectable()
export class AgentOwnerGuard implements CanActivate {
  constructor(
    @InjectRepository(Agent) private readonly agents: Repository<Agent>,
    @InjectRepository(Payout) private readonly payouts: Repository<Payout>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    if (!user) throw new ForbiddenException();
    if (user.role === UserRole.ADMIN || user.role === UserRole.PT_ADMIN) return true;

    const params = request.params ?? {};
    let agentId: string | undefined = params.agentId;

    if (!agentId && params.id) {
      const payout = await this.payouts.findOne({
        where: { id: params.id },
        select: ['id', 'agentId'],
      });
      // Same answer as a payout that isn't yours, so ids can't be probed.
      if (!payout) throw new NotFoundException('Payout not found');
      agentId = payout.agentId;
    }

    if (!agentId) throw new ForbiddenException();

    const own = await this.agents.findOne({ where: { userId: user.id }, select: ['id'] });
    if (!own || own.id !== agentId) {
      if (params.agentId) throw new ForbiddenException('Not your agent account');
      throw new NotFoundException('Payout not found');
    }
    return true;
  }
}
