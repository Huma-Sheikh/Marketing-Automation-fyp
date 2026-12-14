import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bull';
import { ConfigService } from '@nestjs/config';
import { generateKeyPairSync, sign } from 'crypto';
import axios from 'axios';
import { CallingService } from './calling.service';
import { TwilioMediaStreamServer } from './twilio-media-stream.server';
import { CallingQueueProcessor } from '../queue/calling.processor';
import { Call } from '../../database/entities/call.entity';
import { Lead } from '../../database/entities/lead.entity';
import { Campaign } from '../../database/entities/campaign.entity';
import { User } from '../../database/entities/user.entity';
import { AiService } from '../ai/ai.service';
import { PhoneNumbersService } from '../phone-numbers/phone-numbers.service';
import { pcmToWav } from './audio/codec';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const mockTwilioCreate = jest.fn();
const mockValidateRequest = jest.fn();
jest.mock('twilio', () => ({
  Twilio: jest.fn().mockImplementation(() => ({ calls: { create: mockTwilioCreate } })),
  validateRequest: (...args: any[]) => mockValidateRequest(...args),
}));

const mockCallRepo = { save: jest.fn(), create: jest.fn(d => d), update: jest.fn(), findOne: jest.fn() };
const mockPhoneNumbers = {
  resolveDialRoute: jest.fn(), getVapiWebhookSecret: jest.fn(),
  getTelnyxPublicKey: jest.fn(), getTwilioAuthToken: jest.fn(),
};
const mockLeadRepo = { update: jest.fn(), findOne: jest.fn() };
const mockCampaignRepo = { findOne: jest.fn() };
const mockUserRepo = { findOne: jest.fn() };
const mockQueue = { add: jest.fn(), getJobs: jest.fn().mockResolvedValue([]) };
const mockAiService = {
  transcribeAudio: jest.fn(), generateResponse: jest.fn(), generateCallScript: jest.fn(),
  synthesizeSpeech: jest.fn(), qualifyLead: jest.fn(),
};

let config: Record<string, any>;
const mockConfig = { get: jest.fn((key: string, fallback?: any) => (key in config ? config[key] : fallback)) };

const TELNYX_ROUTE = {
  provider: 'telnyx' as const, phoneNumberId: 'pn-telnyx', from: '+923151234567',
  apiKey: 'KEY_abc', connectionId: '2386419102739483720',
};

function ttsWav(): Buffer {
  const pcm = new Int16Array(8000);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(6000 * Math.sin((2 * Math.PI * 300 * i) / 16000));
  return pcmToWav(pcm, 16000);
}

