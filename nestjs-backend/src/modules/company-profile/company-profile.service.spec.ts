import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { User } from '../../database/entities/user.entity';
import { CompanyProfileService } from './company-profile.service';

const mockUserRepo = { findOne: jest.fn(), save: jest.fn(u => Promise.resolve(u)) };

const COMPLETE = {
  name: 'Bright Smile Dental', industry: 'Dental clinic', description: 'Family dentist in Lahore',
  target_customers: 'Families nearby', services: ['Whitening'], agent_name: 'Sara', cta: 'Book a consultation',
};

describe('CompanyProfileService', () => {
  let service: CompanyProfileService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [CompanyProfileService, { provide: getRepositoryToken(User), useValue: mockUserRepo }],
    }).compile();
    service = module.get(CompanyProfileService);
  });

  it('defaults the profile name to the sign-up business name and lists what is missing', async () => {
    mockUserRepo.findOne.mockResolvedValue({ id: 'u1', businessName: 'Acme', salesProfile: null, onboardingCompleted: false });

    const view = await service.get('u1');

    expect(view.onboardingCompleted).toBe(false);
    expect(view.profile.name).toBe('Acme');
    expect(view.missing).toContain('at least one service you provide');
    expect(view.missing).not.toContain('business name');
  });

  it('404s for an unknown user', async () => {
    mockUserRepo.findOne.mockResolvedValue(null);
    await expect(service.get('nope')).rejects.toThrow(NotFoundException);
  });

  it('merges a partial step into the stored profile and keeps businessName in sync', async () => {
    const user = { id: 'u1', businessName: 'Acme', salesProfile: { industry: 'SaaS', services: ['A'] }, onboardingCompleted: false };
    mockUserRepo.findOne.mockResolvedValue(user);

    const view = await service.update('u1', { name: 'Acme Ltd', services: ['SEO', 'Ads'], not_services: [] });

    expect(view.profile).toEqual(expect.objectContaining({ name: 'Acme Ltd', industry: 'SaaS', services: ['SEO', 'Ads'] }));
    expect(view.profile.not_services).toBeUndefined();
    expect(mockUserRepo.save).toHaveBeenCalledWith(expect.objectContaining({ businessName: 'Acme Ltd' }));
  });

  it('stops a finished tenant from blanking a required field', async () => {
    mockUserRepo.findOne.mockResolvedValue({ id: 'u1', businessName: 'X', salesProfile: { ...COMPLETE }, onboardingCompleted: true });
    await expect(service.update('u1', { services: [] })).rejects.toThrow(BadRequestException);
  });

  it('refuses to complete onboarding while required fields are missing', async () => {
    mockUserRepo.findOne.mockResolvedValue({ id: 'u1', businessName: 'X', salesProfile: { industry: 'SaaS' }, onboardingCompleted: false });
    await expect(service.complete('u1')).rejects.toThrow(/what your business does/);
    expect(mockUserRepo.save).not.toHaveBeenCalled();
  });

  it('completes onboarding once the profile is filled in', async () => {
    const user: any = { id: 'u1', businessName: 'X', salesProfile: { ...COMPLETE }, onboardingCompleted: false };
    mockUserRepo.findOne.mockResolvedValue(user);

    const view = await service.complete('u1');

    expect(view.onboardingCompleted).toBe(true);
    expect(user.onboardingCompletedAt).toBeInstanceOf(Date);
  });

  it('blocks calling until onboarding is finished', async () => {
    mockUserRepo.findOne.mockResolvedValue({ id: 'u1', onboardingCompleted: false });
    await expect(service.assertReadyToCall('u1')).rejects.toThrow('Finish onboarding first');
    mockUserRepo.findOne.mockResolvedValue({ id: 'u1', onboardingCompleted: true });
    await expect(service.assertReadyToCall('u1')).resolves.toBeUndefined();
  });
});
