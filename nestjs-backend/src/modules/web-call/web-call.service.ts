import { HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomBytes, randomUUID } from 'crypto';
import { Campaign } from '../../database/entities/campaign.entity';
import { Lead } from '../../database/entities/lead.entity';
import { AiService } from '../ai/ai.service';
import { CallScript, CampaignScript, CollectField } from '../ai/ai.types';
import { CallingService } from '../calling/calling.service';
import { CampaignSettings } from '../campaigns/campaign.types';
import { STT_SAMPLE_RATE, pcmToWav } from '../calling/audio/codec';
import { renderTemplate } from '../../common/utils/template.util';
import { CreateWebCallDto } from './dto/create-web-call.dto';
import {
  WebCallConversation, WebCallReport, WebCallSessionInfo, WebCallSetup,
} from './web-call.types';

/** WebSocket path, under the API prefix so existing /api proxies (nginx, Caddy, Next) carry it. */
export const WEB_CALL_WS_PATH = '/api/web-call/ws';

/** A ticket not redeemed by a socket within this window is discarded. */
const TICKET_TTL_MS = 60_000;
/** Hard cap on one test call, so a forgotten tab does not burn STT/LLM/TTS forever. */
export const WEB_CALL_MAX_DURATION_MS = 10 * 60_000;
/** Concurrent test calls (live + not yet connected) one tenant may hold. */
const MAX_CALLS_PER_USER = 2;

/** Same fallback opener as a real phone call (CallingService.buildGreeting). */
const DEFAULT_GREETING = 'Hello! Thanks for taking my call. Do you have a quick moment?';

/**
 * Placeholder values used when the test call is not made "as" a specific
 * lead. The dialler fills these per lead; here they read naturally aloud.
 */
const SAMPLE_LEAD_VALUES = { firstName: 'there', lastName: '', company: 'your company' };

/** One finished turn: what the browser should show and play. */
export interface WebCallTurn {
  userText: string;
  replyText: string;
  /** The agent's reply as WAV, or null when TTS produced no audio. */
  audio: Buffer | null;
}

/**
 * Browser test calls ("web calls"): talk to a campaign's AI agent through the
 * microphone and hear exactly what a lead would hear on the phone.
 *
 * It deliberately follows the real call path — the same script preparation
 * (CallingService.prepareCallScript), greeting priority, sales profile and
 * the same STT → LLM → TTS services — but it never dials, creates no Call
 * record and never changes a lead, so testing costs no telephony minutes
 * and leaves no trace in campaign stats.
 */
@Injectable()
export class WebCallService {
  private readonly logger = new Logger(WebCallService.name);
  private readonly tickets = new Map<string, { setup: WebCallSetup; expiresAt: number }>();
  private readonly calls = new Map<string, WebCallConversation>();

  constructor(
    @InjectRepository(Campaign) private readonly campaignRepo: Repository<Campaign>,
    @InjectRepository(Lead) private readonly leadRepo: Repository<Lead>,
    private readonly callingService: CallingService,
    private readonly aiService: AiService,
  ) {}

  // ── Session setup (REST) ───────────────────────────────────────────────────