describe('CallingService — providers, stream auth and webhooks', () => {
  let service: CallingService;

  beforeEach(async () => {
    jest.clearAllMocks();
    config = {
      TWILIO_PHONE_NUMBER: '+15550000000', BASE_URL: 'https://calls.example.com', JWT_SECRET: 'j'.repeat(48),
    };
    mockCallRepo.findOne.mockResolvedValue(null);
    mockPhoneNumbers.resolveDialRoute.mockResolvedValue(null);
    mockPhoneNumbers.getTelnyxPublicKey.mockResolvedValue(null);
    mockPhoneNumbers.getTwilioAuthToken.mockResolvedValue(null);
    mockAiService.synthesizeSpeech.mockResolvedValue(ttsWav());
    mockTwilioCreate.mockResolvedValue({ sid: 'CA_1' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CallingService,
        { provide: getRepositoryToken(Call), useValue: mockCallRepo },
        { provide: getRepositoryToken(Lead), useValue: mockLeadRepo },
        { provide: getRepositoryToken(Campaign), useValue: mockCampaignRepo },
        { provide: getRepositoryToken(User), useValue: mockUserRepo },
        { provide: getQueueToken('calling'), useValue: mockQueue },
        { provide: ConfigService, useValue: mockConfig },
        { provide: AiService, useValue: mockAiService },
        { provide: PhoneNumbersService, useValue: mockPhoneNumbers },
      ],
    }).compile();
    service = module.get(CallingService);
  });

  describe('Telnyx dialling', () => {
    beforeEach(() => {
      mockPhoneNumbers.resolveDialRoute.mockResolvedValue(TELNYX_ROUTE);
      mockedAxios.post.mockResolvedValue({ data: { data: { call_control_id: 'v2:telnyx-call-1' } } });
    });

    it('dials through Call Control with a bidirectional PCMU stream to /audio-stream', async () => {
      const id = await service.initiateCall('lead-1', '+923001112222', 'camp-1', { userId: 'u1' });

      expect(id).toBe('v2:telnyx-call-1');
      const [url, body, opts] = mockedAxios.post.mock.calls[0] as any[];
      expect(url).toBe('https://api.telnyx.com/v2/calls');
      expect(opts.headers.Authorization).toBe('Bearer KEY_abc');
      expect(body).toEqual(expect.objectContaining({
        connection_id: TELNYX_ROUTE.connectionId,
        to: '+923001112222',
        from: '+923151234567',
        webhook_url: 'https://calls.example.com/api/telnyx/webhook',
        stream_url: 'wss://calls.example.com/audio-stream',
        stream_track: 'inbound_track',
        stream_bidirectional_mode: 'rtp',
        stream_bidirectional_codec: 'PCMU',
      }));
      const state = JSON.parse(Buffer.from(body.client_state, 'base64').toString());
      expect(state).toEqual({ leadId: 'lead-1', campaignId: 'camp-1', token: service.streamToken('lead-1', 'camp-1') });
    });

    it('records the call under its Telnyx id so the stream, script and status logic find it', async () => {
      await service.initiateCall('lead-1', '+923001112222', 'camp-1', { userId: 'u1', script: { opening: 'Hi' } as any });
      expect(mockCallRepo.save).toHaveBeenCalledWith(expect.objectContaining({
        twilioCallSid: 'v2:telnyx-call-1', providerCallId: 'v2:telnyx-call-1', provider: 'telnyx',
        phoneNumberId: 'pn-telnyx', script: { opening: 'Hi' },
      }));
    });

    it("surfaces Telnyx's own error detail", async () => {
      mockedAxios.post.mockRejectedValue({ response: { data: { errors: [{ detail: 'Invalid connection_id' }] } }, message: 'x' });
      await expect(service.initiateCall('l', '+923001112222', 'c', { userId: 'u1' })).rejects.toThrow(/Invalid connection_id/);
    });
  });

  describe('concurrency counting', () => {
    it('counts ringing calls until their stream opens', async () => {
      config.TWILIO_ACCOUNT_SID = 'AC' + '1'.repeat(32);
      config.TWILIO_AUTH_TOKEN = 'tok';
      mockPhoneNumbers.resolveDialRoute.mockResolvedValue({ provider: 'twilio', phoneNumberId: 'p', from: '+1', accountSid: 'AC' + '2'.repeat(32), authToken: 't' });

      await service.initiateCall('l', '+923001112222', 'c', { userId: 'u1' });
      expect(service.getActiveCallCount()).toBe(1);

      await service.registerStream('CA_1', 'l', 'c');
      expect(service.getActiveCallCount()).toBe(1); // now on the line, not double-counted

      await service.handleCallComplete('CA_1', 5);
      expect(service.getActiveCallCount()).toBe(0);
    });

    it('releases a ringing call that ends without a stream (busy/no-answer)', async () => {
      mockPhoneNumbers.resolveDialRoute.mockResolvedValue({ provider: 'twilio', phoneNumberId: 'p', from: '+1', accountSid: 'AC' + '2'.repeat(32), authToken: 't' });
      await service.initiateCall('l', '+923001112222', 'c', { userId: 'u1' });
      await service.recordStatusCallback('CA_1', 'busy');
      expect(service.getActiveCallCount()).toBe(0);
    });
  });

  it('does not enable answering-machine detection unless configured', async () => {
    mockPhoneNumbers.resolveDialRoute.mockResolvedValue({ provider: 'twilio', phoneNumberId: 'p', from: '+1', accountSid: 'AC' + '2'.repeat(32), authToken: 't' });
    await service.initiateCall('l', '+923001112222', 'c', { userId: 'u1' });
    expect(mockTwilioCreate.mock.calls[0][0].machineDetection).toBeUndefined();

    config.TWILIO_MACHINE_DETECTION = 'Enable';
    await service.initiateCall('l', '+923001112222', 'c', { userId: 'u1' });
    expect(mockTwilioCreate.mock.calls[1][0].machineDetection).toBe('Enable');
  });

  describe('stream token', () => {
    it('accepts only the token for the same lead and campaign', () => {
      const token = service.streamToken('l1', 'c1');
      expect(service.isValidStreamToken(token, 'l1', 'c1')).toBe(true);
      expect(service.isValidStreamToken(token, 'l2', 'c1')).toBe(false);
      expect(service.isValidStreamToken(undefined, 'l1', 'c1')).toBe(false);
      expect(service.isValidStreamToken('forged', 'l1', 'c1')).toBe(false);
    });
  });

  it('does not greet again when a stream reconnects mid-call', async () => {
    await service.registerStream('CA_9', 'l', 'c');
    expect(await service.buildGreeting('CA_9')).not.toBeNull();
    await service.registerStream('CA_9', 'l', 'c');
    expect(await service.buildGreeting('CA_9')).toBeNull();
  });

  describe('Twilio webhook signatures', () => {
    const url = 'https://calls.example.com/api/twiml/status';

    it('allows requests when no Twilio account is configured at all', async () => {
      await expect(service.isValidTwilioWebhook(undefined, url, { CallSid: 'CA1' })).resolves.toBe(true);
    });

    it("checks against the tenant's own auth token for calls on their number", async () => {
      mockCallRepo.findOne.mockResolvedValue({ id: 'call1', phoneNumberId: 'pn1' });
      mockPhoneNumbers.getTwilioAuthToken.mockResolvedValue('tenant-token');
      mockValidateRequest.mockReturnValue(false);

      await expect(service.isValidTwilioWebhook('sig', url, { CallSid: 'CA1' })).resolves.toBe(false);
      expect(mockValidateRequest).toHaveBeenCalledWith('tenant-token', 'sig', url, { CallSid: 'CA1' });
    });

    it('rejects a missing signature when a token exists', async () => {
      mockCallRepo.findOne.mockResolvedValue({ id: 'call1', phoneNumberId: 'pn1' });
      mockPhoneNumbers.getTwilioAuthToken.mockResolvedValue('tenant-token');
      await expect(service.isValidTwilioWebhook(undefined, url, { CallSid: 'CA1' })).resolves.toBe(false);
    });

    it('can be switched off for debugging a proxy', async () => {
      config.TWILIO_VALIDATE_WEBHOOKS = false;
      mockPhoneNumbers.getTwilioAuthToken.mockResolvedValue('tenant-token');
      await expect(service.isValidTwilioWebhook(undefined, url, { CallSid: 'CA1' })).resolves.toBe(true);
    });
  });

  describe('Telnyx webhooks', () => {
    const event = (type: string, payload: object) =>
      Buffer.from(JSON.stringify({ data: { event_type: type, payload: { call_control_id: 'v2:t1', ...payload } } }));

    it('settles an unanswered Telnyx call from its hangup cause', async () => {
      mockCallRepo.findOne.mockResolvedValue({ id: 'call1', provider: 'telnyx', status: 'initiated', leadId: 'l1', phoneNumberId: null });

      await expect(service.handleTelnyxEvent(event('call.hangup', { hangup_cause: 'user_busy' }))).resolves.toBe(true);

      expect(mockCallRepo.update).toHaveBeenCalledWith({ twilioCallSid: 'v2:t1' }, expect.objectContaining({ status: 'busy' }));
      expect(mockLeadRepo.update).toHaveBeenCalledWith('l1', { status: 'busy' });
    });

    it('ignores events for calls it did not place', async () => {
      await expect(service.handleTelnyxEvent(event('call.hangup', {}))).resolves.toBe(true);
      expect(mockCallRepo.update).not.toHaveBeenCalled();
    });

    it('verifies the Ed25519 signature when the number has a public key', async () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const rawKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
      mockCallRepo.findOne.mockResolvedValue({ id: 'call1', provider: 'telnyx', status: 'answered', phoneNumberId: 'pn1' });
      mockPhoneNumbers.getTelnyxPublicKey.mockResolvedValue(rawKey);

      const body = event('call.hangup', { hangup_cause: 'normal_clearing' });
      const ts = String(Math.floor(Date.now() / 1000));
      const good = sign(null, Buffer.concat([Buffer.from(`${ts}|`), body]), privateKey).toString('base64');

      await expect(service.handleTelnyxEvent(body, good, ts)).resolves.toBe(true);
      await expect(service.handleTelnyxEvent(body, 'AAAA', ts)).resolves.toBe(false);
      await expect(service.handleTelnyxEvent(body, good, String(Number(ts) - 3600))).resolves.toBe(false);
    });
  });
});

