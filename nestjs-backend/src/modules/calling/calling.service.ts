import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { ConfigService } from '@nestjs/config';
import { Call } from '../../database/entities/call.entity';
import { Lead } from '../../database/entities/lead.entity';
import { Campaign } from '../../database/entities/campaign.entity';
import { User } from '../../database/entities/user.entity';
import { AiService } from '../ai/ai.service';
import { CallScript, CampaignContent, CampaignScript, CollectField, LeadBrief } from '../ai/ai.types';
import axios from 'axios';
import { createHmac, createPublicKey, verify as verifySignature } from 'crypto';
import { safeEqual } from '../../common/utils/safe-equal.util';
import { CampaignSettings } from '../campaigns/campaign.types';
import { DEFAULT_MAX_CONCURRENT_CALLS, DIAL_JOB_OPTS, JOBS, QUEUES } from '../queue/queue.constants';
import { DialJobData } from '../queue/queue.types';
import { DialRoute, PhoneNumbersService } from '../phone-numbers/phone-numbers.service';
import { TELNYX_API_BASE, VAPI_API_BASE, buildAsteriskEndpoint, createTwilioClient } from '../phone-numbers/providers';
import { randomUUID } from 'crypto';
import { AUDIOSOCKET_DEFAULT_PORT } from './asterisk-audiosocket.protocol';
import {
  STT_SAMPLE_RATE,
  TWILIO_SAMPLE_RATE,
  pcmToWav,
  resample,
  wavToTwilioMuLaw,
} from './audio/codec';

interface Conversation {
  history: Array<{ role: string; content: string }>;
  leadId?: string;
  campaignId?: string;
  startedAt: number;
  /** Set once handleCallComplete has settled this call, so it runs only once. */
  finalised: boolean;
  /**
   * The calling company's sales profile, resolved once and cached for the life
   * of the call. `companyResolved` distinguishes "not looked up yet" from
   * "looked up and there isn't one", so a tenant without a profile does not
   * re-query on every single turn.
   */
  company?: Record<string, any> | null;
  companyResolved: boolean;
  /** The per-lead plan written before dialling (Call.script); loaded once per call. */
  plan?: CallScript | null;
}

/** Who is dialling, so the call can go out on one of the tenant's own numbers. */
export interface DialOptions {
  userId?: string;
  /** A campaign's pinned number. Omitted = the tenant's default, then the platform's. */
  phoneNumberId?: string | null;
  /** The per-lead plan from prepareCallScript; stored on the Call and followed live. */
  script?: CallScript | null;
}

/** Scalar rawData keys worth telling the script writer about (scrapers vary). */
const LEAD_NOTE_KEYS = ['headline', 'bio', 'summary', 'description', 'about', 'category', 'rating', 'reviews_count', 'reviewCount'];

/** Telnyx hangup causes for calls nobody answered, mapped to our lead statuses. */
const TELNYX_HANGUP_STATUS: Record<string, string> = {
  user_busy: 'busy',
  timeout: 'no-answer',
  no_answer: 'no-answer',
  originator_cancel: 'canceled',
  call_rejected: 'failed',
  unallocated_number: 'failed',
};

/** A dial that has been placed but whose media stream has not opened yet (still ringing). */
const PENDING_DIAL_TTL_MS = 120_000;

/** Telnyx rejects webhooks older than this; we do the same to stop replays. */
const TELNYX_SIGNATURE_TOLERANCE_S = 300;

/** DER prefix that turns a raw 32-byte Ed25519 key into an SPKI public key. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Vapi end-of-call reasons that mean nobody picked up, mapped to our lead statuses. */
const VAPI_UNANSWERED: Record<string, string> = {
  'customer-did-not-answer': 'no-answer',
  'customer-busy': 'busy',
  'voicemail': 'no-answer',
  'twilio-failed-to-connect-call': 'failed',
  'vonage-failed-to-connect-call': 'failed',
};

@Injectable()
export class CallingService {
  private readonly logger = new Logger(CallingService.name);
  private activeConversations = new Map<string, Conversation>();
  /**
   * Calls placed but not yet streaming (ringing), by call id → time placed.
   * Counted toward the concurrency ceiling: otherwise a burst of dials all
   * pass the check before any of them is answered, and the provider's own
   * concurrency limit (4-5 on a Twilio trial) rejects the overflow.
   */
  private pendingDials = new Map<string, number>();
  /** Asterisk call id → who it is for, until AudioSocket connects or the dial fails. */
  private asteriskCalls = new Map<string, { leadId?: string; campaignId?: string }>();
  private twilioClient: any = null;
  private fromNumber: string;

  constructor(
    @InjectRepository(Call) private callRepo: Repository<Call>,
    @InjectRepository(Lead) private leadRepo: Repository<Lead>,
    @InjectRepository(Campaign) private campaignRepo: Repository<Campaign>,
    @InjectRepository(User) private userRepo: Repository<User>,
    @InjectQueue(QUEUES.calling) private callingQueue: Queue,
    private config: ConfigService,
    private aiService: AiService,
    private phoneNumbers: PhoneNumbersService,
  ) {
    this.fromNumber = config.get('TWILIO_PHONE_NUMBER', '');

    // A missing/placeholder SID is the normal state in dev. Log it once here
    // rather than letting every dial fail with an opaque Twilio error. Tenants
    // can still dial on numbers they attach with their own credentials.
    try {
      this.twilioClient = createTwilioClient(config.get('TWILIO_ACCOUNT_SID'), config.get('TWILIO_AUTH_TOKEN'));
      if (!this.twilioClient) {
        this.logger.warn('Platform Twilio credentials missing or placeholder - only tenant-attached numbers can dial');
      }
    } catch (e) {
      this.logger.warn('Twilio client init failed: ' + e.message);
    }
  }

