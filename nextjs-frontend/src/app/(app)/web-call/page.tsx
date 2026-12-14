"use client";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Alert, Card, PageHeader, inputClass } from "@/components/ui";
import { getErrorMessage } from "@/lib/http";
import { campaignsApi } from "@/features/campaigns/api";
import { usesCalls } from "@/features/campaigns/constants";
import type { Campaign } from "@/features/campaigns/types";
import { leadsApi } from "@/features/leads/api";
import type { Lead } from "@/features/leads/types";
import { WebCallPanel } from "@/features/web-call/components/WebCallPanel";

const leadLabel = (l: Lead) =>
  `${`${l.firstName || ""} ${l.lastName || ""}`.trim() || l.company || l.phone || "Lead"}${l.company ? ` · ${l.company}` : ""}`;

/**
 * Web Call: talk to any campaign's AI agent from the browser and hear exactly
 * how a call will sound — optionally as a specific lead, so the script is
 * researched and tailored first, the way the dialler does it.
 */
export default function WebCallPage() {
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [campaignId, setCampaignId] = useState("");
  const [leadId, setLeadId] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    Promise.all([campaignsApi.list(), leadsApi.list()])
      .then(([c, l]) => {
        const callable = c.filter((x) => usesCalls(String(x.type)));
        setCampaigns(callable);
        setLeads(l);
        if (callable.length) setCampaignId(callable[0].id);
      })
      .catch((e) => setError(getErrorMessage(e, "Could not load your campaigns")))
      .finally(() => setLoading(false));
  }, []);

  const campaign = campaigns.find((c) => c.id === campaignId);
  // Prefer the campaign's own audience when it has one.
  const leadOptions = useMemo(() => {
    const ids: string[] | undefined = campaign?.settings?.leadIds;
    return Array.isArray(ids) && ids.length ? leads.filter((l) => ids.includes(l.id)) : leads;
  }, [campaign, leads]);

  useEffect(() => { if (leadId && !leadOptions.some((l) => l.id === leadId)) setLeadId(""); }, [leadOptions, leadId]);

  const lead = leads.find((l) => l.id === leadId);
  const params = useMemo(() => ({ campaignId: campaignId || undefined, leadId: leadId || undefined }), [campaignId, leadId]);

  return (
    <>
      <PageHeader
        title="Web Call"
        subtitle="Talk to your AI calling agent in the browser and hear exactly how a call will go — nothing is dialled or saved."
      />

      <Alert className="mb-6">{error}</Alert>

      <Card className="p-5 mb-5 border border-ink-600/30">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs text-mist-500 font-body mb-1.5">Campaign</label>
            <select value={campaignId} onChange={(e) => setCampaignId(e.target.value)} className={inputClass} disabled={loading}>
              <option value="">No campaign — business profile only</option>
              {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.type})</option>)}
            </select>
            <p className="text-xs text-mist-500 font-body mt-1">
              {campaign ? "Uses this campaign’s script, greeting and collect fields." : (
                <>The agent works from your <Link href="/settings" className="text-electric-400 hover:text-electric-300">business profile</Link> alone.</>
              )}
              {!loading && campaigns.length === 0 && (
                <> No call campaigns yet — <Link href="/campaigns/new" className="text-electric-400 hover:text-electric-300">create one</Link>.</>
              )}
            </p>
          </div>
          <div>
            <label className="block text-xs text-mist-500 font-body mb-1.5">Pretend to be (optional)</label>
            <select value={leadId} onChange={(e) => setLeadId(e.target.value)} className={inputClass} disabled={loading}>
              <option value="">A generic lead</option>
              {leadOptions.map((l) => <option key={l.id} value={l.id}>{leadLabel(l)}</option>)}
            </select>
            <p className="text-xs text-mist-500 font-body mt-1">
              {lead
                ? "The AI researches this lead and tailors the script first, exactly as before a real call (takes a few seconds)."
                : "Pick a lead to hear the personalised version of the script."}
            </p>
          </div>
        </div>
      </Card>

      {/* Params are read when a call starts, so changing the selection mid-call does not cut it off. */}
      <WebCallPanel
        params={params}
        title={campaign?.name || "Business profile agent"}
        subtitle={lead ? `Calling as lead: ${leadLabel(lead)}` : undefined}
        disabledReason={loading ? "Loading…" : undefined}
      />
    </>
  );
}
