import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bull';
import { ConfigService } from '@nestjs/config';
import { AddressInfo, Socket, connect } from 'net';
import axios from 'axios';
import { CallingService } from './calling.service';
import { AsteriskAudioSocketServer } from './asterisk-audiosocket.server';
import { Call } from '../../database/entities/call.entity';
import { Lead } from '../../database/entities/lead.entity';
import { Campaign } from '../../database/entities/campaign.entity';
import { User } from '../../database/entities/user.entity';
import { AiService } from '../ai/ai.service';
import { PhoneNumbersService } from '../phone-numbers/phone-numbers.service';
import { buildAsteriskEndpoint, isValidAsteriskDialString } from '../phone-numbers/providers';
import {
  AudioSocketParser, AudioSocketType, encodeFrame, pcmToSlinFrames, slinToPcm, uuidFromBytes,
} from './asterisk-audiosocket.protocol';
import { pcmToWav } from './audio/codec';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;
jest.mock('twilio', () => ({ Twilio: jest.fn(), validateRequest: jest.fn() }));

describe('AudioSocket protocol', () => {
  it('reassembles frames split across and packed into TCP chunks', () => {
    const a = encodeFrame(AudioSocketType.Audio, Buffer.alloc(320, 1));
    const b = encodeFrame(AudioSocketType.Hangup);
    const wire = Buffer.concat([a, b]);
    const parser = new AudioSocketParser();
    expect(parser.push(wire.subarray(0, 2))).toEqual([]);
    expect(parser.push(wire.subarray(2, 100))).toEqual([]);
    const frames = parser.push(wire.subarray(100));
    expect(frames.map(f => [f.type, f.payload.length])).toEqual([[0x10, 320], [0x00, 0]]);
  });

  it('rejects oversized frames', () => {
    const header = Buffer.from([0x10, 0xff, 0xff]);
    expect(() => new AudioSocketParser().push(header)).toThrow(/too large/);
  });

  it('formats the 16-byte call id as a UUID', () => {
    expect(uuidFromBytes(Buffer.from('0123456789abcdef0123456789abcdef', 'hex')))
      .toBe('01234567-89ab-cdef-0123-456789abcdef');
    expect(uuidFromBytes(Buffer.alloc(3))).toBeNull();
  });

  it('round-trips slin audio in 20 ms frames, padding the tail', () => {
    const pcm = Int16Array.from({ length: 200 }, (_, i) => i * 100 - 9000);
    const frames = pcmToSlinFrames(pcm);
    expect(frames.map(f => f.length)).toEqual([320, 320]);
    const back = slinToPcm(Buffer.concat(frames));
    expect(Array.from(back.slice(0, 200))).toEqual(Array.from(pcm));
    expect(back[250]).toBe(0);
  });
});

describe('Asterisk dial strings', () => {
  it('fills the lead number in national, E.164 or digits form', () => {
    expect(buildAsteriskEndpoint('PJSIP/{national}@gsm-gateway', '+92 300 1234567')).toBe('PJSIP/03001234567@gsm-gateway');
    expect(buildAsteriskEndpoint('PJSIP/{e164}@carrier-trunk', '03001234567')).toBe('PJSIP/+923001234567@carrier-trunk');
    expect(buildAsteriskEndpoint('PJSIP/{digits}@carrier-trunk', '0092-300-1234567')).toBe('PJSIP/923001234567@carrier-trunk');
    expect(buildAsteriskEndpoint('PJSIP/{national}@x', '+14155550100')).toBe('PJSIP/14155550100@x');
    expect(buildAsteriskEndpoint('PJSIP/{national}@x', 'not a number')).toBeNull();
  });

  it('only accepts a technology, safe characters and a number placeholder', () => {
    expect(isValidAsteriskDialString('PJSIP/{national}@gsm-gateway')).toBe(true);
    expect(isValidAsteriskDialString('PJSIP/test-phone')).toBe(false); // no placeholder
    expect(isValidAsteriskDialString('PJSIP/{national}@gw,30,G(x)')).toBe(false); // dial options injection
    expect(isValidAsteriskDialString('PJSIP/{national}@gw&PJSIP/other')).toBe(false);
    expect(isValidAsteriskDialString('Console/{national}')).toBe(false);
  });
});

