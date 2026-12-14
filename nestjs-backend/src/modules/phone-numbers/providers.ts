/**
 * Everything the platform knows about attaching a caller number, in one place.
 * The settings page renders its form from GET /phone-numbers/catalogue, so a
 * new carrier or credential field is added here and nowhere else.
 *
 * Two independent axes:
 *   carrier  — who owns the number (Jazz, Zong, Twilio, Vapi, ...)
 *   provider — how the call is actually placed
 *
 * Pakistani mobile operators (Jazz, Zong, Telenor, Ufone, Onic) have no public
 * API for putting a SIM number behind a cloud voice agent. The routes that
 * genuinely work are all offered for them:
 *   - twilio    : verify the number as a Twilio caller ID. Twilio carries the
 *                 call; the lead sees your number. Can be done in-app: Twilio
 *                 phones the number and the owner types the code we show.
 *   - telnyx    : the same idea on Telnyx (number bought there, or verified as
 *                 a caller ID with an SMS code entered in-app).
 *   - sip_trunk : the carrier's business SIP trunk, or a GSM gateway holding
 *                 the SIM, registered in Twilio as a BYOC trunk. The call goes
 *                 out over the local carrier with the real number.
 *   - asterisk  : the cheapest route in Pakistan. A self-hosted Asterisk PBX
 *                 (free software) dials out through a GSM gateway holding the
 *                 Jazz/Zong/Telenor/Ufone/Onic SIM, or through a local business
 *                 SIP trunk (PTCL, Nayatel, Wateen, Jazz/Zong Business). The
 *                 call costs the SIM's/trunk's local rate instead of ~$0.18/min
 *                 over Twilio's international route, and the lead sees the real
 *                 local number. Audio comes back over Asterisk AudioSocket.
 * Twilio and Telnyx both stream the call audio to /audio-stream, so the
 * platform's own STT → LLM → TTS agent runs unchanged. `vapi` is the
 * exception: Vapi runs its own assistant and we ingest its end-of-call report.
 */

export type ProviderId = 'asterisk' | 'twilio' | 'telnyx' | 'sip_trunk' | 'vapi';

export interface CredentialField {
  key: string;
  label: string;
  /** Write-only: masked in every API response. */
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
}

export interface ProviderSpec {
  id: ProviderId;
  label: string;
  description: string;
  fields: CredentialField[];
  /**
   * The provider can verify a number the tenant already owns (their Jazz/Zong
   * SIM, a landline) from inside the app: 'call' = the provider phones the
   * number and the owner types the code we display; 'sms' = the provider texts
   * a code that the owner types back into the app.
   */
  ownNumberVerification?: 'call' | 'sms';
  /** Rough running cost, shown next to the option so tenants can compare. */
  costNote: string;
  /** "How to get these details": ordered steps shown under the credential form. */
  setupSteps: string[];
}

export interface CarrierSpec {
  id: string;
  label: string;
  /** ISO country the carrier operates in; null for international platforms. */
  country: string | null;
  /** Providers that can place calls from this carrier's numbers, preferred first. */
  providers: ProviderId[];
  /** A short paragraph: what this carrier offers for automated calling and whom to ask. */
  setupGuide: string;
}

const TWILIO_ACCOUNT_FIELDS: CredentialField[] = [
  {
    key: 'accountSid', label: 'Twilio Account SID', placeholder: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    help: "Leave blank to use the platform's Twilio account.",
  },
  { key: 'authToken', label: 'Twilio Auth Token', secret: true, help: 'Required when you enter an Account SID.' },
  {
    key: 'messagingServiceSid', label: 'Messaging Service SID (for SMS)', placeholder: 'MGxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    help: 'Optional. Campaign SMS go out on this same Twilio account. A number bought on Twilio texts directly; ' +
      'a verified caller ID (e.g. your Jazz SIM) cannot send SMS, so add a Messaging Service here to send from.',
  },
];