  get isConfigured(): boolean {
    return this.twilioClient !== null;
  }

  // ── Campaign dispatch ───────────────────────────────────────────────────────

  /**
   * Throws (with a message fit for the UI) when the campaign's pinned caller
   * number is missing, unverified or unreadable. Checked before queueing so a
   * broken number fails the Start button, not hundreds of queued dials.
   */
  async assertCallerNumberUsable(userId: string, phoneNumberId: string) {
    await this.phoneNumbers.resolveDialRoute(userId, phoneNumberId);
  }

  /**
   * The business profile a campaign's calls speak for: a per-campaign
   * `settings.company` override, else the tenant's onboarding profile.
   */
  async companyFor(userId: string, settings?: CampaignSettings | null): Promise<Record<string, any> | null> {
    const override = settings?.company;
    if (override && typeof override === 'object') return override;
    const user = await this.userRepo.findOne({ where: { id: userId } });
    return user?.salesProfile && typeof user.salesProfile === 'object' ? user.salesProfile : null;
  }

  /** What the script writer is told about a lead. */
  static leadBrief(lead: Lead): LeadBrief {
    const raw = (lead.rawData && typeof lead.rawData === 'object' ? lead.rawData : {}) as Record<string, unknown>;
    const notes = LEAD_NOTE_KEYS
      .filter(k => ['string', 'number'].includes(typeof raw[k]) && String(raw[k]).trim())
      .map(k => `${k}: ${String(raw[k]).slice(0, 200)}`)
      .join('; ');
    const industry = [raw.industry, raw.category, raw.business_type]
      .find(v => typeof v === 'string' && v.trim()) as string | undefined;
    return {
      first_name: lead.firstName || null,
      last_name: lead.lastName || null,
      company: lead.company || null,
      job_title: lead.jobTitle || null,
      location: lead.location || null,
      website: lead.website || null,
      industry: industry ?? null,
      source: lead.sourceplatform || null,
      notes: notes || null,
    };
  }

  /**
   * Research one lead and have the LLM write how to call them, from the
   * tenant's business profile. Runs in the dial job just before the call is
   * placed (and from the campaign wizard's preview).
   *
   * Never throws: no script just means the agent calls on the profile alone.
   */
  async prepareCallScript(
    userId: string, leadId: string, settings?: CampaignSettings | null, researchWebsite = true,
  ): Promise<CallScript | null> {
    try {
      const lead = await this.leadRepo.findOne({ where: { id: leadId, userId } });
      if (!lead) return null;
      const company = await this.companyFor(userId, settings);
      // The campaign's approved script is the base; the LLM tailors it to this lead.
      const base = settings?.callScript && typeof settings.callScript === 'object' ? settings.callScript : null;
      return await this.aiService.generateCallScript(company, CallingService.leadBrief(lead), researchWebsite, base);
    } catch (err) {
      this.logger.warn(`Could not prepare a script for lead ${leadId}: ${err.message}`);
      return null;
    }
  }

  /**
   * The AI-written campaign script the wizard shows pre-filled, from the
   * tenant's onboarding profile. Null when the LLM service is unavailable.
   */
  async draftCampaignScript(userId: string): Promise<CampaignScript | null> {
    const company = await this.companyFor(userId);
    return this.aiService.generateCampaignScript(company);
  }

  /** AI drafts for each selected channel (call script, email, SMS) from the onboarding profile. */
  async draftCampaignContent(userId: string, channels: string[]): Promise<CampaignContent | null> {
    const company = await this.companyFor(userId);
    return this.aiService.generateCampaignContent(company, channels);
  }

  /**
   * After a call: fill the campaign's collect fields from the transcript and
   * summarise it. Never throws — a failed extraction must not lose the call.
   */
  private async extractInsights(
    campaignId: string | undefined, transcript: string, company?: Record<string, any> | null,
  ): Promise<{ callData: Record<string, { label: string; value: string | null }>; summary: string } | null> {
    try {
      let fields: CollectField[] = [];
      if (campaignId) {
        const campaign = await this.campaignRepo.findOne({ where: { id: campaignId } });
        const raw = (campaign?.settings as CampaignSettings)?.callScript?.collect_fields;
        fields = Array.isArray(raw) ? raw.filter(f => f && f.key && f.label) : [];
      }
      const result = await this.aiService.extractCallData(transcript, fields, company);
      if (!result) return null;
      const callData = Object.fromEntries(
        fields.map(f => [f.key, { label: f.label, value: result.values?.[f.key] ?? null }]),
      );
      return { callData, summary: result.summary || null };
    } catch (err) {
      this.logger.warn(`Call data extraction failed: ${err.message}`);
      return null;
    }
  }

