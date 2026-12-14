"use client";
import { useState } from "react";
import { Alert, Button, SkeletonList } from "@/components/ui";
import { useToast } from "@/providers/ToastProvider";
import { PROFILE_SECTIONS } from "../constants";
import { useCompanyProfile } from "../hooks/useCompanyProfile";
import type { CompanyProfile, ProfileField } from "../types";
import { ProfileFields } from "./ProfileFields";

const ALL_FIELDS = PROFILE_SECTIONS.flatMap((s) => s.fields);

function Value({ field, profile }: { field: ProfileField; profile: CompanyProfile }) {
  const v = profile[field.key];
  if (Array.isArray(v)) {
    if (!v.length) return <span className="text-mist-500">—</span>;
    return (
      <span className="flex flex-wrap gap-1.5">
        {v.map((item) => (
          <span key={item} className="px-2 py-0.5 rounded-md bg-ink-700/70 border border-ink-600 text-mist-200 text-xs">{item}</span>
        ))}
      </span>
    );
  }
  return v ? <span className="text-mist-200 whitespace-pre-line">{v}</span> : <span className="text-mist-500">—</span>;
}

/**
 * The onboarding answers the AI agent will call from, shown read-only inside
 * the campaign wizard with an Edit button. Edits save to the business
 * profile (the same one as Settings), so they apply to this and future calls.
 */
export function CallingProfileSummary() {
  const toast = useToast();
  const p = useCompanyProfile();
  const [editing, setEditing] = useState(false);

  const save = async () => {
    if (await p.save(ALL_FIELDS)) {
      setEditing(false);
      toast.success("Business profile updated — calls will use the new details");
    }
  };

  const cancel = () => {
    setEditing(false);
    p.setError("");
    p.reload(); // drop unsaved edits
  };

  return (
    <div className="rounded-xl border border-electric-500/25 bg-electric-500/5 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-display font-semibold text-mist-100">How the AI agent will talk to your leads</div>
          <p className="text-xs text-mist-400 font-body mt-0.5">
            From your onboarding answers. The AI writes each lead&apos;s script from these details.
          </p>
        </div>
        {!editing && !p.loading && !p.loadError && (
          <button type="button" onClick={() => setEditing(true)}
            className="btn-press flex-shrink-0 text-xs font-display font-semibold px-3 py-1.5 rounded-lg border border-electric-500/40 text-electric-400 hover:bg-electric-500/10 transition-all">
            ✎ Edit
          </button>
        )}
      </div>

      <div className="mt-4">
        {p.loading ? (
          <SkeletonList count={3} className="h-8 rounded-lg" />
        ) : p.loadError ? (
          <Alert icon={false} onRetry={p.reload}>{p.loadError}</Alert>
        ) : editing ? (
          <div className="space-y-6">
            {PROFILE_SECTIONS.map((section) => (
              <section key={section.id}>
                <h3 className="font-display font-semibold text-mist-200 text-sm mb-3">{section.title}</h3>
                <ProfileFields fields={section.fields} draft={p.draft} setValue={p.setValue} />
              </section>
            ))}
            <Alert>{p.error}</Alert>
            <div className="flex gap-3">
              <Button variant="secondary" onClick={cancel} className="px-5 py-2.5 text-sm">Cancel</Button>
              <Button onClick={save} loading={p.saving} className="flex-1 py-2.5 text-sm">
                {p.saving ? "Saving…" : "Save details"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {PROFILE_SECTIONS.map((section) => {
              const filled = section.fields.filter((f) => {
                const v = p.draft[f.key];
                return Array.isArray(v) ? v.length > 0 : !!v;
              });
              if (!filled.length) return null;
              return (
                <div key={section.id}>
                  <div className="text-[10px] font-mono uppercase tracking-wider text-mist-500 mb-1.5">{section.title}</div>
                  <dl className="grid grid-cols-1 sm:grid-cols-[170px_1fr] gap-x-4 gap-y-1.5 text-sm font-body">
                    {filled.map((f) => (
                      <div key={f.key} className="contents">
                        <dt className="text-mist-500 text-xs sm:pt-0.5">{f.label}</dt>
                        <dd><Value field={f} profile={p.draft} /></dd>
                      </div>
                    ))}
                  </dl>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
