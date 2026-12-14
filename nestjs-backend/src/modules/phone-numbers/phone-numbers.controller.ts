import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  ConfirmOwnNumberDto, CreatePhoneNumberDto, StartOwnNumberDto, UpdatePhoneNumberDto,
} from './dto/phone-number.dto';
import { PhoneNumbersService } from './phone-numbers.service';

@Controller('phone-numbers')
@UseGuards(JwtAuthGuard)
export class PhoneNumbersController {
  constructor(private readonly phoneNumbers: PhoneNumbersService) {}

  /** Carriers, connection types and their credential fields — drives the settings form. */
  @Get('catalogue')
  catalogue() {
    return this.phoneNumbers.getCatalogue();
  }

  @Get()
  list(@CurrentUser('id') userId: string) {
    return this.phoneNumbers.list(userId);
  }

  @Post()
  create(@Body() body: CreatePhoneNumberDto, @CurrentUser('id') userId: string) {
    return this.phoneNumbers.create(userId, body);
  }

  @Put(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdatePhoneNumberDto, @CurrentUser('id') userId: string) {
    return this.phoneNumbers.update(userId, id, body);
  }

  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.phoneNumbers.remove(userId, id);
  }

  @Post(':id/verify')
  verify(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.phoneNumbers.verify(userId, id);
  }

  /** Own Jazz/Zong/... number: ask the provider to call/text it a code. */
  @Post(':id/own-number/start')
  startOwnNumber(@Param('id', ParseUUIDPipe) id: string, @Body() body: StartOwnNumberDto, @CurrentUser('id') userId: string) {
    return this.phoneNumbers.startOwnNumberVerification(userId, id, body?.method);
  }

  /** Own number: submit the SMS code (Telnyx) or confirm the keypad code was entered (Twilio). */
  @Post(':id/own-number/confirm')
  confirmOwnNumber(@Param('id', ParseUUIDPipe) id: string, @Body() body: ConfirmOwnNumberDto, @CurrentUser('id') userId: string) {
    return this.phoneNumbers.confirmOwnNumber(userId, id, body?.code);
  }

  @Post(':id/default')
  setDefault(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.phoneNumbers.setDefault(userId, id);
  }
}