  /**
   * Store the outcome on the lead, merging newly learnt facts into
   * `lead.callData` (a field this call did not cover keeps its earlier value).
   */
  private async updateLeadAfterCall(
    leadId: string, status: string,
    insights: { callData: Record<string, { label: string; value: string | null }>; summary: string } | null,
  ) {
    try {
      const patch: Partial<Lead> = { status };
      if (insights) {
        const lead = await this.leadRepo.findOne({ where: { id: leadId } });
        const merged = { ...((lead?.callData as Record<string, { label: string; value: string }>) ?? {}) };
        for (const [key, item] of Object.entries(insights.callData)) {
          if (item.value) merged[key] = { label: item.label, value: item.value };
        }
        patch.callData = merged;
        if (insights.summary) patch.lastCallSummary = insights.summary;
        patch.lastCalledAt = new Date();
      }
      await this.leadRepo.update(leadId, patch);
    } catch (err) {
      this.logger.warn(`Could not update lead ${leadId}: ${err.message}`);
    }
  }

  async startCampaignCalls(campaignId: string, userId: string, leads: Lead[], settings: CampaignSettings) {
    const maxConcurrent = settings?.maxConcurrentCalls || DEFAULT_MAX_CONCURRENT_CALLS;
    let queued = 0;

    for (const lead of leads) {
      if (!lead.phone) continue;
      const data: DialJobData = {
        leadId: lead.id,
        phoneNumber: lead.phone,
        campaignId,
        userId,
        leadName: `${lead.firstName || ''} ${lead.lastName || ''}`.trim(),
        settings,
      };
      await this.callingQueue.add(JOBS.dialLead, data, DIAL_JOB_OPTS);
      queued++;
    }

    this.logger.log(`Queued ${queued} calls for campaign ${campaignId} (max ${maxConcurrent} concurrent)`);
    return { queued, maxConcurrent };
  }

  /**
   * Place one outbound call and record it. The caller number comes from the
   * campaign's pinned number, else the tenant's default, else the platform's
   * TWILIO_PHONE_NUMBER — see PhoneNumbersService.resolveDialRoute.
   */
  async initiateCall(leadId: string, phoneNumber: string, campaignId: string, opts: DialOptions = {}): Promise<string> {
    const route = opts.userId ? await this.phoneNumbers.resolveDialRoute(opts.userId, opts.phoneNumberId) : null;
    const script = opts.script ?? null;
    if (route?.provider === 'vapi') return this.dialViaVapi(route, leadId, phoneNumber, campaignId, script);
    if (route?.provider === 'telnyx') return this.dialViaTelnyx(route, leadId, phoneNumber, campaignId, script);
    if (route?.provider === 'asterisk') return this.dialViaAsterisk(route, leadId, phoneNumber, campaignId, script);

    const client = route?.accountSid ? createTwilioClient(route.accountSid, route.authToken) : this.twilioClient;
    if (!client) throw new Error('Twilio not configured');

    const baseUrl = this.config.get('BASE_URL', 'http://localhost:3001');
    // Answering-machine detection holds the call silent for several seconds
    // while it listens, and is billed per call. Off unless explicitly enabled
    // (TWILIO_MACHINE_DETECTION=Enable or DetectMessageEnd).
    const amd = this.config.get<string>('TWILIO_MACHINE_DETECTION', '');
    const call = await client.calls.create({
      to: phoneNumber,
      from: route?.from ?? this.fromNumber,
      // BYOC: leave through the tenant's own carrier trunk (Jazz/Zong SIP, a
      // GSM gateway, ...) while the audio still comes back on the media stream.
      ...(route?.provider === 'sip_trunk' && route.byocTrunkSid ? { byoc: route.byocTrunkSid } : {}),
      url: `${baseUrl}/api/twiml/outbound?leadId=${encodeURIComponent(leadId)}&campaignId=${encodeURIComponent(campaignId)}`,
      statusCallback: `${baseUrl}/api/twiml/status`,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: ['initiated', 'answered', 'completed'],
      ...(amd ? { machineDetection: amd } : {}),
      timeout: 30,
    });

    await this.callRepo.save(this.callRepo.create({
      leadId, campaignId, twilioCallSid: call.sid, status: 'initiated',
      provider: route?.provider ?? 'twilio', phoneNumberId: route?.phoneNumberId ?? null,
      script,
    }));

    this.pendingDials.set(call.sid, Date.now());
    this.logger.log(`Call initiated: ${call.sid} to ${phoneNumber} from ${route?.from ?? this.fromNumber}`);
    return call.sid;
  }