  /** Prepare a test call and hand back a single-use ticket for the WebSocket. */
  async createSession(userId: string, dto: CreateWebCallDto): Promise<WebCallSessionInfo> {
    this.pruneTickets();
    if (this.countForUser(userId) >= MAX_CALLS_PER_USER) {
      throw new HttpException(
        `You already have ${MAX_CALLS_PER_USER} test calls open. End one before starting another.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const setup = await this.prepare(userId, dto);
    const ticket = randomBytes(24).toString('base64url');
    this.tickets.set(ticket, { setup, expiresAt: Date.now() + TICKET_TTL_MS });

    return {
      ticket,
      wsPath: WEB_CALL_WS_PATH,
      expiresInSeconds: TICKET_TTL_MS / 1000,
      campaignName: setup.campaignName,
      leadName: setup.leadName,
      greeting: setup.greeting,
      hasScript: !!setup.plan,
      maxDurationSeconds: WEB_CALL_MAX_DURATION_MS / 1000,
    };
  }

  /** Resolve campaign, lead, script, profile and greeting the way a real dial does. */
  async prepare(userId: string, dto: CreateWebCallDto): Promise<WebCallSetup> {
    let campaign: Campaign | null = null;
    if (dto.campaignId) {
      campaign = await this.campaignRepo.findOne({ where: { id: dto.campaignId, userId } });
      if (!campaign) throw new NotFoundException('Campaign not found');
    }
    const saved = (campaign?.settings ?? {}) as CampaignSettings;
    // An unsaved script from the wizard wins over the stored one, so the user
    // hears their latest edits before creating the campaign.
    const baseScript: CampaignScript | null = WebCallService.asObject(dto.callScript)
      ?? WebCallService.asObject(saved.callScript);
    const settings: CampaignSettings = { ...saved, ...(baseScript ? { callScript: baseScript } : {}) };

    let lead: Lead | null = null;
    let plan: CallScript | null = null;
    if (dto.leadId) {
      lead = await this.leadRepo.findOne({ where: { id: dto.leadId, userId } });
      if (!lead) throw new NotFoundException('Lead not found');
      // Exactly what the dial job does just before placing the call.
      plan = await this.callingService.prepareCallScript(userId, lead.id, settings);
    }
    if (!plan && baseScript) plan = WebCallService.sampleScript(baseScript);

    const company = await this.callingService.companyFor(userId, settings);

    // Same priority as CallingService.buildGreeting: explicit campaign greeting,
    // then the script's opener, then the neutral default.
    let greeting = DEFAULT_GREETING;
    if (plan?.opening?.trim()) greeting = plan.opening.trim();
    if (typeof settings.greeting === 'string' && settings.greeting.trim()) greeting = settings.greeting.trim();

    const fields = Array.isArray(baseScript?.collect_fields) ? baseScript.collect_fields : [];

    return {
      userId,
      campaignId: campaign?.id ?? null,
      campaignName: campaign?.name ?? null,
      leadId: lead?.id ?? null,
      leadName: lead ? (`${lead.firstName || ''} ${lead.lastName || ''}`.trim() || lead.company || 'Lead') : null,
      company,
      plan,
      greeting,
      collectFields: fields.filter((f: CollectField) => f && f.key && f.label),
    };
  }

  /** The campaign script with {{firstName}}/{{company}} filled with neutral sample values. */
  static sampleScript(script: CampaignScript): CallScript {
    const fill = (text?: string) => (typeof text === 'string' ? renderTemplate(text, SAMPLE_LEAD_VALUES) : text);
    const { collect_fields, provider: _provider, ...rest } = script;
    return {
      ...rest,
      opening: fill(script.opening),
      closing: fill(script.closing),
      ...(Array.isArray(collect_fields) ? { collect: collect_fields.map(f => f.label).filter(Boolean) } : {}),
    };
  }

  private static asObject<T>(value: T | null | undefined): T | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  // ── Live call (WebSocket) ──────────────────────────────────────────────────

  /** Exchange a ticket for a live conversation. Null for an unknown, used or expired ticket. */
  redeemTicket(ticket: string | null | undefined): WebCallConversation | null {
    if (!ticket) return null;
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket); // single use, whatever happens next
    if (!entry || entry.expiresAt < Date.now()) return null;

    const convo: WebCallConversation = {
      ...entry.setup,
      id: randomUUID(),
      history: [],
      startedAt: Date.now(),
    };
    this.calls.set(convo.id, convo);
    this.logger.log(`Web call ${convo.id} started (campaign ${convo.campaignId ?? 'none'}, lead ${convo.leadId ?? 'none'})`);
    return convo;
  }

  /** The opening line: recorded in the history and synthesised. */
  async greet(callId: string): Promise<{ text: string; audio: Buffer | null } | null> {
    const convo = this.calls.get(callId);
    if (!convo) return null;
    convo.history.push({ role: 'assistant', content: convo.greeting });
    return { text: convo.greeting, audio: await this.speak(convo.greeting) };
  }

  /**
   * One caller turn: 16 kHz PCM in, the agent's reply out. Null when nothing
   * intelligible was said (the agent then stays quiet, as on the phone).
   */
  async handleUtterance(callId: string, pcm16k: Int16Array): Promise<WebCallTurn | null> {
    const convo = this.calls.get(callId);
    if (!convo) return null;
    try {
      const transcript = await this.aiService.transcribeAudio(pcmToWav(pcm16k, STT_SAMPLE_RATE));
      if (!transcript || transcript.trim().length < 2) return null;
      const userText = transcript.trim();
      convo.history.push({ role: 'user', content: userText });

      const replyText = await this.aiService.generateResponse(convo.history, 150, convo.company, convo.plan);
      convo.history.push({ role: 'assistant', content: replyText });
      return { userText, replyText, audio: await this.speak(replyText) };
    } catch (err) {
      this.logger.error(`Web call turn failed for ${callId}: ${err.message}`);
      return null;
    }
  }

  private async speak(text: string): Promise<Buffer | null> {
    try {
      const wav = await this.aiService.synthesizeSpeech(text);
      return wav && wav.length > 44 ? wav : null;
    } catch (err) {
      this.logger.warn(`Web call TTS failed: ${err.message}`);
      return null;
    }
  }

  /**
   * End the call and report what the campaign would have recorded: the
   * qualification outcome plus its collect fields. Nothing is saved.
   * Safe to call twice; the second call returns null.
   */
  async finish(callId: string): Promise<WebCallReport | null> {
    const convo = this.calls.get(callId);
    if (!convo) return null;
    this.calls.delete(callId);

    const durationSeconds = Math.round((Date.now() - convo.startedAt) / 1000);
    const spoke = convo.history.some(m => m.role === 'user');
    const emptyData = convo.collectFields.map(f => ({ key: f.key, label: f.label, value: null }));
    if (!spoke) {
      return { durationSeconds, outcome: 'no-answer', score: 0, summary: 'No caller speech detected.', data: emptyData };
    }

    const transcript = convo.history
      .map(m => (m.role === 'user' ? 'Lead' : 'Agent') + ': ' + m.content)
      .join('\n');
    const [qualification, extraction] = await Promise.all([
      this.aiService.qualifyLead(transcript).catch(() => null),
      this.aiService.extractCallData(transcript, convo.collectFields, convo.company).catch(() => null),
    ]);

    return {
      durationSeconds,
      outcome: qualification?.outcome ?? null,
      score: typeof qualification?.score === 'number' ? qualification.score : null,
      summary: extraction?.summary || qualification?.notes || null,
      data: convo.collectFields.map(f => ({ key: f.key, label: f.label, value: extraction?.values?.[f.key] ?? null })),
    };
  }

  /** Drop a call without a report (socket vanished). */
  discard(callId: string) {
    this.calls.delete(callId);
  }

  getActiveCount(): number {
    return this.calls.size;
  }

  private countForUser(userId: string): number {
    let n = 0;
    for (const c of this.calls.values()) if (c.userId === userId) n++;
    for (const t of this.tickets.values()) if (t.setup.userId === userId) n++;
    return n;
  }

  private pruneTickets() {
    const now = Date.now();
    for (const [key, t] of this.tickets) if (t.expiresAt < now) this.tickets.delete(key);
  }
}
