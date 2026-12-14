import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { Campaign } from '../../database/entities/campaign.entity';
import { Lead } from '../../database/entities/lead.entity';
import { CallingService } from '../calling/calling.service';
import { CompanyProfileService } from '../company-profile/company-profile.service';
import type { CampaignContent, CampaignScript } from '../ai/ai.types';
import { ConfigService } from '@nestjs/config';
import { isUsableTwilioSid } from '../phone-numbers/providers';
import { PhoneNumbersService } from '../phone-numbers/phone-numbers.service';
import { JOBS, OUTREACH_JOB_OPTS, QUEUES } from '../queue/queue.constants';
import { EmailJobData, SmsJobData } from '../queue/queue.types';
import { CAMPAIGN_CHANNELS, CampaignChannel, CampaignSettings, usesChannel } from './campaign.types';
import { CreateCampaignDto } from './dto/create-campaign.dto';

/** A lead saved from the leads service's demo fallback (flag kept in rawData). */
export function isDemoLead(lead: Pick<Lead, 'rawData'>): boolean {
  return (lead.rawData as { isDemoData?: unknown } | null)?.isDemoData === true;
}

const DEFAULT_EMAIL_SUBJECT = 'Quick question about your business';
const DEFAULT_EMAIL_TEMPLATE = 'Hi {{firstName}}, I wanted to reach out...';
const DEFAULT_SMS_TEMPLATE = 'Hi {{firstName}}, this is a quick message from us.';

/**
 * Campaign lifecycle: create, start (fan out to the calling/email/SMS queues),
 * stop, inspect and delete. Every query is scoped to the owning user.
 */
@Injectable()
export class CampaignsService {
  private readonly logger = new Logger(CampaignsService.name);

  constructor(
    @InjectRepository(Campaign) private campaignRepo: Repository<Campaign>,
    @InjectRepository(Lead) private leadRepo: Repository<Lead>,
    @InjectQueue(QUEUES.email) private emailQueue: Queue,
    @InjectQueue(QUEUES.sms) private smsQueue: Queue,
    private callingService: CallingService,
    private companyProfiles: CompanyProfileService,
    private config: ConfigService,
    private phoneNumbers: PhoneNumbersService,
  ) {}

  async createCampaign(userId: string, dto: CreateCampaignDto) {
    const settings: CampaignSettings = { ...(dto.settings || {}) };
    // A lead already taken by another campaign on every channel this one uses
    // has nothing left to receive here: drop it, and refuse an all-taken pick.
    if (Array.isArray(settings.leadIds) && settings.leadIds.length) {
      const claimed = await this.getClaimedLeads(userId);
      const free = settings.leadIds.filter(id => this.channelsOf(dto.type).some(ch => !claimed[ch].has(id)));
      if (!free.length) {
        throw new BadRequestException('Every selected lead is already in another campaign on this channel — pick different leads');
      }
      settings.leadIds = free;
    }
    const c = this.campaignRepo.create({
      userId, name: dto.name, type: dto.type, status: 'draft', settings,
    });
    return this.campaignRepo.save(c);
  }

  /**
   * Leads each channel has already been given to, across the tenant's other
   * campaigns (any status: pausing a campaign does not hand its leads back,
   * deleting it does). A lead in a call campaign is claimed for calls only, so
   * another campaign can still text or email it.
   */
  async getClaimedLeads(userId: string, exceptCampaignId?: string): Promise<Record<CampaignChannel, Set<string>>> {
    const claimed = { call: new Set<string>(), email: new Set<string>(), sms: new Set<string>() };
    const campaigns = (await this.campaignRepo.find({ where: { userId } })) ?? [];
    for (const c of campaigns) {
      if (c.id === exceptCampaignId) continue;
      const ids = (c.settings as CampaignSettings)?.leadIds;
      if (!Array.isArray(ids)) continue;
      for (const ch of this.channelsOf(c.type)) ids.forEach(id => claimed[ch].add(id));
    }
    return claimed;
  }

