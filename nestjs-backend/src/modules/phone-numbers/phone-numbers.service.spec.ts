import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import axios from 'axios';
import { PhoneNumbersService } from './phone-numbers.service';
import { PhoneNumber } from '../../database/entities/phone-number.entity';
import { CredentialCipher } from './credential-cipher';
import { normalisePhoneNumber } from './providers';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const mockTwilio = {
  incomingPhoneNumbers: { list: jest.fn() },
  outgoingCallerIds: { list: jest.fn() },
  voice: { v1: { byocTrunks: jest.fn() } },
  validationRequests: { create: jest.fn() },
};
jest.mock('twilio', () => ({ Twilio: jest.fn().mockImplementation(() => mockTwilio) }));

const SECRET = 'x'.repeat(48);
const TENANT_SID = 'AC' + '1'.repeat(32);
const BYOC_SID = 'BY' + '2'.repeat(32);

/** An in-memory stand-in for the TypeORM repository, enough for this service. */
function memoryRepo() {
  let rows: any[] = [];
  let seq = 0;
  const matches = (row: any, where: any = {}) => Object.entries(where).every(([k, v]) => row[k] === v);
  return {
    rows: () => rows,
    reset: () => { rows = []; seq = 0; },
    create: jest.fn((d: any) => ({ ...d })),
    save: jest.fn(async (d: any) => {
      if (!d.id) { d.id = `pn${++seq}`; d.createdAt = new Date(2026, 0, seq); rows.push(d); }
      else rows = rows.map(r => (r.id === d.id ? { ...r, ...d } : r));
      return { ...d };
    }),
    find: jest.fn(async ({ where }: any) => rows.filter(r => matches(r, where)).map(r => ({ ...r }))),
    findOne: jest.fn(async ({ where }: any) => { const r = rows.find(x => matches(x, where)); return r ? { ...r } : null; }),
    count: jest.fn(async ({ where }: any) => rows.filter(r => matches(r, where)).length),
    update: jest.fn(async (where: any, patch: any) => {
      rows = rows.map(r => (matches(r, where) ? { ...r, ...patch } : r));
      return { affected: 1 };
    }),
    delete: jest.fn(async (where: any) => { rows = rows.filter(r => !matches(r, where)); return { affected: 1 }; }),
  };
}

describe('normalisePhoneNumber', () => {
  it.each([
    ['+923001234567', '+923001234567'],
    ['0300 1234567', '+923001234567'],
    ['0300-123-4567', '+923001234567'],
    ['00923001234567', '+923001234567'],
    ['923001234567', '+923001234567'],
    ['042 35761234', '+924235761234'],
    ['+1 (415) 555-0100', '+14155550100'],
  ])('%s -> %s', (raw, expected) => expect(normalisePhoneNumber(raw)).toBe(expected));

  it.each(['', 'abc', '12345', '+0123456789'])('rejects %p', raw => expect(normalisePhoneNumber(raw)).toBeNull());
});

