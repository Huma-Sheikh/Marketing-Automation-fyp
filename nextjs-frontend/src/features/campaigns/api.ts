import { http } from "@/lib/http";
import type {
  Campaign, CampaignContent, CampaignScript, ChannelStatus, ClaimedLeads, ContentChannel, CreateCampaignInput, ScriptPreview,
} from "./types";

/** Campaign endpoints. */
export const campaignsApi = {
  list: () => http.get<Campaign[]>("/campaigns"),
  create: (data: CreateCampaignInput) => http.post<Campaign>("/campaigns", data),
  start: (id: string) => http.post(`/campaigns/${id}/start`),
  stop: (id: string) => http.post(`/campaigns/${id}/stop`),
  stats: (id: string) => http.get(`/campaigns/${id}/stats`),
  remove: (id: string) => http.delete(`/campaigns/${id}`),
  /** The AI-written campaign call script, from the onboarding profile. */
  draftScript: () => http.post<CampaignScript>("/campaigns/draft-script"),
  /** AI drafts for each selected channel (call script, email, SMS), from the onboarding profile. */
  draftContent: (channels: ContentChannel[]) => http.post<CampaignContent>("/campaigns/draft-content", { channels }),
  /**
   * Whether email/SMS can send. SMS goes out on the caller number's provider,
   * so it is judged for `phoneNumberId` (omitted = the tenant's default number).
   */
  channelStatus: (phoneNumberId?: string) =>
    http.get<ChannelStatus>(
      `/campaigns/channel-status${phoneNumberId ? `?phoneNumberId=${encodeURIComponent(phoneNumberId)}` : ""}`,
    ),
  /** Lead ids other campaigns already use, per channel; the wizard hides them. */
  claimedLeads: () => http.get<ClaimedLeads>("/campaigns/claimed-leads"),
  /**
   * Research one lead and return the AI call script for it, without dialling.
   * `callScript` is the wizard's current (possibly edited) campaign script.
   */
  previewScript: (leadId: string, callScript?: CampaignScript | null) =>
    http.post<ScriptPreview>("/campaigns/script-preview", { leadId, ...(callScript ? { callScript } : {}) }),
};
