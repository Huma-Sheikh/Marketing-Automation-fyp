import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bull';
import { validateEnv } from './config/env.validation';
import { DatabaseModule } from './database/database.module';
import { AiModule } from './modules/ai/ai.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { AuthModule } from './modules/auth/auth.module';
import { BillingModule } from './modules/billing/billing.module';
import { BusinessModule } from './modules/business/business.module';
import { CallingModule } from './modules/calling/calling.module';
import { CampaignsModule } from './modules/campaigns/campaigns.module';
import { CompanyProfileModule } from './modules/company-profile/company-profile.module';
import { EmailModule } from './modules/email/email.module';
import { HealthModule } from './modules/health/health.module';
import { LeadsModule } from './modules/leads/leads.module';
import { PhoneNumbersModule } from './modules/phone-numbers/phone-numbers.module';
import { QueueModule } from './modules/queue/queue.module';
import { SmsModule } from './modules/sms/sms.module';
import { WhitelabelModule } from './modules/whitelabel/whitelabel.module';
import { WebCallModule } from './modules/web-call/web-call.module';

/**
 * Bull's Redis connection. REDIS_URL (redis:// or rediss:// for TLS) wins —
 * that is the form hosted Redis gives you (Upstash, Redis Cloud, Render) —
 * otherwise REDIS_HOST/PORT plus optional REDIS_PASSWORD/USERNAME/TLS.
 */
export function redisOptions(config: ConfigService) {
  const url = config.get<string>('REDIS_URL');
  if (url) {
    const u = new URL(url);
    return {
      host: u.hostname,
      port: Number(u.port || 6379),
      ...(u.username && u.username !== 'default' ? { username: decodeURIComponent(u.username) } : {}),
      ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
      ...(u.protocol === 'rediss:' ? { tls: { servername: u.hostname } } : {}),
    };
  }
  const password = config.get<string>('REDIS_PASSWORD');
  const username = config.get<string>('REDIS_USERNAME');
  const host = config.get<string>('REDIS_HOST', 'localhost');
  return {
    host,
    port: config.get<number>('REDIS_PORT', 6379),
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(config.get<boolean>('REDIS_TLS', false) ? { tls: { servername: host } } : {}),
  };
}

@Module({
  imports: [
    // Validated once at boot; every module reads values through ConfigService.
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    DatabaseModule,
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ redis: redisOptions(config) }),
    }),

    // Platform
    HealthModule,
    AuthModule,
    CompanyProfileModule,
    BillingModule,
    WhitelabelModule,
    WebCallModule,

    // Lead generation
    AiModule,
    LeadsModule,
    BusinessModule,

    // Outreach
    CampaignsModule,
    CallingModule,
    PhoneNumbersModule,
    EmailModule,
    SmsModule,
    QueueModule,

    AnalyticsModule,
  ],
})
export class AppModule {}