  /**
   * Telnyx Call Control dial with a bidirectional media stream back to
   * /audio-stream, so the platform's own STT → LLM → TTS agent talks on the
   * call exactly as it does on Twilio. The Telnyx call_control_id is stored in
   * `twilioCallSid` too: that column is the media-stream call id for every
   * streaming provider, which keeps one code path for streams and scripts.
   */
  private async dialViaTelnyx(
    route: Extract<DialRoute, { provider: 'telnyx' }>, leadId: string, phoneNumber: string, campaignId: string,
    script: CallScript | null = null,
  ): Promise<string> {
    const baseUrl = this.config.get('BASE_URL', 'http://localhost:3001');
    // Telnyx hands client_state back in the stream's `start` message; it
    // carries what <Parameter> carries on Twilio.
    const clientState = Buffer.from(JSON.stringify({
      leadId, campaignId, token: this.streamToken(leadId, campaignId),
    })).toString('base64');

    let callId: string;
    try {
      const { data } = await axios.post(
        `${TELNYX_API_BASE}/calls`,
        {
          connection_id: route.connectionId,
          to: phoneNumber,
          from: route.from,
          timeout_secs: 30,
          client_state: clientState,
          webhook_url: `${baseUrl}/api/telnyx/webhook`,
          webhook_url_method: 'POST',
          stream_url: this.streamUrl(),
          stream_track: 'inbound_track',
          stream_bidirectional_mode: 'rtp',
          stream_bidirectional_codec: 'PCMU',
        },
        { headers: { Authorization: `Bearer ${route.apiKey}` }, timeout: 15_000 },
      );
      callId = data?.data?.call_control_id;
    } catch (err) {
      const errors = err?.response?.data?.errors;
      const detail = Array.isArray(errors) && errors.length
        ? errors.map((e: any) => e.detail || e.title).join('; ')
        : err.message;
      throw new Error(`Telnyx rejected the call: ${detail}`);
    }
    if (!callId) throw new Error('Telnyx did not return a call id');

    await this.callRepo.save(this.callRepo.create({
      leadId, campaignId, twilioCallSid: callId, providerCallId: callId, status: 'initiated',
      provider: 'telnyx', phoneNumberId: route.phoneNumberId, script,
    }));
    this.pendingDials.set(callId, Date.now());
    this.logger.log(`Telnyx call initiated: ${callId} to ${phoneNumber} from ${route.from}`);
    return callId;
  }

  /**
   * Dial through the tenant's own Asterisk (SIM in a GSM gateway, or a local
   * SIP trunk). ARI originates a Local channel (deploy/asterisk/config/
   * extensions.conf): its dialling half runs Dial(${AI_DIAL}) to the lead and
   * afterwards reports ${DIALSTATUS} to /api/asterisk/status (busy, no answer,
   * ...); its other half enters context ai-agent once the lead answers and
   * runs AudioSocket back to this backend, where the same STT → LLM → TTS
   * agent talks on the call. Local channels copy their variables to the
   * dialling half, so everything travels as channel variables.
   */
  private async dialViaAsterisk(
    route: Extract<DialRoute, { provider: 'asterisk' }>, leadId: string, phoneNumber: string, campaignId: string,
    script: CallScript | null = null,
  ): Promise<string> {
    const endpoint = buildAsteriskEndpoint(route.dialString, phoneNumber);
    if (!endpoint) throw new Error(`Cannot dial "${phoneNumber}" — not a valid phone number`);

    const callId = randomUUID();
    const port = Number(this.config.get('AUDIOSOCKET_PORT', AUDIOSOCKET_DEFAULT_PORT));
    // Where Asterisk reaches us: same machine by default. Asterisk in Docker
    // with host networking, or on another box, sets these explicitly.
    const audioSocket = this.config.get<string>('AUDIOSOCKET_ADVERTISE_ADDRESS', '') || `127.0.0.1:${port}`;
    const callbackBase = (this.config.get<string>('ASTERISK_CALLBACK_URL', '')
      || `http://127.0.0.1:${this.config.get('PORT', 3001)}/api`).replace(/\/+$/, '');
    const statusUrl = `${callbackBase}/asterisk/status?call=${callId}&token=${this.asteriskToken(callId)}`;

    // Record first: AudioSocket can connect the instant the lead answers,
    // and it only accepts call ids that are already on file.
    await this.callRepo.save(this.callRepo.create({
      leadId, campaignId, twilioCallSid: callId, providerCallId: callId, status: 'initiated',
      provider: 'asterisk', phoneNumberId: route.phoneNumberId, script,
    }));
    this.asteriskCalls.set(callId, { leadId, campaignId });
    this.pendingDials.set(callId, Date.now());

    try {
      await axios.post(
        `${route.ari.url}/ari/channels`,
        {
          variables: {
            AI_CALL_ID: callId,
            AI_DIAL: endpoint,
            AI_CALLER_ID: route.from,
            AI_AUDIOSOCKET: audioSocket,
            AI_STATUS_URL: statusUrl,
          },
        },
        {
          auth: { username: route.ari.username, password: route.ari.password },
          params: {
            endpoint: 'Local/dial@ai-dial/n',
            context: this.config.get<string>('ASTERISK_CONTEXT', 'ai-agent'),
            extension: 's',
            priority: 1,
            callerId: route.from,
            // Longer than Dial()'s 30 s ring, so an unanswered call reports
            // NOANSWER from the dialplan instead of being cut off by ARI.
            timeout: 45,
            channelId: callId,
          },
          timeout: 15_000,
        },
      );
    } catch (err) {
      this.pendingDials.delete(callId);
      this.asteriskCalls.delete(callId);
      const detail = err?.response?.data?.message ?? err?.response?.data?.error ?? err.code ?? err.message;
      await this.callRepo.update({ twilioCallSid: callId }, { status: 'failed', outcome: 'failed' });
      throw new Error(`Asterisk rejected the call: ${detail}`);
    }

    this.logger.log(`Asterisk call initiated: ${callId} to ${endpoint} from ${route.from}`);
    return callId;
  }