  /** GET /campaigns/claimed-leads: the same, as arrays, for the wizard's lead picker. */
  async claimedLeadIds(userId: string): Promise<Record<CampaignChannel, string[]>> {
    const claimed = await this.getClaimedLeads(userId);
    return { call: [...claimed.call], email: [...claimed.email], sms: [...claimed.sms] };
  }

  private channelsOf(type: string): CampaignChannel[] {
    return CAMPAIGN_CHANNELS.filter(ch => usesChannel(type, ch));
  }

  /**
   * Leads this campaign should target.
   *
   * `settings.leadIds` lets a campaign address a specific segment. Without it we
   * fall back to every unworked lead — the original behaviour, kept so existing
   * campaigns keep running, but it means two campaigns share one pool, so the
   * UI should always send an explicit selection.
   */
  private async resolveTargetLeads(userId: string, settings: CampaignSettings): Promise<Lead[]> {
    const leadIds: string[] = Array.isArray(settings?.leadIds) ? settings.leadIds : [];
    if (leadIds.length) {
      return this.leadRepo.find({ where: { id: In(leadIds), userId } });
    }
    return this.leadRepo.find({ where: { userId, status: 'new' } });
  }

  async startCampaign(campaignId: string, userId: string) {
    const campaign = await this.campaignRepo.findOne({ where: { id: campaignId, userId } });
    if (!campaign) throw new NotFoundException('Campaign not found');
    if (campaign.status === 'running') return { message: 'Already running' };

    const wants = (channel: CampaignChannel) => usesChannel(campaign.type, channel);
    // The AI agent pitches from the onboarding profile; without it every call
    // would be a generic script for a business it knows nothing about.
    if (wants('call')) await this.companyProfiles.assertReadyToCall(userId);

    const settings = (campaign.settings as CampaignSettings) || {};
    const found = await this.resolveTargetLeads(userId, settings);
    if (!found.length) throw new NotFoundException('No leads available for this campaign');
    // Sample rows from the leads service's demo mode are for trying the UI only:
    // their addresses/numbers may belong to real people, so they are never contacted.
    const resolved = found.filter(l => !isDemoLead(l));
    if (!resolved.length) {
      throw new BadRequestException(
        'These are sample (demo) leads and are never contacted. Import or scrape real leads to run a campaign.',
      );
    }

    // Each channel skips leads another campaign already has on that channel,
    // so two campaigns never call (or text, or email) the same person.
    const claimed = await this.getClaimedLeads(userId, campaignId);
    const free = (ch: CampaignChannel) => resolved.filter(l => !claimed[ch].has(l.id));
    const callFree = wants('call') ? free('call') : [];
    const emailLeads = wants('email') ? free('email') : [];
    const smsLeads = wants('sms') ? free('sms') : [];
    const callLeads = callFree.filter(l => l.phone);
    const targeted = new Set([...callFree, ...emailLeads, ...smsLeads].map(l => l.id));
    if (!targeted.size) {
      throw new BadRequestException('Every lead for this campaign is already in another campaign on this channel');
    }

    if (wants('call') && settings.phoneNumberId) {
      await this.callingService.assertCallerNumberUsable(userId, settings.phoneNumberId);
    }
    // SMS go out on the caller number's provider; a pinned number that is gone
    // or unverified must stop the start, not fail every text in the queue.
    if (wants('sms') && settings.phoneNumberId) {
      await this.phoneNumbers.resolveSmsRoute(userId, settings.phoneNumberId);
    }

    // An "all unworked leads" campaign records who it took, so later
    // campaigns on the same channel no longer see them.
    const update: Partial<Campaign> = { status: 'running', totalLeads: targeted.size };
    if (!Array.isArray(settings.leadIds) || !settings.leadIds.length) {
      update.settings = { ...settings, leadIds: [...targeted] };
    }
    await this.campaignRepo.update(campaignId, update);

    const results: Record<string, unknown> = {};

    if (wants('call')) {
      results.calling = await this.callingService.startCampaignCalls(campaignId, userId, callLeads, settings);
    }
    if (wants('email')) {
      results.email = await this.queueEmails(campaignId, emailLeads, settings);
    }
    if (wants('sms')) {
      results.sms = await this.queueSms(campaignId, userId, smsLeads, settings);
    }

    this.logger.log(`Campaign ${campaignId} started against ${targeted.size} leads`);
    return { message: 'Campaign started', campaignId, totalLeads: targeted.size, results };
  }

