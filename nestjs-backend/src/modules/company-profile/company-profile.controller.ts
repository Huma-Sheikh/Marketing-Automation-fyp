import { Body, Controller, Get, Post, Put, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CompanyProfileService } from './company-profile.service';
import { UpdateCompanyProfileDto } from './dto/company-profile.dto';

/**
 * The business profile the AI agent calls on behalf of. Written step by step
 * by the onboarding wizard, then edited from Settings → Business Profile.
 */
@Controller('company-profile')
@UseGuards(JwtAuthGuard)
export class CompanyProfileController {
  constructor(private readonly profiles: CompanyProfileService) {}

  /** { onboardingCompleted, profile, missing[] } */
  @Get()
  get(@CurrentUser('id') userId: string) {
    return this.profiles.get(userId);
  }

  @Put()
  update(@CurrentUser('id') userId: string, @Body() body: UpdateCompanyProfileDto) {
    return this.profiles.update(userId, body);
  }

  /** Marks onboarding done; 400 listing what is still missing otherwise. */
  @Post('complete')
  complete(@CurrentUser('id') userId: string) {
    return this.profiles.complete(userId);
  }
}
