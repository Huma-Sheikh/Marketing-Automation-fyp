"use client";
import { useState } from "react";
import { Alert, inputClass } from "@/components/ui";
import type { CampaignWizard } from "../hooks/useCampaignWizard";
import { CHANNEL_KEYS, type SmsDraft } from "../types";
import { DraftCard, FieldLabel } from "./DraftCard";

const SMS_LIMIT = 160;

/** SMS: the AI-written text in SMS format (a phone message bubble, one 160-character message). */
export function SmsDraftCard({ wizard }: { wizard: CampaignWizard }) {
  const { sms, setSms, approved, approve, rewrite, drafting, draftErrors, channelStatus } = wizard;
  const [draft, setDraft] = useState<SmsDraft | null>(null);
  const s = draft ?? sms;

  const save = () => {
    if (draft && draft.text.trim()) setSms({ ...draft, text: draft.text.trim() });
    setDraft(null);
  };

  return (
    <DraftCard
      icon="💬" title="SMS" keys={CHANNEL_KEYS.sms}
      subtitle="Written by AI from your business profile. One message, with an opt-out line."
      provider={sms?.provider} loading={drafting.sms} error={draftErrors.sms}
      hasDraft={!!sms} approved={approved.sms} editing={!!draft}
      warning={channelStatus && !channelStatus.sms.ready
        ? <Alert variant="warning" icon={false}>SMS sending isn&apos;t set up yet: {channelStatus.sms.detail}.</Alert>
        : undefined}
      onEdit={() => sms && setDraft({ ...sms })} onApprove={() => approve("sms")}
      onRewrite={() => { setDraft(null); rewrite("sms"); }} onSave={save} onCancel={() => setDraft(null)}
      view={s && (
        <div className="flex flex-col items-start">
          <div className="max-w-sm rounded-2xl rounded-bl-sm bg-electric-600/20 border border-electric-500/30 px-4 py-2.5 text-sm text-mist-100 font-body">
            {s.text}
          </div>
          <span className="text-[11px] font-mono text-mist-500 mt-1">{s.text.length}/{SMS_LIMIT} characters</span>
        </div>
      )}
      editor={s && (
        <div>
          <FieldLabel>Message <span className={s.text.length > SMS_LIMIT ? "text-neon-red" : ""}>({s.text.length}/{SMS_LIMIT})</span></FieldLabel>
          <textarea rows={3} value={s.text} maxLength={SMS_LIMIT} className={inputClass}
            onChange={(e) => setDraft({ ...s, text: e.target.value })} />
          <p className="text-xs text-mist-500 font-body mt-1">
            Names are filled in when sending, so keep a little room under 160. Keep the &quot;Reply STOP&quot; line.
          </p>
        </div>
      )}
    />
  );
}
