import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import axios from 'axios';
import { PhoneNumber } from '../../database/entities/phone-number.entity';
import { CredentialCipher } from './credential-cipher';
import {
  CARRIERS, PROVIDERS, ProviderId, SMS_CAPABLE_PROVIDERS, TELNYX_API_BASE, VAPI_API_BASE,
  createTwilioClient, findCarrier, findProvider, isValidAsteriskDialString, normalisePhoneNumber,
} from './providers';

export interface PhoneNumberInput {
  label?: string;
  carrier?: string;
  provider?: string;
  number?: string;
  credentials?: Record<string, unknown>;
}

/** Everything the dialler needs to place one call from a tenant's number. */
export type DialRoute =
  | {
      provider: 'twilio' | 'sip_trunk';
      phoneNumberId: string;
      from: string;
      /** Absent = use the platform's Twilio account. */
      accountSid?: string;
      authToken?: string;
      byocTrunkSid?: string;
    }
  | {
      provider: 'telnyx';
      phoneNumberId: string;
      from: string;
      apiKey: string;
      connectionId: string;
    }
  | {
      provider: 'vapi';
      phoneNumberId: string;
      from: string;
      apiKey: string;
      vapiPhoneNumberId: string;
      assistantId: string;
    }
  | {
      provider: 'asterisk';
      phoneNumberId: string;
      from: string;
      /** e.g. PJSIP/{national}@gsm-gateway — filled with the lead's number per call. */
      dialString: string;
      ari: AsteriskAri;
    };

/** Everything the SMS sender needs to text from a tenant's number (see resolveSmsRoute). */
export type SmsRoute =
  | {
      /** Twilio numbers and BYOC trunks: both live on a Twilio account. */
      provider: 'twilio';
      phoneNumberId: string;
      from: string;
      /** Absent = the platform's Twilio account. */
      accountSid?: string;
      authToken?: string;
      /** When set, Twilio picks the sender from this service instead of `from`. */
      messagingServiceSid?: string;
    }
  | {
      provider: 'telnyx';
      phoneNumberId: string;
      from: string;
      apiKey: string;
      /** When set, Telnyx sends from this profile's number pool instead of `from`. */
      messagingProfileId?: string;
    };

/** How the backend reaches an Asterisk REST Interface (tenant's own, else the platform's). */
export interface AsteriskAri {
  url: string;
  username: string;
  password: string;
}

const MAX_CREDENTIAL_LENGTH = 512;

/** What the settings page shows after "Send code" on a number the tenant owns. */
export interface OwnNumberChallenge {
  method: 'call' | 'sms';
  /** Twilio only: the code the owner types on the keypad when Twilio rings them. */
  code?: string;
  message: string;
}

@Injectable()
export class PhoneNumbersService {
  private readonly logger = new Logger(PhoneNumbersService.name);
  private readonly cipher: CredentialCipher;

  constructor(
    @InjectRepository(PhoneNumber) private repo: Repository<PhoneNumber>,
    private config: ConfigService,
  ) {
    this.cipher = new CredentialCipher(
      config.get('CREDENTIALS_ENCRYPTION_KEY') || config.get('JWT_SECRET', ''),
    );
  }

  getCatalogue() {
    const base = this.config.get('BASE_URL', 'http://localhost:3001').replace(/\/+$/, '');
    return {
      carriers: CARRIERS,
      providers: Object.values(PROVIDERS),
      vapiWebhookUrl: `${base}/api/vapi/webhook`,
    };
  }

  // ── CRUD ──────────────────────────────────────────────────────────────────

  async list(userId: string) {
    const rows = await this.repo.find({ where: { userId }, order: { isDefault: 'DESC', createdAt: 'ASC' } });
    return rows.map(r => this.toPublic(r));
  }

