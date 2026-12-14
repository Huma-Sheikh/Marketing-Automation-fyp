"use client";
import React, { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/providers/AuthProvider";

type RequireAuthProps = {
  children: React.ReactNode;
  /**
   * true (default): the user must also have finished onboarding, otherwise
   * they are sent to /onboarding. The onboarding page itself passes false.
   */
  requireOnboarding?: boolean;
};

/**
 * Renders children only for a signed-in user; anyone else is sent to /login.
 * Shows a blank screen while the session is being restored, so protected
 * content never flashes.
 */
export function RequireAuth({ children, requireOnboarding = true }: RequireAuthProps) {
  const router = useRouter();
  const { ready, isAuthenticated, user } = useAuth();
  // Only an explicit false redirects: an unknown state (offline, old cache)
  // must not trap a finished user in onboarding.
  const needsOnboarding = requireOnboarding && user?.onboardingCompleted === false;

  useEffect(() => {
    if (!ready) return;
    if (!isAuthenticated) router.replace("/login");
    else if (needsOnboarding) router.replace("/onboarding");
  }, [ready, isAuthenticated, needsOnboarding, router]);

  if (!ready || !isAuthenticated || needsOnboarding) {
    return <div className="min-h-screen bg-ink-950" />;
  }
  return <>{children}</>;
}
