import { plainToInstance, Transform } from 'class-transformer';
import {
  IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUrl, Max, Min, MinLength, validateSync,
} from 'class-validator';

const toBool = ({ value }: { value: unknown }) =>
  typeof value === 'boolean' ? value : !['false', '0', 'no', 'off', ''].includes(String(value).trim().toLowerCase());

const URL_OPTS = { require_tld: false, require_protocol: true } as const;

/**
 * Every environment variable the backend reads, in one place: its type, its
 * default, and whether boot should fail without it. ConfigModule runs this at
 * startup (see app.module.ts), so a missing secret or a malformed URL stops the
 * process with a readable message instead of surfacing later as an opaque
 * runtime error.
 *
 * Services read values through ConfigService.get('NAME') using these exact
 * names. Integrations that are optional (Twilio, Stripe, Resend, Google Places)
 * stay optional here: each degrades to a logged "not configured" state.
 *
 * See .env.example for what each variable is for.
 */
export class EnvironmentVariables {
  // ── Server ────────────────────────────────────────────────────────────────
  @IsIn(['development', 'production', 'test'])
  NODE_ENV: 'development' | 'production' | 'test' = 'development';

  @Transform(({ value }) => Number(value)) @IsInt() @Min(1) @Max(65535)
  PORT = 3001;

  // ── Database ──────────────────────────────────────────────────────────────
  @IsString() @MinLength(1, { message: 'DATABASE_URL is required (a Postgres connection string)' })
  DATABASE_URL: string;

  /** Auto-create/alter tables from the entities. Convenient in dev; use migrations in production. */
  @Transform(toBool) @IsBoolean()
  DB_SYNCHRONIZE = true;

  /** TLS to Postgres. Neon requires it; turn off for a local plain Postgres. */
  @Transform(toBool) @IsBoolean()
  DB_SSL = true;

  @Transform(toBool) @IsBoolean()
  DB_LOGGING = false;

  // ── Redis ─────────────────────────────────────────────────────────────────
  @IsString()
  REDIS_HOST = 'localhost';

  @Transform(({ value }) => Number(value)) @IsInt()
  REDIS_PORT = 6379;

  /** Full connection string; overrides HOST/PORT/PASSWORD. rediss:// = TLS (Upstash, Redis Cloud). */
  @IsOptional() @IsString() REDIS_URL?: string;
  @IsOptional() @IsString() REDIS_PASSWORD?: string;
  @IsOptional() @IsString() REDIS_USERNAME?: string;
  @Transform(toBool) @IsBoolean()
  REDIS_TLS = false;

  /** Max JSON/form body size, e.g. 10mb. */
  @IsString() BODY_LIMIT = '10mb';

  // ── Auth ──────────────────────────────────────────────────────────────────
  @IsString()
  @MinLength(32, {
    message:
      'JWT_SECRET must be set to a random string of at least 32 characters. ' +
      'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"',
  })
  JWT_SECRET: string;

  @IsString()
  JWT_EXPIRES_IN = '7d';

  /** Encrypts tenant phone-number credentials. Falls back to JWT_SECRET when empty. */
  @IsOptional() @IsString()
  CREDENTIALS_ENCRYPTION_KEY?: string;

  // ── Python AI services ────────────────────────────────────────────────────
  @IsUrl(URL_OPTS) STT_SERVICE_URL = 'http://localhost:8001';
  @IsUrl(URL_OPTS) TTS_SERVICE_URL = 'http://localhost:8001';
  @IsUrl(URL_OPTS) LEADS_SERVICE_URL = 'http://localhost:8002';
  @IsUrl(URL_OPTS) BUSINESS_SERVICE_URL = 'http://localhost:8003';
  @IsUrl(URL_OPTS) LLM_SERVICE_URL = 'http://localhost:8004';

  // ── Twilio (optional) ─────────────────────────────────────────────────────
  @IsOptional() @IsString() TWILIO_ACCOUNT_SID?: string;
  @IsOptional() @IsString() TWILIO_AUTH_TOKEN?: string;
  @IsOptional() @IsString() TWILIO_PHONE_NUMBER?: string;
  /** Reject Twilio webhooks without a valid X-Twilio-Signature. Turn off only to debug a proxy. */
  @Transform(toBool) @IsBoolean()
  TWILIO_VALIDATE_WEBHOOKS = true;
  /** Answering-machine detection: '' (off, default), 'Enable' or 'DetectMessageEnd'. Adds delay + cost. */
  @IsOptional() @IsIn(['', 'Enable', 'DetectMessageEnd'])
  TWILIO_MACHINE_DETECTION?: string;

