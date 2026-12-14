/**
 * The tenant's business profile, captured during onboarding and stored on
 * `User.salesProfile`. Keys are snake_case because the object is forwarded
 * as-is to python-services/llm-service (CompanyProfile) on every /chat and
 * /script call.
 *
 * Facts only: the behavioural guardrails live in the LLM service so a tenant
 * cannot edit them away.
 */
export interface CompanyProfile {
  name?: string;
  industry?: string;
  website?: string;
  /** What the business does, in a short paragraph. */
  description?: string;
  /** Who they sell to. */
  target_customers?: string;
  /** Services they DO provide. */
  services?: string[];
  /** Services they do NOT provide — the agent must never promise these. */
  not_services?: string[];
  value_props?: string[];
  /** Only what they are happy for the agent to say aloud. */
  pricing?: string;
  /** Clients, results, guarantees the agent may cite. */
  proof?: string;
  /** The name the agent introduces itself with. */
  agent_name?: string;
  /** The next step the agent pushes for (book a demo, a visit, ...). */
  cta?: string;
  tone?: string;
  must_not_say?: string[];
  extra?: string;
}

export const PROFILE_TEXT_FIELDS = [
  'name', 'industry', 'website', 'description', 'target_customers', 'pricing', 'proof',
  'agent_name', 'cta', 'tone', 'extra',
] as const;

export const PROFILE_LIST_FIELDS = ['services', 'not_services', 'value_props', 'must_not_say'] as const;

/**
 * Fields onboarding cannot finish without, with the label the error message
 * uses. Everything else is optional but makes the calls better.
 */
export const REQUIRED_PROFILE_FIELDS: Array<[keyof CompanyProfile, string]> = [
  ['name', 'business name'],
  ['industry', 'industry'],
  ['description', 'what your business does'],
  ['target_customers', 'who your customers are'],
  ['services', 'at least one service you provide'],
  ['agent_name', 'the name your AI agent uses'],
  ['cta', 'the goal of each call'],
];

export interface CompanyProfileView {
  onboardingCompleted: boolean;
  profile: CompanyProfile;
  /** Required fields still empty (labels). Empty once onboarding can be completed. */
  missing: string[];
}
