import type { Plan } from "./types";

/** Plans shown on the Billing page; ids must match the backend's plan names. */
export const PLANS: Plan[] = [
  { id: "starter", name: "Starter", price: "$49", period: "/mo",
    features: ["500 AI calls/month", "2,000 leads", "1 campaign", "Email + SMS", "Analytics"],
    accent: "#46700A" },
  { id: "professional", name: "Professional", price: "$99", period: "/mo", recommended: true,
    features: ["2,000 AI calls/month", "10,000 leads", "5 campaigns", "Full analytics", "Priority support"],
    accent: "#0B3048" },
  { id: "agency", name: "Agency", price: "$199", period: "/mo",
    features: ["Unlimited AI calls", "Unlimited leads", "Unlimited campaigns", "White-label", "API access"],
    accent: "#157A4F" },
];
