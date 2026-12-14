import Link from "next/link";
import { Button, Card, inputClass } from "@/components/ui";
import { CallingProfileSummary } from "@/features/company-profile/components/CallingProfileSummary";
import { usesCalls, usesEmail, usesSms } from "../constants";
import type { CampaignWizard } from "../hooks/useCampaignWizard";
import { CallScriptCard } from "./CallScriptCard";
import { EmailDraftCard } from "./EmailDraftCard";
import { ScriptPreview } from "./ScriptPreview";
import { SmsDraftCard } from "./SmsDraftCard";
import { WebCallPanel } from "@/features/web-call/components/WebCallPanel";

/**
 * Wizard step 3: the AI-written content for every channel the campaign uses,
 * each in its own format (call script / email / SMS) with Edit and Approve,
 * plus the calling settings. Nothing has to be written by hand.
 */
export function ContentStep({ wizard }: { wizard: CampaignWizard }) {
  const {
    form, setField, setNumberField, phoneNumbers, phoneNumbersError, defaultNumber, back, submit, submitting,
    leads, targetAll, selectedLeadIds, channels, approved, callScript, draftErrors, channelStatus,
  } = wizard;
  // Preview against the leads this campaign will actually call.
  const targetLeads = targetAll ? leads.filter((l) => l.status === "new") : leads.filter((l) => selectedLeadIds.includes(l.id));
  const approvedCount = channels.filter((c) => approved[c]).length;
  // A call whose script the AI could not write still runs on the business
  // profile, so it does not block creation; everything else needs approval.
  const pending = channels.filter((c) => !approved[c] && !(c === "call" && !callScript && draftErrors.call));

  return (
    <Card className="p-6 animate-slide-up space-y-5">
      <div>
        <h2 className="font-display font-semibold text-mist-200">Content</h2>
        <p className="text-xs text-mist-500 font-body mt-1">
          The AI has written your {channels.length > 1 ? "messages" : "content"} from your business profile.
          Review each one, edit if you like, then approve. ({approvedCount}/{channels.length} approved)
        </p>
      </div>

      {usesCalls(form.type) && (
        <div className="space-y-3">
          <CallScriptCard wizard={wizard} />
          <ScriptPreview leads={targetLeads} callScript={wizard.callScript} />
          <details className="rounded-xl border border-neon-green/25 bg-neon-green/5 px-4 py-3 group" open>
            <summary className="cursor-pointer select-none">
              <span className="text-sm font-display font-semibold text-mist-100">☏ Hear it: web call with your agent</span>
              <span className="block text-xs text-mist-400 font-body mt-0.5">
                Talk to the agent through your microphone using the script above (including unsaved edits) — exactly what a lead will hear. Nothing is dialled.
              </span>
            </summary>
            <div className="mt-3">
              <WebCallPanel
                params={{ callScript }}
                title={form.name || "New campaign"}
                subtitle="Draft script · nothing is dialled or saved"
                compact
              />
            </div>
          </details>
        </div>
      )}

      {usesEmail(form.type) && <EmailDraftCard wizard={wizard} />}
      {usesSms(form.type) && <SmsDraftCard wizard={wizard} />}

      <details className="rounded-xl border border-ink-600/50 px-4 py-3">
        <summary className="cursor-pointer text-xs text-mist-400 font-body select-none">
          Business details the AI used (from onboarding)
        </summary>
        <div className="mt-3">
          <CallingProfileSummary />
        </div>
      </details>

      {(usesCalls(form.type) || usesSms(form.type)) && (
        <div className="space-y-3">
          <h3 className="font-display font-semibold text-mist-200 text-sm">
            {usesCalls(form.type) ? "Calling settings" : "Sending settings"}
          </h3>
          <div>
            <label className="block text-xs text-mist-500 font-body mb-1.5">
              {usesCalls(form.type) && usesSms(form.type) ? "Caller & SMS number" : usesCalls(form.type) ? "Caller number" : "SMS number"}
            </label>
            <select value={form.phoneNumberId} onChange={setField("phoneNumberId")} className={inputClass}>
              <option value="">
                {defaultNumber ? `Default number (${defaultNumber.number})` : "Platform number (no number of yours attached)"}
              </option>
              {phoneNumbers.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.number}{n.label ? ` · ${n.label}` : ""}
                </option>
              ))}
            </select>
            {phoneNumbersError && <p className="text-xs text-neon-red font-body mt-1">{phoneNumbersError}</p>}
            <p className="text-xs text-mist-500 font-body mt-1">
              Attach Jazz, Zong, Telenor, Ufone, PTCL, Twilio, Telnyx or Vapi numbers under{" "}
              <Link href="/settings" className="text-electric-400 hover:text-electric-300">Settings → Phone Numbers</Link>.
              {usesSms(form.type) && " SMS are sent through the same Telnyx or Twilio account as this number."}
            </p>
            {usesSms(form.type) && channelStatus && (
              <p className={`text-xs font-body mt-1 ${channelStatus.sms.ready ? "text-mist-500" : "text-neon-red"}`}>
                SMS: {channelStatus.sms.detail}
              </p>
            )}
          </div>
          {usesCalls(form.type) && (<>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs text-mist-500 font-body mb-1.5">From (hour)</label>
                <input type="number" min={0} max={23} value={form.callStartHour}
                  onChange={setNumberField("callStartHour")} className={inputClass} />
              </div>
              <div>
                <label className="block text-xs text-mist-500 font-body mb-1.5">Until (hour)</label>
                <input type="number" min={1} max={24} value={form.callEndHour}
                  onChange={setNumberField("callEndHour")} className={inputClass} />
              </div>
              <div>
                <label className="block text-xs text-mist-500 font-body mb-1.5">Max concurrent</label>
                <input type="number" min={1} max={200} value={form.maxConcurrentCalls}
                  onChange={setNumberField("maxConcurrentCalls")} className={inputClass} />
              </div>
            </div>
            <p className="text-xs text-mist-600 font-body">
              Leads outside the calling window are rescheduled to the next opening, not dropped.
            </p>
          </>)}
        </div>
      )}

      <div className="flex gap-3 pt-1">
        <Button variant="secondary" onClick={() => back(2)} className="px-5 py-3 text-sm">
          ← Back
        </Button>
        <Button variant="success" onClick={submit} disabled={submitting || pending.length > 0} className="flex-1 py-3">
          {submitting ? "Creating…" : pending.length ? "Approve all content to continue" : "Create Campaign"}
        </Button>
      </div>
    </Card>
  );
}
