import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { renderTemplate } from '../../common/utils/template.util';
import { PhoneNumbersService, SmsRoute } from '../phone-numbers/phone-numbers.service';
import { TELNYX_API_BASE } from '../phone-numbers/providers';
import { OutreachLead } from '../queue/queue.types';

/** One SMS segment. Longer messages are truncated rather than billed as multi-part. */
const MAX_SMS_LENGTH = 160;

/** Which tenant number a campaign SMS goes out on (the campaign's caller number). */
export interface SmsSender {
  userId: string;
  /** Absent = the tenant's default number, then the platform's Twilio. */
  phoneNumberId?: string;
}

/**
 * Sends campaign SMS on the same provider the campaign calls through: the
 * tenant's Telnyx or Twilio account behind the selected caller number. Only
 * when no such number is attached (or its provider cannot text) does it fall
 * back to the platform Twilio account in .env. Failures are logged and
 * reported as `false`.
 */
@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly phoneNumbers: PhoneNumbersService,
  ) {}

  async sendSms(to: string, message: string, route?: SmsRoute | null): Promise<boolean> {
    const body = message.substring(0, MAX_SMS_LENGTH);
    try {
      if (route?.provider === 'telnyx') {
        const { data } = await axios.post(
          `${TELNYX_API_BASE}/messages`,
          route.messagingProfileId
            ? { to, text: body, messaging_profile_id: route.messagingProfileId }
            : { to, text: body, from: route.from },
          { headers: { Authorization: `Bearer ${route.apiKey}` }, timeout: 15_000 },
        );
        this.logger.log(`SMS sent to ${to} via Telnyx: ${data?.data?.id ?? 'ok'}`);
        return true;
      }

      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const twilio = require('twilio');
      const client = new twilio.Twilio(
        route?.accountSid || this.config.get<string>('TWILIO_ACCOUNT_SID'),
        route?.accountSid ? route.authToken : this.config.get<string>('TWILIO_AUTH_TOKEN'),
      );
      const sender = route?.messagingServiceSid
        ? { messagingServiceSid: route.messagingServiceSid }
        : { from: route?.from || this.config.get<string>('TWILIO_PHONE_NUMBER') };
      const msg = await client.messages.create({ body, to, ...sender });
      this.logger.log(`SMS sent to ${to} via Twilio: ${msg.sid}`);
      return true;
    } catch (err) {
      const detail = err?.response?.data?.errors?.[0]?.detail ?? err.message;
      this.logger.error(`SMS failed to ${to}${route ? ` (${route.provider}, ${route.from})` : ''}: ${detail}`);
      return false;
    }
  }

  /**
   * Render and send one campaign SMS. Bulk sending is driven by the `sms` queue
   * (see queue/outreach.processor.ts), which applies the rate limit that used to
   * be a 1-second sleep inside the request handler.
   */
  async sendToLead(lead: OutreachLead, template: string, sender?: SmsSender): Promise<boolean> {
    if (!lead?.phone) return false;
    let route: SmsRoute | null = null;
    if (sender?.userId) {
      try {
        route = (await this.phoneNumbers.resolveSmsRoute(sender.userId, sender.phoneNumberId)).route;
      } catch (err) {
        // A campaign pinned to a number must not silently text from a different one.
        this.logger.error(`SMS to ${lead.phone} not sent: ${err.message}`);
        return false;
      }
    }
    const message = renderTemplate(template, {
      firstName: lead.firstName || 'there',
      lastName: lead.lastName || '',
      company: lead.company || 'your business',
    });
    return this.sendSms(lead.phone, message, route);
  }
}
