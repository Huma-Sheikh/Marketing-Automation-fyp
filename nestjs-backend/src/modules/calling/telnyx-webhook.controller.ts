import { Controller, Headers, HttpCode, Post, Req, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { CallingService } from './calling.service';

/**
 * Telnyx Call Control webhooks for calls placed on a tenant's Telnyx number
 * (`webhook_url` is set per dial, so nothing needs configuring in Telnyx).
 *
 * main.ts mounts a raw body parser on this path: the Ed25519 signature covers
 * the exact bytes Telnyx sent, so the body must not be re-serialised.
 */
@Controller('telnyx')
export class TelnyxWebhookController {
  constructor(private readonly callingService: CallingService) {}

  @Post('webhook')
  @HttpCode(200)
  async handle(
    @Req() req: Request,
    @Headers('telnyx-signature-ed25519') signature?: string,
    @Headers('telnyx-timestamp') timestamp?: string,
  ) {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
    const authorised = await this.callingService.handleTelnyxEvent(raw, signature, timestamp);
    if (!authorised) throw new UnauthorizedException('Invalid Telnyx signature');
    return { received: true };
  }
}
