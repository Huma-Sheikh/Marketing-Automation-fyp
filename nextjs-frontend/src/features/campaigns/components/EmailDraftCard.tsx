"use client";
import { useState } from "react";
import { Alert, inputClass } from "@/components/ui";
import type { CampaignWizard } from "../hooks/useCampaignWizard";
import { CHANNEL_KEYS, type EmailDraft } from "../types";
import { DraftCard, FieldLabel } from "./DraftCard";

/** Email: the AI-written email in email format (subject line + body, as an inbox preview). */
export function EmailDraftCard({ wizard }: { wizard: CampaignWizard }) {
  const { email, setEmail, approved, approve, rewrite, drafting, draftErrors, channelStatus } = wizard;
  const [draft, setDraft] = useState<EmailDraft | null>(null);
  const s = draft ?? email;

  const save = () => {
    if (draft && draft.subject.trim() && draft.body.trim()) setEmail({ ...draft, subject: draft.subject.trim() });
    setDraft(null);
  };

  return (
    <DraftCard
      icon="✉" title="Email" keys={CHANNEL_KEYS.email}
      subtitle="Written by AI from your business profile. Keys like {{firstName}} are filled in for each lead."
      provider={email?.provider} loading={drafting.email} error={draftErrors.email}
      hasDraft={!!email} approved={approved.email} editing={!!draft}
      warning={channelStatus && !channelStatus.email.ready
        ? <Alert variant="warning" icon={false}>Email sending isn&apos;t set up yet: {channelStatus.email.detail}.</Alert>
        : undefined}
      onEdit={() => email && setDraft({ ...email })} onApprove={() => approve("email")}
      onRewrite={() => { setDraft(null); rewrite("email"); }} onSave={save} onCancel={() => setDraft(null)}
      view={s && (
        <div className="rounded-lg border border-ink-600 bg-ink-900/70 overflow-hidden">
          <div className="px-4 py-2.5 border-b border-ink-700 text-sm font-body">
            <span className="text-mist-500">Subject: </span><span className="text-mist-100 font-medium">{s.subject}</span>
          </div>
          <p className="px-4 py-3 text-sm text-mist-200 font-body whitespace-pre-line">{s.body}</p>
        </div>
      )}
      editor={s && (
        <>
          <div><FieldLabel>Subject line</FieldLabel>
            <input value={s.subject} maxLength={150} className={inputClass}
              onChange={(e) => setDraft({ ...s, subject: e.target.value })} /></div>
          <div><FieldLabel>Email body</FieldLabel>
            <textarea rows={12} value={s.body} maxLength={3000} className={inputClass}
              onChange={(e) => setDraft({ ...s, body: e.target.value })} /></div>
        </>
      )}
    />
  );
}
