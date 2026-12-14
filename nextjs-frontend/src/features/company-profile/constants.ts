import type { ProfileSection } from "./types";

/**
 * The profile, split into the sections the onboarding wizard walks through
 * (one per step) and Settings → Business Profile shows together. `required`
 * must match REQUIRED_PROFILE_FIELDS in the backend's company-profile.types.ts.
 */
export const PROFILE_SECTIONS: ProfileSection[] = [
  {
    id: "business",
    title: "Your business",
    subtitle: "Who you are. The AI agent introduces your company with this.",
    fields: [
      { key: "name", label: "Business name", kind: "text", required: true, placeholder: "Bright Smile Dental" },
      { key: "industry", label: "Industry", kind: "text", required: true, placeholder: "Dental clinic, digital agency, real estate…" },
      { key: "website", label: "Website", kind: "text", placeholder: "brightsmile.com" },
      {
        key: "description", label: "What does your business do?", kind: "textarea", required: true,
        placeholder: "We are a family dental clinic in Lahore offering cosmetic and general dentistry…",
      },
      {
        key: "target_customers", label: "Who are your customers?", kind: "textarea", required: true,
        placeholder: "Families and working professionals within 10 km; small clinics that need…",
        help: "The AI uses this to decide how each lead fits your business.",
      },
    ],
  },
  {
    id: "services",
    title: "Your services",
    subtitle: "Exactly what you sell, and what you don't. The agent will never promise anything outside this list.",
    fields: [
      {
        key: "services", label: "Services you provide", kind: "list", required: true,
        placeholder: "e.g. Teeth whitening — press Enter to add",
      },
      {
        key: "not_services", label: "Services you do NOT provide", kind: "list",
        placeholder: "e.g. Orthodontics — press Enter to add",
        help: "If a lead asks for one of these, the agent will say honestly that you don't offer it.",
      },
      { key: "value_props", label: "Why customers choose you", kind: "list", placeholder: "e.g. Same-day appointments" },
      {
        key: "pricing", label: "Pricing the agent may say aloud", kind: "text", placeholder: "Whitening from Rs 15,000",
        help: "Leave blank and the agent will offer to send pricing instead of guessing.",
      },
      { key: "proof", label: "Results or clients the agent may mention", kind: "textarea", placeholder: "4.9★ from 600+ Google reviews" },
    ],
  },
  {
    id: "agent",
    title: "Your AI caller",
    subtitle: "How the agent should sound and what it should try to achieve on each call.",
    fields: [
      { key: "agent_name", label: "Name the agent uses", kind: "text", required: true, placeholder: "Sara" },
      {
        key: "tone", label: "Tone", kind: "select",
        options: ["Friendly", "Professional", "Formal", "Energetic", "Consultative"],
      },
      {
        key: "cta", label: "Goal of each call", kind: "text", required: true,
        placeholder: "Book a free 15-minute consultation",
      },
      { key: "must_not_say", label: "Topics the agent must never bring up", kind: "list", placeholder: "e.g. Competitor names" },
      {
        key: "extra", label: "Anything else the agent should know", kind: "textarea",
        placeholder: "Open Mon–Sat 10am–8pm. We speak English and Urdu.",
      },
    ],
  },
];