  private async queueEmails(campaignId: string, leads: Lead[], settings: CampaignSettings) {
    const targets = leads.filter(l => l.email);
    const jobs = targets.map(lead => ({
      name: JOBS.sendEmail,
      data: {
        lead,
        campaignId,
        subject: settings?.emailSubject || DEFAULT_EMAIL_SUBJECT,
        template: settings?.emailTemplate || DEFAULT_EMAIL_TEMPLATE,
      } as EmailJobData,
      opts: OUTREACH_JOB_OPTS,
    }));
    if (jobs.length) await this.emailQueue.addBulk(jobs);
    return { queued: jobs.length, skipped: leads.length - targets.length };
  }

  private async queueSms(campaignId: string, userId: string, leads: Lead[], settings: CampaignSettings) {
    const targets = leads.filter(l => l.phone);
    const jobs = targets.map(lead => ({
      name: JOBS.sendSms,
      data: {
        lead,
        campaignId,
        template: settings?.smsTemplate || DEFAULT_SMS_TEMPLATE,
        // Texts go out on the same number/provider the campaign calls from.
        userId,
        phoneNumberId: settings?.phoneNumberId || undefined,
      } as SmsJobData,
      opts: OUTREACH_JOB_OPTS,
    }));
    if (jobs.length) await this.smsQueue.addBulk(jobs);
    return { queued: jobs.length, skipped: leads.length - targets.length };
  }

  // As with leads, every campaign lookup is scoped by userId so one tenant cannot
  // stop, inspect or delete another tenant's campaign by guessing its UUID.
  async stopCampaign(campaignId: string, userId: string) {
    const result = await this.campaignRepo.update({ id: campaignId, userId }, { status: 'paused' });
    if (!result.affected) throw new NotFoundException('Campaign not found');

    await this.callingService.stopCampaign(campaignId);
    await this.removeQueuedOutreach(campaignId);
    return { message: 'Campaign stopped' };
  }

  /** Drop this campaign's pending email/SMS jobs without touching other tenants'. */
  private async removeQueuedOutreach(campaignId: string) {
    for (const queue of [this.emailQueue, this.smsQueue]) {
      const jobs = await queue.getJobs(['waiting', 'delayed']);
      for (const job of jobs) {
        if (job.data?.campaignId === campaignId) await job.remove();
      }
    }
  }

  /**
   * The campaign call script, written by the AI from the onboarding profile,
   * that the wizard shows pre-filled for the tenant to review and edit.
   */
  async draftCallScript(userId: string): Promise<CampaignScript> {
    await this.companyProfiles.assertReadyToCall(userId);
    const script = await this.callingService.draftCampaignScript(userId);
    if (!script) throw new ServiceUnavailableException('The AI script writer is unavailable right now. Try again shortly.');
    return script;
  }

  /**
   * AI drafts for each channel the campaign uses, each in its own format:
   * the call script, an email (subject + body) and an SMS, all from the
   * onboarding profile. The wizard shows them for Edit / Approve.
   */
  async draftContent(userId: string, channels: string[]): Promise<CampaignContent> {
    await this.companyProfiles.assertReadyToCall(userId);
    const content = await this.callingService.draftCampaignContent(userId, [...new Set(channels)]);
    if (!content) throw new ServiceUnavailableException('The AI writer is unavailable right now. Try again shortly.');
    return content;
  }