  /** Lead/campaign for an Asterisk call id we placed, or null — the AudioSocket server's gatekeeper. */
  async asteriskCallInfo(callId: string): Promise<{ leadId?: string; campaignId?: string } | null> {
    const cached = this.asteriskCalls.get(callId);
    if (cached) return cached;
    // After a backend restart mid-ring the in-memory map is empty; the record still proves it.
    try {
      const call = await this.callRepo.findOne({ where: { twilioCallSid: callId, provider: 'asterisk' } });
      if (!call || ['completed', 'failed', 'busy', 'no-answer', 'canceled'].includes(call.status)) return null;
      return { leadId: call.leadId ?? undefined, campaignId: call.campaignId ?? undefined };
    } catch {
      return null;
    }
  }

  /** Per-call secret the dialplan echoes back on /asterisk/status. */
  asteriskToken(callId: string): string {
    return this.streamToken(`asterisk:${callId}`);
  }

  /**
   * ${DIALSTATUS} reported by the dialplan after Dial() to the lead returns.
   * ANSWER is ignored: answered calls are settled by the AudioSocket session.
   * CHANUNAVAIL / CONGESTION usually mean the gateway or trunk is not
   * registered, or the SIM has no balance / signal.
   */
  async handleAsteriskStatus(callId: string, token: string | undefined, reason: string | undefined): Promise<boolean> {
    if (!callId || !this.isValidStreamToken(token, `asterisk:${callId}`)) return false;
    const dialStatus = String(reason ?? '').toUpperCase();
    if (dialStatus === 'ANSWER') return true;
    this.asteriskCalls.delete(callId);
    const status = ({ BUSY: 'busy', NOANSWER: 'no-answer', CANCEL: 'no-answer' } as Record<string, string>)[dialStatus] ?? 'failed';
    if (status === 'failed') this.logger.warn(`Asterisk could not reach the lead on call ${callId}: ${dialStatus || 'unknown'}`);
    await this.recordStatusCallback(callId, status, 0);
    return true;
  }

  /** Asterisk calls placed and not yet settled; trimmed when the AudioSocket session ends. */
  forgetAsteriskCall(callId: string) {
    this.asteriskCalls.delete(callId);
  }

  /** wss:// URL of the media-stream endpoint, built from BASE_URL. */
  streamUrl(): string {
    const base = this.config.get('BASE_URL', 'http://localhost:3001');
    try {
      return `wss://${new URL(base).host}/audio-stream`;
    } catch {
      this.logger.error(`BASE_URL is not a valid URL: "${base}"`);
      return 'wss://localhost/audio-stream';
    }
  }

  /**
   * Shared secret the media stream must present. /audio-stream is a public
   * WebSocket, and every session it accepts runs STT, the LLM and TTS — so a
   * stream that cannot prove the platform dialled it is closed on `start`.
   * Only the provider ever sees this value (in TwiML / client_state).
   */
  streamToken(leadId?: string, campaignId?: string): string {
    const secret = this.config.get<string>('JWT_SECRET', '') || 'dev-stream-secret';
    return createHmac('sha256', secret).update(`stream|${leadId ?? ''}|${campaignId ?? ''}`).digest('hex').slice(0, 40);
  }

  isValidStreamToken(token: string | undefined, leadId?: string, campaignId?: string): boolean {
    return !!token && safeEqual(token, this.streamToken(leadId, campaignId));
  }

  /**
   * Checks X-Twilio-Signature on a webhook. The token is the tenant's own
   * Twilio auth token when the call went out on their account, else the
   * platform's. Returns true when there is no token to check against (no
   * Twilio configured at all — nothing real can be calling in) or when
   * TWILIO_VALIDATE_WEBHOOKS=false.
   */
  async isValidTwilioWebhook(signature: string | undefined, url: string, params: Record<string, any>): Promise<boolean> {
    if (!this.config.get<boolean>('TWILIO_VALIDATE_WEBHOOKS', true)) return true;

    let token: string | null = null;
    const callSid = params?.CallSid;
    if (callSid) {
      try {
        const call = await this.callRepo.findOne({ where: { twilioCallSid: callSid } });
        if (call?.phoneNumberId) token = await this.phoneNumbers.getTwilioAuthToken(call.phoneNumberId);
      } catch (err) {
        this.logger.warn(`Could not look up call ${callSid} for signature check: ${err.message}`);
      }
    }
    token = token || this.platformTwilioToken();
    if (!token) return true;
    if (!signature) return false;

    const twilio = require('twilio');
    return twilio.validateRequest(token, signature, url, params ?? {});
  }

  private platformTwilioToken(): string | null {
    return this.twilioClient ? this.config.get<string>('TWILIO_AUTH_TOKEN') || null : null;
  }

  /**
   * One Telnyx Call Control webhook. Returns false when the event is signed
   * for a number that has a public key on file and the signature is wrong.
   * Only `call.hangup` changes anything: it settles calls that never reached
   * the media stream (busy, no answer, rejected), like Twilio's status callback.
   */
  async handleTelnyxEvent(rawBody: Buffer, signature?: string, timestamp?: string): Promise<boolean> {
    let event: any;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return true; // not ours to act on
    }
    const data = event?.data;
    const payload = data?.payload ?? {};
    const callId: string | undefined = payload.call_control_id;
    if (!callId) return true;

    const call = await this.callRepo.findOne({ where: { twilioCallSid: callId } });
    if (!call || call.provider !== 'telnyx') return true;

