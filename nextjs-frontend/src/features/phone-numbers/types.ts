export type CredentialField = {
  key: string; label: string; secret?: boolean; required?: boolean; placeholder?: string; help?: string;
};
export type PhoneProvider = {
  id: string; label: string; description: string; fields: CredentialField[];
  /** Can verify a number the user already owns (Jazz/Zong SIM...) in-app: by a call with a keypad code, or an SMS code. */
  ownNumberVerification?: "call" | "sms";
  /** Rough running cost, shown next to the option. */
  costNote?: string;
  /** "How to get these details" steps shown under the credential fields. */
  setupSteps?: string[];
};
export type PhoneCarrier = {
  id: string; label: string; country: string | null; providers: string[];
  /** What the carrier offers for automated calling and whom to ask. */
  setupGuide?: string;
};
export type PhoneCatalogue = { carriers: PhoneCarrier[]; providers: PhoneProvider[]; vapiWebhookUrl: string };
export type PhoneNumber = {
  id: string; label: string | null; number: string; carrier: string; provider: string;
  status: "pending" | "verified" | "failed"; statusMessage: string | null; verifiedAt: string | null;
  isDefault: boolean; createdAt: string;
  /** Masked: secrets come back as ••••last4, never in full. */
  credentials: Record<string, string>;
};
export type PhoneNumberInput = {
  carrier?: string; provider?: string; number?: string; label?: string; credentials?: Record<string, string>;
};

/** Local state of the attach/edit form. */
export type PhoneNumberDraft = {
  id?: string;
  carrier: string;
  provider: string;
  number: string;
  label: string;
  credentials: Record<string, string>;
  /** Masked values of the stored credentials, shown as placeholders when editing. */
  stored: Record<string, string>;
};

/** Returned by "Send code" for a number the user owns. */
export type OwnNumberChallenge = {
  method: "call" | "sms";
  /** Twilio: the code to type on the keypad when Twilio rings the number. */
  code?: string;
  message: string;
};