  async create(userId: string, input: PhoneNumberInput) {
    const carrier = findCarrier(input.carrier ?? '');
    if (!carrier) throw new BadRequestException(`Unknown carrier "${input.carrier}"`);
    const provider = findProvider(input.provider ?? '');
    if (!provider || !carrier.providers.includes(provider.id)) {
      throw new BadRequestException(`${carrier.label} numbers can be connected via: ${carrier.providers.join(', ')}`);
    }
    const number = this.parseNumber(input.number);
    const credentials = this.cleanCredentials(provider.id, input.credentials, {});

    await this.assertNumberFree(userId, number);
    const hasDefault = await this.repo.count({ where: { userId, isDefault: true } });

    const row = await this.repo.save(this.repo.create({
      userId,
      label: this.cleanLabel(input.label),
      carrier: carrier.id,
      provider: provider.id,
      number,
      credentials: this.cipher.encrypt(credentials),
      status: 'pending',
      // The first number a tenant attaches is the one their campaigns dial from.
      isDefault: hasDefault === 0,
    }));
    return this.runVerification(row);
  }

  /**
   * Credential fields left blank keep their stored value, so the form can show
   * masked secrets without ever round-tripping the real ones.
   */
  async update(userId: string, id: string, input: PhoneNumberInput) {
    const row = await this.findOwned(userId, id);
    if (input.provider && input.provider !== row.provider) {
      throw new BadRequestException('The connection type cannot be changed — remove the number and attach it again');
    }

    let reverify = false;
    if (input.label !== undefined) row.label = this.cleanLabel(input.label);
    if (input.number !== undefined) {
      const number = this.parseNumber(input.number);
      if (number !== row.number) {
        await this.assertNumberFree(userId, number);
        row.number = number;
        reverify = true;
      }
    }
    if (input.credentials !== undefined) {
      const existing = this.safeDecrypt(row) ?? {};
      row.credentials = this.cipher.encrypt(
        this.cleanCredentials(row.provider as ProviderId, input.credentials, existing),
      );
      reverify = true;
    }

    const saved = await this.repo.save(row);
    return reverify ? this.runVerification(saved) : this.toPublic(saved);
  }

  async remove(userId: string, id: string) {
    const row = await this.findOwned(userId, id);
    await this.repo.delete({ id: row.id, userId });
    if (row.isDefault) {
      const next = await this.repo.findOne({ where: { userId, status: 'verified' }, order: { createdAt: 'ASC' } });
      if (next) await this.repo.update({ id: next.id, userId }, { isDefault: true });
    }
    return { deleted: true };
  }

  async setDefault(userId: string, id: string) {
    const row = await this.findOwned(userId, id);
    if (row.status !== 'verified') throw new BadRequestException('Only a verified number can be the default');
    await this.repo.update({ userId, isDefault: true }, { isDefault: false });
    await this.repo.update({ id: row.id, userId }, { isDefault: true });
    return this.toPublic({ ...row, isDefault: true });
  }

  async verify(userId: string, id: string) {
    return this.runVerification(await this.findOwned(userId, id));
  }

  // ── Used by the dialler ───────────────────────────────────────────────────

  /**
   * The route one call should take.
   *
   * An explicit phoneNumberId (a campaign's choice) must belong to the tenant
   * and be verified, otherwise this throws — a campaign pinned to a number must
   * never silently fall back to a different caller ID. With no id, the tenant's
   * default number is used; null means "no number attached, use the platform's".
   */
  async resolveDialRoute(userId: string, phoneNumberId?: string | null): Promise<DialRoute | null> {
    const found = await this.findCampaignNumber(userId, phoneNumberId);
    if (!found) return null;
    const { row, creds } = found;

    if (row.provider === 'telnyx') {
      return {
        provider: 'telnyx', phoneNumberId: row.id, from: row.number,
        apiKey: creds.apiKey, connectionId: creds.connectionId,
      };
    }
    if (row.provider === 'vapi') {
      return {
        provider: 'vapi', phoneNumberId: row.id, from: row.number,
        apiKey: creds.apiKey, vapiPhoneNumberId: creds.phoneNumberId, assistantId: creds.assistantId,
      };
    }
    if (row.provider === 'asterisk') {
      const ari = this.ariFor(creds);
      if (!ari) {
        throw new BadRequestException(`No Asterisk configured for ${row.number} — enter the ARI URL in Settings or set ASTERISK_ARI_URL`);
      }
      return { provider: 'asterisk', phoneNumberId: row.id, from: row.number, dialString: creds.dialString, ari };
    }
    return {
      provider: row.provider as 'twilio' | 'sip_trunk',
      phoneNumberId: row.id,
      from: row.number,
      accountSid: creds.accountSid || undefined,
      authToken: creds.authToken || undefined,
      byocTrunkSid: creds.byocTrunkSid || undefined,
    };
  }

