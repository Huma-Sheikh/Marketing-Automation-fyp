/** Icon and colours per campaign type, used on campaign cards. */
export const TYPE_CONFIG: Record<string, { icon: string; color: string; bg: string }> = {
  call:  { icon: "📞", color: "#157A4F", bg: "rgba(21,122,79,0.12)" },
  email: { icon: "✉",  color: "#46700A", bg: "rgba(185,241,47,0.12)" },
  sms:   { icon: "💬", color: "#8F5C00", bg: "rgba(143,92,0,0.12)" },
  mixed: { icon: "⚡", color: "#0B3048", bg: "rgba(11,48,72,0.12)" },
};

/** Channel options offered by the new-campaign wizard. */
export const CAMPAIGN_TYPES = [
  { id: "call",  label: "Calls Only",        icon: "📞", desc: "AI voice calls to leads",       color: "#157A4F" },
  { id: "email", label: "Email Only",        icon: "✉",  desc: "Personalized email outreach",   color: "#46700A" },
  { id: "sms",   label: "SMS Only",          icon: "💬", desc: "Short message campaigns",       color: "#8F5C00" },
  { id: "mixed", label: "Call + Email + SMS", icon: "⚡", desc: "Maximum reach across channels", color: "#0B3048" },
];

export const usesCalls = (t: string) => t === "call" || t === "mixed";
export const usesEmail = (t: string) => t === "email" || t === "mixed";
export const usesSms   = (t: string) => t === "sms" || t === "mixed";