export const PROVIDERS: Record<ProviderId, ProviderSpec> = {
  asterisk: {
    id: 'asterisk',
    label: 'Your own SIM or local SIP trunk (Asterisk) — cheapest in Pakistan',
    description:
      'A free, self-hosted Asterisk PBX places the call through a GSM gateway with your SIM inside, or through a ' +
      'local business SIP trunk. You pay only your SIM package / trunk rate and the lead sees your real local number. ' +
      'Ready-made Asterisk config: deploy/asterisk in the project.',
    costNote: "Only your SIM's normal local call rate or bundle minutes (or the trunk tariff). Gateway hardware is a one-time cost; Asterisk is free. A softphone test costs nothing.",
    fields: [
      {
        key: 'dialString', label: 'Dial string', required: true, placeholder: 'PJSIP/{national}@gsm-gateway',
        help: 'How Asterisk reaches the lead. {national} = 03001234567, {e164} = +923001234567, {digits} = 923001234567. ' +
          'Use the endpoint name from pjsip.conf: gsm-gateway (SIM gateway), carrier-trunk (SIP trunk) or test-phone (free softphone test).',
      },
      {
        key: 'ariUrl', label: 'Asterisk ARI URL', placeholder: 'http://127.0.0.1:8088',
        help: "Leave blank to use the platform's Asterisk (ASTERISK_ARI_URL in the backend .env).",
      },
      { key: 'ariUsername', label: 'ARI username', placeholder: 'ai-agent', help: 'From ari.conf. Blank = platform default.' },
      { key: 'ariPassword', label: 'ARI password', secret: true, help: 'From ari.conf. Blank = platform default.' },
    ],
    setupSteps: [
      'Pick how calls leave Asterisk: (a) a GSM/VoIP gateway with your SIM (e.g. a 1-port GoIP or Dinstar, sold in Hall Road Lahore / Saddar Karachi / online), (b) a business SIP trunk from PTCL, Nayatel, Wateen or Jazz/Zong Business, or (c) for a free test with no SIM at all, the Zoiper app on your phone as a softphone.',
      'On the server that runs the backend, start Asterisk with the kit in deploy/asterisk (docker compose up -d). Edit deploy/asterisk/config/pjsip.conf: set the gateway / trunk username, password and host the carrier or gateway gave you.',
      'Point the gateway (or softphone) at the server: SIP server = server IP, port 5060, username/password from pjsip.conf. In the gateway web panel set "Config mode: SIP" and the same credentials.',
      'Set ASTERISK_ARI_URL, ASTERISK_ARI_USERNAME, ASTERISK_ARI_PASSWORD (match deploy/asterisk/config/ari.conf) in nestjs-backend/.env, restart the backend — or enter them in the fields above.',
      'Enter the SIM / trunk number above with a dial string such as PJSIP/{national}@gsm-gateway, then "Attach & verify". Verification checks that the backend can log in to Asterisk.',
    ],
  },
  twilio: {
    id: 'twilio',
    label: 'Twilio number or verified caller ID',
    description:
      'A number bought on Twilio, or your own mobile/landline verified in Twilio under ' +
      'Phone Numbers → Verified Caller IDs. Twilio carries the call and shows this number to the lead. ' +
      'Fastest to set up; caller ID shown on Pakistani networks over international routes is not guaranteed.',
    fields: TWILIO_ACCOUNT_FIELDS,
    ownNumberVerification: 'call',
    costNote: 'About $0.18/min (~Rs 50/min) to Pakistani mobiles, plus media-stream fees. Trial credit ~$15 covers a short demo.',
    setupSteps: [
      'Sign up at twilio.com/try-twilio (free trial, card not needed for the trial in most regions).',
      'Console home → copy Account SID (starts with AC) and Auth Token into the fields above, or into TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN in nestjs-backend/.env to share them platform-wide.',
      'Console → Voice → Settings → Geo permissions: tick Pakistan, otherwise calls to +92 are blocked.',
      'Attach your Jazz/Zong/Telenor/Ufone/Onic number here, then press "Send code": Twilio rings the SIM and you type the code shown on screen. On a trial you can only call numbers verified this way.',
    ],
  },
  telnyx: {
    id: 'telnyx',
    label: 'Telnyx number or verified caller ID',
    description:
      'A number bought on Telnyx, or your own mobile/landline verified as a Telnyx caller ID ' +
      '(use "Send code" after attaching — Telnyx texts it a code). Needs a Call Control application ' +
      'in Telnyx with an Outbound Voice Profile. Caller ID on Pakistani networks over international routes is not guaranteed.',
    fields: [
      { key: 'apiKey', label: 'Telnyx API key', secret: true, required: true, placeholder: 'KEYxxxxxxxx…', help: 'Mission Control → Account Settings → Keys & Credentials → API Keys.' },
      {
        key: 'connectionId', label: 'Call Control application ID', required: true, placeholder: 'e.g. 2386419102739483720',
        help: 'Voice → Programmable Voice → Call Control Applications → your app → ID.',
      },
      {
        key: 'publicKey', label: 'Telnyx public key (webhook signing)',
        help: 'Recommended. Mission Control → Keys & Credentials → Public Key. Lets the platform reject forged call events.',
      },
      {
        key: 'messagingProfileId', label: 'Messaging Profile ID (for SMS)', placeholder: 'e.g. 400174f2-…',
        help: 'Optional. Campaign SMS go out on this same Telnyx account. A number bought on Telnyx texts directly; ' +
          'a verified caller ID (e.g. your Jazz SIM) cannot send SMS, so add a Messaging Profile with a number pool here.',
      },
    ],
    ownNumberVerification: 'sms',
    costNote: 'Pay-as-you-go, usually cheaper than Twilio to Pakistan; check telnyx.com/pricing/call-control for the current PK mobile rate.',
    setupSteps: [
      'Sign up at telnyx.com and complete account verification (Level 2 is needed for international calling).',
      'Voice → Outbound Voice Profiles → create one and allow Pakistan as a destination.',
      'Voice → Programmable Voice → Call Control Applications → create an app, attach the Outbound Voice Profile, copy its ID into "Call Control application ID".',
      'Account Settings → Keys & Credentials → API Keys → create key → paste it above. Copy the Public Key too (recommended).',
      'Attach your SIM number and press "Send code": Telnyx texts it a code that you type back here.',
    ],
  },
  sip_trunk: {
    id: 'sip_trunk',
    label: 'Carrier SIP trunk / GSM gateway (BYOC)',
    description:
      "Your carrier's business SIP trunk, or a GSM gateway with the SIM inside, added to Twilio as a " +
      'BYOC trunk (Voice → Manage → BYOC Trunks). Calls go out over your own carrier at local rates with your real number.',
    fields: [
      { key: 'byocTrunkSid', label: 'BYOC Trunk SID', required: true, placeholder: 'BYxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' },
      ...TWILIO_ACCOUNT_FIELDS,
    ],
    costNote: 'Your carrier tariff for the call, plus a small Twilio BYOC/media fee per minute. Needs a paid (upgraded) Twilio account.',
    setupSteps: [
      'Get a SIP trunk from your carrier (PTCL, Nayatel, Wateen, Jazz/Zong Business) or run a GSM gateway with your SIM that is reachable from the internet.',
      'Twilio Console → Voice → Manage → BYOC Trunks → create, set the Voice URL to anything (calls are placed by API), add a Connection Policy pointing at the carrier/gateway SIP address.',
      'Copy the BYOC Trunk SID (starts with BY) into the field above.',
      'Cheaper alternative that needs no Twilio at all: the "Your own SIM or local SIP trunk (Asterisk)" option.',
    ],
  },
  vapi: {
    id: 'vapi',
    label: 'Vapi',
    description:
      'A number in your Vapi workspace. Vapi runs the conversation with the assistant you choose; this platform ' +
      'records the transcript and qualifies the lead. Set the assistant or number Server URL in Vapi to the webhook shown below.',
    fields: [
      { key: 'apiKey', label: 'Vapi private API key', secret: true, required: true },
      { key: 'phoneNumberId', label: 'Vapi phone number ID', required: true, placeholder: 'from Vapi → Phone Numbers' },
      { key: 'assistantId', label: 'Vapi assistant ID', required: true, placeholder: 'from Vapi → Assistants' },
      {
        key: 'webhookSecret', label: 'Server URL secret', secret: true,
        help: "Recommended. The same secret you set on the Server URL in Vapi; it's sent as the x-vapi-secret header.",
      },
    ],
    costNote: 'Vapi platform fee (~$0.05/min) plus the telephony and model costs of your Vapi assistant.',
    setupSteps: [
      'Sign up at dashboard.vapi.ai. Organization → API Keys → copy the Private key.',
      'Assistants → create one → copy its ID. Phone Numbers → buy or import a number → copy its ID.',
      'On the assistant or number, set Server URL to the webhook shown below and choose a secret; paste the same secret above.',
    ],
  },
};