  /**
   * How a campaign's SMS go out: on the same number and provider account the
   * campaign calls from, so a tenant who connected Telnyx or Twilio for calls
   * does not also need the platform's Twilio keys for texts.
   *
   * Same selection rules as resolveDialRoute (explicit id must be verified,
   * else the tenant default). Returns `route: null` when the platform's own
   * Twilio should send instead — no number attached, or a provider that cannot
   * text (Asterisk, Vapi) — with `reason` saying why.
   */
  async resolveSmsRoute(userId: string, phoneNumberId?: string | null): Promise<{ route: SmsRoute | null; reason: string }> {
    const found = await this.findCampaignNumber(userId, phoneNumberId);
    if (!found) return { route: null, reason: 'No number of yours is attached' };
    const { row, creds } = found;

    if (!SMS_CAPABLE_PROVIDERS.includes(row.provider as ProviderId)) {
      const name = row.provider === 'asterisk' ? 'Asterisk' : row.provider === 'vapi' ? 'Vapi' : row.provider;
      return { route: null, reason: `${row.number} is connected through ${name}, which cannot send SMS` };
    }
    if (row.provider === 'telnyx') {
      return {
        route: {
          provider: 'telnyx', phoneNumberId: row.id, from: row.number,
          apiKey: creds.apiKey, messagingProfileId: creds.messagingProfileId || undefined,
        },
        reason: '',
      };
    }
    return {
      route: {
        provider: 'twilio', phoneNumberId: row.id, from: row.number,
        accountSid: creds.accountSid || undefined,
        authToken: creds.authToken || undefined,
        messagingServiceSid: creds.messagingServiceSid || undefined,
      },
      reason: '',
    };
  }

  /**
   * The number a campaign sends from: the explicit pick (must belong to the
   * tenant and be verified — never silently swapped for another caller ID),
   * else the tenant's verified default, else null.
   */
  private async findCampaignNumber(userId: string, phoneNumberId?: string | null) {
    let row: PhoneNumber | null;
    if (phoneNumberId) {
      row = await this.repo.findOne({ where: { id: phoneNumberId, userId } });
      if (!row) throw new NotFoundException('The phone number selected for this campaign no longer exists');
      if (row.status !== 'verified') {
        throw new BadRequestException(`Phone number ${row.number} is not verified — re-verify it in Settings`);
      }
    } else {
      row = await this.repo.findOne({ where: { userId, isDefault: true, status: 'verified' } });
      if (!row) return null;
    }

    const creds = this.safeDecrypt(row);
    if (!creds) {
      throw new BadRequestException(`Stored credentials for ${row.number} can no longer be read — re-enter them in Settings`);
    }
    return { row, creds };
  }

  /**
   * The Twilio auth token that signs webhooks for calls on this number: the
   * tenant's own account when they attached one, else null (= the platform's).
   */
  async getTwilioAuthToken(phoneNumberId: string): Promise<string | null> {
    const row = await this.repo.findOne({ where: { id: phoneNumberId } });
    if (!row || (row.provider !== 'twilio' && row.provider !== 'sip_trunk')) return null;
    return this.safeDecrypt(row)?.authToken || null;
  }

  /** The tenant's Telnyx Ed25519 public key (base64), or null when they did not give one. */
  async getTelnyxPublicKey(phoneNumberId: string): Promise<string | null> {
    const row = await this.repo.findOne({ where: { id: phoneNumberId } });
    if (!row || row.provider !== 'telnyx') return null;
    return this.safeDecrypt(row)?.publicKey || null;
  }