  /**
   * Whether each channel's sending credentials are configured, so the wizard
   * can warn before a campaign is created that would silently fail to send.
   * SMS is checked against the campaign's caller number (`phoneNumberId`, else
   * the tenant default): its Telnyx/Twilio account sends the texts, and the
   * platform Twilio keys only matter when no such number is attached.
   */
  async channelStatus(userId?: string, phoneNumberId?: string) {
    const resendKey = this.config.get<string>('RESEND_API_KEY') || '';
    const emailReady = !!resendKey && !/^(re_x+|your|changeme)/i.test(resendKey);
    return {
      email: {
        ready: emailReady,
        detail: emailReady ? 'Sending through Resend' : 'Add RESEND_API_KEY (and EMAIL_FROM) to nestjs-backend/.env',
      },
      sms: await this.smsStatus(userId, phoneNumberId),
    };
  }

  private async smsStatus(userId?: string, phoneNumberId?: string): Promise<{ ready: boolean; detail: string }> {
    let fallbackReason = '';
    if (userId) {
      try {
        const { route, reason } = await this.phoneNumbers.resolveSmsRoute(userId, phoneNumberId || undefined);
        if (route?.provider === 'telnyx') {
          return {
            ready: true,
            detail: route.messagingProfileId
              ? 'Sending through your Telnyx account (Messaging Profile)'
              : `Sending from ${route.from} through your Telnyx account`,
          };
        }
        if (route) {
          const account = route.accountSid ? 'your Twilio account' : "the platform's Twilio account";
          return {
            ready: !!route.accountSid || this.platformTwilioReady(),
            detail: route.messagingServiceSid
              ? `Sending through ${account} (Messaging Service)`
              : `Sending from ${route.from} through ${account}`,
          };
        }
        fallbackReason = reason;
      } catch (err) {
        return { ready: false, detail: err.message };
      }
    }
    const ready = this.platformTwilioReady();
    if (ready) {
      return { ready, detail: fallbackReason ? `${fallbackReason}, so sending through the platform Twilio account` : 'Sending through the platform Twilio account' };
    }
    const need = 'attach a Telnyx or Twilio caller number (Settings → Phone Numbers), or add TWILIO_ACCOUNT_SID, '
      + 'TWILIO_AUTH_TOKEN and TWILIO_PHONE_NUMBER to nestjs-backend/.env';
    return { ready, detail: fallbackReason ? `${fallbackReason}: ${need}` : need.charAt(0).toUpperCase() + need.slice(1) };
  }

  private platformTwilioReady() {
    return isUsableTwilioSid(this.config.get<string>('TWILIO_ACCOUNT_SID'), this.config.get<string>('TWILIO_AUTH_TOKEN'))
      && !!this.config.get<string>('TWILIO_PHONE_NUMBER');
  }

  /**
   * Research one lead and return the call script the AI would use for it,
   * without dialling — lets the tenant see what their onboarding answers
   * turn into before starting a campaign.
   */
  async previewScript(userId: string, leadId: string, callScript?: CampaignScript) {
    const lead = await this.leadRepo.findOne({ where: { id: leadId, userId } });
    if (!lead) throw new NotFoundException('Lead not found');
    const script = await this.callingService.prepareCallScript(userId, leadId, callScript ? { callScript } : null);
    if (!script) throw new ServiceUnavailableException('The AI script writer is unavailable right now. Try again shortly.');
    const name = `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || lead.company || 'Lead';
    return { lead: { id: lead.id, name, company: lead.company ?? null }, script };
  }

  async getCampaigns(userId: string) {
    return this.campaignRepo.find({ where: { userId }, order: { createdAt: 'DESC' } });
  }

  async getCampaignStats(campaignId: string, userId: string) {
    const campaign = await this.campaignRepo.findOne({ where: { id: campaignId, userId } });
    if (!campaign) throw new NotFoundException('Campaign not found');
    return { campaign, activeCalls: this.callingService.getActiveCallCount() };
  }

  async deleteCampaign(campaignId: string, userId: string) {
    const result = await this.campaignRepo.delete({ id: campaignId, userId });
    if (!result.affected) throw new NotFoundException('Campaign not found');
    return { deleted: true };
  }
}
