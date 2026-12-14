"use client";
import { useCallback, useEffect, useState } from "react";
import { getErrorMessage } from "@/lib/http";
import { companyProfileApi } from "../api";
import type { CompanyProfile, CompanyProfileView, ProfileField, ProfileKey } from "../types";

const isEmpty = (v: unknown) => (Array.isArray(v) ? v.length === 0 : !String(v ?? "").trim());

/**
 * Load/edit/save the business profile. Shared by the onboarding wizard (which
 * saves one section per step) and Settings (which saves everything at once).
 */
export function useCompanyProfile() {
  const [draft, setDraft] = useState<CompanyProfile>({});
  const [view, setView] = useState<CompanyProfileView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const v = await companyProfileApi.get();
      setView(v);
      setDraft(v.profile ?? {});
      setLoadError("");
    } catch (e) {
      setLoadError(getErrorMessage(e, "Could not load your business profile"));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const setValue = (key: ProfileKey, value: string | string[]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  /** Client-side required check for a set of fields; returns the first problem or "". */
  const validate = (fields: ProfileField[]) => {
    const missing = fields.find((f) => f.required && isEmpty(draft[f.key]));
    return missing ? `${missing.label} is required` : "";
  };

  /**
   * Save the given fields (empty values are sent so they clear on the server).
   * Returns the new view, or null when it failed (message in `error`).
   */
  const save = async (fields: ProfileField[]) => {
    const problem = validate(fields);
    if (problem) { setError(problem); return null; }
    setSaving(true);
    setError("");
    try {
      const body: Partial<CompanyProfile> = {};
      for (const f of fields) {
        const v = draft[f.key];
        (body as Record<string, unknown>)[f.key] = f.kind === "list" ? (v as string[] | undefined) ?? [] : (v as string | undefined) ?? "";
      }
      const v = await companyProfileApi.update(body);
      setView(v);
      setDraft(v.profile ?? {});
      return v;
    } catch (e) {
      setError(getErrorMessage(e));
      return null;
    } finally {
      setSaving(false);
    }
  };

  const complete = async () => {
    setSaving(true);
    setError("");
    try {
      const v = await companyProfileApi.complete();
      setView(v);
      return v;
    } catch (e) {
      setError(getErrorMessage(e));
      return null;
    } finally {
      setSaving(false);
    }
  };

  return { draft, view, loading, loadError, reload: load, saving, error, setError, setValue, save, complete };
}

export type CompanyProfileState = ReturnType<typeof useCompanyProfile>;
