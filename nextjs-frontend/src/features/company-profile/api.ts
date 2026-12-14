import { http } from "@/lib/http";
import type { CompanyProfile, CompanyProfileView } from "./types";

/** Onboarding + business profile endpoints. */
export const companyProfileApi = {
  get: () => http.get<CompanyProfileView>("/company-profile"),
  /** Partial update: only the sent fields change. */
  update: (data: Partial<CompanyProfile>) => http.put<CompanyProfileView>("/company-profile", data),
  complete: () => http.post<CompanyProfileView>("/company-profile/complete"),
};
