import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CampaignsService, isDemoLead } from './campaigns.service';
import { Campaign } from '../../database/entities/campaign.entity';
import { Lead } from '../../database/entities/lead.entity';
import { getQueueToken } from '@nestjs/bull';
import { CallingService } from '../calling/calling.service';
import { CompanyProfileService } from '../company-profile/company-profile.service';
import { ConfigService } from '@nestjs/config';
import { PhoneNumbersService } from '../phone-numbers/phone-numbers.service';

const configValues: Record<string, string> = {};
const mockConfig = { get: jest.fn((key: string) => configValues[key]) };

const mockCampaignRepo = {
  create: jest.fn(),
  save: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  update: jest.fn(),
  delete: jest.fn(),
};

const mockLeadRepo = {
  find: jest.fn(),
  findOne: jest.fn(),
};

const mockCompanyProfiles = {
  assertReadyToCall: jest.fn(),
};

const mockCallingService = {
  prepareCallScript: jest.fn(),
  draftCampaignScript: jest.fn(),
  draftCampaignContent: jest.fn(),
  startCampaignCalls: jest.fn(),
  stopCampaign: jest.fn(),
  assertCallerNumberUsable: jest.fn(),
  getActiveCallCount: jest.fn().mockReturnValue(0),
};

const mockPhoneNumbers = {
  resolveSmsRoute: jest.fn(),
};

const makeQueue = () => ({
  addBulk: jest.fn().mockResolvedValue([]),
  getJobs: jest.fn().mockResolvedValue([]),
});

let mockEmailQueue: ReturnType<typeof makeQueue>;
let mockSmsQueue: ReturnType<typeof makeQueue>;

