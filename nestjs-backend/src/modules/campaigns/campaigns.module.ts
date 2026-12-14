import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bull';
import { CampaignsService } from './campaigns.service';
import { CampaignsController } from './campaigns.controller';
import { Campaign } from '../../database/entities/campaign.entity';
import { Lead } from '../../database/entities/lead.entity';
import { CallingModule } from '../calling/calling.module';
import { CompanyProfileModule } from '../company-profile/company-profile.module';
import { PhoneNumbersModule } from '../phone-numbers/phone-numbers.module';
import { OUTREACH_QUEUES } from '../queue/queue.constants';

@Module({
  imports: [
    TypeOrmModule.forFeature([Campaign, Lead]),
    BullModule.registerQueue(...OUTREACH_QUEUES),
    CallingModule,
    CompanyProfileModule,
    PhoneNumbersModule,
  ],
  providers: [CampaignsService],
  controllers: [CampaignsController],
  exports: [CampaignsService],
})
export class CampaignsModule {}
