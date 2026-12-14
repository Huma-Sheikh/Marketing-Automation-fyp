"use client";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { getErrorMessage } from "@/lib/http";
import { useLeads } from "@/features/leads/hooks/useLeads";
import { phoneNumbersApi } from "@/features/phone-numbers/api";
import type { PhoneNumber } from "@/features/phone-numbers/types";
import { campaignsApi } from "../api";
import { CAMPAIGN_TYPES, usesCalls, usesEmail, usesSms } from "../constants";
import type { CampaignScript, ChannelStatus, ClaimedLeads, ContentChannel, EmailDraft, SmsDraft } from "../types";

const CHANNEL_NAME: Record<ContentChannel, string> = { call: "call script", email: "email", sms: "SMS" };

export type CampaignForm = {
  name: string;
  type: string;
  greeting: string;
  maxConcurrentCalls: number;
  callStartHour: number;
  callEndHour: number;
  emailSubject: string;
  emailTemplate: string;
  smsTemplate: string;
  /** "" = the tenant's default number at dial time (or the platform's if none). */
  phoneNumberId: string;
};

const INITIAL_FORM: CampaignForm = {
  name: "",
  type: "call",
  greeting: "",
  maxConcurrentCalls: 60,
  callStartHour: 9,
  callEndHour: 18,
  emailSubject: "",
  emailTemplate: "",
  smsTemplate: "",
  phoneNumberId: "",
};

/**
 * State machine for the 3-step new-campaign wizard (channel → audience →
 * content): form fields, lead targeting, verified caller numbers,
 * per-step validation and the final POST /campaigns.
 */