describe('CredentialCipher', () => {
  it('round-trips and never stores plaintext', () => {
    const cipher = new CredentialCipher(SECRET);
    const payload = cipher.encrypt({ authToken: 'super-secret-token' });
    expect(payload).not.toContain('super-secret-token');
    expect(cipher.decrypt(payload)).toEqual({ authToken: 'super-secret-token' });
  });

  it('fails closed under a different key or a tampered payload', () => {
    const payload = new CredentialCipher(SECRET).encrypt({ a: 'b' });
    expect(() => new CredentialCipher('y'.repeat(48)).decrypt(payload)).toThrow();
    const tampered = payload.slice(0, -4) + (payload.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    expect(() => new CredentialCipher(SECRET).decrypt(tampered)).toThrow();
  });
});

describe('PhoneNumbersService', () => {
  let service: PhoneNumbersService;
  const repo = memoryRepo();
  const config: Record<string, string> = { JWT_SECRET: SECRET, BASE_URL: 'https://calls.example.com/' };

  beforeEach(async () => {
    jest.clearAllMocks();
    repo.reset();
    mockTwilio.incomingPhoneNumbers.list.mockResolvedValue([]);
    mockTwilio.outgoingCallerIds.list.mockResolvedValue([]);
    mockTwilio.voice.v1.byocTrunks.mockReturnValue({ fetch: jest.fn().mockResolvedValue({ sid: BYOC_SID, friendlyName: 'Jazz SIP' }) });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PhoneNumbersService,
        { provide: getRepositoryToken(PhoneNumber), useValue: repo },
        { provide: ConfigService, useValue: { get: jest.fn((k: string, d?: any) => config[k] ?? d) } },
      ],
    }).compile();
    service = module.get(PhoneNumbersService);
  });

  const attachJazzCallerId = () => service.create('u1', {
    carrier: 'jazz', provider: 'twilio', number: '0300 1234567', label: 'Sales line',
    credentials: { accountSid: TENANT_SID, authToken: 'token-abcd1234' },
  });

  it('serves the catalogue with the Vapi webhook URL built from BASE_URL', () => {
    const cat = service.getCatalogue();
    expect(cat.vapiWebhookUrl).toBe('https://calls.example.com/api/vapi/webhook');
    expect(cat.carriers.map(c => c.id)).toEqual(expect.arrayContaining(['jazz', 'zong', 'telenor', 'ufone', 'ptcl', 'vapi']));
  });

  describe('create', () => {
    it('verifies a Jazz number held as a Twilio verified caller ID and makes it the default', async () => {
      mockTwilio.outgoingCallerIds.list.mockResolvedValue([{ phoneNumber: '+923001234567' }]);

      const out = await attachJazzCallerId();

      expect(out).toEqual(expect.objectContaining({
        number: '+923001234567', carrier: 'jazz', status: 'verified', isDefault: true, label: 'Sales line',
      }));
      expect(out.statusMessage).toMatch(/Verified caller ID/);
      expect(mockTwilio.outgoingCallerIds.list).toHaveBeenCalledWith({ phoneNumber: '+923001234567', limit: 1 });
    });

    it('never returns secrets or ciphertext', async () => {
      const out: any = await attachJazzCallerId();
      expect(out.credentials).toEqual({ accountSid: TENANT_SID, authToken: '••••1234' });
      expect(JSON.stringify(out)).not.toContain('token-abcd1234');
      expect(repo.rows()[0].credentials).not.toContain('token-abcd1234');
    });

    it('marks the number failed, not default, when Twilio does not know it', async () => {
      const out = await attachJazzCallerId();
      expect(out.status).toBe('failed');
      expect(out.isDefault).toBe(false);
      expect(out.statusMessage).toMatch(/Send code/);
    });

    it('verifies a SIP trunk number against its BYOC trunk', async () => {
      const out = await service.create('u1', {
        carrier: 'ptcl', provider: 'sip_trunk', number: '042 35761234',
        credentials: { byocTrunkSid: BYOC_SID, accountSid: TENANT_SID, authToken: 'tok' },
      });
      expect(out.status).toBe('verified');
      expect(mockTwilio.voice.v1.byocTrunks).toHaveBeenCalledWith(BYOC_SID);
    });

    it('turns a provider 401 into an actionable message', async () => {
      mockTwilio.outgoingCallerIds.list.mockRejectedValue(Object.assign(new Error('Authenticate'), { status: 401 }));
      const out = await attachJazzCallerId();
      expect(out.status).toBe('failed');
      expect(out.statusMessage).toMatch(/rejected these credentials/);
    });

    it('checks that a Vapi phone number id really belongs to the number entered', async () => {
      mockedAxios.get.mockResolvedValueOnce({ data: { number: '+14155550111' } });
      const out = await service.create('u1', {
        carrier: 'vapi', provider: 'vapi', number: '+14155550100',
        credentials: { apiKey: 'k', phoneNumberId: 'vp1', assistantId: 'as1' },
      });
      expect(out.status).toBe('failed');
      expect(out.statusMessage).toMatch(/belongs to \+14155550111/);
    });

    it.each([
      [{ carrier: 'nope', provider: 'twilio', number: '+923001234567' }, /Unknown carrier/],
      [{ carrier: 'jazz', provider: 'carrier-pigeon', number: '+923001234567' }, /can be connected via/],
      [{ carrier: 'jazz', provider: 'twilio', number: '12' }, /international format/],
      [{ carrier: 'zong', provider: 'sip_trunk', number: '+923101234567', credentials: {} }, /BYOC Trunk SID is required/],
      [{ carrier: 'zong', provider: 'sip_trunk', number: '+923101234567', credentials: { byocTrunkSid: 'BY1' } }, /looks wrong/],
      [{ carrier: 'jazz', provider: 'twilio', number: '+923001234567', credentials: { accountSid: TENANT_SID } }, /Auth Token is required/],
    ])('rejects invalid input %#', async (input, message) => {
      await expect(service.create('u1', input as any)).rejects.toThrow(message);
    });

    it('refuses to attach the same number twice', async () => {
      await attachJazzCallerId();
      await expect(attachJazzCallerId()).rejects.toThrow(/already attached/);
    });
  });

  describe('update', () => {
    it('keeps stored secrets when the form leaves them blank', async () => {
      mockTwilio.outgoingCallerIds.list.mockResolvedValue([{}]);
      const { id } = await attachJazzCallerId();

      const out: any = await service.update('u1', id, { credentials: { accountSid: TENANT_SID, authToken: '' } });

      expect(out.credentials.authToken).toBe('••••1234');
    });

    it("cannot touch another tenant's number", async () => {
      const { id } = await attachJazzCallerId();
      await expect(service.update('u2', id, { label: 'mine now' })).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.remove('u2', id)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('resolveDialRoute', () => {
    it('returns null when the tenant has no verified default (platform number is used)', async () => {
      await expect(service.resolveDialRoute('u1')).resolves.toBeNull();
    });

    it('returns decrypted credentials for the default number', async () => {
      mockTwilio.outgoingCallerIds.list.mockResolvedValue([{}]);
      const { id } = await attachJazzCallerId();

      await expect(service.resolveDialRoute('u1')).resolves.toEqual({
        provider: 'twilio', phoneNumberId: id, from: '+923001234567',
        accountSid: TENANT_SID, authToken: 'token-abcd1234', byocTrunkSid: undefined,
      });
    });

    it('refuses a pinned number that is unverified or belongs to someone else', async () => {
      const { id } = await attachJazzCallerId();   // fails verification
      await expect(service.resolveDialRoute('u1', id)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.resolveDialRoute('u2', id)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('resolveSmsRoute', () => {
    it('falls back to the platform when no number is attached', async () => {
      await expect(service.resolveSmsRoute('u1')).resolves.toEqual({ route: null, reason: 'No number of yours is attached' });
    });

    it('texts on the same Twilio account the caller number calls on', async () => {
      mockTwilio.outgoingCallerIds.list.mockResolvedValue([{}]);
      const { id } = await attachJazzCallerId();

      await expect(service.resolveSmsRoute('u1')).resolves.toEqual({
        route: {
          provider: 'twilio', phoneNumberId: id, from: '+923001234567',
          accountSid: TENANT_SID, authToken: 'token-abcd1234', messagingServiceSid: undefined,
        },
        reason: '',
      });
    });

    it('refuses a pinned number that is not verified, like dialling does', async () => {
      const { id } = await attachJazzCallerId();   // fails verification
      await expect(service.resolveSmsRoute('u1', id)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a malformed Messaging Service SID', async () => {
      await expect(service.create('u1', {
        carrier: 'jazz', provider: 'twilio', number: '03001234567',
        credentials: { accountSid: TENANT_SID, authToken: 't', messagingServiceSid: 'nope' },
      })).rejects.toThrow('Messaging Service SID');
    });
  });

  it('promotes another verified number when the default is removed', async () => {
    mockTwilio.outgoingCallerIds.list.mockResolvedValue([{}]);
    const first = await attachJazzCallerId();
    const second = await service.create('u1', {
      carrier: 'zong', provider: 'twilio', number: '+923101234567', credentials: {},
    });
    // No tenant SID: verified against the platform account, which is unset here.
    expect(second.status).toBe('failed');

    config.TWILIO_ACCOUNT_SID = TENANT_SID;
    config.TWILIO_AUTH_TOKEN = 'platform';
    await service.verify('u1', second.id);
    delete config.TWILIO_ACCOUNT_SID;
    delete config.TWILIO_AUTH_TOKEN;

    await service.remove('u1', first.id);
    expect(repo.rows().find(r => r.id === second.id).isDefault).toBe(true);
  });
});

describe('PhoneNumbersService — Telnyx and own-number verification', () => {
  let service: PhoneNumbersService;
  const repo = memoryRepo();
  const config: Record<string, string> = { JWT_SECRET: SECRET, BASE_URL: 'https://calls.example.com' };
  const TELNYX = { apiKey: 'KEY_telnyx_secret_9876', connectionId: '2386419102739483720' };

  beforeEach(async () => {
    jest.clearAllMocks();
    repo.reset();
    mockTwilio.incomingPhoneNumbers.list.mockResolvedValue([]);
    mockTwilio.outgoingCallerIds.list.mockResolvedValue([]);
    mockedAxios.get.mockResolvedValue({ data: { data: [] } });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PhoneNumbersService,
        { provide: getRepositoryToken(PhoneNumber), useValue: repo },
        { provide: ConfigService, useValue: { get: jest.fn((k: string, d?: any) => config[k] ?? d) } },
      ],
    }).compile();
    service = module.get(PhoneNumbersService);
  });

  const attachZongOnTelnyx = () => service.create('u1', {
    carrier: 'zong', provider: 'telnyx', number: '0315 1234567', credentials: TELNYX,
  });

  it('offers Telnyx for every Pakistani mobile carrier, plus Onic', () => {
    const cat = service.getCatalogue();
    for (const id of ['jazz', 'zong', 'telenor', 'ufone', 'onic']) {
      expect(cat.carriers.find(c => c.id === id)?.providers).toEqual(expect.arrayContaining(['twilio', 'telnyx']));
    }
    expect(cat.providers.find(p => p.id === 'telnyx')?.ownNumberVerification).toBe('sms');
    expect(cat.providers.find(p => p.id === 'twilio')?.ownNumberVerification).toBe('call');
  });

  it('marks a Telnyx number verified when it is a verified caller ID on the account', async () => {
    mockedAxios.get
      .mockResolvedValueOnce({ data: { data: [] } })
      .mockResolvedValueOnce({ data: { data: [{ phone_number: '+923151234567', verified_at: '2026-11-01T00:00:00Z' }] } });

    const out = await attachZongOnTelnyx();

    expect(out.status).toBe('verified');
    expect(out.statusMessage).toMatch(/Verified caller ID on the Telnyx account/);
    // filter[phone_number] must be digits only — a leading + returns nothing.
    expect(mockedAxios.get.mock.calls[0][1].params['filter[phone_number]']).toBe('923151234567');
  });

  it('leaves an unknown Telnyx number failed with a hint to send a code', async () => {
    const out = await attachZongOnTelnyx();
    expect(out.status).toBe('failed');
    expect(out.statusMessage).toMatch(/Send code/);
  });

  it('requires the Telnyx API key and connection id', async () => {
    await expect(service.create('u1', { carrier: 'zong', provider: 'telnyx', number: '03151234567', credentials: { apiKey: 'k' } }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('sends a Telnyx SMS code, then verifies the submitted code', async () => {
    const row = await attachZongOnTelnyx();
    mockedAxios.post.mockResolvedValue({ data: {} });

    const challenge = await service.startOwnNumberVerification('u1', row.id);
    expect(challenge.method).toBe('sms');
    expect(mockedAxios.post).toHaveBeenCalledWith(
      'https://api.telnyx.com/v2/verified_numbers',
      { phone_number: '+923151234567', verification_method: 'sms' },
      expect.objectContaining({ headers: { Authorization: `Bearer ${TELNYX.apiKey}` } }),
    );

    mockedAxios.get
      .mockResolvedValueOnce({ data: { data: [] } })
      .mockResolvedValueOnce({ data: { data: [{ phone_number: '+923151234567', verified_at: '2026-11-22T00:00:00Z' }] } });
    const out = await service.confirmOwnNumber('u1', row.id, '12 34 56');

    expect(mockedAxios.post).toHaveBeenLastCalledWith(
      `https://api.telnyx.com/v2/verified_numbers/${encodeURIComponent('+923151234567')}/actions/verify`,
      { verification_code: '123456' }, expect.anything(),
    );
    expect(out.status).toBe('verified');
  });

  it('reports a rejected Telnyx code clearly', async () => {
    const row = await attachZongOnTelnyx();
    mockedAxios.post.mockRejectedValue({ response: { status: 422 } });
    await expect(service.confirmOwnNumber('u1', row.id, '000000')).rejects.toThrow(/not accepted/);
  });

  it('starts a Twilio caller-ID call and returns the code to type on the keypad', async () => {
    const row = await service.create('u1', {
      carrier: 'jazz', provider: 'twilio', number: '0300 1234567',
      credentials: { accountSid: TENANT_SID, authToken: 'tok' },
    });
    mockTwilio.validationRequests.create.mockResolvedValue({ validationCode: 482913 });

    const challenge = await service.startOwnNumberVerification('u1', row.id);

    expect(challenge).toEqual(expect.objectContaining({ method: 'call', code: '482913' }));
    expect(mockTwilio.validationRequests.create).toHaveBeenCalledWith(expect.objectContaining({ phoneNumber: '+923001234567' }));
  });

  it('resolves a Telnyx dial route and exposes the webhook public key only to the server', async () => {
    mockedAxios.get.mockResolvedValueOnce({ data: { data: [{ phone_number: '+923151234567' }] } });
    const publicKey = Buffer.alloc(32, 7).toString('base64');
    const row = await service.create('u1', {
      carrier: 'zong', provider: 'telnyx', number: '03151234567', credentials: { ...TELNYX, publicKey },
    });
    expect(row.status).toBe('verified');

    await expect(service.resolveDialRoute('u1')).resolves.toEqual({
      provider: 'telnyx', phoneNumberId: row.id, from: '+923151234567', apiKey: TELNYX.apiKey, connectionId: TELNYX.connectionId,
    });
    await expect(service.getTelnyxPublicKey(row.id)).resolves.toBe(publicKey);
  });

  it('rejects a malformed Telnyx public key', async () => {
    await expect(service.create('u1', {
      carrier: 'zong', provider: 'telnyx', number: '03151234567', credentials: { ...TELNYX, publicKey: 'short' },
    })).rejects.toThrow(/public key/);
  });
});

describe('PhoneNumbersService — Asterisk (own SIM / local SIP trunk)', () => {
  let service: PhoneNumbersService;
  const repo = memoryRepo();
  let config: Record<string, string>;
  const DIAL = 'PJSIP/{national}@gsm-gateway';

  beforeEach(async () => {
    jest.clearAllMocks();
    repo.reset();
    config = {
      JWT_SECRET: SECRET, BASE_URL: 'https://calls.example.com',
      ASTERISK_ARI_URL: 'http://127.0.0.1:8088/', ASTERISK_ARI_USERNAME: 'ai-agent', ASTERISK_ARI_PASSWORD: 'platform-pw',
    };
    mockedAxios.get.mockResolvedValue({ data: { system: { version: '20.6.0' } } });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PhoneNumbersService,
        { provide: getRepositoryToken(PhoneNumber), useValue: repo },
        { provide: ConfigService, useValue: { get: jest.fn((k: string, d?: any) => config[k] ?? d) } },
      ],
    }).compile();
    service = module.get(PhoneNumbersService);
  });

  it('lists Asterisk first for every Pakistani carrier, with a setup guide for each', () => {
    const cat = service.getCatalogue();
    for (const id of ['jazz', 'zong', 'telenor', 'ufone', 'onic', 'ptcl', 'nayatel', 'wateen']) {
      const carrier = cat.carriers.find(c => c.id === id);
      expect(carrier?.providers[0]).toBe('asterisk');
      expect(carrier?.setupGuide.length).toBeGreaterThan(80);
    }
    for (const p of cat.providers) expect(p.setupSteps.length).toBeGreaterThan(1);
  });

  it('offers every connection type for every carrier, recommended one first', () => {
    const cat = service.getCatalogue();
    const all = cat.providers.map(p => p.id).sort();
    for (const carrier of cat.carriers) expect([...carrier.providers].sort()).toEqual(all);
    expect(cat.carriers.find(c => c.id === 'vapi')?.providers[0]).toBe('vapi');
    expect(cat.carriers.find(c => c.id === 'twilio')?.providers[0]).toBe('twilio');
  });

  it("verifies a Telenor SIM against the platform's Asterisk and routes calls through it", async () => {
    const out = await service.create('u1', {
      carrier: 'telenor', provider: 'asterisk', number: '0345 1234567', credentials: { dialString: DIAL },
    });
    expect(out.status).toBe('verified');
    expect(out.statusMessage).toMatch(/Asterisk 20\.6\.0/);
    expect(mockedAxios.get).toHaveBeenCalledWith('http://127.0.0.1:8088/ari/asterisk/info', expect.objectContaining({
      auth: { username: 'ai-agent', password: 'platform-pw' },
    }));
    await expect(service.resolveDialRoute('u1')).resolves.toEqual({
      provider: 'asterisk', phoneNumberId: out.id, from: '+923451234567', dialString: DIAL,
      ari: { url: 'http://127.0.0.1:8088', username: 'ai-agent', password: 'platform-pw' },
    });
  });

  it("uses the tenant's own Asterisk login when given, and masks the password", async () => {
    const out = await service.create('u1', {
      carrier: 'zong', provider: 'asterisk', number: '03121234567',
      credentials: { dialString: DIAL, ariUrl: 'http://pbx.example.pk:8088', ariUsername: 'me', ariPassword: 'mine-1234' },
    });
    expect(out.credentials.ariPassword).toBe('••••1234');
    const route: any = await service.resolveDialRoute('u1');
    expect(route.ari).toEqual({ url: 'http://pbx.example.pk:8088', username: 'me', password: 'mine-1234' });
  });

  it('fails verification with a clear message when Asterisk is unreachable or not configured', async () => {
    mockedAxios.get.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const down = await service.create('u1', { carrier: 'jazz', provider: 'asterisk', number: '03001234567', credentials: { dialString: DIAL } });
    expect(down.status).toBe('failed');
    expect(down.statusMessage).toMatch(/Cannot reach Asterisk.*ECONNREFUSED/);

    delete config.ASTERISK_ARI_URL;
    const none = await service.create('u1', { carrier: 'jazz', provider: 'asterisk', number: '03001234568', credentials: { dialString: DIAL } });
    expect(none.statusMessage).toMatch(/ASTERISK_ARI_URL/);
  });

  it('rejects unsafe dial strings and malformed ARI URLs', async () => {
    await expect(service.create('u1', {
      carrier: 'jazz', provider: 'asterisk', number: '03001234567', credentials: { dialString: 'PJSIP/{national}@gw,30,G(evil)' },
    })).rejects.toThrow(/Dial string/);
    await expect(service.create('u1', {
      carrier: 'jazz', provider: 'asterisk', number: '03001234567', credentials: { dialString: DIAL, ariUrl: 'http://x/ari?y' },
    })).rejects.toThrow(/ARI URL/);
  });
});
