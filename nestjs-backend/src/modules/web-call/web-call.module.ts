import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Campaign } from '../../database/entities/campaign.entity';
import { Lead } from '../../database/entities/lead.entity';
import { AiModule } from '../ai/ai.module';
import { CallingModule } from '../calling/calling.module';
import { WebCallController } from './web-call.controller';
import { WebCallGateway } from './web-call.gateway';
import { WebCallService } from './web-call.service';

/** Browser test calls: talk to a campaign's AI agent from the microphone, nothing dialled or saved. */
@Module({
  imports: [TypeOrmModule.forFeature([Campaign, Lead]), AiModule, CallingModule],
  providers: [WebCallService, WebCallGateway],
  controllers: [WebCallController],
})
export class WebCallModule {}