describe('TwilioMediaStreamServer.parseStart', () => {
  it('reads a Twilio start message', () => {
    const info = TwilioMediaStreamServer.parseStart({
      event: 'start', start: { callSid: 'CA1', streamSid: 'MZ1', customParameters: { leadId: 'l', token: 't' } },
    });
    expect(info).toEqual({ provider: 'twilio', callSid: 'CA1', streamSid: 'MZ1', params: { leadId: 'l', token: 't' } });
  });

  it('reads a Telnyx start message, decoding client_state', () => {
    const clientState = Buffer.from(JSON.stringify({ leadId: 'l', campaignId: 'c', token: 't' })).toString('base64');
    const info = TwilioMediaStreamServer.parseStart({
      event: 'start', stream_id: 'S1', start: { call_control_id: 'v2:x', client_state: clientState },
    });
    expect(info).toEqual({ provider: 'telnyx', callSid: 'v2:x', streamSid: 'S1', params: { leadId: 'l', campaignId: 'c', token: 't' } });
  });

  it('returns null for anything else', () => {
    expect(TwilioMediaStreamServer.parseStart({ event: 'start', start: {} })).toBeNull();
  });

  it('queues caller audio said during a turn, capped at 30 seconds', () => {
    const merged = TwilioMediaStreamServer.appendAudio(new Int16Array([1, 2]), new Int16Array([3]));
    expect(Array.from(merged)).toEqual([1, 2, 3]);
    expect(TwilioMediaStreamServer.appendAudio(null, new Int16Array(8000 * 40)).length).toBe(8000 * 30);
  });
});

describe('CallingQueueProcessor calling window', () => {
  // 2026-11-23 05:30 UTC = 10:30 in Karachi (UTC+5).
  const now = new Date(Date.UTC(2026, 10, 23, 5, 30, 0));

  it('judges the hour in the configured timezone, not the server clock', () => {
    expect(CallingQueueProcessor.clockIn('Asia/Karachi', now)).toEqual({ hour: 10, minute: 30 });
    expect(CallingQueueProcessor.clockIn('UTC', now)).toEqual({ hour: 5, minute: 30 });
  });

  it('computes the wait until the next window opening in that timezone', () => {
    // 10:30 → next 09:00 is tomorrow: 22.5 hours.
    expect(CallingQueueProcessor.msUntilWindow(9, 'Asia/Karachi', now)).toBe(22.5 * 3_600_000);
    // 05:30 UTC → 09:00 UTC today: 3.5 hours.
    expect(CallingQueueProcessor.msUntilWindow(9, 'UTC', now)).toBe(3.5 * 3_600_000);
  });

  it('falls back to the server clock for an unknown timezone', () => {
    expect(CallingQueueProcessor.clockIn('Not/AZone', now)).toEqual({ hour: now.getHours(), minute: now.getMinutes() });
  });
});
