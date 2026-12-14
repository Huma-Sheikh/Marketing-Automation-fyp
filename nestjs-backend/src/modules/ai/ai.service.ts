import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import * as FormData from 'form-data';
import {
  BusinessSearchQuery, CallExtraction, CallScript, CampaignContent, CampaignScript, ChatMessage, CollectField, LeadBrief,
  LeadQualification, LeadScoreFeatures, ScrapeOutcome, ServiceHealth,
} from './ai.types';

/**
 * Per-call budgets. The voice-path ones (stt, tts, chat, qualify, script) are
 * defaults only: the constructor overrides them from AI_TIMEOUT_*_MS, since a
 * CPU-only laptop or free host needs far more than a GPU box.
 */
const DEFAULT_TIMEOUT_MS = {
  stt: 20_000,
  tts: 20_000,
  chat: 20_000,
  qualify: 30_000,
  // Website research (5s) + waiting for the model behind live calls + generation.
  // Runs before a dial, never inside a live turn.
  script: 60_000,
  // The whole campaign script (longer generation; the wizard shows a spinner).
  campaignScript: 120_000,
  // Post-call extraction; runs after hang-up, never on the live path.
  extract: 60_000,
  scrape: 120_000,
  score: 5_000,
  businessSearch: 90_000, // free sources run in parallel, then website enrichment (~55s worst case)
  lookup: 5_000,
  health: 3_000,
};

const TIMEOUT_ENV: Partial<Record<keyof typeof DEFAULT_TIMEOUT_MS, string>> = {
  stt: 'AI_TIMEOUT_STT_MS',
  tts: 'AI_TIMEOUT_TTS_MS',
  chat: 'AI_TIMEOUT_CHAT_MS',
  qualify: 'AI_TIMEOUT_QUALIFY_MS',
  script: 'AI_TIMEOUT_SCRIPT_MS',
  campaignScript: 'AI_TIMEOUT_CAMPAIGN_SCRIPT_MS',
  extract: 'AI_TIMEOUT_EXTRACT_MS',
};

const NEUTRAL_LEAD_SCORE = 50;
const CHAT_RETRY_REPLY = 'I apologize, I had trouble responding. Could you repeat that?';
const CHAT_FAILURE_REPLY = 'I apologize, I had a technical difficulty. Can I call you back?';

