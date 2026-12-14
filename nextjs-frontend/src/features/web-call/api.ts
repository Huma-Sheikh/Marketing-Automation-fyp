import { config } from "@/lib/config";
import { http } from "@/lib/http";
import type { WebCallParams, WebCallSession } from "./types";

export const webCallApi = {
  /** Prepare a test call (script, greeting, profile) and get a single-use socket ticket. */
  createSession: ({ campaignId, leadId, callScript }: WebCallParams) =>
    http.post<WebCallSession>("/web-call/session", {
      ...(campaignId ? { campaignId } : {}),
      ...(leadId ? { leadId } : {}),
      ...(callScript ? { callScript } : {}),
    }),
};

/**
 * The socket URL for a session. NEXT_PUBLIC_WS_URL (e.g. ws://localhost:3001)
 * wins; otherwise it is the API's origin — the page's own origin when the API
 * is the relative /api, which nginx/Caddy/Next forward to the backend.
 */
export function webCallSocketUrl(session: WebCallSession): string {
  const query = `?ticket=${encodeURIComponent(session.ticket)}`;
  if (config.wsUrl) return `${config.wsUrl.replace(/\/+$/, "")}${session.wsPath}${query}`;
  const base = new URL(config.apiUrl, window.location.href);
  const protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${base.host}${session.wsPath}${query}`;
}
