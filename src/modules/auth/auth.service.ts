import { Injectable, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { cleared, LOCKED_MESSAGE } from './login-lockout';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';

import { UsersService } from '../users/users.service';
import { User, UserStatus } from '../users/entities/user.entity';
import { LoginDto } from './dto/login.dto';
import { JwtPayload } from './interfaces/jwt-payload.interface';
import { TwoFactorService } from './two-factor.service';
import { Verify2FADto } from './dto/verify-2fa.dto';
import { EmailService } from '../email/email.service';
import { AgentEarnings } from '../agents/entities/agent-earnings.entity';
import { ReferralUsage } from '../agents/entities/referral-usage.entity';
import { ResubmitBusinessPartnerDto } from './dto/resubmit-business-partner.dto';
import { shouldShowWelcome } from './welcome-shows';

@Injectable()
export class AuthService {
  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private twoFactorService: TwoFactorService,
    private emailService: EmailService,
    @InjectRepository(AgentEarnings)
    private agentEarningsRepository: Repository<AgentEarnings>,
    @InjectRepository(ReferralUsage)
    private referralUsageRepository: Repository<ReferralUsage>,
  ) {}

  /**
   * The one place a password is checked. The attempt is counted before bcrypt runs (row-locked, so
   * parallel guesses all count); a locked account is refused without checking; a correct password
   * clears the count. Returns the user's fresh metadata on success, null on a wrong password.
   */
  private async checkPassword(user: any, password: string): Promise<Record<string, any> | null> {
    const { lockedUntil: until } = await this.usersService.reserveSignInAttempt(user.id);
    if (until) throw new UnauthorizedException(LOCKED_MESSAGE);
    if (!user.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
      console.warn(`Failed sign-in for user ${user.id}`);
      return null;
    }
    return this.usersService.clearSignInFailures(user.id);
  }

  async validateUser(email: string, password: string): Promise<any> {
    const user = await this.usersService.findByEmail(email);
    if (!user) return null;
    const metadata = await this.checkPassword(user, password);
    if (!metadata) return null;
    if (user.status === UserStatus.SUSPENDED) {
      throw new UnauthorizedException('Account suspended');
    }
    user.metadata = metadata;
    const { passwordHash, ...result } = user;
    return result;
  }

  async login(loginDto: LoginDto) {
    const user = await this.validateUser(loginDto.email, loginDto.password);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Check if email is verified for users in PENDING status
    if (user.status === UserStatus.PENDING && !user.emailVerifiedAt) {
      // Auto-send verification OTP
      const otpResult = await this.sendEmailVerificationOTP(user.email);
      
      return {
        success: false,
        requiresEmailVerification: true,
        emailVerified: false,
        message: 'Please verify your email address to complete login.',
        email: user.email,
        otpSent: otpResult.success,
        otpMessage: otpResult.message,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          status: user.status,
          emailVerified: false,
        },
      };
    }

    if (user.status === UserStatus.AWAITING_PARTNER_APPROVAL) {
      // Self-healing: if the user already has an active agent they were previously
      // approved. Their status was corrupted (e.g. by a stale email OTP). Restore
      // them to active so they can log in without manual intervention.
      const existingAgents = await this.usersService.getUserAgents(user.id);
      const hasActiveAgent = existingAgents?.some((a: any) => a.status === 'active');

      if (hasActiveAgent) {
        await this.usersService.update(user.id, {
          status: UserStatus.ACTIVE,
          metadata: {
            ...user.metadata,
            statusRestoredAt: new Date().toISOString(),
            statusRestoredReason: 'auto_recovery_active_agent_exists',
          },
        });
        // Fall through — the user will be authenticated normally below
      } else {
        return {
          success: false,
          requiresPartnerApproval: true,
          emailVerified: !!user.emailVerifiedAt,
          message:
            'Your business partner application is awaiting administrator approval. You will receive an email once your account is active.',
          email: user.email,
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            status: user.status,
          },
        };
      }
    }

    if (user.status === UserStatus.REJECTED) {
      return {
        success: false,
        rejected: true,
        message:
          'Your partner application has been reviewed and was not approved. Please check your email for details, or contact support.',
        email: user.email,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          status: user.status,
        },
      };
    }

    // Check if this is a first login for a pending user
    const isFirstLoginPendingUser = user.isFirstLogin && user.status === 'pending';
    // Decided before lastLoginAt is updated (see welcome-shows.ts).
    const isFirstSignIn = shouldShowWelcome(user);
    let approvalData = null;

    if (isFirstLoginPendingUser) {
      // Auto-approve the user on first successful login
      try {
        approvalData = await this.usersService.approveUserOnFirstLogin(user.id);
        console.log(`Auto-approved user ${user.email} on first login`);
      } catch (error) {
        console.error('Failed to auto-approve user on first login:', error);
        // Continue with normal login even if approval fails
      }
    }

    const payload: JwtPayload = {
      email: user.email,
      sub: user.id,
      role: user.role,
    };

    // Password logins never recorded lastLoginAt (only the 2FA and OTP paths did),
    // so "has this partner logged in?" read false for almost everyone. The partner
    // lifecycle emails depend on it. A failure here must not block the login.
    try {
      await this.usersService.update(user.id, { lastLoginAt: new Date() });
    } catch (error) {
      console.error(`Failed to record lastLoginAt for user ${user.id}:`, error);
    }
    if (isFirstSignIn) await this.recordWelcomeShown(user.id);

    const baseResponse = {
      success: true,
      emailVerified: true,
      isFirstSignIn, // Include first sign-in flag for frontend
      access_token: this.jwtService.sign(payload),
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        country: user.country,
        role: user.role,
        status: approvalData?.user?.status || user.status,
        isFirstLogin: false, // Reset after successful login
        emailVerified: !!user.emailVerifiedAt,
        metadata: user.metadata ?? null,
      },
    };

    // If this was a first login approval, include the referral data
    if (approvalData) {
      return {
        ...baseResponse,
        firstLoginApproval: true,
        message: approvalData.message,
        referralData: {
          valid: approvalData.valid,
          agent: approvalData.agent,
          program: approvalData.program,
          personalizedMessage: approvalData.personalizedMessage,
          codeDetails: approvalData.codeDetails,
          callToAction: approvalData.callToAction,
        },
      };
    }

    return baseResponse;
  }

  async validateJwtPayload(payload: JwtPayload): Promise<User> {
    const user = await this.usersService.findById(payload.sub);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    if (user.status === UserStatus.AWAITING_PARTNER_APPROVAL) {
      throw new UnauthorizedException(
        'Partner account is pending administrator approval',
      );
    }
    if (user.status === UserStatus.REJECTED) {
      throw new UnauthorizedException(
        'Partner application has been rejected',
      );
    }
    // A suspended account loses access at once, even with a token issued before the suspension.
    if (user.status === UserStatus.SUSPENDED) {
      throw new UnauthorizedException('Account suspended');
    }
    return user;
  }

  async logout(user: any): Promise<{ success: boolean; message: string }> {
    // In a more sophisticated implementation, you might:
    // 1. Blacklist the JWT token
    // 2. Clear refresh tokens
    // 3. Log the logout event
    
    // For now, we'll just return success since JWT tokens are stateless
    return {
      success: true,
      message: 'Logged out successfully',
    };
  }

  async getProfile(userId: string): Promise<any> {
    const user = await this.usersService.findByIdWithRelations(userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const { passwordHash, ...profile } = user;
    
    // If user is an agent, include agent-specific data
    if (user.role === 'agent' && user.agents && user.agents.length > 0) {
      const agent = user.agents[0]; // Get the primary agent record
      
      // Calculate monthly statistics
      const monthlyStats = await this.calculateMonthlyStats(agent);
      
      return {
        ...profile,
        fullName: `${user.firstName} ${user.lastName}`,
        agent: {
          id: agent.id,
          agentCode: agent.agentCode,
          status: agent.status,
          tier: agent.tier,
          // All-time statistics
          totalEarnings: agent.totalEarnings, // All-time total earnings
          totalReferrals: agent.totalReferrals, // All-time total referrals
          // Current balances
          availableBalance: agent.availableBalance,
          pendingBalance: agent.pendingBalance,
          // Current month statistics
          earningsThisMonth: monthlyStats.earningsThisMonth, // Earnings for current month
          referralsThisMonth: monthlyStats.referralsThisMonth, // Referrals for current month
          // Other agent data
          activeReferrals: agent.activeReferrals,
          commissionRate: agent.commissionRate,
          activatedAt: agent.activatedAt,
          lastActivityAt: agent.lastActivityAt,
          notes: agent.notes,
        },
        preferences: {
          emailNotifications: profile.metadata?.emailNotifications ?? true,
          smsNotifications: profile.metadata?.smsNotifications ?? false,
          language: profile.metadata?.language ?? 'en',
          timezone: profile.metadata?.timezone ?? 'UTC',
          currency: profile.metadata?.currency ?? 'USD',
        },
        settings: {
          twoFactorEnabled: profile.metadata?.twoFactorEnabled ?? false,
          requirePasswordChange: profile.metadata?.requirePasswordChange ?? false,
          lastPasswordChange: profile.metadata?.lastPasswordChange,
          loginNotifications: profile.metadata?.loginNotifications ?? true,
        },
        profile: {
          bio: profile.metadata?.bio,
          avatar: profile.metadata?.avatar,
          socialLinks: profile.metadata?.socialLinks ?? {},
          emergencyContact: profile.metadata?.emergencyContact,
        },
      };
    }

    // For non-agent users (admin, pt_admin)
    return {
      ...profile,
      fullName: `${user.firstName} ${user.lastName}`,
      preferences: {
        emailNotifications: profile.metadata?.emailNotifications ?? true,
        smsNotifications: profile.metadata?.smsNotifications ?? false,
        language: profile.metadata?.language ?? 'en',
        timezone: profile.metadata?.timezone ?? 'UTC',
        currency: profile.metadata?.currency ?? 'USD',
      },
      settings: {
        twoFactorEnabled: profile.metadata?.twoFactorEnabled ?? false,
        requirePasswordChange: profile.metadata?.requirePasswordChange ?? false,
        lastPasswordChange: profile.metadata?.lastPasswordChange,
        loginNotifications: profile.metadata?.loginNotifications ?? true,
      },
      adminSettings: user.role === 'admin' || user.role === 'pt_admin' ? {
        department: profile.metadata?.department,
        permissions: profile.metadata?.permissions ?? [],
        lastAdminAction: profile.metadata?.lastAdminAction,
      } : undefined,
    };
  }

  private async calculateMonthlyStats(agent: any): Promise<{ earningsThisMonth: number; referralsThisMonth: number }> {
    // Get current month start and end dates
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    // Calculate earnings this month
    const earningsResult = await this.agentEarningsRepository
      .createQueryBuilder('earning')
      .select('SUM(earning.amount)', 'total')
      .where('earning.agentId = :agentId', { agentId: agent.id })
      .andWhere('earning.earnedAt >= :startOfMonth', { startOfMonth })
      .andWhere('earning.earnedAt <= :endOfMonth', { endOfMonth })
      .andWhere('earning.status = :status', { status: 'confirmed' })
      .getRawOne();

    // Referrals this month. The monthly bulk upload is the source of truth (it
    // overwrites totalReferrals outright) and creates no referral_usages rows, so the
    // uploaded figure wins whenever it is present — otherwise this reads 0 while
    // Total Referrals moves. Mirrors AgentsService.calculateReferralsThisMonth.
    const uploadedReferrals = agent.metadata?.currentMonthReferrals;
    const referralsResult =
      uploadedReferrals !== undefined && uploadedReferrals !== null && uploadedReferrals !== ''
        ? Number(uploadedReferrals) || 0
        : await this.referralUsageRepository
            .createQueryBuilder('usage')
            .leftJoin('usage.referralCode', 'code')
            // Portal-captured referrals leave referralCodeId null and identify the agent
            // via usage.metadata.agentCode, so the code join alone never matches them.
            .where("(code.agentId = :agentId OR usage.metadata->>'agentCode' = :agentCode)", {
              agentId: agent.id,
              agentCode: agent.agentCode,
            })
            .andWhere('usage.usedAt >= :startOfMonth', { startOfMonth })
            .andWhere('usage.usedAt <= :endOfMonth', { endOfMonth })
            .andWhere('usage.status = :status', { status: 'confirmed' })
            .getCount();

    return {
      earningsThisMonth: Number(earningsResult?.total || 0),
      referralsThisMonth: referralsResult || 0,
    };
  }

  async updateProfile(userId: string, updateData: any): Promise<any> {
    const user = await this.usersService.findByIdWithRelations(userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    // Separate basic fields from metadata fields
    const { 
      firstName, 
      lastName, 
      email, 
      phoneNumber,
      bio,
      avatar,
      emailNotifications,
      smsNotifications,
      language,
      timezone,
      currency,
      twoFactorEnabled,
      loginNotifications,
      socialLinks,
      emergencyContact,
      department,
      // Nested notification preferences
      email: emailPreferences,
      sms: smsPreferences, 
      push: pushPreferences,
      specificNotifications,
      ...otherFields 
    } = updateData;

    // Prepare basic user updates
    const basicUpdates: any = {};
    if (firstName !== undefined) basicUpdates.firstName = firstName;
    if (lastName !== undefined) basicUpdates.lastName = lastName;
    // Only update email if it's a string (actual email), not an object (email preferences)
    if (email !== undefined && typeof email === 'string') basicUpdates.email = email;
    if (phoneNumber !== undefined) basicUpdates.phoneNumber = phoneNumber;

    // Prepare metadata updates
    const currentMetadata = user.metadata || {};
    const metadataUpdates = {
      ...currentMetadata,
    };

    if (bio !== undefined) metadataUpdates.bio = bio;
    if (avatar !== undefined) metadataUpdates.avatar = avatar;
    if (emailNotifications !== undefined) metadataUpdates.emailNotifications = emailNotifications;
    if (smsNotifications !== undefined) metadataUpdates.smsNotifications = smsNotifications;
    if (language !== undefined) metadataUpdates.language = language;
    if (timezone !== undefined) metadataUpdates.timezone = timezone;
    if (currency !== undefined) metadataUpdates.currency = currency;
    if (twoFactorEnabled !== undefined) metadataUpdates.twoFactorEnabled = twoFactorEnabled;
    if (loginNotifications !== undefined) metadataUpdates.loginNotifications = loginNotifications;
    if (socialLinks !== undefined) metadataUpdates.socialLinks = socialLinks;
    if (emergencyContact !== undefined) metadataUpdates.emergencyContact = emergencyContact;
    
    // Handle nested notification preferences
    if (emailPreferences !== undefined) {
      metadataUpdates.emailPreferences = emailPreferences;
      // Also update individual email preference flags for backward compatibility
      if (emailPreferences.earnings !== undefined) metadataUpdates.earningsNotifications = emailPreferences.earnings;
      if (emailPreferences.payouts !== undefined) metadataUpdates.payoutNotifications = emailPreferences.payouts;
      if (emailPreferences.training !== undefined) metadataUpdates.trainingNotifications = emailPreferences.training;
      if (emailPreferences.system !== undefined) metadataUpdates.systemNotifications = emailPreferences.system;
      if (emailPreferences.marketing !== undefined) metadataUpdates.marketingNotifications = emailPreferences.marketing;
    }

    if (smsPreferences !== undefined) {
      metadataUpdates.smsPreferences = smsPreferences;
    }

    if (pushPreferences !== undefined) {
      metadataUpdates.pushPreferences = pushPreferences;
    }

    if (specificNotifications !== undefined) {
      // Merge specific notifications into metadata
      Object.assign(metadataUpdates, specificNotifications);
    }
    
    // Admin-specific fields
    if ((user.role === 'admin' || user.role === 'pt_admin') && department !== undefined) {
      metadataUpdates.department = department;
    }

    // Update user with both basic fields and metadata
    const updatedUser = await this.usersService.update(userId, {
      ...basicUpdates,
      metadata: metadataUpdates,
    });

    // Return the comprehensive profile
    return this.getProfile(userId);
  }

  async setInitialPassword(
    userId: string,
    newPassword: string
  ): Promise<{ success: boolean; message: string }> {
    const user = await this.usersService.findByIdWithPassword(userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    // Check if user already has a password set
    if (user.passwordHash) {
      throw new BadRequestException(
        'Password is already set. Please use "Change Password" instead.'
      );
    }

    // Hash new password
    const saltRounds = parseInt(this.configService.get('BCRYPT_ROUNDS', '10'));
    const hashedPassword = await bcrypt.hash(newPassword, saltRounds);

    // Set password
    await this.usersService.update(userId, { passwordHash: hashedPassword });

    return {
      success: true,
      message: 'Password set successfully. You can now use it to login.',
    };
  }

  async changePassword(
    userId: string,
    passwordData: { currentPassword: string; newPassword: string }
  ): Promise<{ success: boolean; message: string }> {
    const user = await this.usersService.findByIdWithPassword(userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    // Check if user has a password set
    if (!user.passwordHash) {
      throw new BadRequestException(
        'No password is currently set for this account. Please use "Set Initial Password" endpoint first.'
      );
    }

    // Verify current password
    const isCurrentPasswordValid = await bcrypt.compare(passwordData.currentPassword, user.passwordHash);
    if (!isCurrentPasswordValid) {
      throw new BadRequestException('Current password is incorrect');
    }

    // Hash new password
    const saltRounds = parseInt(this.configService.get('BCRYPT_ROUNDS', '10'));
    const hashedNewPassword = await bcrypt.hash(passwordData.newPassword, saltRounds);

    // Update password
    await this.usersService.update(userId, { passwordHash: hashedNewPassword });

    return {
      success: true,
      message: 'Password changed successfully',
    };
  }

  async forgotPassword(email: string): Promise<{ success: boolean; message: string; resetToken?: string }> {
    const user = await this.usersService.findByEmail(email);
    if (!user) {
      // Don't reveal if email exists or not for security
      return {
        success: true,
        message: 'If the email exists, a password reset link has been sent',
      };
    }

    // Generate reset token
    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenExpiry = new Date();
    resetTokenExpiry.setHours(resetTokenExpiry.getHours() + 1); // 1 hour expiry


    // Save reset token to user (you'll need to add these fields to User entity)
    await this.usersService.update(user.id, {
      metadata: {
        ...user.metadata,
        resetToken,
        resetTokenExpiry: resetTokenExpiry.toISOString(),
      },
    });
    
    console.log('✅ Reset token saved to database');

    // Send password reset email via Mailgun
    const resetUrl = process.env.NODE_ENV === 'production' 
      ? `https://portal.planettalk.com/en/auth/reset-password?token=${resetToken}`
      : `${this.configService.get('FRONTEND_URL') || 'http://localhost:3001'}/en/auth/reset-password?token=${resetToken}`;
    const has2FA = user.metadata?.twoFactorEnabled === true;
    
    try {
      const emailSent = await this.emailService.sendPasswordResetEmail(
        user.email,
        user.firstName,
        resetToken,
        resetUrl,
        has2FA
      );

      if (emailSent) {
        return {
          success: true,
          message: 'Password reset email sent successfully via Mailgun',
          // Only include token in development mode
          ...(process.env.NODE_ENV === 'development' && { resetToken }),
        };
      } else {
        return {
          success: false,
          message: 'Failed to send password reset email. Please try again.',
        };
      }
    } catch (error) {
      console.error('Error sending password reset email:', error);
      return {
        success: false,
        message: 'Failed to send password reset email. Please contact support.',
      };
    }
  }

  async resetPassword(token: string, newPassword: string): Promise<{ success: boolean; message: string }> {
    // Never log reset tokens: they are a full account takeover for an hour.
    const users = await this.usersService.findAll();
    const user = users.find(u => 
      u.metadata?.resetToken === token && 
      u.metadata?.resetTokenExpiry && 
      new Date(u.metadata.resetTokenExpiry) > new Date()
    );

    if (!user) {
      throw new BadRequestException('Invalid or expired reset token');
    }

    // Hash new password
    const saltRounds = parseInt(this.configService.get('BCRYPT_ROUNDS', '10'));
    const hashedNewPassword = await bcrypt.hash(newPassword, saltRounds);

    // Update password and clear reset token
    await this.usersService.update(user.id, {
      passwordHash: hashedNewPassword,
      metadata: {
        ...cleared(user.metadata),
        resetToken: null,
        resetTokenExpiry: null,
      },
    });
    // A reset proves control of the mailbox: it lifts any sign-in lock.
    await this.usersService.clearSignInFailures(user.id);

    return {
      success: true,
      message: 'Password reset successfully',
    };
  }

  async login2FA(verify2FADto: Verify2FADto): Promise<any> {
    // First, validate user credentials again for security
    const user = await this.usersService.findByEmail(verify2FADto.email);
    if (!user || !user.metadata?.twoFactorEnabled) {
      throw new UnauthorizedException('Invalid 2FA verification code');
    }

    // This route signs in with email + a 6-digit code (several valid at once), so every guess counts
    // towards the account lockout, reserved before the code is checked.
    const { lockedUntil: until } = await this.usersService.reserveSignInAttempt(user.id);
    if (until) {
      throw new UnauthorizedException(LOCKED_MESSAGE);
    }
    const verified = this.twoFactorService.verify2FACode(
      user.metadata.twoFactorSecret,
      verify2FADto.code
    );

    if (!verified) {
      throw new UnauthorizedException('Invalid 2FA verification code');
    }
    if (user.status === UserStatus.SUSPENDED) {
      throw new UnauthorizedException('Account suspended');
    }
    user.metadata = await this.usersService.clearSignInFailures(user.id);

    // Decided before lastLoginAt is updated (see welcome-shows.ts).
    const isFirstSignIn = shouldShowWelcome(user);

    // Generate JWT token after successful 2FA verification
    const payload: JwtPayload = { 
      email: user.email, 
      sub: user.id,
      role: user.role,
    };

    const token = this.jwtService.sign(payload);

    // Update last login
    await this.usersService.update(user.id, {
      lastLoginAt: new Date(),
      isFirstLogin: false,
    });
    if (isFirstSignIn) await this.recordWelcomeShown(user.id);

    return {
      success: true,
      isFirstSignIn, // Include first sign-in flag for frontend
      access_token: token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        metadata: user.metadata ?? null,
      },
      message: '2FA verification successful - Login complete',
    };
  }

  async sendOTPEmail(email: string): Promise<{ success: boolean; message: string }> {
    try {
      const user = await this.usersService.findByEmail(email);
      if (!user) {
        return { success: false, message: 'User not found' };
      }

      // Generate 6-digit OTP
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const otpExpiry = new Date();
      otpExpiry.setMinutes(otpExpiry.getMinutes() + 10); // 10 minutes expiry

      // Save OTP to user metadata
      await this.usersService.update(user.id, {
        metadata: {
          ...user.metadata,
          loginOTP: otp,
          loginOTPExpiry: otpExpiry.toISOString(),
        },
      });

      // Send OTP email
      const emailSent = await this.emailService.sendOTPEmail(
        user.email,
        user.firstName,
        otp
      );

      return {
        success: emailSent,
        message: emailSent 
          ? 'OTP sent successfully to your email'
          : 'Failed to send OTP email',
      };
    } catch (error) {
      console.error('Error sending OTP email:', error);
      return { success: false, message: 'Failed to send OTP' };
    }
  }

  async verifyOTP(email: string, otp: string): Promise<{ success: boolean; message: string; isFirstSignIn?: boolean; access_token?: string; user?: any }> {
    try {
      const user = await this.usersService.findByEmail(email);
      if (!user) {
        return { success: false, message: 'Invalid OTP code' };
      }

      const storedOTP = user.metadata?.loginOTP;
      const otpExpiry = user.metadata?.loginOTPExpiry;

      if (!storedOTP || !otpExpiry) {
        return { success: false, message: 'No OTP found. Please request a new one.' };
      }

      // Check if OTP expired
      if (new Date() > new Date(otpExpiry)) {
        return { success: false, message: 'OTP expired. Please request a new one.' };
      }

      // Verify OTP
      // Wrong codes count towards the same lockout as wrong passwords; a new code doesn't reset it.
      const { lockedUntil: until } = await this.usersService.reserveSignInAttempt(user.id);
      if (until) {
        return { success: false, message: LOCKED_MESSAGE };
      }
      if (storedOTP !== otp) {
        return { success: false, message: 'Invalid OTP code' };
      }
      user.metadata = await this.usersService.clearSignInFailures(user.id);

      // Decided before lastLoginAt is updated (see welcome-shows.ts).
      const isFirstSignIn = shouldShowWelcome(user);

      // Clear OTP from metadata
      await this.usersService.update(user.id, {
        metadata: {
          ...user.metadata,
          loginOTP: null,
          loginOTPExpiry: null,
        },
        lastLoginAt: new Date(),
        isFirstLogin: false,
      });
      if (isFirstSignIn) await this.recordWelcomeShown(user.id);

      // Generate JWT token
      const payload: JwtPayload = { 
        email: user.email, 
        sub: user.id,
        role: user.role,
      };

      const token = this.jwtService.sign(payload);

      return {
        success: true,
        message: 'Login successful',
        isFirstSignIn, // Include first sign-in flag for frontend
        access_token: token,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          emailVerified: !!user.emailVerifiedAt,
          metadata: user.metadata ?? null,
        },
      };
    } catch (error) {
      console.error('Error verifying OTP:', error);
      return { success: false, message: 'OTP verification failed' };
    }
  }

  async resubmitRejectedBusinessPartnerApplication(
    dto: ResubmitBusinessPartnerDto,
  ): Promise<Record<string, any>> {
    const user = await this.usersService.findByEmail(dto.email);
    const fresh = user ? await this.checkPassword(user, dto.password) : null;
    if (!user || !fresh) {
      throw new UnauthorizedException('Invalid credentials');
    }
    user.metadata = fresh;

    if (user.metadata?.partnerType !== 'business') {
      throw new BadRequestException(
        'Only business partner applications can be resubmitted',
      );
    }

    if (user.status !== UserStatus.REJECTED) {
      throw new BadRequestException(
        'Only rejected business partner applications can be resubmitted',
      );
    }

    const applicationUpdates = { ...dto };
    delete applicationUpdates.email;
    delete applicationUpdates.password;

    const result = await this.usersService.updateBusinessPartnerApplication(
      user.id,
      applicationUpdates,
    );

    // There is no review step any more, so resubmitting restores the account
    // outright rather than parking it in a queue nobody works.
    const restored = await this.usersService.restoreRejectedBusinessPartner(
      user.id,
    );

    return {
      ...result,
      requiresPartnerApproval: false,
      status: restored.status,
      agentCode: restored.agentCode,
      message:
        restored.status === UserStatus.ACTIVE
          ? 'Your details have been updated and your account is active again. Your partner code is in your inbox.'
          : 'Your details have been updated. Verify your email to activate your account and receive your partner code.',
    };
  }

  /**
   * Send email verification OTP to user
   */
  async sendEmailVerificationOTP(email: string): Promise<{ success: boolean; message: string }> {
    try {
      const user = await this.usersService.findByEmail(email);
      if (!user) {
        return { success: false, message: 'User not found' };
      }

      // Check if email is already verified
      if (user.emailVerifiedAt) {
        return { success: false, message: 'Email is already verified' };
      }

      // Check if user is in correct status for email verification
      if (user.status !== UserStatus.PENDING) {
        return { success: false, message: 'User account is not in pending verification status' };
      }

      // Generate 6-digit OTP
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const otpExpiry = new Date();
      otpExpiry.setHours(otpExpiry.getHours() + 24); // 24 hour expiry for email verification

      // Save OTP to user metadata
      await this.usersService.update(user.id, {
        metadata: {
          ...user.metadata,
          emailVerificationOTP: otp,
          emailVerificationOTPExpiry: otpExpiry.toISOString(),
        },
      });

      const partnerType =
        user.metadata?.partnerType === 'business' ? 'business' : 'individual';

      const emailSent = await this.emailService.sendEmailVerificationOTP(
        user.email,
        user.firstName,
        otp,
        partnerType,
        (user.metadata?.business as { companyName?: string })?.companyName,
      );

      return {
        success: emailSent,
        message: emailSent 
          ? 'Verification code sent successfully to your email'
          : 'Failed to send verification email',
      };
    } catch (error) {
      console.error('Error sending email verification OTP:', error);
      return { success: false, message: 'Failed to send verification code' };
    }
  }

  /**
   * Verify email using OTP code
   */
  async verifyEmailOTP(
    email: string,
    otp: string,
  ): Promise<Record<string, any>> {
    try {
      const user = await this.usersService.findByEmail(email);
      if (!user) {
        return { success: false, message: 'User not found' };
      }

      // Check if email is already verified
      if (user.emailVerifiedAt) {
        return { success: false, message: 'Email is already verified' };
      }

      const storedOTP = user.metadata?.emailVerificationOTP;
      const otpExpiry = user.metadata?.emailVerificationOTPExpiry;

      if (!storedOTP || !otpExpiry) {
        return { success: false, message: 'No verification code found. Please request a new one.' };
      }

      // Check if OTP expired
      if (new Date() > new Date(otpExpiry)) {
        return { success: false, message: 'Verification code expired. Please request a new one.' };
      }

      // Verify OTP
      if (storedOTP !== otp) {
        return { success: false, message: 'Invalid verification code' };
      }

      const isBusinessPartner = user.metadata?.partnerType === 'business';

      await this.usersService.update(user.id, {
        emailVerifiedAt: new Date(),
        status: UserStatus.ACTIVE,
        metadata: {
          ...user.metadata,
          emailVerificationOTP: null,
          emailVerificationOTPExpiry: null,
          emailVerifiedAt: new Date().toISOString(),
        },
      });

      try {
        // The profile must be active before the code goes out: validateReferralCode()
        // rejects a code whose agent is not active, and the email below carries it.
        const agent = await this.usersService.activateVerifiedPartnerAgent(user.id);
        if (agent) {
          const emailData = {
            firstName: user.firstName,
            lastName: user.lastName,
            fullName: `${user.firstName} ${user.lastName}`,
            email: user.email,
            username: user.email,
            agentCode: agent.agentCode,
            commissionRate: agent.commissionRate.toString(),
            tier: agent.tier,
            minimumPayout: '20',
            payoutProcessing: 'Monthly on the 15th',
            loginUrl: process.env.NODE_ENV === 'production' 
              ? 'https://portal.planettalk.com/en'
              : (process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/en` : 'http://localhost:3001/en'),
            supportEmail: 'partners@planettalk.com',
          };

          // Same trigger, same data, same moment for both partner types — only
          // the template differs, so business partners keep their own copy.
          if (isBusinessPartner) {
            const companyName =
              (user.metadata?.business as { companyName?: string })
                ?.companyName || 'Your organisation';
            await this.emailService.sendBusinessPartnerWelcomeEmail({
              ...emailData,
              companyName,
            });
          } else {
            await this.emailService.sendIndividualPartnerWelcomeEmail(emailData);
          }
        }
      } catch (error) {
        console.error('Failed to send welcome email after verification:', error);
      }

      return {
        success: true,
        message: 'Email verified successfully! Your account is now active and your partner credentials have been sent to your email.',
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          status: UserStatus.ACTIVE,
          emailVerified: true,
        },
      };
    } catch (error) {
      console.error('Error verifying email OTP:', error);
      return { success: false, message: 'Email verification failed' };
    }
  }

  /** Counts one more welcome pop-up for this partner. Never blocks a login. */
  private async recordWelcomeShown(userId: string): Promise<void> {
    try {
      const fresh = await this.usersService.findById(userId);
      const shown = Number(fresh.metadata?.welcomeShownCount) || 0;
      await this.usersService.update(userId, {
        metadata: { ...(fresh.metadata ?? {}), welcomeShownCount: shown + 1 },
      });
    } catch (error) {
      console.error(`Failed to record the welcome pop-up for user ${userId}:`, error);
    }
  }
}
