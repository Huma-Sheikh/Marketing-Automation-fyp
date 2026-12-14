"use client";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { inputClass, Spinner } from "@/components/ui";
import { getErrorMessage } from "@/lib/http";
import type { Lead } from "@/features/leads/types";
import { campaignsApi } from "../api";
import type { CampaignScript, ScriptPreview as Preview } from "../types";
import { WrittenBy } from "./WrittenBy";

function List({ title, items }: { title: string; items?: string[] }) {
  if (!items?.length) return null;
  return (
    <div>
      <div className="text-[10px] font-mono uppercase tracking-wider text-mist-500 mb-1">{title}</div>
      <ul className="space-y-1">
        {items.map((t) => <li key={t} className="text-sm text-mist-300 font-body">• {t}</li>)}
      </ul>
    </div>
  );
}

/**
 * Shows what the AI will actually say to one lead: it researches the lead and
 * writes the script from the business profile, the same way the dialler does
 * right before each call.
 */
export function ScriptPreview({ leads, callScript }: { leads: Lead[]; callScript?: CampaignScript | null }) {
  const callable = useMemo(() => leads.filter((l) => l.phone), [leads]);
  const [leadId, setLeadId] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!leadId && callable.length) setLeadId(callable[0].id);
  }, [callable, leadId]);

  const generate = async () => {
    if (!leadId) return;
    setLoading(true);
    setError("");
    try {
      setPreview(await campaignsApi.previewScript(leadId, callScript));
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const s = preview?.script;

  return (
    <div className="rounded-xl border border-neon-purple/25 bg-neon-purple/5 p-4 space-y-3">
      <div>
        <div className="text-sm font-display font-semibold text-mist-100">See it tailored to one lead</div>
        <p className="text-xs text-mist-400 font-body mt-0.5">
          Before each call, the AI researches the lead (their details and website) and personalises the script above using your{" "}
          <Link href="/settings" className="text-electric-400 hover:text-electric-300">business profile</Link>. Preview one:
        </p>
      </div>

      {callable.length === 0 ? (
        <p className="text-xs text-mist-500 font-body">No leads with a phone number yet.</p>
      ) : (
        <div className="flex gap-2">
          <select value={leadId} onChange={(e) => { setLeadId(e.target.value); setPreview(null); }} className={inputClass}>
            {callable.map((l) => (
              <option key={l.id} value={l.id}>
                {`${l.firstName || ""} ${l.lastName || ""}`.trim() || l.company || l.phone}
                {l.company ? ` · ${l.company}` : ""}
              </option>
            ))}
          </select>
          <button type="button" onClick={generate} disabled={loading || !leadId}
            className="btn-press flex-shrink-0 px-4 rounded-xl text-sm font-display font-semibold bg-neon-purple/80 hover:bg-neon-purple text-brand-cloud disabled:opacity-50 transition-all">
            {loading ? <span className="flex items-center gap-2"><Spinner className="w-3.5 h-3.5" /> Writing…</span> : "Preview script"}
          </button>
        </div>
      )}

      {error && <p className="text-xs text-neon-red font-body">{error}</p>}

      {s && (
        <div className="space-y-3 pt-1 animate-fade-in">
          {s.research_summary && (
            <div>
              <div className="text-[10px] font-mono uppercase tracking-wider text-mist-500 mb-1">
                Research{s.website_researched ? " (incl. website)" : ""}
              </div>
              <p className="text-sm text-mist-300 font-body">{s.research_summary}</p>
            </div>
          )}
          <div>
            <div className="text-[10px] font-mono uppercase tracking-wider text-mist-500 mb-1">Opening line</div>
            <p className="text-sm text-mist-100 font-body bg-ink-800/70 rounded-lg px-3 py-2">“{s.opening}”</p>
          </div>
          {s.call_goal && (
            <div>
              <div className="text-[10px] font-mono uppercase tracking-wider text-mist-500 mb-1">Goal</div>
              <p className="text-sm text-mist-300 font-body">{s.call_goal}</p>
            </div>
          )}
          <List title="Talking points" items={s.talking_points} />
          <List title="Questions to ask" items={s.discovery_questions} />
          <List title="Objection handling" items={s.objection_handling?.map((o) => `“${o.objection}” → ${o.response}`)} />
          <WrittenBy provider={s.provider} stub={s.mode === "stub"} />
        </div>
      )}
    </div>
  );
}
