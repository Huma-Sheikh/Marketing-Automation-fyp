import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../../database/entities/user.entity';
import {
  CompanyProfile, CompanyProfileView, PROFILE_LIST_FIELDS, PROFILE_TEXT_FIELDS, REQUIRED_PROFILE_FIELDS,
} from './company-profile.types';
import { UpdateCompanyProfileDto } from './dto/company-profile.dto';

/**
 * The tenant's business profile (what they sell, what they don't, how the AI
 * agent should call) and the onboarding state built on it.
 *
 * Onboarding is "complete" once the required fields are filled and the user
 * has confirmed the last step; after that the same profile is edited from
 * Settings and every change reaches the next call immediately.
 */
@Injectable()
export class CompanyProfileService {
  constructor(@InjectRepository(User) private readonly userRepo: Repository<User>) {}

  private async findUser(userId: string): Promise<User> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  /** Stored profile, with the sign-up business name as the default name. */
  private profileOf(user: User): CompanyProfile {
    const stored = (user.salesProfile && typeof user.salesProfile === 'object' ? user.salesProfile : {}) as CompanyProfile;
    return { ...stored, name: stored.name || user.businessName || undefined };
  }

  /** Labels of required fields that are still empty. */
  missingFields(profile: CompanyProfile): string[] {
    return REQUIRED_PROFILE_FIELDS
      .filter(([key]) => {
        const value = profile[key];
        return Array.isArray(value) ? value.length === 0 : !String(value ?? '').trim();
      })
      .map(([, label]) => label);
  }

  private view(user: User): CompanyProfileView {
    const profile = this.profileOf(user);
    return { onboardingCompleted: !!user.onboardingCompleted, profile, missing: this.missingFields(profile) };
  }

  async get(userId: string): Promise<CompanyProfileView> {
    return this.view(await this.findUser(userId));
  }

  /** Partial update: sent fields replace stored ones, empty values clear them. */
  async update(userId: string, dto: UpdateCompanyProfileDto): Promise<CompanyProfileView> {
    const user = await this.findUser(userId);
    const profile: Record<string, unknown> = { ...this.profileOf(user) };

    for (const key of [...PROFILE_TEXT_FIELDS, ...PROFILE_LIST_FIELDS]) {
      if (dto[key] === undefined) continue;
      const value = dto[key];
      const empty = Array.isArray(value) ? value.length === 0 : !value;
      if (empty) delete profile[key];
      else profile[key] = value;
    }

    // A completed tenant cannot blank a required field from Settings: the
    // live agent depends on it.
    if (user.onboardingCompleted) {
      const missing = this.missingFields(profile as CompanyProfile);
      if (missing.length) throw new BadRequestException(`These fields cannot be empty: ${missing.join(', ')}`);
    }

    user.salesProfile = profile;
    if (typeof profile.name === 'string' && profile.name) user.businessName = profile.name;
    return this.view(await this.userRepo.save(user));
  }

  /** Final onboarding step. Idempotent; refuses while required fields are missing. */
  async complete(userId: string): Promise<CompanyProfileView> {
    const user = await this.findUser(userId);
    const missing = this.missingFields(this.profileOf(user));
    if (missing.length) {
      throw new BadRequestException(`Please complete your business profile first: ${missing.join(', ')}`);
    }
    if (!user.onboardingCompleted) {
      user.onboardingCompleted = true;
      user.onboardingCompletedAt = new Date();
      await this.userRepo.save(user);
    }
    return this.view(user);
  }

  /**
   * Guard for anything that puts the AI agent on the phone. A calling
   * campaign started before onboarding would pitch a business it knows
   * nothing about.
   */
  async assertReadyToCall(userId: string): Promise<void> {
    const user = await this.findUser(userId);
    if (!user.onboardingCompleted) {
      throw new BadRequestException(
        'Finish onboarding first: the AI agent needs your business profile before it can call leads.',
      );
    }
  }

  /** The profile the agent should use, or null when the tenant has none. */
  async profileFor(userId: string): Promise<CompanyProfile | null> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) return null;
    const profile = this.profileOf(user);
    return Object.values(profile).some(v => v !== undefined) ? profile : null;
  }
}
