"use client";
import Link from "next/link";
import { Alert, authInputClass } from "@/components/ui";
import { useAuthForm } from "@/features/auth/hooks/useAuthForm";
import { useMounted } from "@/hooks/useMounted";
import { useAuth } from "@/providers/AuthProvider";

const FIELDS = [
  { k: "businessName", label: "Business Name", type: "text", ph: "Acme Corp" },
  { k: "email",        label: "Email",         type: "email", ph: "you@example.com" },
  { k: "password",     label: "Password",      type: "password", ph: "Min. 8 characters" },
] as const;

export default function RegisterPage() {
  const { register } = useAuth();
  const mounted = useMounted();
  const { values, setField, error, loading, handleSubmit } = useAuthForm(
    { email: "", password: "", businessName: "" },
    (v) => register(v.email, v.password, v.businessName),
  );

  return (
    <div className="min-h-screen flex items-center justify-center bg-ink-950 relative overflow-hidden">
      <div className="absolute inset-0 bg-grid-ink bg-grid" />
      <div className="absolute inset-0 bg-glow-radial" />
      <div className="absolute w-96 h-96 -left-20 top-20 rounded-full blur-3xl opacity-15 animate-float" style={{ background: "radial-gradient(#157A4F,transparent)" }} />
      <div className="absolute w-64 h-64 right-20 bottom-20 rounded-full blur-3xl opacity-15 animate-float" style={{ background: "radial-gradient(#0B3048,transparent)", animationDelay: "3s" }} />

      <div className={`relative z-10 w-full max-w-md mx-4 transition-all duration-700 ${mounted ? "opacity-100 translate-y-0" : "opacity-0 translate-y-8"}`}>
        <div className="glass rounded-2xl p-8 shadow-card">
          <div className="text-center mb-8">
            <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-neon-green/20 border border-neon-green/30 mb-4">
              <span className="text-2xl">🚀</span>
            </div>
            <h1 className="font-display text-2xl font-bold text-mist-100">Create account</h1>
            <p className="text-mist-400 text-sm mt-1 font-body">Start generating leads with AI</p>
          </div>

          <Alert className="mb-5">{error}</Alert>

          <form onSubmit={handleSubmit} className="space-y-4">
            {FIELDS.map(({ k, label, type, ph }) => (
              <div key={k}>
                <label className="block text-xs font-medium text-mist-400 uppercase tracking-widest mb-2 font-body">{label}</label>
                <input type={type} value={values[k]} onChange={setField(k)} required minLength={k === "password" ? 8 : undefined}
                  className={authInputClass}
                  placeholder={ph} />
              </div>
            ))}
            <button type="submit" disabled={loading}
              className="btn-press w-full bg-neon-green/80 hover:bg-neon-green text-brand-cloud py-3 rounded-xl font-display font-bold text-sm tracking-wide transition-all duration-200 disabled:opacity-50 mt-2 shadow-glow-green">
              {loading ? "Creating..." : "Create Account →"}
            </button>
          </form>

          <div className="mt-6 pt-6 border-t border-ink-700 text-center">
            <p className="text-mist-500 text-sm font-body">
              Already have an account?{" "}
              <Link href="/login" className="text-electric-400 hover:text-electric-300 font-medium transition-colors">Sign in</Link>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
