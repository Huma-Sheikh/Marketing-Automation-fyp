import { http } from "@/lib/http";
import type { OwnNumberChallenge, PhoneCatalogue, PhoneNumber, PhoneNumberInput } from "./types";

/** Caller numbers the AI voice agent dials out on. */
export const phoneNumbersApi = {
  catalogue: () => http.get<PhoneCatalogue>("/phone-numbers/catalogue"),
  list: () => http.get<PhoneNumber[]>("/phone-numbers"),
  create: (data: PhoneNumberInput) => http.post<PhoneNumber>("/phone-numbers", data),
  update: (id: string, data: PhoneNumberInput) => http.put<PhoneNumber>(`/phone-numbers/${id}`, data),
  remove: (id: string) => http.delete(`/phone-numbers/${id}`),
  verify: (id: string) => http.post<PhoneNumber>(`/phone-numbers/${id}/verify`),
  setDefault: (id: string) => http.post<PhoneNumber>(`/phone-numbers/${id}/default`),
  /** Own number (Jazz/Zong/...): the provider calls or texts it a code. */
  startOwnNumber: (id: string, method?: "sms" | "call") =>
    http.post<OwnNumberChallenge>(`/phone-numbers/${id}/own-number/start`, method ? { method } : {}),
  /** Submit the SMS code (Telnyx), or confirm the keypad code was entered (Twilio). */
  confirmOwnNumber: (id: string, code?: string) =>
    http.post<PhoneNumber>(`/phone-numbers/${id}/own-number/confirm`, code ? { code } : {}),
};
