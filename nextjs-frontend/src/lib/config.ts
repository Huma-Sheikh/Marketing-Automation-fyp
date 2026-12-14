/**
 * Runtime configuration read from NEXT_PUBLIC_* environment variables.
 * Next.js inlines these at build time, so each one must be referenced by its
 * full literal name (no dynamic `process.env[key]` lookups).
 * See .env.local.example for the documented list.
 */

function toNumber(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const config = {
  /**
   * Base URL of the NestJS API, including the /api prefix. Defaults to the
   * same origin: next.config.js forwards /api to the backend.
   */
  apiUrl: process.env.NEXT_PUBLIC_API_URL || "/api",
  /**
   * Origin for the web-call WebSocket (e.g. ws://localhost:3001). Unset = the
   * API's own origin, which works behind nginx/Caddy and the Next dev proxy.
   */
  wsUrl: process.env.NEXT_PUBLIC_WS_URL || "",
  /** How often the dashboard re-polls analytics, in milliseconds. */
  dashboardRefreshMs: toNumber(process.env.NEXT_PUBLIC_DASHBOARD_REFRESH_MS, 10000),
} as const;
