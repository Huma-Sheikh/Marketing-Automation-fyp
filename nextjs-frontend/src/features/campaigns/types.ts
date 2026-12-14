export type CampaignType = "call" | "email" | "sms" | "mixed";
export type CampaignStatus = "draft" | "running" | "paused" | "completed" | string;

export type Campaign = {
  id: string;
  name: string;
  type: CampaignType | string;
  status: CampaignStatus;
  totalLeads?: number;
  contactedCount?: number;
  convertedCount?: number;
  [key: string]: any;
};

/** The per-lead plan the AI writes before dialling (llm-service /script). */
export type CallScript = {
  lead_name?: string | null;
  research_summary?: string;
  call_goal?: string;
  opening?: string;
  talking_points?: string[];
  discovery_questions?: string[];
  objection_handling?: Array<{ objection: string; response: string }>;
  /** model = written by the LLM; stub = template (LLM model not loaded). */
  mode?: "model" | "stub";
  provider?: ScriptProvider;
  website_researched?: boolean;
};

/** One piece of information to record from every call (stored on the call and the lead). */
export type CollectField = { key: string; label: string; description?: string };

/**
 * The campaign call script, written by the AI from the onboarding profile
 * (POST /campaigns/draft-script) and saved as `settings.callScript`.
 */
export type CampaignScript = {
  opening?: string;
  call_goal?: string;
  talking_points?: string[];
  discovery_questions?: string[];
  objection_handling?: Array<{ objection: string; response: string }>;
  closing?: string;
  collect_fields?: CollectField[];
  mode?: "model" | "stub";
  /** Which model wrote it: Hugging Face, Groq, the local model, or the profile template. */
  provider?: ScriptProvider;
};

export type ScriptProvider = "huggingface" | "groq" | "local" | "template";

export type ContentChannel = "call" | "email" | "sms";

/** AI email draft; subject and body may use the email keys (see CHANNEL_KEYS). */
export type EmailDraft = { subject: string; body: string; provider?: ScriptProvider };

/** AI SMS draft; one message, opt-out line included. */
export type SmsDraft = { text: string; provider?: ScriptProvider };

/** POST /campaigns/draft-content */
export type CampaignContent = { call?: CampaignScript; email?: EmailDraft; sms?: SmsDraft };

/** GET /campaigns/channel-status: are the sending keys configured? */
export type ChannelStatus = Record<"email" | "sms", { ready: boolean; detail: string }>;

/** GET /campaigns/claimed-leads: lead ids other campaigns already use on each channel. */
export type ClaimedLeads = Record<ContentChannel, string[]>;

/** Personalisation keys each channel can fill in when it sends. */
export const CHANNEL_KEYS: Record<ContentChannel, string[]> = {
  call: ["{{firstName}}", "{{company}}"],
  email: ["{{firstName}}", "{{lastName}}", "{{company}}", "{{jobTitle}}"],
  sms: ["{{firstName}}", "{{lastName}}", "{{company}}"],
};

export const PROVIDER_LABEL: Record<ScriptProvider, string> = {
  huggingface: "Hugging Face",
  groq: "Groq",
  local: "local AI model",
  template: "your business profile (template)",
};

export type ScriptPreview = {
  lead: { id: string; name: string; company: string | null };
  script: CallScript;
};

export type CreateCampaignInput = {
  name: string;
  type: string;
  settings: Record<string, any>;
};