export function useCampaignWizard() {
  const router = useRouter();
  const [step, setStep] = useState(1);
  const [form, setForm] = useState<CampaignForm>(INITIAL_FORM);

  const [phoneNumbers, setPhoneNumbers] = useState<PhoneNumber[]>([]);
  const [phoneNumbersError, setPhoneNumbersError] = useState("");

  // Lead targeting. Leads another campaign already uses on a channel are
  // hidden for that channel (the backend skips them too): a lead in a call
  // campaign disappears from new call campaigns but can still be texted or
  // emailed. "All unworked" means every remaining lead still marked "new".
  const { leads: allLeads, loading: leadsLoading, error: leadsError } = useLeads();
  const [claimed, setClaimed] = useState<ClaimedLeads>({ call: [], email: [], sms: [] });
  const [selectedLeadIds, setSelectedLeadIds] = useState<string[]>([]);
  const [targetAll, setTargetAll] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  // Content for every channel the campaign uses, written by the AI from the
  // onboarding profile as soon as the content step opens: the call script,
  // the email (subject + body) and the SMS. The user reviews each one, may
  // edit or rewrite it, and must Approve it before the campaign is created.
  const [callScript, setCallScriptState] = useState<CampaignScript | null>(null);
  const [email, setEmailState] = useState<EmailDraft | null>(null);
  const [sms, setSmsState] = useState<SmsDraft | null>(null);
  const [approved, setApproved] = useState<Record<ContentChannel, boolean>>({ call: false, email: false, sms: false });
  const [drafting, setDrafting] = useState<Record<ContentChannel, boolean>>({ call: false, email: false, sms: false });
  const [draftErrors, setDraftErrors] = useState<Record<ContentChannel, string>>({ call: "", email: "", sms: "" });
  const [channelStatus, setChannelStatus] = useState<ChannelStatus | null>(null);

  const channels = useMemo<ContentChannel[]>(
    () => (["call", "email", "sms"] as const).filter((c) =>
      c === "call" ? usesCalls(form.type) : c === "email" ? usesEmail(form.type) : usesSms(form.type)),
    [form.type],
  );
  const draftOf = (c: ContentChannel) => (c === "call" ? callScript : c === "email" ? email : sms);

  useEffect(() => {
    campaignsApi.claimedLeads().then(setClaimed).catch(() => {});
  }, []);

  // A lead stays visible while at least one of this campaign's channels is free for it.
  const leads = useMemo(() => {
    const taken = channels.map((c) => new Set(claimed[c]));
    return allLeads.filter((l) => taken.some((set) => !set.has(l.id)));
  }, [allLeads, claimed, channels]);
  const hiddenLeadCount = allLeads.length - leads.length;

  // Switching channel can hide leads that were already ticked: untick them.
  useEffect(() => {
    const visible = new Set(leads.map((l) => l.id));
    setSelectedLeadIds((prev) => (prev.every((id) => visible.has(id)) ? prev : prev.filter((id) => visible.has(id))));
  }, [leads]);

  /** Ask the AI for drafts of `wanted` channels (replacing them and clearing their approval). */
  const writeDrafts = useCallback(async (wanted: ContentChannel[]) => {
    if (!wanted.length) return;
    const flag = (value: boolean) => (prev: Record<ContentChannel, boolean>) =>
      ({ ...prev, ...Object.fromEntries(wanted.map((c) => [c, value])) });
    setDrafting(flag(true));
    setApproved(flag(false));
    setDraftErrors((prev) => ({ ...prev, ...Object.fromEntries(wanted.map((c) => [c, ""])) }));
    try {
      const content = await campaignsApi.draftContent(wanted);
      if (content.call) setCallScriptState(content.call);
      if (content.email) setEmailState(content.email);
      if (content.sms) setSmsState(content.sms);
    } catch (e) {
      const msg = getErrorMessage(e, "The AI could not write this draft");
      setDraftErrors((prev) => ({ ...prev, ...Object.fromEntries(wanted.map((c) => [c, msg])) }));
    } finally {
      setDrafting(flag(false));
    }
  }, []);

  // Draft every used channel that has no draft yet (and has not just failed).
  useEffect(() => {
    if (step !== 3) return;
    const missing = channels.filter((c) => !draftOf(c) && !drafting[c] && !draftErrors[c]);
    if (missing.length) writeDrafts(missing);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, channels, callScript, email, sms, drafting, draftErrors, writeDrafts]);

  // SMS sends on the selected caller number's provider, so re-check whenever it changes.
  useEffect(() => {
    if (step !== 3) return;
    let current = true;
    campaignsApi.channelStatus(form.phoneNumberId || undefined)
      .then((s) => { if (current) setChannelStatus(s); })
      .catch(() => {});
    return () => { current = false; };
  }, [step, form.phoneNumberId]);

  // Editing a draft withdraws its approval: what gets sent is what was approved.
  const setCallScript = (s: CampaignScript) => { setCallScriptState(s); setApproved((a) => ({ ...a, call: false })); };
  const setEmail = (d: EmailDraft) => { setEmailState(d); setApproved((a) => ({ ...a, email: false })); };
  const setSms = (d: SmsDraft) => { setSmsState(d); setApproved((a) => ({ ...a, sms: false })); };
  const approve = (c: ContentChannel) => setApproved((a) => ({ ...a, [c]: true }));
  const rewrite = (c: ContentChannel) => writeDrafts([c]);

  useEffect(() => {
    phoneNumbersApi.list()
      .then((n) => setPhoneNumbers((n || []).filter((x) => x.status === "verified")))
      .catch((e) => {
        setPhoneNumbers([]);
        setPhoneNumbersError(getErrorMessage(e, "Could not load your phone numbers"));
      });
  }, []);

  const setField = (k: keyof CampaignForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  const setNumberField = (k: keyof CampaignForm) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: Number(e.target.value) }));
  const setType = (type: string) => setForm((f) => ({ ...f, type }));

  const toggleLead = (id: string) =>
    setSelectedLeadIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const goToStep2 = () => {
    if (!form.name.trim()) { setError("Campaign name is required"); return; }
    setError(""); setStep(2);
  };

  const goToStep3 = () => {
    if (!targetAll && selectedLeadIds.length === 0) {
      setError("Select at least one lead, or switch back to all unworked leads");
      return;
    }
    setError(""); setStep(3);
  };

  const back = (to: number) => { setError(""); setStep(to); };

  const submit = async () => {
    if (usesCalls(form.type) && form.callStartHour >= form.callEndHour) {
      setError("Calling window must start before it ends");
      return;
    }
    for (const c of channels) {
      if (drafting[c]) { setError(`Please wait — the AI is still writing your ${CHANNEL_NAME[c]}`); return; }
      // Email and SMS have nothing to send without a draft; a call can still
      // run on the business profile alone if the AI was unavailable.
      if (!draftOf(c) && c !== "call") { setError(`The ${CHANNEL_NAME[c]} has no content yet — rewrite it with AI`); return; }
      if (draftOf(c) && !approved[c]) { setError(`Approve the ${CHANNEL_NAME[c]} before creating the campaign`); return; }
    }
    setError("");
    setSubmitting(true);
    try {
      const { mode: _mode, provider: _provider, ...script } = callScript ?? {};
      await campaignsApi.create({
        name: form.name,
        type: form.type,
        settings: {
          ...form,
          // Each channel's approved draft, in the fields its sender reads.
          emailSubject: usesEmail(form.type) ? email?.subject : undefined,
          emailTemplate: usesEmail(form.type) ? email?.body : undefined,
          smsTemplate: usesSms(form.type) ? sms?.text : undefined,
          leadIds: targetAll ? undefined : selectedLeadIds,
          // Calls dial from this number and SMS go out on its provider account.
          phoneNumberId: (usesCalls(form.type) || usesSms(form.type)) && form.phoneNumberId ? form.phoneNumberId : undefined,
          // The opener now lives in the AI script; no separate fixed greeting.
          greeting: undefined,
          callScript: usesCalls(form.type) && callScript ? script : undefined,
        },
      });
      router.push("/campaigns");
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setSubmitting(false);
    }
  };

  const selectedType = CAMPAIGN_TYPES.find((t) => t.id === form.type) || CAMPAIGN_TYPES[0];
  const targetCount = targetAll ? leads.filter((l) => l.status === "new").length : selectedLeadIds.length;
  const defaultNumber = phoneNumbers.find((n) => n.isDefault);

  return {
    step, form, error, submitting,
    setField, setNumberField, setType,
    leads, hiddenLeadCount, leadsLoading, leadsError, selectedLeadIds, toggleLead, targetAll, setTargetAll,
    phoneNumbers, phoneNumbersError, defaultNumber,
    selectedType, targetCount,
    channels, callScript, setCallScript, email, setEmail, sms, setSms,
    approved, approve, rewrite, drafting, draftErrors, channelStatus,
    goToStep2, goToStep3, back, submit,
    cancel: () => router.push("/campaigns"),
  };
}

export type CampaignWizard = ReturnType<typeof useCampaignWizard>;