/**
 * Every carrier offers every connection type and the tenant picks one; the
 * list is only ordered so the recommended route for that carrier comes first
 * (and is preselected in the form).
 */
const ALL_PROVIDERS = Object.keys(PROVIDERS) as ProviderId[];
const preferring = (...first: ProviderId[]): ProviderId[] => [...first, ...ALL_PROVIDERS.filter(p => !first.includes(p))];

/** Pakistani mobile operators: cheapest is the SIM in a gateway, then caller-ID verification. */
const PK_MOBILE = preferring('asterisk', 'telnyx', 'twilio', 'sip_trunk');
/** Fixed-line / enterprise carriers that sell SIP trunks. */
const PK_SIP = preferring('asterisk', 'sip_trunk', 'twilio', 'telnyx');

const SIM_GATEWAY_TIP =
  'Cheapest for testing: put a prepaid SIM with a minutes bundle in a 1-port GSM gateway (GoIP-1 / Dinstar, sold locally) and choose ' +
  '"Your own SIM (Asterisk)". Nothing extra is needed from the operator beyond a biometric-verified SIM in your name. ' +
  'Keep volumes modest: operators flag SIMs that make hundreds of short automated calls, and PTA restricts SIM boxes used to bypass ' +
  'international routes — for production use a business SIP trunk.';