/**
 * HTTP client for the four Python AI services (STT/TTS, leads, business, LLM).
 *
 * Every method degrades instead of throwing: a missing model or a service that
 * is down must never take a live call or a campaign with it. Failures are
 * logged with the service name so they are visible, and callers get a neutral
 * fallback (empty transcript, silence, neutral score, a polite reply).
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly urls: { stt: string; tts: string; leads: string; business: string; llm: string };

  private readonly timeouts: Record<keyof typeof DEFAULT_TIMEOUT_MS, number>;

  constructor(config: ConfigService) {
    this.timeouts = { ...DEFAULT_TIMEOUT_MS };
    for (const [key, env] of Object.entries(TIMEOUT_ENV)) {
      const value = Number(config.get(env));
      if (Number.isFinite(value) && value > 0) this.timeouts[key as keyof typeof DEFAULT_TIMEOUT_MS] = value;
    }
    this.urls = {
      stt: config.get('STT_SERVICE_URL', 'http://localhost:8001'),
      tts: config.get('TTS_SERVICE_URL', 'http://localhost:8001'),
      leads: config.get('LEADS_SERVICE_URL', 'http://localhost:8002'),
      business: config.get('BUSINESS_SERVICE_URL', 'http://localhost:8003'),
      llm: config.get('LLM_SERVICE_URL', 'http://localhost:8004'),
    };
  }

  // ── Speech ──────────────────────────────────────────────────────────────────

  async transcribeAudio(audioBuffer: Buffer, language = 'en'): Promise<string> {
    try {
      const form = new FormData();
      form.append('audio', audioBuffer, { filename: 'audio.wav', contentType: 'audio/wav' });
      form.append('language', language);
      const response = await axios.post(`${this.urls.stt}/stt`, form, {
        headers: form.getHeaders(), timeout: this.timeouts.stt,
      });
      return response.data.text || '';
    } catch (err) {
      this.logger.warn('STT error: ' + err.message);
      return '';
    }
  }

  /** WAV bytes, or an empty buffer on failure (the caller then plays silence). */
  async synthesizeSpeech(text: string, language = 'en'): Promise<Buffer> {
    try {
      const response = await axios.post(
        `${this.urls.tts}/tts`,
        { text, language },
        { responseType: 'arraybuffer', timeout: this.timeouts.tts },
      );
      return Buffer.from(response.data);
    } catch (err) {
      this.logger.warn('TTS error: ' + err.message);
      return Buffer.alloc(0);
    }
  }

  // ── Leads ───────────────────────────────────────────────────────────────────

  /**
   * Leads from leads-service plus its `mode` ("live" = real-time web data,
   * "demo" = labelled sample rows) and an explanatory `message` when empty.
   */
  async scrapeLeads(platform: string, query: string, maxResults = 100): Promise<ScrapeOutcome> {
    try {
      const response = await axios.post(`${this.urls.leads}/scrape`,
        { platform, query, max_results: maxResults }, { timeout: this.timeouts.scrape });
      const data = response.data || {};
      return { leads: data.leads || [], mode: data.mode || 'unknown', message: data.message || '' };
    } catch (err) {
      this.logger.warn('Lead scraper error: ' + err.message);
      return { leads: [], mode: 'unavailable', message: 'Leads service unavailable' };
    }
  }

  /** 0-100 from the XGBoost scorer; a neutral 50 when the service is unavailable. */
  async scoreLead(features: LeadScoreFeatures): Promise<number> {
    try {
      const response = await axios.post(`${this.urls.leads}/score`, features, { timeout: this.timeouts.score });
      const score = response.data?.score;
      return typeof score === 'number' ? score : NEUTRAL_LEAD_SCORE;
    } catch (err) {
      this.logger.warn('Lead scoring failed, using neutral score: ' + err.message);
      return NEUTRAL_LEAD_SCORE;
    }
  }

  // ── Business search ─────────────────────────────────────────────────────────

  /**
   * `endpoint` selects between the plain search and the find-opportunities
   * variant, which sorts worst-rated first and attaches an outreach script.
   */
  async searchBusinesses(query: BusinessSearchQuery, endpoint: 'search' | 'find-opportunities' = 'search') {
    try {
      const response = await axios.post(`${this.urls.business}/${endpoint}`, query, { timeout: this.timeouts.businessSearch });
      return response.data;
    } catch (err) {
      this.logger.warn('Business search error: ' + err.message);
      return { businesses: [], total: 0, source: 'unavailable', is_demo: false, error: 'Business service unavailable' };
    }
  }

  /** Region presets the business service supports (for the UI picker). */
  async getBusinessRegions(): Promise<any[]> {
    try {
      const response = await axios.get(`${this.urls.business}/regions`, { timeout: this.timeouts.lookup });
      return response.data.regions || [];
    } catch (err) {
      this.logger.warn('Region list unavailable: ' + err.message);
      return [];
    }
  }

  // ── Conversation ────────────────────────────────────────────────────────────

  /**
   * The agent's next line.
   *
   * @param company Per-tenant facts the agent may state, from the caller's
   *   onboarding profile. Omitted/null keeps the generic script. One shared
   *   model serves every tenant this way: a fine-tune per customer would be a
   *   ~1GB model each, rebuilt whenever they edited their own data.
   */
  async generateResponse(
    history: ChatMessage[],
    maxTokens = 150,
    company?: Record<string, any> | null,
    callPlan?: CallScript | null,
  ): Promise<string> {
    try {
      const response = await axios.post(`${this.urls.llm}/chat`,
        {
          conversation_history: history,
          max_tokens: maxTokens,
          ...(company ? { company } : {}),
          ...(callPlan ? { call_plan: callPlan } : {}),
        }, { timeout: this.timeouts.chat });
      return response.data.response || CHAT_RETRY_REPLY;
    } catch (err) {
      this.logger.warn('LLM chat error: ' + err?.message);
      return CHAT_FAILURE_REPLY;
    }
  }

  /**
   * Research one lead and have the LLM write the plan for calling them.
   * Null when the service is unavailable — the call then goes ahead on the
   * profile alone rather than not at all.
   */
  async generateCallScript(
    company: Record<string, any> | null,
    lead: LeadBrief,
    researchWebsite = true,
    baseScript?: CampaignScript | null,
  ): Promise<CallScript | null> {
    try {
      const response = await axios.post(`${this.urls.llm}/script`,
        {
          lead,
          research_website: researchWebsite,
          ...(company ? { company } : {}),
          ...(baseScript ? { base_script: baseScript } : {}),
        },
        { timeout: this.timeouts.script });
      const script = response.data;
      return script && typeof script === 'object' && script.opening ? script : null;
    } catch (err) {
      this.logger.warn('LLM script error: ' + err?.message);
      return null;
    }
  }

  /**
   * The campaign-wide script written from the onboarding profile, including
   * the fields to record per call. Null when the LLM service is unavailable.
   */
  async generateCampaignScript(company: Record<string, any> | null): Promise<CampaignScript | null> {
    try {
      const response = await axios.post(`${this.urls.llm}/campaign-script`,
        company ? { company } : {}, { timeout: this.timeouts.campaignScript });
      const script = response.data;
      return script && typeof script === 'object' && script.opening ? script : null;
    } catch (err) {
      this.logger.warn('LLM campaign-script error: ' + err?.message);
      return null;
    }
  }

  /**
   * Drafts for each selected channel, each in its own format (call script,
   * email subject/body, SMS text). Null when the LLM service is unavailable.
   */
  async generateCampaignContent(
    company: Record<string, any> | null, channels: string[],
  ): Promise<CampaignContent | null> {
    try {
      const response = await axios.post(`${this.urls.llm}/campaign-content`,
        { channels, ...(company ? { company } : {}) }, { timeout: this.timeouts.campaignScript });
      const data = response.data;
      return data && typeof data === 'object' && Object.keys(data).length ? data : null;
    } catch (err) {
      this.logger.warn('LLM campaign-content error: ' + err?.message);
      return null;
    }
  }

  /** Fill `fields` from a finished call's transcript. Null when the LLM service is unavailable. */
  async extractCallData(
    transcript: string, fields: CollectField[], company?: Record<string, any> | null,
  ): Promise<CallExtraction | null> {
    try {
      const response = await axios.post(`${this.urls.llm}/extract`,
        { transcript, fields, ...(company ? { company } : {}) }, { timeout: this.timeouts.extract });
      const data = response.data;
      return data && typeof data === 'object' && data.values ? data : null;
    } catch (err) {
      this.logger.warn('LLM extract error: ' + err?.message);
      return null;
    }
  }

  async qualifyLead(transcript: string): Promise<LeadQualification> {
    try {
      const response = await axios.post(`${this.urls.llm}/qualify`, { transcript }, { timeout: this.timeouts.qualify });
      return response.data;
    } catch (err) {
      this.logger.warn('LLM qualify error: ' + err?.message);
      return { outcome: 'contacted', score: NEUTRAL_LEAD_SCORE, notes: 'auto-qualified' };
    }
  }

  // ── Health ──────────────────────────────────────────────────────────────────

  /** Reachability of each Python service, checked in parallel. */
  async checkHealth(): Promise<Record<string, ServiceHealth>> {
    const services: Array<[string, string]> = [
      ['STT/TTS', `${this.urls.stt}/health`],
      ['Leads', `${this.urls.leads}/health`],
      ['Business', `${this.urls.business}/health`],
      ['LLM', `${this.urls.llm}/health`],
    ];
    const results = await Promise.all(services.map(([, url]) =>
      axios.get(url, { timeout: this.timeouts.health }).then(
        (): ServiceHealth => 'healthy',
        (): ServiceHealth => 'unavailable',
      ),
    ));
    return Object.fromEntries(services.map(([name], i) => [name, results[i]]));
  }
}
