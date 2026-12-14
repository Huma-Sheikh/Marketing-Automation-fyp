import type { CampaignScript } from "@/features/campaigns/types";

/** POST /web-call/session body. Everything optional: none = business profile only. */
export type WebCallParams = {
  campaignId?: string;
  /** Call "as" this lead: the AI researches and tailors the script first, like the dialler. */
  leadId?: string;
  /** Unsaved wizard script; overrides the campaign's stored one. */
  callScript?: CampaignScript | null;
};

export type WebCallSession = {
  ticket: string;
  wsPath: string;
  expiresInSeconds: number;
  campaignName: string | null;
  leadName: string | null;
  greeting: string;
  hasScript: boolean;
  maxDurationSeconds: number;
};

/** idle → connecting → active → ending → ended (or error at any point). */
export type CallStatus = "idle" | "connecting" | "active" | "ending" | "ended" | "error";

/** What the agent is doing during an active call. */
export type AgentState = "listening" | "thinking" | "speaking";

export type TranscriptMessage = { id: number; role: "assistant" | "user"; text: string; at: number };

export type WebCallReport = {
  durationSeconds: number;
  outcome: string | null;
  score: number | null;
  summary: string | null;
  data: Array<{ key: string; label: string; value: string | null }>;
};
