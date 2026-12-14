"use client";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { authApi } from "@/features/auth/api";
import type { AuthResponse, AuthUser } from "@/features/auth/types";
import { clearSession, getStoredUser, getToken, setStoredUser, setToken } from "@/lib/tokenStorage";

type AuthContextValue = {
  /** JWT, or null when signed out. */
  token: string | null;
  /** User returned by the last login/register (cached in localStorage). */
  user: AuthUser | null;
  /** False until the token has been read from storage on the client. */
  ready: boolean;
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<AuthResponse>;
  register: (email: string, password: string, businessName: string) => Promise<AuthResponse>;
  logout: () => void;
  /** Patch the cached user, e.g. after onboarding completes. */
  updateUser: (patch: Partial<AuthUser>) => void;
};

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * Holds the session (JWT + user) and exposes login/register/logout.
 * The token lives in localStorage under "auth_token", same as before, so the
 * HTTP client can attach it to every request.
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [token, setTokenState] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const stored = getToken();
    setTokenState(stored);
    setUser(getStoredUser<AuthUser>());
    if (!stored) {
      setReady(true);
      return;
    }
    // Re-read the user from the server so onboarding state is never stale
    // (e.g. a session cached before onboarding existed, or finished on
    // another device). Offline? Keep the cached copy rather than block.
    authApi.me()
      .then((fresh) => {
        if (!fresh) return;
        const next: AuthUser = {
          id: fresh.id, email: fresh.email, businessName: fresh.businessName,
          onboardingCompleted: !!fresh.onboardingCompleted,
        };
        setStoredUser(next);
        setUser(next);
      })
      .catch(() => {})
      .finally(() => setReady(true));
  }, []);

  const updateUser = useCallback((patch: Partial<AuthUser>) => {
    setUser((current) => {
      if (!current) return current;
      const next = { ...current, ...patch };
      setStoredUser(next);
      return next;
    });
  }, []);

  const persist = useCallback((data: AuthResponse) => {
    if (data?.token) {
      setToken(data.token);
      setTokenState(data.token);
    }
    if (data?.user) {
      setStoredUser(data.user);
      setUser(data.user);
    }
    return data;
  }, []);

  const login = useCallback(
    async (email: string, password: string) => persist(await authApi.login(email, password)),
    [persist],
  );

  const register = useCallback(
    async (email: string, password: string, businessName: string) =>
      persist(await authApi.register(email, password, businessName)),
    [persist],
  );

  const logout = useCallback(() => {
    clearSession();
    setTokenState(null);
    setUser(null);
    // Full navigation so no in-memory page state survives sign-out.
    window.location.href = "/login";
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ token, user, ready, isAuthenticated: !!token, login, register, logout, updateUser }),
    [token, user, ready, login, register, logout, updateUser],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Access the auth session. Must be used under <AuthProvider>. */
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
