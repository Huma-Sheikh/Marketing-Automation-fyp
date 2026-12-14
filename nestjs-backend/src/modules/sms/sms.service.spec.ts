import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import axios from 'axios';
import { SmsService } from './sms.service';
import { PhoneNumbersService } from '../phone-numbers/phone-numbers.service';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;
const mockPhoneNumbers = { resolveSmsRoute: jest.fn() };

const mockMessagesCreate = jest.fn().mockResolvedValue({ sid: 'SM123' });

jest.mock('twilio', () => ({
  Twilio: jest.fn().mockImplementation(() => ({
    messages: { create: mockMessagesCreate },
  })),
}));

describe('SmsService', () => {
  let service: SmsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SmsService,
        // Reads process.env at call time, like the real ConfigService, so tests can vary env vars.
        { provide: ConfigService, useValue: { get: (key: string) => process.env[key] } },
        { provide: PhoneNumbersService, useValue: mockPhoneNumbers },
      ],
    }).compile();

    service = module.get<SmsService>(SmsService);
    jest.clearAllMocks();
    mockMessagesCreate.mockResolvedValue({ sid: 'SM123' });
    mockedAxios.post.mockResolvedValue({ data: { data: { id: 'msg-1' } } });
    mockPhoneNumbers.resolveSmsRoute.mockResolvedValue({ route: null, reason: '' });
  });

  // ─── sendSms ──────────────────────────────────────────────────────────────────

  describe('sendSms', () => {
    it('returns true when SMS sent successfully', async () => {
      const result = await service.sendSms('+971501234567', 'Hello!');

      expect(result).toBe(true);
      expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
    });

    it('passes correct to, from, body to Twilio', async () => {
      process.env.TWILIO_PHONE_NUMBER = '+12025551234';

      await service.sendSms('+44111', 'Test message');

      expect(mockMessagesCreate).toHaveBeenCalledWith(
        expect.objectContaining({ to: '+44111', from: '+12025551234' }),
      );
    });

    it('truncates message body to 160 characters', async () => {
      const longMsg = 'A'.repeat(200);

      await service.sendSms('+1', longMsg);

      const call = mockMessagesCreate.mock.calls[0][0];
      expect(call.body.length).toBe(160);
    });

    it('returns false when Twilio throws', async () => {
      mockMessagesCreate.mockRejectedValueOnce(new Error('Twilio error'));

      const result = await service.sendSms('+1', 'fail');

      expect(result).toBe(false);
    });
  });

  // ─── sendToLead ───────────────────────────────────────────────────────────────

  describe('sendToLead', () => {
    it('renders the template and reports success', async () => {
      mockMessagesCreate.mockResolvedValueOnce({ sid: 'SM1' });

      const ok = await service.sendToLead(
        { phone: '+1', firstName: 'John', company: 'Acme' },
        'Hi {{firstName}} from {{company}}',
      );

      expect(ok).toBe(true);
      expect(mockMessagesCreate.mock.calls[0][0].body).toContain('Hi John from Acme');
    });

    it('reports failure when Twilio rejects', async () => {
      mockMessagesCreate.mockRejectedValueOnce(new Error('fail'));

      expect(await service.sendToLead({ phone: '+2', firstName: 'Bob' }, 'Hi')).toBe(false);
    });

    it('returns false without calling Twilio when the lead has no phone', async () => {
      expect(await service.sendToLead({ phone: null, firstName: 'No Phone' }, 'Hello')).toBe(false);
      expect(mockMessagesCreate).not.toHaveBeenCalled();
    });

    it('returns false for a null lead rather than throwing', async () => {
      expect(await service.sendToLead(null, 'Hello')).toBe(false);
    });

    it('substitutes {{firstName}} with "there" when missing', async () => {
      mockMessagesCreate.mockResolvedValueOnce({ sid: 'SM1' });

      await service.sendToLead({ phone: '+1', firstName: null, company: '' }, 'Hello {{firstName}}');

      expect(mockMessagesCreate.mock.calls[0][0].body).toContain('Hello there');
    });

    it('replaces every occurrence of a placeholder, not just the first', async () => {
      mockMessagesCreate.mockResolvedValueOnce({ sid: 'SM1' });

      await service.sendToLead({ phone: '+1', firstName: 'Ann' }, '{{firstName}}, hi {{firstName}}');

      expect(mockMessagesCreate.mock.calls[0][0].body).toBe('Ann, hi Ann');
    });
  });
  // ─── provider of the campaign caller number ─────────────────────────────────

  describe('sending on the caller number provider', () => {
    const lead = { phone: '+923001112222', firstName: 'Ali' };

    it('texts through the tenant Telnyx account from the caller number', async () => {
      mockPhoneNumbers.resolveSmsRoute.mockResolvedValue({
        route: { provider: 'telnyx', phoneNumberId: 'pn1', from: '+923009998888', apiKey: 'KEY1' }, reason: '',
      });

      expect(await service.sendToLead(lead, 'Hi {{firstName}}', { userId: 'u1', phoneNumberId: 'pn1' })).toBe(true);

      expect(mockPhoneNumbers.resolveSmsRoute).toHaveBeenCalledWith('u1', 'pn1');
      expect(mockedAxios.post).toHaveBeenCalledWith(
        'https://api.telnyx.com/v2/messages',
        { to: '+923001112222', text: 'Hi Ali', from: '+923009998888' },
        expect.objectContaining({ headers: { Authorization: 'Bearer KEY1' } }),
      );
      expect(mockMessagesCreate).not.toHaveBeenCalled();
    });

    it('uses the Telnyx messaging profile instead of the number when one is set', async () => {
      mockPhoneNumbers.resolveSmsRoute.mockResolvedValue({
        route: { provider: 'telnyx', phoneNumberId: 'pn1', from: '+923009998888', apiKey: 'K', messagingProfileId: 'prof-123' }, reason: '',
      });

      await service.sendToLead(lead, 'Hi', { userId: 'u1' });

      expect(mockedAxios.post.mock.calls[0][1]).toEqual({ to: '+923001112222', text: 'Hi', messaging_profile_id: 'prof-123' });
    });

    it('texts through the tenant Twilio account and messaging service', async () => {
      const twilio = require('twilio');
      mockPhoneNumbers.resolveSmsRoute.mockResolvedValue({
        route: {
          provider: 'twilio', phoneNumberId: 'pn2', from: '+15550001111',
          accountSid: 'ACtenant', authToken: 'tok', messagingServiceSid: 'MG1',
        },
        reason: '',
      });

      await service.sendToLead(lead, 'Hi', { userId: 'u1', phoneNumberId: 'pn2' });

      expect(twilio.Twilio).toHaveBeenCalledWith('ACtenant', 'tok');
      expect(mockMessagesCreate).toHaveBeenCalledWith({ body: 'Hi', to: '+923001112222', messagingServiceSid: 'MG1' });
    });

    it('falls back to the platform Twilio when the number cannot text', async () => {
      process.env.TWILIO_PHONE_NUMBER = '+12025551234';

      await service.sendToLead(lead, 'Hi', { userId: 'u1' });

      expect(mockMessagesCreate).toHaveBeenCalledWith(expect.objectContaining({ from: '+12025551234' }));
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('does not send from another number when the pinned one is unusable', async () => {
      mockPhoneNumbers.resolveSmsRoute.mockRejectedValue(new Error('not verified'));

      expect(await service.sendToLead(lead, 'Hi', { userId: 'u1', phoneNumberId: 'pn1' })).toBe(false);
      expect(mockMessagesCreate).not.toHaveBeenCalled();
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('reports a Telnyx rejection as a failure', async () => {
      mockPhoneNumbers.resolveSmsRoute.mockResolvedValue({
        route: { provider: 'telnyx', phoneNumberId: 'pn1', from: '+1', apiKey: 'K' }, reason: '',
      });
      mockedAxios.post.mockRejectedValueOnce({ message: 'x', response: { data: { errors: [{ detail: 'not SMS capable' }] } } });

      expect(await service.sendToLead(lead, 'Hi', { userId: 'u1' })).toBe(false);
    });
  });
});