export const CARRIERS: CarrierSpec[] = [
  {
    id: 'jazz', label: 'Jazz', country: 'PK', providers: PK_MOBILE,
    setupGuide:
      'Jazz has no self-service voice API. For a business route, ask Jazz Business (helpline 0300-0160-160, jazz.com.pk/business → ' +
      'Enterprise Telephony / Smart Contact Center) for a SIP trunk or "SIP-based contact centre line"; they will need your company NTN, ' +
      'a CNIC of the authorised person and the call volume, and will give you a SIP host/IP, username, password and DID number(s). ' + SIM_GATEWAY_TIP,
  },
  {
    id: 'zong', label: 'Zong', country: 'PK', providers: PK_MOBILE,
    setupGuide:
      'Zong Business (zong.com.pk/business → Voice Solutions) sells Business Lines, PRI and SIP-based voice to companies. Call the ' +
      'Zong helpline (310 from a Zong SIM — ask for Zong Business / corporate sales) or visit a Zong Business Centre with your NTN and CNIC and ask for a ' +
      'SIP trunk; you receive a SIP host, credentials and numbers to put in deploy/asterisk/config/pjsip.conf. ' + SIM_GATEWAY_TIP,
  },
  {
    id: 'telenor', label: 'Telenor', country: 'PK', providers: PK_MOBILE,
    setupGuide:
      'Telenor Pakistan (now part of the PTCL group) has no public calling API and no self-service SIP trunk. Business voice is handled by ' +
      'Telenor Business / PTCL Business sales (call 345 from a Telenor SIM and ask for corporate sales). For an FYP or a pilot the realistic ' +
      'routes are a Telenor SIM in a GSM gateway, or verifying your Telenor number as caller ID on Telnyx/Twilio. ' + SIM_GATEWAY_TIP,
  },
  {
    id: 'ufone', label: 'Ufone', country: 'PK', providers: PK_MOBILE,
    setupGuide:
      'Ufone (PTCL group) sells corporate packages through Ufone Business (call 333 and ask for corporate sales) but no public voice API; ' +
      'SIP trunks in the group come from PTCL. Use a Ufone SIM in a GSM gateway, or verify the number as a caller ID. ' + SIM_GATEWAY_TIP,
  },
  {
    id: 'onic', label: 'Onic', country: 'PK', providers: preferring('asterisk', 'telnyx', 'twilio'),
    setupGuide:
      'Onic is a digital-only brand on the Ufone network: SIMs are ordered and managed in the Onic app and there are no business or SIP ' +
      'products. Use the Onic SIM in a GSM gateway (it behaves like any Ufone SIM), or verify the number as a caller ID on Telnyx/Twilio. ' +
      SIM_GATEWAY_TIP,
  },
  {
    id: 'ptcl', label: 'PTCL', country: 'PK', providers: PK_SIP,
    setupGuide:
      'PTCL Business (ptcl.com.pk → Business, or 1218 → corporate sales) provides SIP trunks / IP-PBX lines to companies. Ask for a SIP ' +
      'trunk with N concurrent channels; they need your NTN, CNIC and premises address, and give you the SIP server address, ' +
      'authentication username/password and your DID / UAN numbers. Put those in the carrier-trunk section of deploy/asterisk/config/pjsip.conf.',
  },
  {
    id: 'nayatel', label: 'Nayatel', country: 'PK', providers: PK_SIP,
    setupGuide:
      'Nayatel (Islamabad, Rawalpindi, Lahore, Faisalabad and other cities) sells SIP trunks with flexible concurrent channels to ' +
      'businesses. Contact Nayatel sales (nayatel.com → Business → Voice, or 051-111-11-44-44) for a trunk; you receive a SIP host, ' +
      'username, password and numbers. Use them in the carrier-trunk section of deploy/asterisk/config/pjsip.conf.',
  },
  {
    id: 'wateen', label: 'Wateen', country: 'PK', providers: PK_SIP,
    setupGuide:
      'Wateen Telecom (wateen.com → Voice) offers SIP and PRI trunks to enterprises nationwide. Ask their enterprise sales for a SIP ' +
      'trunk and note the SIP host, credentials and DIDs for deploy/asterisk/config/pjsip.conf.',
  },
  {
    id: 'twilio', label: 'Twilio', country: null, providers: preferring('twilio'),
    setupGuide: 'A number bought on Twilio. See the steps under the connection type below.',
  },
  {
    id: 'telnyx', label: 'Telnyx', country: null, providers: preferring('telnyx'),
    setupGuide: 'A number bought on Telnyx. See the steps under the connection type below.',
  },
  {
    id: 'vapi', label: 'Vapi', country: null, providers: preferring('vapi'),
    setupGuide: 'A number in your Vapi workspace. Vapi runs the conversation; this platform records the outcome.',
  },
  {
    id: 'other', label: 'Other (any country / any SIP carrier)', country: null, providers: preferring('asterisk', 'sip_trunk', 'twilio', 'telnyx'),
    setupGuide:
      'Any operator worldwide that sells a SIP trunk (most incumbent telcos, Vonage, Plivo, Zadarma, VoIP.ms ...) or any SIM that fits a ' +
      'GSM gateway works through the Asterisk option: ask the carrier for the SIP server, username, password and your numbers. ' +
      'Otherwise verify the number as a caller ID on Twilio or Telnyx.',
  },
];

