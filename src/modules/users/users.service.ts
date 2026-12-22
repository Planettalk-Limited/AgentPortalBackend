import { Injectable, NotFoundException, BadRequestException, Inject, forwardRef } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, Like } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';

import { User, UserRole, UserStatus } from './entities/user.entity';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateBusinessPartnerApplicationDto } from './dto/update-business-partner-application.dto';
import { AgentsService } from '../agents/agents.service';
import { EmailService } from '../email/email.service';
import { PartnerRegistrationType } from '../auth/dto/register.dto';
import { afterFailure, cleared, lockedUntil } from '../auth/login-lockout';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    private dataSource: DataSource,
    private configService: ConfigService,
    @Inject(forwardRef(() => AgentsService))
    private agentsService: AgentsService,
    private emailService: EmailService,
  ) {}

  async create(createUserDto: CreateUserDto): Promise<User> {
    const saltRounds = parseInt(this.configService.get('BCRYPT_ROUNDS', '10'));
    const hashedPassword = await bcrypt.hash(createUserDto.password, saltRounds);

    const user = this.usersRepository.create({
      ...createUserDto,
      passwordHash: hashedPassword,
    });

    return this.usersRepository.save(user);
  }

  /**
   * True when a write failed because the agent code was taken between the moment it
   * was chosen and the moment it was inserted - a concurrent registration won the
   * race. Postgres reports unique violations as 23505; the agentCode check keeps a
   * duplicate email (also 23505) from being retried pointlessly.
   */
  private isAgentCodeCollision(error: any): boolean {
    const code = error?.code ?? error?.driverError?.code;
    if (code !== '23505') {
      return false;
    }

    const detail = [
      error?.detail,
      error?.driverError?.detail,
      error?.constraint,
      error?.driverError?.constraint,
      error?.message,
    ]
      .filter(Boolean)
      .join(' ');

    return detail.toLowerCase().includes('agentcode');
  }

  /**
   * Run a registration attempt, re-running it if it lost an agent code race.
   * Anything else is rethrown untouched on the first failure.
   */
  private async withAgentCodeRetry<T>(attempt: () => Promise<T>): Promise<T> {
    const maxAttempts = 3;

    for (let tries = 1; ; tries++) {
      try {
        return await attempt();
      } catch (error) {
        if (tries >= maxAttempts || !this.isAgentCodeCollision(error)) {
          throw error;
        }
        console.warn(
          `Agent code collision on registration attempt ${tries}, retrying with the next free code`,
        );
      }
    }
  }

  /**
   * Activate the agent profile of a partner whose email has just been verified.
   * Delegated to AgentsService, which owns the status transition.
   */
  async activateVerifiedPartnerAgent(userId: string): Promise<any | null> {
    return this.agentsService.activateAgentAfterEmailVerification(userId);
  }

  /**
   * Register a new user. Every partner gets a pending agent profile with an
   * auto-generated PTA code, activated once they verify their email. Business
   * partners additionally carry their company details in metadata.business.
   */
  async register(registerData: {
    firstName: string;
    lastName: string;
    country: string;
    phoneNumber?: string;
    email: string;
    password: string;
    partnerType?: PartnerRegistrationType;
    companyName?: string;
    businessAddress?: string;
    primaryBusinessActivity?: string;
    primarySpecialty?: string;
    sellsInternationalGoods?: boolean;
    expectedVolume?: string;
    region?: string;
    companyRegistrationNumber?: string;
  }): Promise<any> {
    const existingUser = await this.usersRepository.findOne({
      where: { email: registerData.email },
    });

    if (existingUser) {
      throw new BadRequestException('User with this email already exists');
    }

    const saltRounds = parseInt(this.configService.get('BCRYPT_ROUNDS', '10'));
    const hashedPassword = await bcrypt.hash(registerData.password, saltRounds);
    const phoneNumber = registerData.phoneNumber?.trim() || null;
    const isBusiness =
      registerData.partnerType === PartnerRegistrationType.BUSINESS;

    const userPayload = {
      firstName: registerData.firstName,
      lastName: registerData.lastName,
      country: registerData.country,
      phoneNumber: phoneNumber,
      email: registerData.email,
      passwordHash: hashedPassword,
      role: UserRole.AGENT,
      status: UserStatus.PENDING,
      username: registerData.email.slice(0, 50),
      isFirstLogin: true,
      metadata: isBusiness
        ? {
            registrationMethod: 'self_registration_business',
            partnerType: 'business',
            userCreatedPassword: true,
            registeredAt: new Date().toISOString(),
            pendingApproval: true,
            business: {
              companyName: registerData.companyName,
              businessAddress: registerData.businessAddress ?? null,
              primaryBusinessActivity: registerData.primaryBusinessActivity ?? null,
              primarySpecialty: registerData.primarySpecialty ?? null,
              sellsInternationalGoods: registerData.sellsInternationalGoods ?? null,
              expectedVolume: registerData.expectedVolume ?? null,
              region: registerData.region ?? null,
              companyRegistrationNumber: registerData.companyRegistrationNumber ?? null,
            },
          }
        : {
            registrationMethod: 'self_registration',
            partnerType: 'individual',
            userCreatedPassword: true,
            registeredAt: new Date().toISOString(),
            pendingApproval: true,
          },
    };

    // The account and its agent profile must be created atomically. Saving the user
    // first and assigning the code afterwards is what orphaned 14 partners while the
    // PTA pool was exhausted: the user row committed, generateAgentCode() threw, and
    // they were left able to log in with no agent profile and no code. If the profile
    // cannot be created the account must not survive, so registration fails cleanly
    // and the person can try again. See users.service.register.spec.ts.
    //
    // The entity is built fresh inside each attempt: TypeORM writes the generated id
    // onto the instance it saves, so reusing one across a retry would turn the second
    // insert into an update of a row the rollback already discarded.
    const runRegistration = () =>
      this.dataSource.transaction(async (manager) => {
        const createdUser = await manager.save(
          this.usersRepository.create(userPayload),
        );

        // Every partner, business or individual, gets a generic PTA code reserved
        // here and activated on email verification. Business partners used to be
        // skipped so an admin could hand-pick a code at approval; that review step
        // is gone, so there is nothing left to wait for.
        const createdAgent =
          await this.agentsService.createPendingAgentWithReferralData(
            createdUser,
            manager,
          );

        return { savedUser: createdUser, agentData: createdAgent };
      });

    // generateAgentCode() reads the used codes and then inserts, with no lock in
    // between, so two people registering in the same moment can pick the same code
    // and one insert loses to the unique constraint. Retrying re-reads the range and
    // takes the next free code, which turns a failed signup into a successful one.
    const { savedUser, agentData } = await this.withAgentCodeRetry(runRegistration);

    // Everything below runs only after the transaction has committed, so no email
    // ever announces an account that was rolled back.
    if (isBusiness) {
      try {
        await this.emailService.sendBusinessApplicationAdminNotification({
          userId: savedUser.id,
          email: savedUser.email,
          firstName: savedUser.firstName,
          lastName: savedUser.lastName,
          phoneNumber: savedUser.phoneNumber,
          country: savedUser.country,
          companyName: registerData.companyName!,
          businessAddress: registerData.businessAddress ?? null,
          primaryBusinessActivity: registerData.primaryBusinessActivity ?? null,
          primarySpecialty: registerData.primarySpecialty ?? null,
          sellsInternationalGoods: registerData.sellsInternationalGoods ?? null,
          expectedVolume: registerData.expectedVolume ?? null,
          region: registerData.region ?? null,
          companyRegistrationNumber: registerData.companyRegistrationNumber ?? null,
          emailVerified: false,
        });
      } catch (err) {
        console.error('Failed to notify admins of business registration:', err);
      }
    }

    const portalUrl = this.emailService.getPartnerPortalBaseUrl();
    try {
      if (isBusiness) {
        await this.emailService.sendBusinessPartnerRegistrationAcknowledgement(
          savedUser.email,
          savedUser.firstName,
          registerData.companyName!,
          portalUrl,
        );
      } else {
        await this.emailService.sendIndividualPartnerRegistrationAcknowledgement(
          savedUser.email,
          savedUser.firstName,
          portalUrl,
        );
      }
    } catch (ackErr) {
      console.error('Failed to send registration acknowledgement email:', ackErr);
    }

    try {
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const otpExpiry = new Date();
      otpExpiry.setHours(otpExpiry.getHours() + 24);

      const userForOtp = await this.findById(savedUser.id);
      await this.update(savedUser.id, {
        metadata: {
          ...userForOtp.metadata,
          emailVerificationOTP: otp,
          emailVerificationOTPExpiry: otpExpiry.toISOString(),
        },
      });

      await this.emailService.sendEmailVerificationOTP(
        userForOtp.email,
        userForOtp.firstName,
        otp,
        isBusiness ? 'business' : 'individual',
        registerData.companyName,
      );
    } catch (emailError) {
      console.error('Failed to send verification email:', emailError);
    }

    if (isBusiness) {
      return {
        success: true,
        partnerType: 'business',
        message:
          'Registration received. Please verify your email to activate your account and receive your partner code.',
        requiresEmailVerification: true,
        user: {
          id: savedUser.id,
          firstName: savedUser.firstName,
          lastName: savedUser.lastName,
          email: savedUser.email,
          status: savedUser.status,
          emailVerified: false,
          createdAt: savedUser.createdAt,
        },
        agent: {
          agentCode: agentData.agent.agentCode,
          tier: agentData.agent.tier,
          commissionRate: agentData.agent.commissionRate,
          status: agentData.agent.status,
        },
        pendingVerification: true,
      };
    }

    return {
      success: true,
      partnerType: 'individual',
      message:
        'Registration successful! Please check your email for the verification code. After verification, you will receive your partner credentials and welcome information.',
      requiresEmailVerification: true,
      user: {
        id: savedUser.id,
        firstName: savedUser.firstName,
        lastName: savedUser.lastName,
        email: savedUser.email,
        status: savedUser.status,
        emailVerified: false,
        createdAt: savedUser.createdAt,
      },
      agent: {
        agentCode: agentData.agent.agentCode,
        tier: agentData.agent.tier,
        commissionRate: agentData.agent.commissionRate,
        status: agentData.agent.status,
      },
      pendingVerification: true,
    };
  }

  async updateBusinessPartnerApplication(
    userId: string,
    updateDto: UpdateBusinessPartnerApplicationDto,
  ) {
    const user = await this.findById(userId);
    if (user.metadata?.partnerType !== 'business') {
      throw new BadRequestException('User is not a business partner registration');
    }

    if (
      user.status !== UserStatus.REJECTED &&
      user.status !== UserStatus.AWAITING_PARTNER_APPROVAL &&
      user.status !== UserStatus.PENDING
    ) {
      throw new BadRequestException(
        'Business partner application can only be updated while pending, in review, or rejected',
      );
    }

    const {
      firstName,
      lastName,
      country,
      phoneNumber,
      companyName,
      businessAddress,
      primaryBusinessActivity,
      primarySpecialty,
      sellsInternationalGoods,
      expectedVolume,
      region,
      companyRegistrationNumber,
    } = updateDto;

    if (firstName !== undefined) user.firstName = firstName;
    if (lastName !== undefined) user.lastName = lastName;
    if (country !== undefined) user.country = country;
    if (phoneNumber !== undefined) user.phoneNumber = phoneNumber;

    const businessMetadata = {
      ...(user.metadata?.business || {}),
    };

    if (companyName !== undefined) businessMetadata.companyName = companyName;
    if (businessAddress !== undefined)
      businessMetadata.businessAddress = businessAddress;
    if (primaryBusinessActivity !== undefined)
      businessMetadata.primaryBusinessActivity = primaryBusinessActivity;
    if (primarySpecialty !== undefined)
      businessMetadata.primarySpecialty = primarySpecialty;
    if (sellsInternationalGoods !== undefined)
      businessMetadata.sellsInternationalGoods = sellsInternationalGoods;
    if (expectedVolume !== undefined)
      businessMetadata.expectedVolume = expectedVolume;
    if (region !== undefined) businessMetadata.region = region;
    if (companyRegistrationNumber !== undefined)
      businessMetadata.companyRegistrationNumber = companyRegistrationNumber;

    const nowIso = new Date().toISOString();

    // Editing details never changes status. This used to push a rejected partner
    // into AWAITING_PARTNER_APPROVAL, which is now a dead end: no approval step
    // exists to move them out, login refuses it and validateJwtPayload throws.
    // Restoring a rejected partner is restoreRejectedBusinessPartner()'s job.
    user.metadata = {
      ...user.metadata,
      business: businessMetadata,
      applicationUpdatedAt: nowIso,
    };

    const saved = await this.usersRepository.save(user);

    return {
      success: true,
      user: {
        id: saved.id,
        email: saved.email,
        status: saved.status,
      },
      message: 'Business partner application updated successfully.',
    };
  }

  /**
   * Everything about partner accounts that should not be true any more.
   *
   * Removing admin review also removed the page admins used to watch partners
   * on, so the states that are now anomalies became invisible. Each bucket here
   * is a way an account can be stuck and never recover on its own:
   *
   *  - no agent profile: can log in, /agents/me 404s, dashboard is broken
   *  - awaiting approval: legacy dead end, nothing transitions out of it
   *  - rejected: locked out, and with no code, by a rule that no longer exists
   *
   * Plus the code pool, which business partners now draw from at registration.
   */
  async getPartnerHealth(): Promise<any> {
    const base = () =>
      this.usersRepository
        .createQueryBuilder('user')
        .leftJoin(
          'agents',
          'agent',
          'agent."userId" = user.id',
        )
        .where('user.role = :role', { role: UserRole.AGENT });

    const shape = (rows: any[]) =>
      rows.map((u) => ({
        id: u.id,
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        status: u.status,
        emailVerified: !!u.emailVerifiedAt,
        createdAt: u.createdAt,
        partnerType: u.metadata?.partnerType ?? 'individual',
        companyName:
          (u.metadata?.business as { companyName?: string })?.companyName ?? null,
      }));

    const missingProfile = await base()
      .andWhere('agent.id IS NULL')
      .orderBy('user.createdAt', 'DESC')
      .getMany();

    // The quietest failure there is. The partner logs in, sees a code on their
    // dashboard, shares it — and validateReferralCode() turns every use away with
    // "This agent is not currently active". Nothing tells the partner, and a
    // referrer who is refused does not file a bug, so this can sit for months.
    // Found in production on a partner whose code had been dead since April.
    const deadCodeRows = await this.usersRepository
      .createQueryBuilder('user')
      .innerJoin('agents', 'agent', 'agent."userId" = user.id')
      .select('user.id', 'id')
      .addSelect('user.email', 'email')
      .addSelect('user.firstName', 'firstName')
      .addSelect('user.lastName', 'lastName')
      .addSelect('user.status', 'status')
      .addSelect('user.createdAt', 'createdAt')
      .addSelect('user.metadata', 'metadata')
      .addSelect('agent.id', 'agentId')
      .addSelect('agent.agentCode', 'agentCode')
      .addSelect('agent.status', 'agentStatus')
      .where('user.status = :active', { active: UserStatus.ACTIVE })
      .andWhere('user."emailVerifiedAt" IS NOT NULL')
      .andWhere('agent.status <> :agentActive', { agentActive: 'active' })
      .orderBy('user.createdAt', 'DESC')
      .getRawMany();

    const awaitingApproval = await this.usersRepository.find({
      where: { status: UserStatus.AWAITING_PARTNER_APPROVAL },
      order: { createdAt: 'DESC' },
    });

    const rejected = await this.usersRepository.find({
      where: { status: UserStatus.REJECTED },
      order: { createdAt: 'DESC' },
    });

    const unverified = await this.usersRepository.count({
      where: { role: UserRole.AGENT, status: UserStatus.PENDING },
    });

    const codePool = await this.agentsService.getCodePoolUsage();

    const deadCode = deadCodeRows.map((r) => ({
      id: r.id,
      email: r.email,
      firstName: r.firstName,
      lastName: r.lastName,
      status: r.status,
      emailVerified: true,
      createdAt: r.createdAt,
      partnerType: r.metadata?.partnerType ?? 'individual',
      companyName:
        (r.metadata?.business as { companyName?: string })?.companyName ?? null,
      agentId: r.agentId,
      agentCode: r.agentCode,
      agentStatus: r.agentStatus,
    }));

    return {
      codePool,
      counts: {
        deadCode: deadCode.length,
        missingProfile: missingProfile.length,
        awaitingApproval: awaitingApproval.length,
        rejected: rejected.length,
        unverified,
      },
      deadCode,
      missingProfile: shape(missingProfile),
      awaitingApproval: shape(awaitingApproval),
      rejected: shape(rejected),
    };
  }

  /**
   * Bring a previously rejected business partner back into the normal flow.
   *
   * Rejection no longer exists, but accounts rejected under the old flow are
   * still locked out and - because their code was only ever minted at approval -
   * have no agent profile either. Flipping the status alone would give them a
   * login and a dashboard that 404s, which is the failure fef6950 had to clean
   * up. So this mints the profile too, and only activates the account when the
   * email is already verified; an unverified partner goes back to PENDING and
   * activates the moment they verify, exactly like a new registration.
   */
  async restoreRejectedBusinessPartner(userId: string): Promise<{
    status: UserStatus;
    agentCode: string | null;
  }> {
    const user = await this.findByIdWithRelations(userId);
    const emailVerified = !!user.emailVerifiedAt;

    let agent = user.agents?.[0] ?? null;
    if (!agent) {
      const created = await this.agentsService.createPendingAgentWithReferralData(user);
      agent = created.agent;
    }

    const nextStatus = emailVerified ? UserStatus.ACTIVE : UserStatus.PENDING;

    const restoredMetadata: Record<string, any> = {
      ...(user.metadata || {}),
      pendingApproval: false,
      rejectedAt: null,
      rejectionReason: null,
      restoredFromRejectedAt: new Date().toISOString(),
    };

    await this.usersRepository.update(userId, {
      status: nextStatus,
      metadata: restoredMetadata,
    });

    // Order matters: validateReferralCode() rejects a code whose agent is not
    // active, and the welcome email below carries that code.
    if (emailVerified) {
      await this.activateVerifiedPartnerAgent(userId);
      const refreshed = await this.findByIdWithRelations(userId);
      const activeAgent = refreshed.agents?.[0];
      if (activeAgent) {
        try {
          await this.agentsService.sendAgentWelcomeEmail(refreshed, activeAgent);
        } catch (err) {
          console.error('Failed to send welcome email on partner restore:', err);
        }
      }
    }

    return { status: nextStatus, agentCode: agent?.agentCode ?? null };
  }

  /**
   * Get user's agents
   */
  async getUserAgents(userId: string): Promise<any[]> {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
      relations: ['agents'],
    });
    
    return user?.agents || [];
  }

  /**
   * Approve user registration on first successful login
   */
  async approveUserOnFirstLogin(userId: string): Promise<any> {
    const user = await this.findByIdWithRelations(userId);
    
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (user.status !== UserStatus.PENDING) {
      throw new BadRequestException('User is not in pending status');
    }

    // Activate user
    user.status = UserStatus.ACTIVE;
    user.isFirstLogin = false;
    user.metadata = {
      ...user.metadata,
      approvedAt: new Date().toISOString(),
      approvedBy: 'first_login',
      pendingApproval: false,
    };

    const savedUser = await this.usersRepository.save(user);

    // Activate agent profile and get referral data
    const agentData = await this.agentsService.activateAgentOnFirstLogin(savedUser);

    return {
      user: {
        id: savedUser.id,
        firstName: savedUser.firstName,
        lastName: savedUser.lastName,
        email: savedUser.email,
        role: savedUser.role,
        status: savedUser.status,
        updatedAt: savedUser.updatedAt,
      },
      ...agentData.referralData, // Now include the complete referral data structure
      message: 'Welcome! Your agent account has been activated.',
    };
  }

  /**
   * Generate a unique username from first and last name
   */
  private generateUsername(firstName: string, lastName: string): string {
    const baseUsername = `${firstName.toLowerCase()}${lastName.toLowerCase()}`.replace(/[^a-z0-9]/g, '');
    const randomSuffix = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    return `${baseUsername}${randomSuffix}`;
  }


  /**
   * Clean up pending registrations older than 3 days
   */
  async cleanupExpiredPendingRegistrations(): Promise<{ deletedCount: number; message: string }> {
    const threeDaysAgo = new Date();
    threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);

    // Find pending users older than 3 days
    const expiredUsers = await this.usersRepository.createQueryBuilder('user')
      .where('user.status = :status', { status: UserStatus.PENDING })
      .andWhere('user.createdAt < :cutoffDate', { cutoffDate: threeDaysAgo })
      .getMany();

    if (expiredUsers.length === 0) {
      return {
        deletedCount: 0,
        message: 'No expired pending registrations to clean up'
      };
    }

    // Delete the expired users (this will cascade delete their agent profiles)
    const userIds = expiredUsers.map(user => user.id);
    const result = await this.usersRepository.delete(userIds);

    console.log(`Cleaned up ${result.affected} expired pending registrations`);

    return {
      deletedCount: result.affected || 0,
      message: `Successfully cleaned up ${result.affected} expired pending registrations`
    };
  }

  async findAll(): Promise<User[]> {
    return this.usersRepository.find({
      select: ['id', 'email', 'firstName', 'lastName', 'country', 'role', 'status', 'metadata', 'createdAt', 'updatedAt'],
    });
  }

  async findById(id: string): Promise<User> {
    const user = await this.usersRepository.findOne({
      where: { id },
      select: ['id', 'email', 'firstName', 'lastName', 'country', 'role', 'status', 'metadata', 'createdAt', 'updatedAt'],
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return user;
  }

  async findByIdWithPassword(id: string): Promise<User> {
    const user = await this.usersRepository.findOne({
      where: { id },
      select: ['id', 'email', 'firstName', 'lastName', 'country', 'role', 'status', 'passwordHash', 'metadata', 'createdAt', 'updatedAt'],
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return user;
  }

  async findByIdWithRelations(id: string): Promise<User> {
    const user = await this.usersRepository.findOne({
      where: { id },
      relations: ['agents'],
      select: [
        'id', 
        'email', 
        'firstName', 
        'lastName',
        'country',
        'username',
        'role', 
        'status', 
        'phoneNumber',
        'lastLoginAt',
        'emailVerifiedAt',
        'isFirstLogin',
        'metadata',
        'createdAt', 
        'updatedAt'
      ],
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return user;
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.usersRepository.findOne({
      where: { email },
    });
  }

  /**
   * Counts one sign-in attempt (password or login code) *before* the credential is checked, with the
   * user's row locked, so parallel guesses each count and none slip past a lock. Returns the time the
   * account is locked until if it was already locked (the attempt is then refused and not counted).
   */
  async reserveSignInAttempt(id: string, now: Date = new Date()): Promise<{ lockedUntil: Date | null }> {
    return this.usersRepository.manager.transaction(async (m) => {
      const repo = m.getRepository(User);
      const user = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!user) return { lockedUntil: null };
      const already = lockedUntil(user.metadata, now);
      if (already) return { lockedUntil: already };
      await repo.update(id, { metadata: afterFailure(user.metadata, now) });
      return { lockedUntil: null };
    });
  }

  /** After a correct password or code: drop the failure count and any lock. Returns the fresh metadata. */
  async clearSignInFailures(id: string): Promise<Record<string, any>> {
    return this.usersRepository.manager.transaction(async (m) => {
      const repo = m.getRepository(User);
      const user = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!user) return {};
      const metadata = cleared(user.metadata);
      await repo.update(id, { metadata });
      return metadata;
    });
  }

  async update(id: string, updateUserDto: UpdateUserDto): Promise<User> {
    if (updateUserDto.metadata) {
      // Callers write metadata from a copy they read earlier. Keep the sign-in lockout state that is
      // in the database now, or a stale copy could wipe the failure count (e.g. by requesting codes
      // in parallel with guesses). Only reserveSignInAttempt / clearSignInFailures change it.
      return this.usersRepository.manager.transaction(async (m) => {
        const repo = m.getRepository(User);
        const current = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!current) throw new NotFoundException(`User with ID ${id} not found`);
        const { security: _ignored, ...rest } = updateUserDto.metadata as Record<string, any>;
        const metadata = current.metadata?.security ? { ...rest, security: current.metadata.security } : rest;
        const patch: any = { ...updateUserDto, metadata };
        if (patch.password) {
          const saltRounds = parseInt(this.configService.get('BCRYPT_ROUNDS', '10'));
          patch.passwordHash = await bcrypt.hash(patch.password, saltRounds);
          delete patch.password;
        }
        Object.assign(current, patch);
        await repo.save(current);
      }).then(() => this.findById(id)); // same shape as before: never the password hash
    }
    const user = await this.findById(id);

    if (updateUserDto.password) {
      const saltRounds = parseInt(this.configService.get('BCRYPT_ROUNDS', '10'));
      const hashedPassword = await bcrypt.hash(updateUserDto.password, saltRounds);
      // Remove password and add passwordHash
      const { password, ...updateData } = updateUserDto;
      Object.assign(user, { ...updateData, passwordHash: hashedPassword });
    } else {
      Object.assign(user, updateUserDto);
    }

    return this.usersRepository.save(user);
  }

  async remove(id: string): Promise<void> {
    const user = await this.findById(id);
    await this.usersRepository.remove(user);
  }

  // Admin Methods
  async getAllUsersAdmin(filters: {
    role?: string;
    status?: string;
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<any> {
    const { role, status, search } = filters;
    const page = Number(filters.page) || 1;
    const limit = Number(filters.limit) || 20;

    const queryBuilder = this.usersRepository.createQueryBuilder('user')
      .select([
        'user.id',
        'user.firstName',
        'user.lastName',
        'user.country',
        'user.email',
        'user.username',
        'user.role',
        'user.status',
        'user.phoneNumber',
        'user.lastLoginAt',
        'user.emailVerifiedAt',
        'user.isFirstLogin',
        'user.metadata',
        'user.createdAt',
        'user.updatedAt',
      ])
      // The partner code lives on the agent row. Admin screens list partners by
      // code, so join it here rather than making them fetch each user separately.
      .leftJoin('user.agents', 'agent')
      .addSelect(['agent.id', 'agent.agentCode', 'agent.status']);

    if (role) {
      queryBuilder.andWhere('user.role = :role', { role });
    }

    if (status) {
      queryBuilder.andWhere('user.status = :status', { status });
    }

    if (search) {
      queryBuilder.andWhere(
        '(user.firstName ILIKE :search OR user.lastName ILIKE :search OR user.email ILIKE :search OR user.username ILIKE :search)',
        { search: `%${search}%` }
      );
    }

    const total = await queryBuilder.getCount();
    const users = await queryBuilder
      .orderBy('user.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getMany();

    // Calculate global metrics (unfiltered)
    const globalMetrics = await this.calculateUserMetrics();

    return {
      users,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      metrics: globalMetrics,
    };
  }

  /**
   * Calculate global user metrics/statistics
   */
  private async calculateUserMetrics(): Promise<any> {
    // Get total counts by status
    const totalUsers = await this.usersRepository.count();
    const activeUsers = await this.usersRepository.count({ where: { status: UserStatus.ACTIVE } });
    const pendingUsers = await this.usersRepository.count({ where: { status: UserStatus.PENDING } });
    const inactiveUsers = await this.usersRepository.count({ where: { status: UserStatus.INACTIVE } });
    const suspendedUsers = await this.usersRepository.count({ where: { status: UserStatus.SUSPENDED } });

    // Get counts by role
    const roleBreakdown = await this.usersRepository
      .createQueryBuilder('user')
      .select('user.role', 'role')
      .addSelect('COUNT(*)', 'count')
      .groupBy('user.role')
      .getRawMany();

    // Process role counts into a more usable format
    const roleMetrics = {
      admin: 0,
      pt_admin: 0,
      agent: 0,
    };

    roleBreakdown.forEach(row => {
      if (roleMetrics.hasOwnProperty(row.role)) {
        roleMetrics[row.role] = parseInt(row.count);
      }
    });

    // Calculate admin total (admin + pt_admin)
    const totalAdmins = roleMetrics.admin + roleMetrics.pt_admin;

    return {
      overview: {
        totalUsers,
        activeUsers,
        pendingUsers,
        inactiveUsers,
        suspendedUsers,
      },
      roleBreakdown: {
        admins: totalAdmins,
        agents: roleMetrics.agent,
        breakdown: {
          admin: roleMetrics.admin,
          pt_admin: roleMetrics.pt_admin,
          agent: roleMetrics.agent,
        },
      },
      statusSummary: {
        active: activeUsers,
        pending: pendingUsers,
        inactive: inactiveUsers,
        suspended: suspendedUsers,
      },
    };
  }

  async getUserStats(): Promise<any> {
    const totalUsers = await this.usersRepository.count();
    const activeUsers = await this.usersRepository.count({ where: { status: UserStatus.ACTIVE } });
    const pendingUsers = await this.usersRepository.count({ where: { status: UserStatus.PENDING } });
    const suspendedUsers = await this.usersRepository.count({ where: { status: UserStatus.SUSPENDED } });

    const usersByRole = await this.usersRepository
      .createQueryBuilder('user')
      .select('user.role, COUNT(*) as count')
      .groupBy('user.role')
      .getRawMany();

    const recentUsers = await this.usersRepository.find({
      select: ['id', 'firstName', 'lastName', 'email', 'role', 'status', 'createdAt'],
      order: { createdAt: 'DESC' },
      take: 10,
    });

    return {
      totalUsers,
      activeUsers,
      pendingUsers,
      suspendedUsers,
      usersByRole: usersByRole.reduce((acc, item) => {
        acc[item.user_role] = parseInt(item.count);
        return acc;
      }, {}),
      recentUsers,
    };
  }

  /**
   * Admin-created users with full setup:
   * - Email is auto-verified
   * - Status is set to ACTIVE
   * - Role defaults to ADMIN (can be overridden)
   * - No first login flow required
   * - Ready to use immediately
   */
  async createUserAdmin(createUserDto: CreateUserDto): Promise<User> {
    const existingUser = await this.usersRepository.findOne({
      where: [{ email: createUserDto.email }, { username: createUserDto.username }],
    });

    if (existingUser) {
      throw new BadRequestException('User with this email or username already exists');
    }

    // Hash password
    const saltRounds = parseInt(this.configService.get('BCRYPT_ROUNDS', '10'));
    const hashedPassword = await bcrypt.hash(createUserDto.password, saltRounds);

    // Create fully setup user with admin override
    const user = this.usersRepository.create({
      firstName: createUserDto.firstName,
      lastName: createUserDto.lastName,
      country: createUserDto.country,
      username: createUserDto.username,
      email: createUserDto.email,
      passwordHash: hashedPassword,
      phoneNumber: createUserDto.phoneNumber,
      // Admin overrides - full setup
      role: createUserDto.role || UserRole.ADMIN, // Default to ADMIN
      status: UserStatus.ACTIVE, // Auto-activate
      emailVerifiedAt: new Date(), // Auto-verify email
      isFirstLogin: false, // Skip first login flow
      metadata: {
        createdBy: 'admin',
        createdVia: 'admin_panel',
        adminCreatedFullySetup: true,
        emailAutoVerified: true,
        skipFirstLoginFlow: true,
        createdAt: new Date().toISOString(),
      },
    });

    const savedUser = await this.usersRepository.save(user);

    console.log(`[ADMIN] Fully setup user created: ${savedUser.email} (${savedUser.role}) - ID: ${savedUser.id}`);

    return savedUser;
  }

  async updateUserRole(id: string, newRole: string, reason?: string): Promise<User> {
    const user = await this.findById(id);
    const oldRole = user.role;

    if (!Object.values(UserRole).includes(newRole as UserRole)) {
      throw new BadRequestException('Invalid role specified');
    }

    user.role = newRole as UserRole;
    user.metadata = {
      ...user.metadata,
      roleChanges: [
        ...(user.metadata?.roleChanges || []),
        {
          from: oldRole,
          to: newRole,
          reason,
          changedAt: new Date().toISOString(),
          changedBy: 'admin', // In real app, get from JWT token
        },
      ],
    };

    return this.usersRepository.save(user);
  }

  async updateUserStatus(id: string, newStatus: string, reason?: string): Promise<User> {
    const user = await this.findById(id);
    const oldStatus = user.status;

    if (!Object.values(UserStatus).includes(newStatus as UserStatus)) {
      throw new BadRequestException('Invalid status specified');
    }

    user.status = newStatus as UserStatus;
    user.metadata = {
      ...user.metadata,
      statusChanges: [
        ...(user.metadata?.statusChanges || []),
        {
          from: oldStatus,
          to: newStatus,
          reason,
          changedAt: new Date().toISOString(),
          changedBy: 'admin',
        },
      ],
    };

    return this.usersRepository.save(user);
  }

  async resetUserPasswordAdmin(id: string, temporaryPassword?: string, sendEmail = true): Promise<{ success: boolean; temporaryPassword?: string }> {
    const user = await this.findById(id);
    
    const newPassword = temporaryPassword || crypto.randomBytes(8).toString('hex');
    const saltRounds = parseInt(this.configService.get('BCRYPT_ROUNDS', '10'));
    const hashedPassword = await bcrypt.hash(newPassword, saltRounds);

    user.passwordHash = hashedPassword;
    user.isFirstLogin = true; // Force password change on next login
    user.metadata = {
      ...user.metadata,
      passwordResetBy: 'admin',
      passwordResetAt: new Date().toISOString(),
      requirePasswordChange: true,
    };

    await this.usersRepository.save(user);

    // TODO: Send email with new password if sendEmail is true
    if (sendEmail) {
      // Implement email sending logic
    }

    return {
      success: true,
      temporaryPassword: newPassword, // Remove in production
    };
  }

  async forcePasswordChange(id: string, reason?: string): Promise<User> {
    const user = await this.findById(id);
    
    user.isFirstLogin = true;
    user.metadata = {
      ...user.metadata,
      requirePasswordChange: true,
      passwordChangeReason: reason,
      passwordChangeForced: true,
      passwordChangeForcedAt: new Date().toISOString(),
      passwordChangeForcedBy: 'admin',
    };

    return this.usersRepository.save(user);
  }

  async unlockUser(id: string, reason?: string): Promise<User> {
    const user = await this.findById(id);
    
    if (user.status !== UserStatus.SUSPENDED) {
      throw new BadRequestException('User is not locked/suspended');
    }

    user.status = UserStatus.ACTIVE;
    user.metadata = {
      ...user.metadata,
      unlockedBy: 'admin',
      unlockedAt: new Date().toISOString(),
      unlockReason: reason,
    };

    return this.usersRepository.save(user);
  }

  async deleteUser(id: string, reason?: string, forceDelete = false): Promise<{ success: boolean; message: string }> {
    const user = await this.findById(id);

    // Check if user has associated data (agents, payouts, etc.)
    // In a real implementation, you'd check for related records
    const hasActiveData = false; // TODO: Implement actual check

    if (hasActiveData && !forceDelete) {
      throw new BadRequestException('Cannot delete user with active data. Use forceDelete option if necessary.');
    }

    // Soft delete by marking as inactive and anonymizing data
    if (!forceDelete) {
      user.status = UserStatus.INACTIVE;
      user.email = `deleted_${user.id}@example.com`;
      user.firstName = 'Deleted';
      user.lastName = 'User';
      user.username = `deleted_${user.id}`;
      user.metadata = {
        ...user.metadata,
        deletedBy: 'admin',
        deletedAt: new Date().toISOString(),
        deleteReason: reason,
        originalEmail: user.email,
      };
      
      await this.usersRepository.save(user);
      return { success: true, message: 'User soft deleted successfully' };
    } else {
      // Hard delete
      await this.usersRepository.remove(user);
      return { success: true, message: 'User permanently deleted' };
    }
  }

  async bulkUserActions(userIds: string[], action: string, parameters?: any): Promise<{ success: number; failed: number; errors: any[] }> {
    const results = { success: 0, failed: 0, errors: [] };

    for (const id of userIds) {
      try {
        switch (action) {
          case 'updateStatus':
            await this.updateUserStatus(id, parameters.status, parameters.reason);
            break;
          case 'updateRole':
            await this.updateUserRole(id, parameters.role, parameters.reason);
            break;
          case 'resetPassword':
            await this.resetUserPasswordAdmin(id, undefined, parameters.sendEmail);
            break;
          case 'forcePasswordChange':
            await this.forcePasswordChange(id, parameters.reason);
            break;
          case 'unlock':
            await this.unlockUser(id, parameters.reason);
            break;
          case 'delete':
            await this.deleteUser(id, parameters.reason, parameters.forceDelete);
            break;
          default:
            throw new BadRequestException(`Unknown action: ${action}`);
        }
        results.success++;
      } catch (error) {
        results.failed++;
        results.errors.push({ id, error: error.message });
      }
    }

    return results;
  }

  async getUserActivityLog(id: string, limit = 50): Promise<any[]> {
    const user = await this.findById(id);
    
    // TODO: Implement actual activity logging
    // For now, return metadata-based activity
    const activities = [];
    
    if (user.metadata?.roleChanges) {
      user.metadata.roleChanges.forEach(change => {
        activities.push({
          type: 'role_change',
          description: `Role changed from ${change.from} to ${change.to}`,
          reason: change.reason,
          timestamp: change.changedAt,
          performedBy: change.changedBy,
        });
      });
    }

    if (user.metadata?.statusChanges) {
      user.metadata.statusChanges.forEach(change => {
        activities.push({
          type: 'status_change',
          description: `Status changed from ${change.from} to ${change.to}`,
          reason: change.reason,
          timestamp: change.changedAt,
          performedBy: change.changedBy,
        });
      });
    }

    return activities
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, limit);
  }

  async getUserLoginHistory(id: string, limit = 50): Promise<any[]> {
    const user = await this.findById(id);
    
    // TODO: Implement actual login history tracking
    // For now, return basic info
    return [
      {
        timestamp: user.lastLoginAt,
        ipAddress: 'N/A',
        userAgent: 'N/A',
        success: true,
      },
    ].filter(login => login.timestamp);
  }
}
