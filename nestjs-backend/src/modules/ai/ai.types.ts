/**
 * Request/response contracts with the Python AI services. Field names are
 * snake_case because they are sent to FastAPI as-is.
 */

/** POST business-service /search and /find-opportunities. */
export interface BusinessSearchQuery {
  location: string;
  category: string;
  region_code?: string;
  radius_meters?: number;
  min_rating?: number;
  max_rating?: number;
  max_results?: number;
}

/**
 * Result of leads-service `/scrape`. `mode` is "live" (real-time web data),
 * "demo" (labelled sample rows) or "unavailable" (service down); `message`
 * explains an empty result.
 */
export interface ScrapeOutcome {
  leads: any[];
  mode: string;
  message: string;
}

/**
 * Feature vector for the XGBoost lead scorer. These names must match
 * `feature_names` in python-services/leads-service/model/scorer/training_summary.json
 * exactly; the service rejects unknown keys so a rename fails loudly.
 */
export interface LeadScoreFeatures {
  platform_origin: number;        // 1-5, source platform quality
  job_title_seniority: number;    // 1-5, CEO/founder = 5
  has_email: 0 | 1;
  has_phone: 0 | 1;
  company_size_indicator: number; // 1 = solo, 3 = SME, 5 = enterprise
  engagement_estimate: number;    // 0-100
  industry_signal: number;        // 1 = low-value, 5 = high-value industry
  bio_completeness: number;       // 0.0-1.0, how much of the profile is filled in
}

export interface ChatMessage {
  role: string;
  content: string;
}

/** Outcome of llm-service /qualify for one call transcript. */
export interface LeadQualification {
  outcome: string;
  score: number;
  notes: string;
}

export type ServiceHealth = 'healthy' | 'unavailable';

/** What llm-service /script is told about the lead being called. */
export interface LeadBrief {
  first_name?: string | null;
  last_name?: string | null;
  company?: string | null;
  job_title?: string | null;
  location?: string | null;
  website?: string | null;
  industry?: string | null;
  source?: string | null;
  notes?: string | null;
}

/**
 * The per-lead call plan from llm-service POST /script. Stored on the Call,
 * spoken (opening) and sent back with every /chat turn (call_plan).
 */
export interface CallScript {
  lead_name?: string | null;
  research_summary?: string;
  call_goal?: string;
  opening?: string;
  talking_points?: string[];
  discovery_questions?: string[];
  objection_handling?: Array<{ objection: string; response: string }>;
  closing?: string;
  /** Labels of the campaign's collect fields: what the agent must find out. */
  collect?: string[];
  /** model = written by the LLM; stub = the deterministic template. */
  mode?: 'model' | 'stub';
  website_researched?: boolean;
}

/** One piece of information to record from every call of a campaign. */
export interface CollectField {
  key: string;
  label: string;
  description?: string;
}

/**
 * The campaign-wide script from llm-service POST /campaign-script, edited by
 * the tenant in the wizard and stored as `settings.callScript`. `opening` and
 * `closing` may contain {{firstName}} / {{company}}.
 */
export interface CampaignScript {
  opening?: string;
  call_goal?: string;
  talking_points?: string[];
  discovery_questions?: string[];
  objection_handling?: Array<{ objection: string; response: string }>;
  closing?: string;
  collect_fields?: CollectField[];
  mode?: 'model' | 'stub';
  /** Which model wrote it: huggingface | groq | local | template. */
  provider?: string;
}

/** llm-service POST /extract: the collect fields filled from a call transcript. */
export interface CallExtraction {
  values: Record<string, string | null>;
  summary: string;
  mode?: 'model' | 'stub';
}

/** llm-service POST /campaign-content: one draft per selected channel, each in its own format. */
export interface CampaignContent {
  call?: CampaignScript;
  email?: { subject: string; body: string; provider?: string };
  sms?: { text: string; provider?: string };
}
