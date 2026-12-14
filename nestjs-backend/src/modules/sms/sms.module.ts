import { Module } from '@nestjs/common';
import { PhoneNumbersModule } from '../phone-numbers/phone-numbers.module';
import { SmsService } from './sms.service';
@Module({ imports: [PhoneNumbersModule], providers: [SmsService], exports: [SmsService] })
export class SmsModule {}
