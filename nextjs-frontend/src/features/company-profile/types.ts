/**
 * The business profile the AI agent calls on behalf of (GET/PUT /company-profile).
 * snake_case because the backend forwards it unchanged to the LLM service.
 */
export type CompanyProfile = {
  name?: string;
  industry?: string;
  website?: string;
  description?: string;
  target_customers?: string;
  services?: string[];
  not_services?: string[];
  value_props?: string[];
  pricing?: string;
  proof?: string;
  agent_name?: string;
  cta?: string;
  tone?: string;
  must_not_say?: string[];
  extra?: string;
};

export type ProfileKey = keyof CompanyProfile;

export type CompanyProfileView = {
  onboardingCompleted: boolean;
  profile: CompanyProfile;
  /** Labels of required fields that are still empty. */
  missing: string[];
};

export type ProfileField = {
  key: ProfileKey;
  label: string;
  kind: "text" | "textarea" | "list" | "select";
  placeholder?: string;
  help?: string;
  required?: boolean;
  options?: string[];
};

export type ProfileSection = {
  id: string;
  title: string;
  subtitle: string;
  fields: ProfileField[];
};