export const findCarrier = (id: string) => CARRIERS.find(c => c.id === id);
export const findProvider = (id: string): ProviderSpec | undefined => PROVIDERS[id as ProviderId];

/**
 * Normalise to E.164, or null when it cannot be.
 *
 * Accepts the forms people actually type in Pakistan — 0300 1234567,
 * 0092-300-1234567, 92 300 1234567 — alongside plain +E.164.
 */
export function normalisePhoneNumber(raw: string): string | null {
  let n = String(raw ?? '').trim().replace(/[\s\-().]/g, '');
  if (n.startsWith('00')) n = '+' + n.slice(2);
  else if (/^0[1-9]\d{8,10}$/.test(n)) n = '+92' + n.slice(1);   // Pakistani national format
  else if (/^92\d{9,10}$/.test(n)) n = '+' + n;
  return /^\+[1-9]\d{7,14}$/.test(n) ? n : null;
}

/** Real-looking Twilio credentials, as opposed to the .env.example placeholders. */
export function isUsableTwilioSid(sid?: string, token?: string): boolean {
  return !!sid && !!token && sid.startsWith('AC') && !sid.includes('xxxx');
}

/** A Twilio REST client, or null when the credentials are missing/placeholders. */
export function createTwilioClient(sid?: string, token?: string): any | null {
  if (!isUsableTwilioSid(sid, token)) return null;
  const twilio = require('twilio');
  return new twilio.Twilio(sid, token);
}

/**
 * A dial string such as PJSIP/{national}@gsm-gateway: a channel technology,
 * then only characters that cannot break out of the Asterisk endpoint (no
 * commas, ampersands or spaces), with at least one number placeholder.
 */
const ASTERISK_DIAL_STRING = /^(PJSIP|SIP|IAX2|DAHDI|Local)\/[A-Za-z0-9_.@{}+\-\/]+$/;
const DIAL_PLACEHOLDERS = /\{(national|e164|digits)\}/;

export function isValidAsteriskDialString(template: string): boolean {
  return ASTERISK_DIAL_STRING.test(template) && DIAL_PLACEHOLDERS.test(template);
}

/**
 * Fill the lead's number into a dial string. {national} is the in-country
 * form GSM gateways and Pakistani trunks expect (03001234567); {e164} keeps
 * the + (+923001234567); {digits} drops it (923001234567). Null when the
 * lead's number cannot be normalised.
 */
export function buildAsteriskEndpoint(template: string, rawNumber: string): string | null {
  const e164 = normalisePhoneNumber(rawNumber);
  if (!e164) return null;
  const digits = e164.slice(1);
  const national = digits.startsWith('92') ? '0' + digits.slice(2) : digits;
  return template
    .replace(/\{national\}/g, national)
    .replace(/\{e164\}/g, e164)
    .replace(/\{digits\}/g, digits);
}

/** Providers whose account can also send the campaign SMS. Asterisk and Vapi cannot. */
export const SMS_CAPABLE_PROVIDERS: ProviderId[] = ['twilio', 'sip_trunk', 'telnyx'];

export const VAPI_API_BASE = 'https://api.vapi.ai';
export const TELNYX_API_BASE = 'https://api.telnyx.com/v2';
