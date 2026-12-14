import { Controller, Get, HttpCode, Query, UnauthorizedException } from '@nestjs/common';
import { CallingService } from './calling.service';

/**
 * Called by the Asterisk dialplan (deploy/asterisk/config/extensions.conf,
 * `failed` extension) with CURL when a lead never answered, so the call and
 * lead are marked busy / no-answer / failed. GET because CURL() in the
 * dialplan makes a GET without extra options. The per-call token proves the
 * request came from a call this backend placed.
 */
@Controller('asterisk')
export class AsteriskWebhookController {
  constructor(private readonly callingService: CallingService) {}

  @Get('status')
  @HttpCode(200)
  async status(
    @Query('call') callId: string,
    @Query('token') token: string,
    @Query('reason') reason: string,
  ) {
    const ok = await this.callingService.handleAsteriskStatus(callId, token, reason);
    if (!ok) throw new UnauthorizedException('Invalid call token');
    return { received: true };
  }
}
