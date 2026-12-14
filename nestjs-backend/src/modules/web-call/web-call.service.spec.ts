import { NotFoundException } from '@nestjs/common';
import { pcmToWav } from '../calling/audio/codec';
import { WebCallGateway } from './web-call.gateway';
import { WebCallService } from './web-call.service';

const campaignRepo = { findOne: jest.fn() };
const leadRepo = { findOne: jest.fn() };
const callingService = { prepareCallScript: jest.fn(), companyFor: jest.fn() };
const aiService = {
  transcribeAudio: jest.fn(),
  generateResponse: jest.fn(),
  synthesizeSpeech: jest.fn(),
  qualifyLead: jest.fn(),
  extractCallData: jest.fn(),
};

const SCRIPT = {
  opening: 'Hi {{firstName}}, this is Sara from Acme. Is {{company}} still hiring?',
  call_goal: 'Book a demo',
  collect_fields: [{ key: 'budget', label: 'Budget' }],
  provider: 'groq',
};

const wav = () => pcmToWav(new Int16Array(1600).fill(3000), 16000);

describe('WebCallService', () => {
  let service: WebCallService;

  beforeEach(() => {
    jest.clearAllMocks();
    callingService.companyFor.mockResolvedValue({ name: 'Acme' });
    aiService.synthesizeSpeech.mockResolvedValue(wav());
    service = new WebCallService(campaignRepo as any, leadRepo as any, callingService as any, aiService as any);
  });

  describe('prepare', () => {
    it('uses the campaign script with sample values when no lead is chosen', async () => {
      campaignRepo.findOne.mockResolvedValue({ id: 'c1', name: 'Spring', settings: { callScript: SCRIPT } });
      const setup = await service.prepare('u1', { campaignId: 'c1' });

      expect(campaignRepo.findOne).toHaveBeenCalledWith({ where: { id: 'c1', userId: 'u1' } });
      expect(setup.greeting).toBe('Hi there, this is Sara from Acme. Is your company still hiring?');
      expect(setup.plan?.call_goal).toBe('Book a demo');
      expect(setup.collectFields).toEqual([{ key: 'budget', label: 'Budget' }]);
      expect(callingService.prepareCallScript).not.toHaveBeenCalled();
    });

    it('tailors the script to a lead exactly like the dialler does', async () => {
      campaignRepo.findOne.mockResolvedValue({ id: 'c1', name: 'Spring', settings: { callScript: SCRIPT } });
      leadRepo.findOne.mockResolvedValue({ id: 'l1', firstName: 'Ali', lastName: 'Khan' });
      callingService.prepareCallScript.mockResolvedValue({ opening: 'Hi Ali, quick one about Khan Traders.' });

      const setup = await service.prepare('u1', { campaignId: 'c1', leadId: 'l1' });

      expect(callingService.prepareCallScript).toHaveBeenCalledWith('u1', 'l1', expect.objectContaining({ callScript: SCRIPT }));
      expect(setup.leadName).toBe('Ali Khan');
      expect(setup.greeting).toBe('Hi Ali, quick one about Khan Traders.');
    });

    it('lets an explicit campaign greeting win, like a phone call', async () => {
      campaignRepo.findOne.mockResolvedValue({ id: 'c1', name: 'x', settings: { callScript: SCRIPT, greeting: 'Good day!' } });
      expect((await service.prepare('u1', { campaignId: 'c1' })).greeting).toBe('Good day!');
    });

    it('prefers an unsaved wizard script over the stored one', async () => {
      const setup = await service.prepare('u1', { callScript: { opening: 'Edited opener' } });
      expect(setup.greeting).toBe('Edited opener');
      expect(setup.campaignId).toBeNull();
    });

    it('falls back to the default greeting with no script', async () => {
      const setup = await service.prepare('u1', {});
      expect(setup.plan).toBeNull();
      expect(setup.greeting).toMatch(/Hello!/);
    });

    it("rejects another tenant's campaign or lead", async () => {
      campaignRepo.findOne.mockResolvedValue(null);
      await expect(service.prepare('u1', { campaignId: 'c9' })).rejects.toBeInstanceOf(NotFoundException);
      leadRepo.findOne.mockResolvedValue(null);
      await expect(service.prepare('u1', { leadId: 'l9' })).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('tickets', () => {
    it('are single use', async () => {
      const { ticket } = await service.createSession('u1', {});
      expect(service.redeemTicket(ticket)).not.toBeNull();
      expect(service.redeemTicket(ticket)).toBeNull();
      expect(service.redeemTicket('made-up')).toBeNull();
    });

    it('limit open test calls per tenant', async () => {
      await service.createSession('u1', {});
      await service.createSession('u1', {});
      await expect(service.createSession('u1', {})).rejects.toThrow(/already have 2/);
      await expect(service.createSession('u2', {})).resolves.toBeDefined();
    });
  });

  describe('conversation', () => {
    const start = async () => {
      const { ticket } = await service.createSession('u1', {});
      return service.redeemTicket(ticket)!;
    };

    it('greets, then answers a turn through STT → LLM → TTS', async () => {
      const convo = await start();
      const greeting = await service.greet(convo.id);
      expect(greeting?.audio).toBeInstanceOf(Buffer);

      aiService.transcribeAudio.mockResolvedValue(' Who is this? ');
      aiService.generateResponse.mockResolvedValue('Sara from Acme.');
      const turn = await service.handleUtterance(convo.id, new Int16Array(8000));

      expect(turn).toMatchObject({ userText: 'Who is this?', replyText: 'Sara from Acme.' });
      const history = aiService.generateResponse.mock.calls[0][0];
      expect(history.map((m: any) => m.role)).toEqual(['assistant', 'user', 'assistant']);
    });

    it('stays quiet on an empty transcript', async () => {
      const convo = await start();
      aiService.transcribeAudio.mockResolvedValue('');
      expect(await service.handleUtterance(convo.id, new Int16Array(8000))).toBeNull();
      expect(aiService.generateResponse).not.toHaveBeenCalled();
    });

    it('reports what the campaign would record, without saving anything', async () => {
      campaignRepo.findOne.mockResolvedValue({ id: 'c1', name: 'x', settings: { callScript: SCRIPT } });
      const { ticket } = await service.createSession('u1', { campaignId: 'c1' });
      const convo = service.redeemTicket(ticket)!;
      await service.greet(convo.id);
      aiService.transcribeAudio.mockResolvedValue('About 5k a month');
      aiService.generateResponse.mockResolvedValue('Great.');
      await service.handleUtterance(convo.id, new Int16Array(8000));
      aiService.qualifyLead.mockResolvedValue({ outcome: 'interested', score: 80, notes: '' });
      aiService.extractCallData.mockResolvedValue({ values: { budget: '5k/month' }, summary: 'Has budget.' });

      const report = await service.finish(convo.id);

      expect(report).toMatchObject({ outcome: 'interested', score: 80, summary: 'Has budget.' });
      expect(report?.data).toEqual([{ key: 'budget', label: 'Budget', value: '5k/month' }]);
      expect(await service.finish(convo.id)).toBeNull();
      expect(service.getActiveCount()).toBe(0);
    });

    it('reports no-answer when the caller never spoke', async () => {
      const convo = await start();
      const report = await service.finish(convo.id);
      expect(report?.outcome).toBe('no-answer');
      expect(aiService.qualifyLead).not.toHaveBeenCalled();
    });
  });
});

describe('WebCallGateway helpers', () => {
  it('decodes little-endian PCM16', () => {
    const buf = Buffer.alloc(4);
    buf.writeInt16LE(-1234, 0);
    buf.writeInt16LE(4321, 2);
    expect(Array.from(WebCallGateway.toPcm(buf)!)).toEqual([-1234, 4321]);
    expect(WebCallGateway.toPcm(Buffer.alloc(1))).toBeNull();
  });

  it('reads playback length from a WAV header', () => {
    expect(WebCallGateway.wavDurationMs(pcmToWav(new Int16Array(16000), 16000))).toBe(1000);
    expect(WebCallGateway.wavDurationMs(Buffer.from('nope'))).toBe(0);
  });

  it('measures loudness for the echo guard', () => {
    expect(WebCallGateway.rms(new Int16Array([3000, -3000]))).toBe(3000);
    expect(WebCallGateway.rms(new Int16Array())).toBe(0);
  });
});