  // ── Own-number verification (Jazz/Zong/... SIM as caller ID) ──────────────

  /**
   * Starts verifying a number the tenant already owns, from inside the app.
   * Twilio phones the number and the owner types the 6-digit code returned
   * here; Telnyx texts a code that the owner sends back via confirmOwnNumber.
   */
  async startOwnNumberVerification(userId: string, id: string, method?: 'sms' | 'call'): Promise<OwnNumberChallenge> {
    const row = await this.findOwned(userId, id);
    const creds = this.safeDecrypt(row);
    if (!creds) throw new BadRequestException('Stored credentials can no longer be read — re-enter them');

    try {
      if (row.provider === 'twilio') {
        const client = this.twilioClientFor(creds);
        if (!client) throw new BadRequestException('No Twilio account configured — enter your Account SID and Auth Token first');
        const request = await client.validationRequests.create({
          phoneNumber: row.number,
          friendlyName: (row.label || `Caller ID ${row.number}`).slice(0, 64),
        });
        return {
          method: 'call',
          code: String(request.validationCode),
          message: `Twilio is calling ${row.number} now. Answer it and type ${request.validationCode} on the keypad, then press "I entered the code".`,
        };
      }
      if (row.provider === 'telnyx') {
        const how = method === 'call' ? 'call' : 'sms';
        await axios.post(
          `${TELNYX_API_BASE}/verified_numbers`,
          { phone_number: row.number, verification_method: how },
          { headers: { Authorization: `Bearer ${creds.apiKey}` }, timeout: 15_000 },
        );
        return {
          method: how,
          message: how === 'sms'
            ? `Telnyx has texted a code to ${row.number}. Enter it below.`
            : `Telnyx is calling ${row.number} with a code. Enter it below.`,
        };
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(this.describeProviderError(err));
    }
    throw new BadRequestException('This connection type is verified with its provider credentials, not a code');
  }

  /** Finishes own-number verification, then re-runs the normal provider check. */
  async confirmOwnNumber(userId: string, id: string, code?: string) {
    const row = await this.findOwned(userId, id);
    if (row.provider === 'telnyx') {
      const clean = String(code ?? '').replace(/\D/g, '');
      if (!clean) throw new BadRequestException('Enter the code Telnyx sent you');
      const creds = this.safeDecrypt(row);
      if (!creds) throw new BadRequestException('Stored credentials can no longer be read — re-enter them');
      try {
        await axios.post(
          `${TELNYX_API_BASE}/verified_numbers/${encodeURIComponent(row.number)}/actions/verify`,
          { verification_code: clean },
          { headers: { Authorization: `Bearer ${creds.apiKey}` }, timeout: 15_000 },
        );
      } catch (err) {
        const status = err?.response?.status;
        throw new BadRequestException(
          status === 400 || status === 422
            ? 'That code was not accepted — check it, or press "Send code" again'
            : this.describeProviderError(err),
        );
      }
    }
    // Twilio has nothing to submit: the owner typed the code on the call.
    return this.runVerification(row);
  }

  /** The Vapi Server URL secret for a number, or null when none is configured. */
  async getVapiWebhookSecret(phoneNumberId: string): Promise<string | null> {
    const row = await this.repo.findOne({ where: { id: phoneNumberId } });
    if (!row || row.provider !== 'vapi') return null;
    return this.safeDecrypt(row)?.webhookSecret || null;
  }

  // ── Verification ──────────────────────────────────────────────────────────

  /** Checks the number against the provider and persists the result. Never throws. */
  private async runVerification(row: PhoneNumber) {
    let ok = false;
    let message: string;
    try {
      const creds = this.safeDecrypt(row);
      if (!creds) throw new Error('Stored credentials can no longer be read — re-enter them');
      ({ ok, message } = await this.checkWithProvider(row, creds));
    } catch (err) {
      message = this.describeProviderError(err);
    }

    row.status = ok ? 'verified' : 'failed';
    row.statusMessage = message;
    row.verifiedAt = ok ? new Date() : null;
    // A default that stops working must not stay the default: campaigns would
    // keep resolving to it and fail every dial.
    if (!ok && row.isDefault) row.isDefault = false;
    await this.repo.save(row);

    if (ok) {
      const hasDefault = await this.repo.count({ where: { userId: row.userId, isDefault: true } });
      if (!hasDefault) {
        await this.repo.update({ id: row.id, userId: row.userId }, { isDefault: true });
        row.isDefault = true;
      }
    }
    this.logger.log(`Phone number ${row.number} (${row.provider}) verification: ${row.status} — ${message}`);
    return this.toPublic(row);
  }

  private async checkWithProvider(row: PhoneNumber, creds: Record<string, string>): Promise<{ ok: boolean; message: string }> {
    if (row.provider === 'vapi') return this.checkVapi(row.number, creds);
    if (row.provider === 'telnyx') return this.checkTelnyx(row.number, creds);
    if (row.provider === 'asterisk') return this.checkAsterisk(creds);

    const client = this.twilioClientFor(creds);
    if (!client) {
      return { ok: false, message: "No Twilio account to verify against — enter your Account SID and Auth Token, or ask the platform admin to configure Twilio" };
    }

    if (row.provider === 'sip_trunk') {
      const trunk = await client.voice.v1.byocTrunks(creds.byocTrunkSid).fetch();
      return { ok: true, message: `BYOC trunk "${trunk.friendlyName || trunk.sid}" found. Calls leave through your carrier as ${row.number}.` };
    }

    const owned = await client.incomingPhoneNumbers.list({ phoneNumber: row.number, limit: 1 });
    if (owned.length) return { ok: true, message: 'Number found on the Twilio account.' };
    const callerIds = await client.outgoingCallerIds.list({ phoneNumber: row.number, limit: 1 });
    if (callerIds.length) return { ok: true, message: 'Verified caller ID on the Twilio account.' };
    return {
      ok: false,
      message: 'Not verified yet. If this is your own mobile/landline (Jazz, Zong, Telenor, Ufone, PTCL...), press "Send code": Twilio will call it and you type the code shown here. Otherwise buy the number on Twilio.',
    };
  }

  private async checkVapi(number: string, creds: Record<string, string>) {
    const headers = { Authorization: `Bearer ${creds.apiKey}` };
    const { data: vapiNumber } = await axios.get(
      `${VAPI_API_BASE}/phone-number/${encodeURIComponent(creds.phoneNumberId)}`, { headers, timeout: 10_000 },
    );
    if (vapiNumber?.number && normalisePhoneNumber(vapiNumber.number) !== number) {
      return { ok: false, message: `That Vapi phone number ID belongs to ${vapiNumber.number}, not ${number}.` };
    }
    const { data: assistant } = await axios.get(
      `${VAPI_API_BASE}/assistant/${encodeURIComponent(creds.assistantId)}`, { headers, timeout: 10_000 },
    );
    return { ok: true, message: `Vapi number and assistant "${assistant?.name || creds.assistantId}" found.` };
  }

  private async checkTelnyx(number: string, creds: Record<string, string>) {
    const headers = { Authorization: `Bearer ${creds.apiKey}` };
    // filter[phone_number] matches digits only; a leading + returns nothing.
    const digits = number.replace(/\D/g, '');
    const { data: owned } = await axios.get(`${TELNYX_API_BASE}/phone_numbers`, {
      headers, timeout: 10_000, params: { 'filter[phone_number]': digits, 'page[size]': 5 },
    });
    if ((owned?.data ?? []).some((n: any) => normalisePhoneNumber(n.phone_number) === number)) {
      return { ok: true, message: 'Number found on the Telnyx account.' };
    }
    const { data: verified } = await axios.get(`${TELNYX_API_BASE}/verified_numbers`, {
      headers, timeout: 10_000, params: { 'page[size]': 250 },
    });
    if ((verified?.data ?? []).some((n: any) => normalisePhoneNumber(n.phone_number) === number && n.verified_at)) {
      return { ok: true, message: 'Verified caller ID on the Telnyx account.' };
    }
    return {
      ok: false,
      message: 'Telnyx credentials work, but this number is not on the account yet. If it is your own mobile/landline, press "Send code" and enter the SMS code.',
    };
  }

  /**
   * Logs in to Asterisk's REST interface. Proves the backend can place calls
   * there; whether the gateway/trunk behind it is registered shows up on the
   * first test call (Asterisk reports it as a failed dial).
   */
  private async checkAsterisk(creds: Record<string, string>) {
    const ari = this.ariFor(creds);
    if (!ari) {
      return { ok: false, message: 'No Asterisk to verify against — enter the ARI URL, username and password, or set ASTERISK_ARI_URL in the backend .env' };
    }
    try {
      const { data } = await axios.get(`${ari.url}/ari/asterisk/info`, {
        auth: { username: ari.username, password: ari.password }, timeout: 10_000,
      });
      const version = data?.system?.version ? ` ${data.system.version}` : '';
      return {
        ok: true,
        message: `Connected to Asterisk${version}. Calls will dial ${creds.dialString}. Make sure the gateway/trunk shows "Avail" in "pjsip show endpoints".`,
      };
    } catch (err) {
      if (err?.response) throw err; // 401/404 → describeProviderError explains it
      return {
        ok: false,
        message: `Cannot reach Asterisk at ${ari.url} (${err.code || err.message}). Is it running (deploy/asterisk) and is http.conf bound to an address the backend can reach?`,
      };
    }
  }

  /** The tenant's own ARI login when they entered one, else the platform's from .env; null when neither. */
  private ariFor(creds: Record<string, string>): AsteriskAri | null {
    const url = (creds.ariUrl || this.config.get<string>('ASTERISK_ARI_URL', '') || '').replace(/\/+$/, '');
    if (!url) return null;
    const own = !!creds.ariUrl;
    return {
      url,
      username: (own ? creds.ariUsername : '') || this.config.get<string>('ASTERISK_ARI_USERNAME', 'ai-agent'),
      password: (own ? creds.ariPassword : '') || this.config.get<string>('ASTERISK_ARI_PASSWORD', ''),
    };
  }

  private twilioClientFor(creds: Record<string, string>) {
    return creds.accountSid
      ? createTwilioClient(creds.accountSid, creds.authToken)
      : createTwilioClient(this.config.get('TWILIO_ACCOUNT_SID'), this.config.get('TWILIO_AUTH_TOKEN'));
  }

  private describeProviderError(err: any): string {
    const status = err?.status ?? err?.response?.status;
    if (status === 401 || status === 403) return 'The provider rejected these credentials — check the SID/token or API key.';
    if (status === 404) return 'The provider could not find that ID — check the trunk, phone number or assistant ID.';
    const detail = err?.response?.data?.message ?? err?.message ?? String(err);
    return `Could not verify: ${Array.isArray(detail) ? detail.join('; ') : detail}`;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private async findOwned(userId: string, id: string) {
    // Scoped by userId so one tenant cannot touch another's numbers by guessing an id.
    const row = await this.repo.findOne({ where: { id, userId } });
    if (!row) throw new NotFoundException('Phone number not found');
    return row;
  }

  private async assertNumberFree(userId: string, number: string) {
    if (await this.repo.count({ where: { userId, number } })) {
      throw new ConflictException(`${number} is already attached`);
    }
  }

  private parseNumber(raw?: string) {
    const number = normalisePhoneNumber(raw ?? '');
    if (!number) {
      throw new BadRequestException('Enter the number in international format, e.g. +923001234567 (03001234567 also works for Pakistan)');
    }
    return number;
  }

  private cleanLabel(label?: string) {
    const trimmed = String(label ?? '').trim().slice(0, 60);
    return trimmed || null;
  }

  /** Keep only the provider's declared fields, merged over what is already stored. */
  private cleanCredentials(provider: ProviderId, input: Record<string, unknown> | undefined, existing: Record<string, string>) {
    const out: Record<string, string> = {};
    for (const field of PROVIDERS[provider].fields) {
      const value = typeof input?.[field.key] === 'string' ? (input[field.key] as string).trim() : '';
      if (value.length > MAX_CREDENTIAL_LENGTH) throw new BadRequestException(`${field.label} is too long`);
      const merged = value || existing[field.key] || '';
      if (merged) out[field.key] = merged;
      else if (field.required) throw new BadRequestException(`${field.label} is required`);
    }
    if (out.accountSid && !out.authToken) throw new BadRequestException('Twilio Auth Token is required with an Account SID');
    if (out.accountSid && !/^AC[0-9a-fA-F]{32}$/.test(out.accountSid)) {
      throw new BadRequestException('Twilio Account SID looks wrong — it starts with AC followed by 32 characters');
    }
    if (provider === 'telnyx' && out.connectionId && !/^[A-Za-z0-9-]{6,64}$/.test(out.connectionId)) {
      throw new BadRequestException('Call Control application ID looks wrong — copy the numeric ID from Telnyx');
    }
    if (out.publicKey && Buffer.from(out.publicKey, 'base64').length !== 32) {
      throw new BadRequestException('Telnyx public key looks wrong — paste the base64 key from Keys & Credentials → Public Key');
    }
    if (out.messagingServiceSid && !/^MG[0-9a-fA-F]{32}$/.test(out.messagingServiceSid)) {
      throw new BadRequestException('Messaging Service SID looks wrong — it starts with MG followed by 32 characters');
    }
    if (out.messagingProfileId && !/^[A-Za-z0-9-]{6,64}$/.test(out.messagingProfileId)) {
      throw new BadRequestException('Messaging Profile ID looks wrong — copy the ID from Telnyx → Messaging');
    }
    if (out.byocTrunkSid && !/^BY[0-9a-fA-F]{32}$/.test(out.byocTrunkSid)) {
      throw new BadRequestException('BYOC Trunk SID looks wrong — it starts with BY followed by 32 characters');
    }
    if (provider === 'asterisk') {
      if (!isValidAsteriskDialString(out.dialString ?? '')) {
        throw new BadRequestException(
          'Dial string looks wrong — e.g. PJSIP/{national}@gsm-gateway. It needs a technology (PJSIP/), an endpoint and {national}, {e164} or {digits}',
        );
      }
      if (out.ariUrl && !/^https?:\/\/[^\s/?#]+(:\d+)?\/?$/.test(out.ariUrl)) {
        throw new BadRequestException('ARI URL looks wrong — e.g. http://127.0.0.1:8088 (no path)');
      }
    }
    return out;
  }

  private safeDecrypt(row: PhoneNumber): Record<string, string> | null {
    if (!row.credentials) return {};
    try {
      return this.cipher.decrypt(row.credentials);
    } catch (err) {
      this.logger.warn(`Could not decrypt credentials for phone number ${row.id}: ${err.message}`);
      return null;
    }
  }

  /** The client-facing shape. Secrets are masked; ciphertext never leaves the server. */
  toPublic(row: PhoneNumber) {
    const creds = this.safeDecrypt(row) ?? {};
    const masked: Record<string, string> = {};
    for (const field of findProvider(row.provider)?.fields ?? []) {
      const value = creds[field.key];
      if (!value) continue;
      masked[field.key] = field.secret ? `••••${value.slice(-4)}` : value;
    }
    return {
      id: row.id,
      label: row.label,
      number: row.number,
      carrier: row.carrier,
      provider: row.provider,
      status: row.status,
      statusMessage: row.statusMessage,
      verifiedAt: row.verifiedAt,
      isDefault: row.isDefault,
      createdAt: row.createdAt,
      credentials: masked,
    };
  }
}
