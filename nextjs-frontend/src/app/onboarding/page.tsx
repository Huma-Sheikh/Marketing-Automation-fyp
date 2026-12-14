"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, Button, Card, SkeletonList } from "@/components/ui";
import { ProfileFields } from "@/features/company-profile/components/ProfileFields";
import { PROFILE_SECTIONS } from "@/features/company-profile/constants";
import { useCompanyProfile } from "@/features/company-profile/hooks/useCompanyProfile";
import { PhoneNumbers } from "@/features/phone-numbers/components/PhoneNumbers";
import { useAuth } from "@/providers/AuthProvider";

const STEPS = [...PROFILE_SECTIONS.map((s) => s.title), "Calling number"];
const PHONE_STEP = STEPS.length - 1;

function Progress({ step }: { step: number }) {
  return (
    <ol className="flex items-center gap-2 mb-8" aria-label="Onboarding progress">
      {STEPS.map((label, i) => {
        const done = i < step;
        const active = i === step;
        return (
          <li key={label} className="flex-1 min-w-0">
            <div className={`h-1 rounded-full transition-all ${done ? "bg-neon-green" : active ? "bg-electric-500" : "bg-ink-600"}`} />
            <div className={`mt-2 text-[11px] font-body truncate ${active ? "text-mist-200" : "text-mist-500"}`}>
              <span className="font-mono mr-1">{i + 1}</span>{label}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Four-step onboarding shown after sign-up (and on every sign-in until it is
 * finished): business → services offered / not offered → AI caller → calling
 * number. Each step is saved as soon as the user moves on, so a refresh
 * never loses answers. Everything is editable later in Settings.
 */
export default function OnboardingPage() {
  const router = useRouter();
  const { user, updateUser, logout } = useAuth();
  const p = useCompanyProfile();
  const [step, setStep] = useState(0);

  // Already done (e.g. opened /onboarding by hand): nothing to do here.
  useEffect(() => {
    if (user?.onboardingCompleted) router.replace("/dashboard");
  }, [user?.onboardingCompleted, router]);

  const next = async () => {
    if (await p.save(PROFILE_SECTIONS[step].fields)) setStep((s) => s + 1);
  };
  const back = () => { p.setError(""); setStep((s) => Math.max(0, s - 1)); };

  const finish = async () => {
    if (!(await p.complete())) return;
    updateUser({ onboardingCompleted: true, businessName: p.draft.name || user?.businessName || "" });
    router.replace("/dashboard");
  };

  const section = PROFILE_SECTIONS[step];

  return (
    <div className="min-h-screen bg-ink-950 relative overflow-hidden">
      <div className="absolute inset-0 bg-grid-ink bg-grid pointer-events-none" />
      <div className="absolute inset-0 bg-glow-radial pointer-events-none" />

      <div className="relative z-10 max-w-2xl mx-auto px-4 py-10 sm:py-14">
        <div className="flex items-start justify-between gap-4 mb-8">
          <div>
            <div className="font-mono text-xs text-electric-400 uppercase tracking-widest">Set up your AI caller</div>
            <h1 className="font-display text-2xl font-bold text-mist-100 mt-1">Tell us about your business</h1>
            <p className="text-sm text-mist-400 font-body mt-1">
              The AI writes a personal call script for every lead from these answers. You can change them later in Settings.
            </p>
          </div>
          <button onClick={logout} className="text-xs text-mist-500 hover:text-mist-300 font-body flex-shrink-0">Sign out</button>
        </div>

        <Progress step={step} />

        {p.loading ? (
          <Card className="p-6"><SkeletonList count={5} className="h-12 rounded-xl" /></Card>
        ) : p.loadError ? (
          <Alert icon={false} onRetry={p.reload}>{p.loadError}</Alert>
        ) : step < PHONE_STEP ? (
          <Card key={section.id} className="p-6 animate-slide-up">
            <h2 className="font-display font-semibold text-mist-100">{section.title}</h2>
            <p className="text-sm text-mist-500 font-body mt-1 mb-6">{section.subtitle}</p>
            <ProfileFields fields={section.fields} draft={p.draft} setValue={p.setValue} />
            <Alert className="mt-5">{p.error}</Alert>
            <div className="flex gap-3 mt-6">
              {step > 0 && (
                <Button variant="secondary" onClick={back} className="px-5 py-3 text-sm">← Back</Button>
              )}
              <Button onClick={next} loading={p.saving} className="flex-1 py-3 text-sm">
                {p.saving ? "Saving…" : "Save & continue →"}
              </Button>
            </div>
          </Card>
        ) : (
          <div className="space-y-4 animate-slide-up">
            <Card className="p-6">
              <h2 className="font-display font-semibold text-mist-100">Calling number</h2>
              <p className="text-sm text-mist-500 font-body mt-1">
                Attach the number your AI agent will call leads from — Jazz, Zong, Telenor, Ufone, PTCL, Twilio or Vapi.
                It is verified with the provider before it can be used.
              </p>
            </Card>
            <PhoneNumbers />
            <Card className="p-6">
              <p className="text-xs text-mist-500 font-body">
                No number yet? You can finish now and attach one later under Settings → Phone Numbers; until then calls go
                out on the platform&apos;s shared number, if one is configured.
              </p>
              <Alert className="mt-4">{p.error}</Alert>
              <div className="flex gap-3 mt-5">
                <Button variant="secondary" onClick={back} className="px-5 py-3 text-sm">← Back</Button>
                <Button variant="success" onClick={finish} loading={p.saving} className="flex-1 py-3 text-sm">
                  {p.saving ? "Finishing…" : "Finish setup →"}
                </Button>
              </div>
            </Card>
          </div>
        )}
      </div>
    </div>
  );
}