describe('CampaignsService', () => {
  let service: CampaignsService;

  beforeEach(async () => {
    mockEmailQueue = makeQueue();
    mockSmsQueue = makeQueue();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CampaignsService,
        { provide: getRepositoryToken(Campaign), useValue: mockCampaignRepo },
        { provide: getRepositoryToken(Lead), useValue: mockLeadRepo },
        { provide: CallingService, useValue: mockCallingService },
        { provide: CompanyProfileService, useValue: mockCompanyProfiles },
        { provide: ConfigService, useValue: mockConfig },
        { provide: PhoneNumbersService, useValue: mockPhoneNumbers },
        { provide: getQueueToken('email'), useValue: mockEmailQueue },
        { provide: getQueueToken('sms'), useValue: mockSmsQueue },
      ],
    }).compile();

    service = module.get<CampaignsService>(CampaignsService);
    jest.clearAllMocks();
    // No other campaigns by default, so no lead is claimed elsewhere.
    mockCampaignRepo.find.mockResolvedValue([]);
    mockPhoneNumbers.resolveSmsRoute.mockResolvedValue({ route: null, reason: 'No number of yours is attached' });
  });

  // ─── createCampaign ───────────────────────────────────────────────────────────

  describe('createCampaign', () => {
    it('creates and saves a campaign with status "draft"', async () => {
      const dto = { name: 'Q1 Outreach', type: 'call' as const };
      const entity = { id: 'c1', ...dto, status: 'draft', userId: 'u1' };
      mockCampaignRepo.create.mockReturnValue(entity);
      mockCampaignRepo.save.mockResolvedValue(entity);

      const result = await service.createCampaign('u1', dto);

      expect(mockCampaignRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', name: 'Q1 Outreach', type: 'call', status: 'draft' }),
      );
      expect(result).toEqual(entity);
    });

    it('uses empty object as default settings', async () => {
      const entity = { id: 'c2', status: 'draft' };
      mockCampaignRepo.create.mockReturnValue(entity);
      mockCampaignRepo.save.mockResolvedValue(entity);

      await service.createCampaign('u1', { name: 'Test', type: 'email' });

      expect(mockCampaignRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ settings: {} }),
      );
    });
  });

  // ─── startCampaign ────────────────────────────────────────────────────────────

  describe('startCampaign', () => {
    it('throws NotFoundException when campaign does not exist', async () => {
      mockCampaignRepo.findOne.mockResolvedValue(null);

      await expect(service.startCampaign('nonexistent', 'u1'))
        .rejects.toThrow(NotFoundException);
    });

    it('returns "Already running" message if campaign already running', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c1', status: 'running', type: 'call', settings: {} });

      const result = await service.startCampaign('c1', 'u1');

      expect(result).toEqual({ message: 'Already running' });
    });

    it('throws NotFoundException when no new leads available', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c1', status: 'draft', type: 'call', settings: {} });
      mockLeadRepo.find.mockResolvedValue([]);

      await expect(service.startCampaign('c1', 'u1'))
        .rejects.toThrow(NotFoundException);
    });

    it('refuses to contact sample (demo) leads', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c1', status: 'draft', type: 'email', settings: {} });
      mockLeadRepo.find.mockResolvedValue([
        { id: 'l1', email: 'ahmed@techcorp.ae', status: 'new', rawData: { isDemoData: true } },
      ]);

      await expect(service.startCampaign('c1', 'u1')).rejects.toThrow(/sample \(demo\) leads/);
      expect(mockEmailQueue.addBulk).not.toHaveBeenCalled();
    });

    it('skips demo leads but still contacts real ones', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c1', status: 'draft', type: 'email', settings: {} });
      mockLeadRepo.find.mockResolvedValue([
        { id: 'demo', email: 'ahmed@techcorp.ae', status: 'new', rawData: { isDemoData: true } },
        { id: 'real', email: 'real@example.com', status: 'new', rawData: null },
      ]);

      const result = await service.startCampaign('c1', 'u1');

      expect(result).toMatchObject({ totalLeads: 1 });
      const jobs = mockEmailQueue.addBulk.mock.calls[0][0];
      expect(jobs.map((j: any) => j.data.lead.id)).toEqual(['real']);
    });

    it('isDemoLead reads the flag from rawData', () => {
      expect(isDemoLead({ rawData: { isDemoData: true } })).toBe(true);
      expect(isDemoLead({ rawData: { isDemoData: false } })).toBe(false);
      expect(isDemoLead({ rawData: null as any })).toBe(false);
    });

    it('starts call campaign and delegates to CallingService', async () => {
      const leads = [
        { id: 'l1', phone: '+971501234567', status: 'new' },
        { id: 'l2', phone: '+12125551234', status: 'new' },
      ];
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c1', status: 'draft', type: 'call', settings: { maxConcurrentCalls: 5 } });
      mockLeadRepo.find.mockResolvedValue(leads);
      mockCampaignRepo.update.mockResolvedValue({});
      mockCallingService.startCampaignCalls.mockResolvedValue({ queued: 2 });

      const result = await service.startCampaign('c1', 'u1');

      // An "all unworked leads" campaign records who it took.
      expect(mockCampaignRepo.update).toHaveBeenCalledWith('c1', {
        status: 'running', totalLeads: 2, settings: { maxConcurrentCalls: 5, leadIds: ['l1', 'l2'] },
      });
      expect(mockCallingService.startCampaignCalls).toHaveBeenCalledWith(
        'c1', 'u1', expect.any(Array), expect.objectContaining({ maxConcurrentCalls: 5 }),
      );
      expect(result.message).toBe('Campaign started');
    });

    it('refuses to start a calling campaign before onboarding is finished', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c1', status: 'draft', type: 'call', settings: {} });
      mockCompanyProfiles.assertReadyToCall.mockRejectedValueOnce(new BadRequestException('Finish onboarding first'));

      await expect(service.startCampaign('c1', 'u1')).rejects.toThrow('Finish onboarding first');
      expect(mockCampaignRepo.update).not.toHaveBeenCalled();
      expect(mockCallingService.startCampaignCalls).not.toHaveBeenCalled();
    });

    it('does not require onboarding for email-only campaigns', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c1', status: 'draft', type: 'email', settings: {} });
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', email: 'a@b.com', status: 'new' }]);

      await service.startCampaign('c1', 'u1');

      expect(mockCompanyProfiles.assertReadyToCall).not.toHaveBeenCalled();
    });

    it('refuses to start when the pinned caller number is unusable, before queueing anything', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c1', status: 'draft', type: 'call', settings: { phoneNumberId: 'pn1' } });
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', phone: '+923001234567', status: 'new' }]);
      mockCallingService.assertCallerNumberUsable.mockRejectedValue(new BadRequestException('not verified'));

      await expect(service.startCampaign('c1', 'u1')).rejects.toThrow('not verified');

      expect(mockCallingService.assertCallerNumberUsable).toHaveBeenCalledWith('u1', 'pn1');
      expect(mockCampaignRepo.update).not.toHaveBeenCalled();
      expect(mockCallingService.startCampaignCalls).not.toHaveBeenCalled();
    });

    it('queues email jobs instead of sending inline', async () => {
      const leads = [{ id: 'l1', email: 'a@a.com', status: 'new' }];
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c2', status: 'draft', type: 'email', settings: {} });
      mockLeadRepo.find.mockResolvedValue(leads);
      mockCampaignRepo.update.mockResolvedValue({});

      const result = await service.startCampaign('c2', 'u1');

      expect(mockEmailQueue.addBulk).toHaveBeenCalledTimes(1);
      expect(mockEmailQueue.addBulk.mock.calls[0][0]).toHaveLength(1);
      expect(result.results.email).toEqual({ queued: 1, skipped: 0 });
      expect(mockCallingService.startCampaignCalls).not.toHaveBeenCalled();
    });

    it('tags every queued email job with its campaign id', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c2', status: 'draft', type: 'email', settings: {} });
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', email: 'a@a.com' }]);
      mockCampaignRepo.update.mockResolvedValue({});

      await service.startCampaign('c2', 'u1');

      expect(mockEmailQueue.addBulk.mock.calls[0][0][0]).toEqual(
        expect.objectContaining({
          name: 'send-email',
          data: expect.objectContaining({ campaignId: 'c2' }),
        }),
      );
    });

    it('queues SMS jobs instead of sending inline', async () => {
      const leads = [{ id: 'l1', phone: '+1111', status: 'new' }];
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c3', status: 'draft', type: 'sms', settings: {} });
      mockLeadRepo.find.mockResolvedValue(leads);
      mockCampaignRepo.update.mockResolvedValue({});

      const result = await service.startCampaign('c3', 'u1');

      expect(mockSmsQueue.addBulk).toHaveBeenCalledTimes(1);
      expect(result.results.sms).toEqual({ queued: 1, skipped: 0 });
    });

    it('does not touch the queues when no lead has the needed contact detail', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c3', status: 'draft', type: 'email', settings: {} });
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', email: null }]);
      mockCampaignRepo.update.mockResolvedValue({});

      const result = await service.startCampaign('c3', 'u1');

      expect(mockEmailQueue.addBulk).not.toHaveBeenCalled();
      expect(result.results.email).toEqual({ queued: 0, skipped: 1 });
    });

    it('starts all channels for "mixed" campaign', async () => {
      const leads = [{ id: 'l1', phone: '+1', email: 'x@x.com', status: 'new' }];
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c4', status: 'draft', type: 'mixed', settings: {} });
      mockLeadRepo.find.mockResolvedValue(leads);
      mockCampaignRepo.update.mockResolvedValue({});
      mockCallingService.startCampaignCalls.mockResolvedValue({});

      await service.startCampaign('c4', 'u1');

      expect(mockCallingService.startCampaignCalls).toHaveBeenCalled();
      expect(mockEmailQueue.addBulk).toHaveBeenCalled();
      expect(mockSmsQueue.addBulk).toHaveBeenCalled();
    });

    it('only calls leads with a phone number for call campaigns', async () => {
      const leads = [
        { id: 'l1', phone: '+1', status: 'new' },
        { id: 'l2', phone: null, status: 'new' },
      ];
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c5', status: 'draft', type: 'call', settings: {} });
      mockLeadRepo.find.mockResolvedValue(leads);
      mockCampaignRepo.update.mockResolvedValue({});
      mockCallingService.startCampaignCalls.mockResolvedValue({});

      await service.startCampaign('c5', 'u1');

      const calledLeads = mockCallingService.startCampaignCalls.mock.calls[0][2];
      expect(calledLeads).toHaveLength(1);
      expect(calledLeads[0].id).toBe('l1');
    });

    // Previously every campaign implicitly targeted *all* of the user's leads
    // with status 'new', so two campaigns could not address different segments.
    it('targets the explicit lead selection when settings.leadIds is given', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({
        id: 'c6', status: 'draft', type: 'call', settings: { leadIds: ['l1', 'l2'] },
      });
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', phone: '+1' }, { id: 'l2', phone: '+2' }]);
      mockCampaignRepo.update.mockResolvedValue({});
      mockCallingService.startCampaignCalls.mockResolvedValue({});

      await service.startCampaign('c6', 'u1');

      const where = mockLeadRepo.find.mock.calls[0][0].where;
      expect(where.userId).toBe('u1');
      expect(where.id).toBeDefined();       // In(['l1','l2'])
      expect(where.status).toBeUndefined(); // not restricted to unworked leads
    });

    it('falls back to unworked leads when no selection is given', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c7', status: 'draft', type: 'call', settings: {} });
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', phone: '+1' }]);
      mockCampaignRepo.update.mockResolvedValue({});
      mockCallingService.startCampaignCalls.mockResolvedValue({});

      await service.startCampaign('c7', 'u1');

      expect(mockLeadRepo.find).toHaveBeenCalledWith({ where: { userId: 'u1', status: 'new' } });
    });

    it('skips leads another campaign already has on the same channel', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c8', status: 'draft', type: 'call', settings: { leadIds: ['l1', 'l2'] } });
      mockCampaignRepo.find.mockResolvedValue([
        { id: 'other', type: 'call', settings: { leadIds: ['l1'] } },
        { id: 'c8', type: 'call', settings: { leadIds: ['l1', 'l2'] } }, // itself: ignored
      ]);
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', phone: '+1' }, { id: 'l2', phone: '+2' }]);
      mockCallingService.startCampaignCalls.mockResolvedValue({});

      const result = await service.startCampaign('c8', 'u1');

      const called = mockCallingService.startCampaignCalls.mock.calls[0][2];
      expect(called.map((l: any) => l.id)).toEqual(['l2']);
      expect(result.totalLeads).toBe(1);
    });

    it('still texts a lead that another campaign only calls', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c9', status: 'draft', type: 'sms', settings: { leadIds: ['l1'] } });
      mockCampaignRepo.find.mockResolvedValue([{ id: 'calls', type: 'call', settings: { leadIds: ['l1'] } }]);
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', phone: '+1' }]);

      const result = await service.startCampaign('c9', 'u1');

      expect(result.results.sms).toEqual({ queued: 1, skipped: 0 });
    });

    it('refuses to start when every lead is taken on its channel', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c10', status: 'draft', type: 'call', settings: {} });
      mockCampaignRepo.find.mockResolvedValue([{ id: 'other', type: 'mixed', settings: { leadIds: ['l1'] } }]);
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', phone: '+1' }]);

      await expect(service.startCampaign('c10', 'u1')).rejects.toThrow('already in another campaign');
      expect(mockCampaignRepo.update).not.toHaveBeenCalled();
    });

    it('sends SMS on the campaign caller number and checks it before queueing', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c11', status: 'draft', type: 'sms', settings: { phoneNumberId: 'pn1' } });
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', phone: '+1' }]);

      await service.startCampaign('c11', 'u1');

      expect(mockPhoneNumbers.resolveSmsRoute).toHaveBeenCalledWith('u1', 'pn1');
      expect(mockSmsQueue.addBulk.mock.calls[0][0][0].data).toEqual(
        expect.objectContaining({ userId: 'u1', phoneNumberId: 'pn1', campaignId: 'c11' }),
      );
    });

    it('does not queue SMS when the pinned number is unusable', async () => {
      mockCampaignRepo.findOne.mockResolvedValue({ id: 'c12', status: 'draft', type: 'sms', settings: { phoneNumberId: 'pn1' } });
      mockLeadRepo.find.mockResolvedValue([{ id: 'l1', phone: '+1' }]);
      mockPhoneNumbers.resolveSmsRoute.mockRejectedValue(new BadRequestException('not verified'));

      await expect(service.startCampaign('c12', 'u1')).rejects.toThrow('not verified');
      expect(mockSmsQueue.addBulk).not.toHaveBeenCalled();
    });
  });

  describe('createCampaign lead claims', () => {
    it('drops leads already used on every channel of the new campaign', async () => {
      mockCampaignRepo.find.mockResolvedValue([{ id: 'x', type: 'call', settings: { leadIds: ['l1'] } }]);
      mockCampaignRepo.create.mockImplementation((v) => v);
      mockCampaignRepo.save.mockImplementation(async (v) => v);

      const saved: any = await service.createCampaign('u1', { name: 'n', type: 'call', settings: { leadIds: ['l1', 'l2'] } });

      expect(saved.settings.leadIds).toEqual(['l2']);
    });

    it('keeps a call-claimed lead for an SMS campaign', async () => {
      mockCampaignRepo.find.mockResolvedValue([{ id: 'x', type: 'call', settings: { leadIds: ['l1'] } }]);
      mockCampaignRepo.create.mockImplementation((v) => v);
      mockCampaignRepo.save.mockImplementation(async (v) => v);

      const saved: any = await service.createCampaign('u1', { name: 'n', type: 'sms', settings: { leadIds: ['l1'] } });

      expect(saved.settings.leadIds).toEqual(['l1']);
    });

    it('rejects a selection that is entirely taken', async () => {
      mockCampaignRepo.find.mockResolvedValue([{ id: 'x', type: 'mixed', settings: { leadIds: ['l1'] } }]);

      await expect(service.createCampaign('u1', { name: 'n', type: 'sms', settings: { leadIds: ['l1'] } }))
        .rejects.toThrow(BadRequestException);
    });

    it('lists claimed leads per channel', async () => {
      mockCampaignRepo.find.mockResolvedValue([
        { id: 'a', type: 'call', settings: { leadIds: ['l1'] } },
        { id: 'b', type: 'mixed', settings: { leadIds: ['l2'] } },
        { id: 'c', type: 'email', settings: {} },
      ]);

      await expect(service.claimedLeadIds('u1')).resolves.toEqual({
        call: ['l1', 'l2'], email: ['l2'], sms: ['l2'],
      });
    });
  });

  // ─── stopCampaign ─────────────────────────────────────────────────────────────

  describe('stopCampaign', () => {
    it('updates status to "paused" and stops calls', async () => {
      mockCampaignRepo.update.mockResolvedValue({ affected: 1 });
      mockCallingService.stopCampaign.mockResolvedValue(undefined);

      const result = await service.stopCampaign('c1', 'u1');

      expect(mockCampaignRepo.update).toHaveBeenCalledWith(
        { id: 'c1', userId: 'u1' },
        { status: 'paused' },
      );
      expect(mockCallingService.stopCampaign).toHaveBeenCalledWith('c1');
      expect(result).toEqual({ message: 'Campaign stopped' });
    });

    it('removes this campaign\u2019s pending outreach jobs and leaves others alone', async () => {
      mockCampaignRepo.update.mockResolvedValue({ affected: 1 });
      mockCallingService.stopCampaign.mockResolvedValue(undefined);

      const mine = { data: { campaignId: 'c1' }, remove: jest.fn() };
      const theirs = { data: { campaignId: 'other' }, remove: jest.fn() };
      mockEmailQueue.getJobs.mockResolvedValue([mine, theirs]);

      await service.stopCampaign('c1', 'u1');

      expect(mine.remove).toHaveBeenCalled();
      expect(theirs.remove).not.toHaveBeenCalled();
    });

    it('throws NotFound and stops no calls for a campaign owned by someone else', async () => {
      mockCampaignRepo.update.mockResolvedValue({ affected: 0 });

      await expect(service.stopCampaign('c1', 'attacker')).rejects.toThrow(NotFoundException);
      expect(mockCallingService.stopCampaign).not.toHaveBeenCalled();
    });
  });

  // ─── getCampaigns ─────────────────────────────────────────────────────────────

  describe('getCampaigns', () => {
    it('returns campaigns ordered by createdAt DESC', async () => {
      const campaigns = [{ id: 'c2' }, { id: 'c1' }];
      mockCampaignRepo.find.mockResolvedValue(campaigns);

      const result = await service.getCampaigns('u1');

      expect(mockCampaignRepo.find).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        order: { createdAt: 'DESC' },
      });
      expect(result).toEqual(campaigns);
    });
  });

  // ─── getCampaignStats ─────────────────────────────────────────────────────────

  describe('getCampaignStats', () => {
    it('returns campaign and active call count', async () => {
      const campaign = { id: 'c1', name: 'Test' };
      mockCampaignRepo.findOne.mockResolvedValue(campaign);
      mockCallingService.getActiveCallCount.mockReturnValue(3);

      const result = await service.getCampaignStats('c1', 'u1');

      expect(mockCampaignRepo.findOne).toHaveBeenCalledWith({ where: { id: 'c1', userId: 'u1' } });
      expect(result.campaign).toEqual(campaign);
      expect(result.activeCalls).toBe(3);
    });

    it('throws NotFound for a campaign owned by someone else', async () => {
      mockCampaignRepo.findOne.mockResolvedValue(null);

      await expect(service.getCampaignStats('c1', 'attacker')).rejects.toThrow(NotFoundException);
    });
  });

  // ─── deleteCampaign ───────────────────────────────────────────────────────────

  describe('deleteCampaign', () => {
    it('deletes campaign scoped to the owning user', async () => {
      mockCampaignRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.deleteCampaign('c1', 'u1');

      expect(mockCampaignRepo.delete).toHaveBeenCalledWith({ id: 'c1', userId: 'u1' });
      expect(result).toEqual({ deleted: true });
    });

    it('throws NotFound rather than deleting a campaign owned by someone else', async () => {
      mockCampaignRepo.delete.mockResolvedValue({ affected: 0 });

      await expect(service.deleteCampaign('c1', 'attacker')).rejects.toThrow(NotFoundException);
    });
  });

  // ─── previewScript ────────────────────────────────────────────────────────────

  describe('previewScript', () => {
    it('returns the AI script for one of the caller\'s own leads', async () => {
      mockLeadRepo.findOne.mockResolvedValue({ id: 'l1', firstName: 'Ali', lastName: 'Khan', company: 'Smile Hub' });
      mockCallingService.prepareCallScript.mockResolvedValue({ opening: 'Hi Ali' });

      const result = await service.previewScript('u1', 'l1');

      expect(mockLeadRepo.findOne).toHaveBeenCalledWith({ where: { id: 'l1', userId: 'u1' } });
      expect(result).toEqual({ lead: { id: 'l1', name: 'Ali Khan', company: 'Smile Hub' }, script: { opening: 'Hi Ali' } });
    });

    it('404s for another tenant\'s lead', async () => {
      mockLeadRepo.findOne.mockResolvedValue(null);
      await expect(service.previewScript('u1', 'l1')).rejects.toThrow(NotFoundException);
      expect(mockCallingService.prepareCallScript).not.toHaveBeenCalled();
    });

    it('reports the script writer being down', async () => {
      mockLeadRepo.findOne.mockResolvedValue({ id: 'l1' });
      mockCallingService.prepareCallScript.mockResolvedValue(null);
      await expect(service.previewScript('u1', 'l1')).rejects.toThrow('unavailable');
    });
  });

  // ─── draftCallScript ──────────────────────────────────────────────────────────

  describe('draftCallScript', () => {
    it('returns the AI-written campaign script', async () => {
      mockCallingService.draftCampaignScript.mockResolvedValue({ opening: 'Hi {{firstName}}' });
      await expect(service.draftCallScript('u1')).resolves.toEqual({ opening: 'Hi {{firstName}}' });
    });

    it('requires onboarding first', async () => {
      mockCompanyProfiles.assertReadyToCall.mockRejectedValueOnce(new BadRequestException('Finish onboarding first'));
      await expect(service.draftCallScript('u1')).rejects.toThrow('Finish onboarding first');
      expect(mockCallingService.draftCampaignScript).not.toHaveBeenCalled();
    });

    it('reports the script writer being down', async () => {
      mockCallingService.draftCampaignScript.mockResolvedValue(null);
      await expect(service.draftCallScript('u1')).rejects.toThrow('unavailable');
    });

    it('previews with the unsaved script from the wizard', async () => {
      mockLeadRepo.findOne.mockResolvedValue({ id: 'l1' });
      mockCallingService.prepareCallScript.mockResolvedValue({ opening: 'Hi' });
      const callScript = { opening: 'Edited {{firstName}}' };

      await service.previewScript('u1', 'l1', callScript);

      expect(mockCallingService.prepareCallScript).toHaveBeenCalledWith('u1', 'l1', { callScript });
    });
  });

  // ─── draftContent / channelStatus ─────────────────────────────────────────────

  describe('draftContent', () => {
    it('drafts each selected channel once', async () => {
      mockCallingService.draftCampaignContent.mockResolvedValue({ email: { subject: 'Hi', body: 'B' } });
      await expect(service.draftContent('u1', ['email', 'email'])).resolves.toEqual({ email: { subject: 'Hi', body: 'B' } });
      expect(mockCallingService.draftCampaignContent).toHaveBeenCalledWith('u1', ['email']);
    });

    it('reports the AI writer being down', async () => {
      mockCallingService.draftCampaignContent.mockResolvedValue(null);
      await expect(service.draftContent('u1', ['sms'])).rejects.toThrow('unavailable');
    });
  });

  describe('channelStatus', () => {
    afterEach(() => { for (const k of Object.keys(configValues)) delete configValues[k]; });

    it('flags missing sending keys when no caller number is attached', async () => {
      const status = await service.channelStatus('u1');
      expect(status.email.ready).toBe(false);
      expect(status.email.detail).toContain('RESEND_API_KEY');
      expect(status.sms.ready).toBe(false);
      expect(status.sms.detail).toContain('Telnyx or Twilio caller number');
    });

    it('is ready once the platform keys are set', async () => {
      Object.assign(configValues, {
        RESEND_API_KEY: 're_live_123',
        TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'b'.repeat(32), TWILIO_PHONE_NUMBER: '+15550000000',
      });
      const status = await service.channelStatus('u1');
      expect(status.email.ready).toBe(true);
      expect(status.sms.ready).toBe(true);
    });

    it('uses the caller number provider for SMS, without platform Twilio keys', async () => {
      mockPhoneNumbers.resolveSmsRoute.mockResolvedValue({
        route: { provider: 'telnyx', phoneNumberId: 'pn1', from: '+923001234567', apiKey: 'KEY' }, reason: '',
      });
      const status = await service.channelStatus('u1', 'pn1');
      expect(mockPhoneNumbers.resolveSmsRoute).toHaveBeenCalledWith('u1', 'pn1');
      expect(status.sms).toEqual({ ready: true, detail: 'Sending from +923001234567 through your Telnyx account' });
    });

    it('explains when the caller number provider cannot text', async () => {
      mockPhoneNumbers.resolveSmsRoute.mockResolvedValue({ route: null, reason: '+92300 is connected through Asterisk, which cannot send SMS' });
      const status = await service.channelStatus('u1');
      expect(status.sms.ready).toBe(false);
      expect(status.sms.detail).toContain('Asterisk');
    });
  });
});
