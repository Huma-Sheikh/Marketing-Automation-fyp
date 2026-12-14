import React from "react";
import { RequireAuth } from "@/components/layout/RequireAuth";

/** Onboarding is for signed-in users only, and is the one page that does not require it to be finished. */
export default function OnboardingLayout({ children }: { children: React.ReactNode }) {
  return <RequireAuth requireOnboarding={false}>{children}</RequireAuth>;
}