  // ── Asterisk (own SIM via GSM gateway / local SIP trunk) ──────────────────
  /** Platform Asterisk REST interface, e.g. http://127.0.0.1:8088. Tenants can enter their own instead. */
  @IsOptional() @IsString() ASTERISK_ARI_URL?: string;
  @IsString() ASTERISK_ARI_USERNAME = 'ai-agent';
  @IsOptional() @IsString() ASTERISK_ARI_PASSWORD?: string;
  /** Dialplan context that runs AudioSocket once the lead answers. */
  @IsString() ASTERISK_CONTEXT = 'ai-agent';
  /** Base the dialplan CURLs for unanswered-call status; default http://127.0.0.1:PORT/api. */
  @IsOptional() @IsString() ASTERISK_CALLBACK_URL?: string;
  /** Start the AudioSocket TCP server Asterisk streams answered calls to. */
  @Transform(toBool) @IsBoolean()
  AUDIOSOCKET_ENABLED = true;
  @Transform(({ value }) => Number(value)) @IsInt() @Min(1) @Max(65535)
  AUDIOSOCKET_PORT = 9093;
  /** 127.0.0.1 = Asterisk on this server. 0.0.0.0 only behind a firewall that admits just the Asterisk host. */
  @IsString() AUDIOSOCKET_BIND_HOST = '127.0.0.1';
  /** host:port Asterisk dials for AudioSocket; default 127.0.0.1:AUDIOSOCKET_PORT. */
  @IsOptional() @IsString() AUDIOSOCKET_ADVERTISE_ADDRESS?: string;

  // ── Calling window ────────────────────────────────────────────────────────
  /** IANA timezone the calling hours are judged in (servers run on UTC). */
  @IsString() CALL_TIMEZONE = 'Asia/Karachi';
  /** Default calling window [start, end) in CALL_TIMEZONE; campaigns can override. 0 and 24 = any time. */
  @Transform(({ value }) => Number(value)) @IsInt() @Min(0) @Max(23)
  CALL_START_HOUR = 9;
  @Transform(({ value }) => Number(value)) @IsInt() @Min(1) @Max(24)
  CALL_END_HOUR = 18;

  // ── AI service time budgets (ms) ──────────────────────────────────────────
  // A live phone turn waits on these. CPU-only hosts need more than a GPU box;
  // too low and the agent says "technical difficulty" instead of answering.
  @Transform(({ value }) => Number(value)) @IsInt() @Min(1000) AI_TIMEOUT_STT_MS = 20_000;
  @Transform(({ value }) => Number(value)) @IsInt() @Min(1000) AI_TIMEOUT_TTS_MS = 20_000;
  @Transform(({ value }) => Number(value)) @IsInt() @Min(1000) AI_TIMEOUT_CHAT_MS = 20_000;
  @Transform(({ value }) => Number(value)) @IsInt() @Min(1000) AI_TIMEOUT_QUALIFY_MS = 30_000;
  @Transform(({ value }) => Number(value)) @IsInt() @Min(1000) AI_TIMEOUT_SCRIPT_MS = 60_000;

  // ── Email (optional) ──────────────────────────────────────────────────────
  @IsOptional() @IsString() RESEND_API_KEY?: string;
  /** Resend's shared sender works on the free plan without a domain (only to your own address). */
  @IsString() EMAIL_FROM = 'onboarding@resend.dev';

  // ── Billing (optional) ────────────────────────────────────────────────────
  @IsOptional() @IsString() STRIPE_SECRET_KEY?: string;
  @IsOptional() @IsString() STRIPE_WEBHOOK_SECRET?: string;
  @IsOptional() @IsString() STRIPE_PRICE_STARTER?: string;
  @IsOptional() @IsString() STRIPE_PRICE_PRO?: string;
  @IsOptional() @IsString() STRIPE_PRICE_AGENCY?: string;

  // ── Business search (optional) ────────────────────────────────────────────
  @IsOptional() @IsString() GOOGLE_PLACES_API_KEY?: string;

  // ── URLs ──────────────────────────────────────────────────────────────────
  /** Must be publicly reachable by Twilio (TwiML webhook + wss:// media stream). */
  @IsUrl(URL_OPTS) BASE_URL = 'http://localhost:3001';
  @IsUrl(URL_OPTS) FRONTEND_URL = 'http://localhost:3000';
  /** Extra CORS origins, comma-separated. */
  @IsOptional() @IsString() ALLOWED_ORIGINS?: string;
}

/** ConfigModule `validate` hook: applies defaults, coerces types, fails boot on errors. */
export function validateEnv(raw: Record<string, unknown>): EnvironmentVariables {
  // Empty strings in .env mean "unset", so the class defaults apply to them.
  const cleaned = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== ''));
  const env = plainToInstance(EnvironmentVariables, cleaned, { exposeDefaultValues: true });
  const errors = validateSync(env, { skipMissingProperties: false });
  if (errors.length) {
    const details = errors.flatMap(e => Object.values(e.constraints ?? {})).map(m => `  - ${m}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${details}\nSee nestjs-backend/.env.example.`);
  }
  // Keep unrelated variables (PATH, TZ, ...) visible through ConfigService too.
  return Object.assign({}, cleaned, env);
}
