import { Controller, ForbiddenException, Logger, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { escapeXml } from '../../common/utils/escape.util';
import { CallingService } from './calling.service';

/** Fields of Twilio's status callback that we read. Twilio posts form-encoded data with many more. */
interface TwilioStatusCallback {
  CallSid?: string;
  CallStatus?: string;
  CallDuration?: string;
}

/**
 * Public webhooks Twilio calls while placing a call: the TwiML that connects
 * the media stream, and the status callback. Not JWT-guarded, since Twilio
 * cannot authenticate as a tenant — instead every request must carry a valid
 * X-Twilio-Signature (see CallingService.isValidTwilioWebhook), so nobody else
 * can rewrite call/lead statuses or open media streams on our compute.
 */
@Controller('twiml')
export class TwimlController {
  private readonly logger = new Logger(TwimlController.name);

  constructor(
    private readonly config: ConfigService,
    private readonly callingService: CallingService,
  ) {}

  /**
   * The exact URL Twilio requested, as Twilio signed it. Built from BASE_URL
   * (the public host Twilio was given) rather than the Host header, which a
   * tunnel or reverse proxy rewrites.
   */
  private signedUrl(req: Request): string {
    const base = String(this.config.get('BASE_URL', 'http://localhost:3001')).replace(/\/+$/, '');
    return `${base}${req.originalUrl}`;
  }

  private async assertFromTwilio(req: Request) {
    const ok = await this.callingService.isValidTwilioWebhook(
      req.header('x-twilio-signature'), this.signedUrl(req), (req.body ?? {}) as Record<string, any>,
    );
    if (!ok) {
      this.logger.warn(`Rejected unsigned/forged Twilio webhook on ${req.originalUrl}`);
      throw new ForbiddenException('Invalid Twilio signature');
    }
  }

  private streamTwiml(leadId?: string, campaignId?: string): string {
    const params: Array<[string, string]> = [
      ['token', this.callingService.streamToken(leadId, campaignId)],
      ...(leadId ? [['leadId', leadId] as [string, string]] : []),
      ...(campaignId ? [['campaignId', campaignId] as [string, string]] : []),
    ];
    const parameterXml = params
      .map(([name, value]) => `      <Parameter name="${name}" value="${escapeXml(value)}"/>`)
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${this.callingService.streamUrl()}">
${parameterXml}
    </Stream>
  </Connect>
</Response>`;
  }

  @Post('outbound')
  async handleOutbound(@Req() req: Request, @Res() res: Response) {
    await this.assertFromTwilio(req);
    const leadId = typeof req.query.leadId === 'string' ? req.query.leadId : undefined;
    const campaignId = typeof req.query.campaignId === 'string' ? req.query.campaignId : undefined;
    res.type('text/xml').send(this.streamTwiml(leadId, campaignId));
  }

  @Post('inbound')
  async handleInbound(@Req() req: Request, @Res() res: Response) {
    await this.assertFromTwilio(req);
    res.type('text/xml').send(this.streamTwiml());
  }

  @Post('status')
  async handleStatus(@Req() req: Request) {
    await this.assertFromTwilio(req);
    const body = (req.body ?? {}) as TwilioStatusCallback;
    const duration = body.CallDuration ? Number(body.CallDuration) : undefined;
    this.logger.log(`Call ${body.CallSid}: ${body.CallStatus} (${duration ?? 0}s)`);
    await this.callingService.recordStatusCallback(body.CallSid, body.CallStatus, duration);
    return { received: true };
  }
}
