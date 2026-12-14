"use client";
import { useState } from "react";
import { inputClass } from "@/components/ui";
import { ListInput } from "@/features/company-profile/components/ListInput";
import type { CampaignWizard } from "../hooks/useCampaignWizard";
import { CHANNEL_KEYS, type CampaignScript, type CollectField } from "../types";
import { DraftCard, FieldLabel } from "./DraftCard";

const slug = (label: string) =>
  label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "field";

/** Labels ⇄ fields, keeping the key/description of labels that already existed. */
function labelsToFields(labels: string[], previous: CollectField[] = []): CollectField[] {
  const seen = new Set<string>();
  return labels.flatMap((label) => {
    const field = previous.find((f) => f.label === label) ?? { key: slug(label), label };
    if (seen.has(field.key)) return [];
    seen.add(field.key);
    return [field];
  });
}

function Bullets({ items }: { items?: string[] }) {
  if (!items?.length) return <p className="text-sm text-mist-500 font-body">—</p>;
  return <ul className="space-y-1">{items.map((t) => <li key={t} className="text-sm text-mist-200 font-body">• {t}</li>)}</ul>;
}

/**
 * Calls: the AI-written call script in call format (opening → goal → points
 * → questions → objections → closing) plus what to record after each call.
 */
export function CallScriptCard({ wizard }: { wizard: CampaignWizard }) {
  const { callScript, setCallScript, approved, approve, rewrite, drafting, draftErrors } = wizard;
  const [draft, setDraft] = useState<CampaignScript | null>(null);
  const patch = (p: Partial<CampaignScript>) => setDraft((d) => ({ ...(d ?? {}), ...p }));

  const save = () => {
    if (draft) {
      // Drop half-filled objection rows rather than sending them to the agent.
      setCallScript({
        ...draft,
        objection_handling: (draft.objection_handling ?? []).filter((o) => o.objection.trim() && o.response.trim()),
      });
    }
    setDraft(null);
  };

  const s = draft ?? callScript ?? {};
  const objections = s.objection_handling ?? [];

  return (
    <DraftCard
      icon="📞" title="Call script" keys={CHANNEL_KEYS.call}
      subtitle="Written by AI from your business profile. Before each call it is also tailored to the lead."
      provider={callScript?.provider} loading={drafting.call} error={draftErrors.call}
      hasDraft={!!callScript} approved={approved.call} editing={!!draft}
      onEdit={() => setDraft(structuredClone(callScript ?? {}))} onApprove={() => approve("call")}
      onRewrite={() => { setDraft(null); rewrite("call"); }} onSave={save} onCancel={() => setDraft(null)}
      view={
        <>
          <div><FieldLabel>Opening line</FieldLabel>
            <p className="text-sm text-mist-100 font-body bg-ink-800/70 rounded-lg px-3 py-2">“{s.opening}”</p></div>
          <div><FieldLabel>Goal of the call</FieldLabel><p className="text-sm text-mist-200 font-body">{s.call_goal || "—"}</p></div>
          <div><FieldLabel>Talking points</FieldLabel><Bullets items={s.talking_points} /></div>
          <div><FieldLabel>Questions to ask</FieldLabel><Bullets items={s.discovery_questions} /></div>
          <div><FieldLabel>Objection handling</FieldLabel><Bullets items={objections.map((o) => `“${o.objection}” → ${o.response}`)} /></div>
          <div><FieldLabel>Closing</FieldLabel><p className="text-sm text-mist-200 font-body">{s.closing || "—"}</p></div>
          <div>
            <FieldLabel>Information recorded after each call</FieldLabel>
            <div className="flex flex-wrap gap-1.5">
              {(s.collect_fields ?? []).map((f) => (
                <span key={f.key} title={f.description}
                  className="px-2 py-0.5 rounded-md bg-ink-700/70 border border-ink-600 text-mist-200 text-xs font-body">{f.label}</span>
              ))}
            </div>
            <p className="text-xs text-mist-500 font-body mt-1.5">
              After every call the AI fills these in from the conversation and saves them on the lead, with a summary.
            </p>
          </div>
        </>
      }
      editor={
        <>
          <div><FieldLabel>Opening line</FieldLabel>
            <textarea rows={2} value={s.opening ?? ""} onChange={(e) => patch({ opening: e.target.value })} className={inputClass} maxLength={400} /></div>
          <div><FieldLabel>Goal of the call</FieldLabel>
            <input value={s.call_goal ?? ""} onChange={(e) => patch({ call_goal: e.target.value })} className={inputClass} maxLength={220} /></div>
          <div><FieldLabel>Talking points</FieldLabel>
            <ListInput value={s.talking_points ?? []} onChange={(v) => patch({ talking_points: v })} placeholder="Add a point — press Enter" max={8} /></div>
          <div><FieldLabel>Questions to ask</FieldLabel>
            <ListInput value={s.discovery_questions ?? []} onChange={(v) => patch({ discovery_questions: v })} placeholder="Add a question — press Enter" max={8} /></div>
          <div>
            <FieldLabel>If the lead says… the agent answers…</FieldLabel>
            <div className="space-y-2">
              {objections.map((o, i) => (
                <div key={i} className="grid grid-cols-[1fr_1.4fr_auto] gap-2">
                  <input value={o.objection} placeholder="Objection" className={inputClass}
                    onChange={(e) => patch({ objection_handling: objections.map((x, j) => (j === i ? { ...x, objection: e.target.value } : x)) })} />
                  <input value={o.response} placeholder="Answer" className={inputClass}
                    onChange={(e) => patch({ objection_handling: objections.map((x, j) => (j === i ? { ...x, response: e.target.value } : x)) })} />
                  <button type="button" aria-label="Remove" onClick={() => patch({ objection_handling: objections.filter((_, j) => j !== i) })}
                    className="px-2 text-mist-500 hover:text-neon-red">×</button>
                </div>
              ))}
              {objections.length < 8 && (
                <button type="button" onClick={() => patch({ objection_handling: [...objections, { objection: "", response: "" }] })}
                  className="text-xs text-electric-400 hover:text-electric-300 font-body">+ Add objection</button>
              )}
            </div>
          </div>
          <div><FieldLabel>Closing</FieldLabel>
            <textarea rows={2} value={s.closing ?? ""} onChange={(e) => patch({ closing: e.target.value })} className={inputClass} maxLength={400} /></div>
          <div><FieldLabel>Information to record after each call</FieldLabel>
            <ListInput value={(s.collect_fields ?? []).map((f) => f.label)}
              onChange={(labels) => patch({ collect_fields: labelsToFields(labels, s.collect_fields) })}
              placeholder="e.g. Budget — press Enter" max={10} /></div>
        </>
      }
    />
  );
}
