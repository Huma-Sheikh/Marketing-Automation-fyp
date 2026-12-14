import { PROVIDER_LABEL, type ScriptProvider } from "../types";

/**
 * Which model wrote a script: Hugging Face → Groq → local model → template.
 * The template line is amber because it means no AI model answered.
 */
export function WrittenBy({ provider, stub }: { provider?: ScriptProvider; stub?: boolean }) {
  const who = provider ?? (stub ? "template" : undefined);
  if (!who) return null;
  if (who === "template") {
    return (
      <p className="text-xs text-neon-amber font-body">
        Built from your business profile: no AI model was available (check the Hugging Face / Groq keys or the local model).
      </p>
    );
  }
  return <p className="text-xs text-mist-500 font-body">Written by {PROVIDER_LABEL[who]}.</p>;
}
