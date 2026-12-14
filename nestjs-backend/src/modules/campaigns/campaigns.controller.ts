import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CampaignsService } from './campaigns.service';
import { CreateCampaignDto } from './dto/create-campaign.dto';
import { ScriptPreviewDto } from './dto/script-preview.dto';
import { DraftContentDto } from './dto/draft-content.dto';

@Controller('campaigns')
@UseGuards(JwtAuthGuard)
export class CampaignsController {
  constructor(private readonly campaignsService: CampaignsService) {}

  @Post()
  create(@Body() body: CreateCampaignDto, @CurrentUser('id') userId: string) {
    return this.campaignsService.createCampaign(userId, body);
  }

  /** { lead: { id, name, company }, script } — the AI's plan for calling one lead. */
  @Post('script-preview')
  previewScript(@Body() body: ScriptPreviewDto, @CurrentUser('id') userId: string) {
    return this.campaignsService.previewScript(userId, body.leadId, body.callScript);
  }

  /** { call?, email?, sms? }: AI drafts for each selected channel, from the onboarding profile. */
  @Post('draft-content')
  draftContent(@Body() body: DraftContentDto, @CurrentUser('id') userId: string) {
    return this.campaignsService.draftContent(userId, body.channels);
  }

  /**
   * { email: { ready, detail }, sms: { ready, detail } }: can each channel send?
   * SMS is judged on the caller number the campaign will use (?phoneNumberId=,
   * else the tenant default), since texts go out on that number's provider.
   */
  @Get('channel-status')
  channelStatus(
    @CurrentUser('id') userId: string,
    @Query('phoneNumberId', new ParseUUIDPipe({ optional: true })) phoneNumberId?: string,
  ) {
    return this.campaignsService.channelStatus(userId, phoneNumberId);
  }

  /** { call, email, sms }: lead ids other campaigns already use on each channel (hidden in the wizard). */
  @Get('claimed-leads')
  claimedLeads(@CurrentUser('id') userId: string) {
    return this.campaignsService.claimedLeadIds(userId);
  }

  /** The AI-written campaign call script (from the onboarding profile) for the wizard to pre-fill. */
  @Post('draft-script')
  draftScript(@CurrentUser('id') userId: string) {
    return this.campaignsService.draftCallScript(userId);
  }

  @Get()
  getAll(@CurrentUser('id') userId: string) {
    return this.campaignsService.getCampaigns(userId);
  }

  @Post(':id/start')
  start(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.campaignsService.startCampaign(id, userId);
  }

  @Post(':id/stop')
  stop(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.campaignsService.stopCampaign(id, userId);
  }

  @Get(':id/stats')
  stats(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.campaignsService.getCampaignStats(id, userId);
  }

  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.campaignsService.deleteCampaign(id, userId);
  }
}
