"use client";
import { Alert, Button, Card, SectionTitle, SkeletonList } from "@/components/ui";
import { useToast } from "@/providers/ToastProvider";
import { PROFILE_SECTIONS } from "../constants";
import { useCompanyProfile } from "../hooks/useCompanyProfile";
import { ProfileFields } from "./ProfileFields";

const ALL_FIELDS = PROFILE_SECTIONS.flatMap((s) => s.fields);

/**
 * Settings → Business Profile: the onboarding answers, editable. Changes
 * reach the AI agent on the next call it places.
 */
export function BusinessProfileCard() {
  const toast = useToast();
  const p = useCompanyProfile();

  const saveAll = async () => {
    if (await p.save(ALL_FIELDS)) toast.success("Business profile saved — the next calls will use it");
  };

  return (
    <Card className="p-6 border border-ink-600/30">
      <SectionTitle>Business Profile</SectionTitle>
      <p className="text-sm text-mist-500 font-body mt-1 mb-5">
        What the AI agent knows about your business. It writes each lead&apos;s call script from this.
      </p>

      {p.loading ? (
        <SkeletonList count={4} className="h-12 rounded-xl" />
      ) : p.loadError ? (
        <Alert icon={false} onRetry={p.reload}>{p.loadError}</Alert>
      ) : (
        <div className="space-y-8">
          {PROFILE_SECTIONS.map((section) => (
            <section key={section.id}>
              <h3 className="font-display font-semibold text-mist-200 text-sm">{section.title}</h3>
              <p className="text-xs text-mist-500 font-body mt-0.5 mb-4">{section.subtitle}</p>
              <ProfileFields fields={section.fields} draft={p.draft} setValue={p.setValue} />
            </section>
          ))}

          <Alert>{p.error}</Alert>
          <Button onClick={saveAll} loading={p.saving} className="w-full py-3 text-sm">
            {p.saving ? "Saving…" : "Save business profile"}
          </Button>
        </div>
      )}
    </Card>
  );
}
