export type LeadStatus = "new" | "contacted" | "qualified" | "converted" | "rejected";

export type Lead = {
  id: string;
  firstName: string;
  lastName: string;
  company?: string | null;
  jobTitle?: string | null;
  email?: string | null;
  phone?: string | null;
  location?: string | null;
  score: number;
  status: LeadStatus | string;
  /** What the AI recorded on calls (the campaign's collect fields), merged across calls. */
  callData?: Record<string, { label: string; value: string }> | null;
  /** AI summary of the most recent call. */
  lastCallSummary?: string | null;
  lastCalledAt?: string | null;
  [key: string]: any;
};

/** One row accepted by POST /leads/import. */
export type LeadImport = Record<string, any>;

/** `mode`: "live" = real-time web data, "demo" = labelled sample rows. */
export type ScrapeResult = { leads?: Lead[]; count?: number; mode?: string; message?: string; [key: string]: any };