describe('Asterisk calling', () => {
  const ROUTE = {
    provider: 'asterisk' as const, phoneNumberId: 'pn-ast', from: '+923001112233',
    dialString: 'PJSIP/{national}@gsm-gateway',
    ari: { url: 'http://127.0.0.1:8088', username: 'ai-agent', password: 'pw' },
  };
  const mockCallRepo = { save: jest.fn(), create: jest.fn(d => d), update: jest.fn(), findOne: jest.fn() };
  const mockPhoneNumbers = { resolveDialRoute: jest.fn() };
  const mockLeadRepo = { update: jest.fn(), findOne: jest.fn() };
  const mockAi = {
    synthesizeSpeech: jest.fn(), transcribeAudio: jest.fn(), generateResponse: jest.fn(),
    qualifyLead: jest.fn(), extractCallData: jest.fn(),
  };
  let config: Record<string, any>;
  const mockConfig = { get: jest.fn((key: string, fallback?: any) => (key in config ? config[key] : fallback)) };
  let service: CallingService;
  let moduleRef: TestingModule;

  beforeEach(async () => {
    jest.clearAllMocks();
    config = { JWT_SECRET: 'j'.repeat(48), PORT: 3001 };
    mockPhoneNumbers.resolveDialRoute.mockResolvedValue(ROUTE);
    mockCallRepo.findOne.mockResolvedValue(null);
    mockedAxios.post.mockResolvedValue({ data: { id: 'x' } });
    const tone = new Int16Array(1600).map((_, i) => Math.round(6000 * Math.sin(i / 3)));
    mockAi.synthesizeSpeech.mockResolvedValue(pcmToWav(tone, 8000));

    moduleRef = await Test.createTestingModule({
      providers: [
        CallingService,
        AsteriskAudioSocketServer,
        { provide: getRepositoryToken(Call), useValue: mockCallRepo },
        { provide: getRepositoryToken(Lead), useValue: mockLeadRepo },
        { provide: getRepositoryToken(Campaign), useValue: { findOne: jest.fn() } },
        { provide: getRepositoryToken(User), useValue: { findOne: jest.fn() } },
        { provide: getQueueToken('calling'), useValue: { add: jest.fn(), getJobs: jest.fn() } },
        { provide: ConfigService, useValue: mockConfig },
        { provide: AiService, useValue: mockAi },
        { provide: PhoneNumbersService, useValue: mockPhoneNumbers },
      ],
    }).compile();
    service = moduleRef.get(CallingService);
  });

  it('asks Asterisk over ARI to dial the lead and records the call with its script', async () => {
    const script = { opening: 'Assalam o Alaikum!' } as any;
    const id = await service.initiateCall('lead-1', '0300 7654321', 'camp-1', { userId: 'u1', script });

    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const [url, body, opts] = mockedAxios.post.mock.calls[0] as any[];
    expect(url).toBe('http://127.0.0.1:8088/ari/channels');
    expect(opts.auth).toEqual({ username: 'ai-agent', password: 'pw' });
    expect(opts.params).toMatchObject({
      endpoint: 'Local/dial@ai-dial/n', context: 'ai-agent', extension: 's',
      callerId: '+923001112233', channelId: id,
    });
    expect(body.variables).toMatchObject({
      AI_CALL_ID: id, AI_DIAL: 'PJSIP/03007654321@gsm-gateway', AI_CALLER_ID: '+923001112233', AI_AUDIOSOCKET: '127.0.0.1:9093',
    });
    expect(body.variables.AI_STATUS_URL).toBe(
      `http://127.0.0.1:3001/api/asterisk/status?call=${id}&token=${service.asteriskToken(id)}`,
    );
    expect(mockCallRepo.save).toHaveBeenCalledWith(expect.objectContaining({
      twilioCallSid: id, provider: 'asterisk', phoneNumberId: 'pn-ast', script, status: 'initiated',
    }));
    expect(await service.asteriskCallInfo(id)).toEqual({ leadId: 'lead-1', campaignId: 'camp-1' });
    expect(service.getActiveCallCount()).toBe(1);
  });

  it('marks the call failed and explains when Asterisk refuses the dial', async () => {
    mockedAxios.post.mockRejectedValue({ response: { data: { message: 'Allocation failed' } } });
    await expect(service.initiateCall('lead-1', '03007654321', 'camp-1', { userId: 'u1' }))
      .rejects.toThrow('Asterisk rejected the call: Allocation failed');
    expect(mockCallRepo.update).toHaveBeenCalledWith(expect.anything(), { status: 'failed', outcome: 'failed' });
    expect(service.getActiveCallCount()).toBe(0);
  });

  it('accepts unanswered-call status only with the per-call token', async () => {
    const id = await service.initiateCall('lead-1', '03007654321', 'camp-1', { userId: 'u1' });
    mockCallRepo.findOne.mockResolvedValue({ id: 'c1', leadId: 'lead-1', status: 'initiated' });

    expect(await service.handleAsteriskStatus(id, 'forged', 'BUSY')).toBe(false);
    expect(mockCallRepo.update).not.toHaveBeenCalled();

    // ANSWER is reported after an answered call ends; the AudioSocket session owns that outcome.
    expect(await service.handleAsteriskStatus(id, service.asteriskToken(id), 'ANSWER')).toBe(true);
    expect(mockCallRepo.update).not.toHaveBeenCalled();

    expect(await service.handleAsteriskStatus(id, service.asteriskToken(id), 'BUSY')).toBe(true);
    expect(mockCallRepo.update).toHaveBeenCalledWith({ twilioCallSid: id }, expect.objectContaining({ status: 'busy' }));
    expect(mockLeadRepo.update).toHaveBeenCalledWith('lead-1', { status: 'busy' });
  });

  describe('AudioSocket server', () => {
    let server: AsteriskAudioSocketServer;
    let port: number;
    const env = process.env.NODE_ENV;

    beforeEach(async () => {
      config.AUDIOSOCKET_PORT = 0; // ephemeral
      process.env.NODE_ENV = 'development';
      server = moduleRef.get(AsteriskAudioSocketServer);
      server.onApplicationBootstrap();
      const raw = (server as any).server;
      await new Promise(resolve => (raw.listening ? resolve(null) : raw.once('listening', resolve)));
      port = (raw.address() as AddressInfo).port;
    });

    afterEach(async () => {
      process.env.NODE_ENV = env;
      await server.onApplicationShutdown();
    });

    const open = () => new Promise<Socket>((resolve, reject) => {
      const s = connect(port, '127.0.0.1', () => resolve(s));
      s.on('error', reject);
    });
    const idFrame = (id: string) => encodeFrame(AudioSocketType.Uuid, Buffer.from(id.replace(/-/g, ''), 'hex'));

    it('hangs up on a call id this backend did not place', async () => {
      const socket = await open();
      const received: Buffer[] = [];
      socket.on('data', d => received.push(d));
      socket.write(idFrame('11111111-2222-3333-4444-555555555555'));
      await new Promise(resolve => socket.on('close', resolve));
      expect(Buffer.concat(received)).toEqual(encodeFrame(AudioSocketType.Hangup));
      expect(mockAi.synthesizeSpeech).not.toHaveBeenCalled();
    });

    it('greets an answered call with slin audio and settles it on hangup', async () => {
      const id = await service.initiateCall('lead-1', '03007654321', 'camp-1', { userId: 'u1' });
      mockCallRepo.findOne.mockResolvedValue({ script: { opening: 'Hello from Lahore' } });

      const socket = await open();
      const parser = new AudioSocketParser();
      const audio: Buffer[] = [];
      socket.on('data', d => parser.push(d).forEach(f => f.type === AudioSocketType.Audio && audio.push(f.payload)));
      socket.write(idFrame(id));

      await new Promise(resolve => setTimeout(resolve, 300));
      expect(mockAi.synthesizeSpeech).toHaveBeenCalledWith('Hello from Lahore');
      expect(audio.length).toBeGreaterThan(3);
      expect(audio.every(f => f.length === 320)).toBe(true);
      expect(mockCallRepo.update).toHaveBeenCalledWith({ twilioCallSid: id }, { status: 'in-progress' });

      socket.write(encodeFrame(AudioSocketType.Hangup));
      await new Promise(resolve => socket.on('close', resolve));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(mockCallRepo.update).toHaveBeenCalledWith(
        { twilioCallSid: id }, expect.objectContaining({ status: 'completed', outcome: 'no-answer' }),
      );
    });
  });
});
