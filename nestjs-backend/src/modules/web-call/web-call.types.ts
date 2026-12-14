import type { CallScript, ChatMessage, CollectField } from '../ai/ai.types';

/** Everything a test call needs, resolved once when the session is created. */
export interface WebCallSetup {
  userId: string;
  campaignId: string | null;
  campaignName: string | null;
  leadId: string | null;
  leadName: string | null;
  /** The tenant's sales profile (or the campaign's override) the agent may quote. */
  company: Record<string, any> | null;
  /** The plan the agent follows: the per-lead script, or the campaign script. */
  plan: CallScript | null;
  greeting: string;
  /** What the campaign records from every call; shown in the post-call report. */
  collectFields: CollectField[];
}

/** A live browser test call. Never persisted: it creates no Call row and touches no lead. */
export interface WebCallConversation extends WebCallSetup {
  id: string;
  history: ChatMessage[];
  startedAt: number;
}

/** POST /web-call/session response. */
export interface WebCallSessionInfo {
  /** Single-use, short-lived ticket the browser presents when opening the socket. */
  ticket: string;
  /** Path of the WebSocket, relative to the API origin. */
  wsPath: string;
  expiresInSeconds: number;
  campaignName: string | null;
  leadName: string | null;
  greeting: string;
  /** True when the AI wrote a plan for this call (false = generic profile-only script). */
  hasScript: boolean;
  maxDurationSeconds: number;
}

/** What the campaign would record from this conversation, sent when the call ends. */
export interface WebCallReport {
  durationSeconds: number;
  outcome: string | null;
  score: number | null;
  summary: string | null;
  data: Array<{ key: string; label: string; value: string | null }>;
}