    const publicKey = call.phoneNumberId ? await this.phoneNumbers.getTelnyxPublicKey(call.phoneNumberId) : null;
    if (publicKey && !CallingService.isValidTelnyxSignature(rawBody, signature, timestamp, publicKey)) return false;

    if (data.event_type === 'call.answered') {
      if (call.status === 'initiated' || call.status === 'ringing') {
        await this.callRepo.update({ id: call.id }, { status: 'answered' });
      }
      return true;
    }
    if (data.event_type !== 'call.hangup') return true;

    const started = Date.parse(payload.start_time ?? '');
    const ended = Date.parse(payload.end_time ?? '');
    const seconds = Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, Math.round((ended - started) / 1000)) : undefined;
    const answered = call.status === 'answered' || call.status === 'in-progress' || call.status === 'completed';
    const status = answered ? 'completed' : TELNYX_HANGUP_STATUS[payload.hangup_cause] ?? 'no-answer';
    await this.recordStatusCallback(callId, status, seconds);
    return true;
  }

  /** Ed25519 check of `${timestamp}|${body}` against the account's public key. */
  static isValidTelnyxSignature(rawBody: Buffer, signature: string | undefined, timestamp: string | undefined, publicKeyB64: string): boolean {
    if (!signature || !timestamp) return false;
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > TELNYX_SIGNATURE_TOLERANCE_S) return false;
    try {
      const raw = Buffer.from(publicKeyB64, 'base64');
      const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
      return verifySignature(null, Buffer.concat([Buffer.from(`${timestamp}|`), rawBody]), key, Buffer.from(signature, 'base64'));
    } catch {
      return false;
    }
  }

  /**
   * Vapi runs the conversation itself with the tenant's assistant, so there is
   * no media stream here — the outcome arrives later on POST /api/vapi/webhook.
   */
  private async dialViaVapi(
    route: Extract<DialRoute, { provider: 'vapi' }>, leadId: string, phoneNumber: string, campaignId: string,
    script: CallScript | null = null,
  ): Promise<string> {
    let callId: string;
    try {
      const { data } = await axios.post(
        `${VAPI_API_BASE}/call`,
        {
          phoneNumberId: route.vapiPhoneNumberId,
          assistantId: route.assistantId,
          customer: { number: phoneNumber },
          // Vapi runs its own assistant, but the per-lead opener still applies.
          ...(script?.opening ? { assistantOverrides: { firstMessage: script.opening } } : {}),
        },
        { headers: { Authorization: `Bearer ${route.apiKey}` }, timeout: 15_000 },
      );
      callId = data?.id;
    } catch (err) {
      const detail = err?.response?.data?.message ?? err.message;
      throw new Error(`Vapi rejected the call: ${Array.isArray(detail) ? detail.join('; ') : detail}`);
    }
    if (!callId) throw new Error('Vapi did not return a call id');

    await this.callRepo.save(this.callRepo.create({
      leadId, campaignId, providerCallId: callId, status: 'initiated',
      provider: 'vapi', phoneNumberId: route.phoneNumberId, script,
    }));
    this.logger.log(`Vapi call initiated: ${callId} to ${phoneNumber} from ${route.from}`);
    return callId;
  }

  /**
   * One Vapi Server URL event. Returns false when the shared secret does not
   * match, so the controller can answer 401.
   *
   * Only calls this platform placed are touched: the event is matched to a call
   * record by Vapi's call id, and that record names the number whose secret
   * must match.
   */
  async handleVapiEvent(message: any, secretHeader?: string): Promise<boolean> {
    const callId = message?.call?.id;
    if (!callId) return true;
    const call = await this.callRepo.findOne({ where: { providerCallId: callId, provider: 'vapi' } });
    if (!call) return true;

    const expected = call.phoneNumberId ? await this.phoneNumbers.getVapiWebhookSecret(call.phoneNumberId) : null;
    if (expected && !safeEqual(expected, secretHeader ?? '')) return false;

    if (message.type === 'status-update' && message.status && call.status !== 'completed') {
      await this.callRepo.update({ id: call.id }, { status: message.status === 'ended' ? 'completed' : message.status });
      return true;
    }
    if (message.type !== 'end-of-call-report') return true;

    const transcript: string = message.artifact?.transcript ?? message.transcript ?? '';
    const started = Date.parse(message.startedAt ?? message.call?.startedAt ?? '');
    const ended = Date.parse(message.endedAt ?? message.call?.endedAt ?? '');
    const seconds = Number.isFinite(message.durationSeconds)
      ? Math.round(message.durationSeconds)
      : Number.isFinite(started) && Number.isFinite(ended) ? Math.round((ended - started) / 1000) : 0;

    // Vapi labels the caller's lines "User:". No caller speech means nobody
    // engaged, so the qualifier is not asked to score an agent monologue.
    const spokeToUs = /(^|\n)\s*(user|customer)\s*:/i.test(transcript);
    const qualification = spokeToUs
      ? await this.aiService.qualifyLead(transcript)
      : {
          outcome: VAPI_UNANSWERED[message.endedReason] ?? 'no-answer',
          score: 0,
          notes: `Vapi: ${message.endedReason ?? 'no caller speech'}`,
        };

    const insights = spokeToUs ? await this.extractInsights(call.campaignId, transcript) : null;

    await this.callRepo.update({ id: call.id }, {
      status: 'completed',
      durationSeconds: seconds,
      transcript: transcript || null,
      outcome: qualification.outcome,
      recordingUrl: message.artifact?.recordingUrl ?? message.recordingUrl ?? null,
      ...(insights ? { callData: insights.callData, summary: insights.summary } : {}),
    });
    if (call.leadId) {
      // Same reasoning as handleCallComplete: a bad leadId must not lose the call record.
      await this.updateLeadAfterCall(call.leadId, qualification.outcome || 'contacted', insights);
    }
    return true;
  }

  // ── Live media stream ───────────────────────────────────────────────────────

  /** Called when Twilio (or Telnyx) opens the media stream for a call. */
  async registerStream(callSid: string, leadId?: string, campaignId?: string) {
    if (!callSid) return;
    this.pendingDials.delete(callSid);
    const existing = this.activeConversations.get(callSid);
    this.activeConversations.set(callSid, {
      history: existing?.history ?? [],
      leadId: leadId ?? existing?.leadId,
      campaignId: campaignId ?? existing?.campaignId,
      startedAt: existing?.startedAt ?? Date.now(),
      finalised: false,
      company: existing?.company,
      companyResolved: existing?.companyResolved ?? false,
      plan: existing?.plan,
    });
    await this.callRepo.update({ twilioCallSid: callSid }, { status: 'in-progress' });
  }

  /**
   * Opening line, as μ-law ready for the wire. Priority: an explicit
   * `settings.greeting` on the campaign, then the opener the LLM wrote for
   * this lead (Call.script), then a neutral greeting.
   */
  async buildGreeting(callSid: string): Promise<Buffer | null> {
    const convo = this.activeConversations.get(callSid);
    // A stream that reconnects mid-call (Telnyx does this on network blips)
    // sends `start` again; the caller has already been greeted.
    if (convo && convo.history.length > 0) return null;
    let greeting = 'Hello! Thanks for taking my call. Do you have a quick moment?';

    if (convo) {
      convo.plan = await this.loadPlan(callSid);
      if (convo.plan?.opening?.trim()) greeting = convo.plan.opening.trim();
    }

    if (convo?.campaignId) {
      // customParameters come off the TwiML and are not guaranteed to be a valid
      // UUID. A bad one must not cost us the opening line, so fall back to the
      // default greeting rather than letting the query reject the whole turn.
      try {
        const campaign = await this.campaignRepo.findOne({ where: { id: convo.campaignId } });
        const configured = (campaign?.settings as CampaignSettings)?.greeting;
        if (typeof configured === 'string' && configured.trim()) greeting = configured.trim();
      } catch (err) {
        this.logger.warn(`Could not load campaign ${convo.campaignId} for greeting: ${err.message}`);
      }
    }

    convo?.history.push({ role: 'assistant', content: greeting });
    return this.synthesizeForTwilio(greeting);
  }

  /** The script stored on this call's record; null when there is none or the lookup fails. */
  private async loadPlan(callSid: string): Promise<CallScript | null> {
    try {
      const call = await this.callRepo.findOne({ where: { twilioCallSid: callSid } });
      const script = call?.script;
      return script && typeof script === 'object' ? (script as CallScript) : null;
    } catch (err) {
      this.logger.warn(`Could not load the call script for ${callSid}: ${err.message}`);
      return null;
    }
  }

  /**
   * The calling company's sales profile, resolved once per call and cached.
   *
   * Resolution order: a per-campaign override in `settings.company` beats the
   * tenant's onboarding profile on the user record, so one company can run a
   * campaign with a different pitch without editing its defaults.
   *
   * Deliberately cached on the conversation. This runs inside handleUtterance,
   * which already spends most of its time budget on STT plus generation — adding
   * two database round-trips to every turn of every concurrent call would show
   * up as dead air on the line. A tenant with no profile caches `null` and is
   * never looked up again.
   *
   * Never throws: a failed lookup degrades to the generic script rather than
   * dropping the caller's turn.
   */
  private async resolveCompany(convo: Conversation): Promise<Record<string, any> | null> {
    if (convo.companyResolved) return convo.company ?? null;
    convo.companyResolved = true;
    convo.company = null;

    if (!convo.campaignId) return null;
    try {
      const campaign = await this.campaignRepo.findOne({ where: { id: convo.campaignId } });
      if (!campaign) return null;

      const override = (campaign.settings as CampaignSettings)?.company;
      if (override && typeof override === 'object') {
        convo.company = override;
        return convo.company;
      }

      if (campaign.userId) {
        const user = await this.userRepo.findOne({ where: { id: campaign.userId } });
        if (user?.salesProfile && typeof user.salesProfile === 'object') {
          convo.company = user.salesProfile;
        }
      }
    } catch (err) {
      this.logger.warn(`Could not resolve sales profile for campaign ${convo.campaignId}: ${err.message}`);
    }
    return convo.company ?? null;
  }

  /**
   * One complete caller turn: 8 kHz PCM in, the agent's spoken reply out as
   * μ-law. Returns null when there is nothing to say (empty transcript, or TTS
   * unavailable), which leaves the line quiet rather than playing noise.
   */
  async handleUtterance(callSid: string, pcm8k: Int16Array): Promise<Buffer | null> {
    const convo = this.activeConversations.get(callSid);
    if (!convo) return null;

    try {
      const wav = pcmToWav(resample(pcm8k, TWILIO_SAMPLE_RATE, STT_SAMPLE_RATE), STT_SAMPLE_RATE);
      const transcript = await this.aiService.transcribeAudio(wav);
      if (!transcript || transcript.trim().length < 2) return null;

      this.logger.debug(`[${callSid}] caller: ${transcript}`);
      convo.history.push({ role: 'user', content: transcript });

      const company = await this.resolveCompany(convo);
      const reply = await this.aiService.generateResponse(convo.history, 150, company, convo.plan ?? null);
      convo.history.push({ role: 'assistant', content: reply });
      this.logger.debug(`[${callSid}] agent: ${reply}`);

      return this.synthesizeForTwilio(reply);
    } catch (err) {
      this.logger.error(`Turn failed for ${callSid}: ${err.message}`);
      return null;
    }
  }

  private async synthesizeForTwilio(text: string): Promise<Buffer | null> {
    const wav = await this.aiService.synthesizeSpeech(text);
    if (!wav || wav.length === 0) {
      this.logger.warn('TTS returned no audio (service down, or running without a model) - the caller will hear silence');
      return null;
    }

    const mulaw = wavToTwilioMuLaw(wav);
    if (!mulaw) {
      this.logger.warn('TTS returned audio we could not decode - skipping playback');
      return null;
    }
    return mulaw;
  }

  /**
   * Settle the call record. Safe to call more than once: Twilio's `stop` event
   * and the socket close handler can both fire for the same call.
   */
  async handleCallComplete(callSid: string, duration: number) {
    const convo = this.activeConversations.get(callSid);
    if (!convo || convo.finalised) {
      this.activeConversations.delete(callSid);
      return;
    }
    convo.finalised = true;

    // Fall back to wall-clock when Twilio does not send a duration (e.g. the
    // socket dropped), so the record is never left at zero seconds.
    const seconds = duration > 0 ? duration : Math.round((Date.now() - convo.startedAt) / 1000);

    try {
      const transcriptText = convo.history
        .map(m => (m.role === 'user' ? 'Lead' : 'Agent') + ': ' + m.content)
        .join('\n');

      // No caller turns means nobody actually engaged - record it as such rather
      // than sending an agent-only transcript to the qualifier.
      const spokeToUs = convo.history.some(m => m.role === 'user');
      const qualification = spokeToUs
        ? await this.aiService.qualifyLead(transcriptText)
        : { outcome: 'no-answer', score: 0, notes: 'No caller speech detected' };

      // Record what the campaign asked to capture (budget, appointment, ...).
      const insights = spokeToUs
        ? await this.extractInsights(convo.campaignId, transcriptText, await this.resolveCompany(convo))
        : null;

      await this.callRepo.update({ twilioCallSid: callSid }, {
        status: 'completed',
        durationSeconds: seconds,
        transcript: transcriptText || null,
        outcome: qualification.outcome,
        ...(insights ? { callData: insights.callData, summary: insights.summary } : {}),
      });

      if (convo.leadId) {
        // Same reasoning as the campaign lookup: a malformed leadId should not
        // stop us recording the call itself (updateLeadAfterCall never throws).
        await this.updateLeadAfterCall(convo.leadId, qualification.outcome || 'contacted', insights);
      }
    } catch (err) {
      this.logger.error(`Failed to finalise call ${callSid}: ${err.message}`);
    } finally {
      this.activeConversations.delete(callSid);
    }
  }

  /**
   * Twilio status webhook. This is the only thing that settles calls which never
   * reached the media stream at all — busy, no-answer, failed, voicemail.
   */
  async recordStatusCallback(callSid: string, status: string, durationSeconds?: number) {
    if (!callSid) return;

    const terminal = ['completed', 'busy', 'no-answer', 'failed', 'canceled'];
    if (!terminal.includes(status)) {
      await this.callRepo.update({ twilioCallSid: callSid }, { status });
      return;
    }

    this.pendingDials.delete(callSid);
    const call = await this.callRepo.findOne({ where: { twilioCallSid: callSid } });
    if (!call) return;

    // A call the media stream already finalised keeps its richer outcome.
    if (call.status === 'completed' && call.outcome) return;

    await this.callRepo.update({ twilioCallSid: callSid }, {
      status: status === 'completed' ? 'completed' : status,
      durationSeconds: durationSeconds ?? call.durationSeconds,
      outcome: call.outcome ?? (status === 'completed' ? 'contacted' : status),
    });

    if (call.leadId && !call.outcome && status !== 'completed') {
      await this.leadRepo.update(call.leadId, { status });
    }
  }

  /** Calls on the line plus calls still ringing — what the concurrency ceiling counts. */
  getActiveCallCount(): number {
    const now = Date.now();
    for (const [id, placedAt] of this.pendingDials) {
      if (now - placedAt > PENDING_DIAL_TTL_MS) {
        this.pendingDials.delete(id);
        this.asteriskCalls.delete(id); // the DB record still answers asteriskCallInfo
      }
    }
    return this.activeConversations.size + this.pendingDials.size;
  }

  async stopCampaign(campaignId: string) {
    // Remove only this campaign's pending jobs. The queue is shared by every
    // tenant, so pausing it would stall everyone else's calls too.
    const jobs = await this.callingQueue.getJobs(['waiting', 'delayed']);
    for (const job of jobs) {
      if (job.data?.campaignId === campaignId) await job.remove();
    }
  }
}

