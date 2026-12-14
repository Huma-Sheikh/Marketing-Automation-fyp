"use client";
import { inputClass } from "@/components/ui";
import type { CompanyProfile, ProfileField, ProfileKey } from "../types";
import { ListInput } from "./ListInput";

type ProfileFieldsProps = {
  fields: ProfileField[];
  draft: CompanyProfile;
  setValue: (key: ProfileKey, value: string | string[]) => void;
};

/** Renders one profile section's inputs from its field definitions. */
export function ProfileFields({ fields, draft, setValue }: ProfileFieldsProps) {
  return (
    <div className="space-y-4">
      {fields.map((f) => {
        const id = `profile-${f.key}`;
        const value = draft[f.key];
        return (
          <div key={f.key}>
            <label htmlFor={id} className="block text-xs text-mist-400 font-body mb-1.5">
              {f.label}
              {f.required ? <span className="text-neon-red ml-0.5">*</span> : <span className="text-mist-500"> (optional)</span>}
            </label>

            {f.kind === "list" ? (
              <ListInput
                value={Array.isArray(value) ? value : []}
                onChange={(v) => setValue(f.key, v)}
                placeholder={f.placeholder}
              />
            ) : f.kind === "textarea" ? (
              <textarea id={id} rows={3} value={(value as string) ?? ""} maxLength={1000}
                onChange={(e) => setValue(f.key, e.target.value)} className={inputClass} placeholder={f.placeholder} />
            ) : f.kind === "select" ? (
              <select id={id} value={(value as string) ?? ""} onChange={(e) => setValue(f.key, e.target.value)} className={inputClass}>
                <option value="">Choose…</option>
                {f.options?.map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
            ) : (
              <input id={id} type="text" value={(value as string) ?? ""} maxLength={300}
                onChange={(e) => setValue(f.key, e.target.value)} className={inputClass} placeholder={f.placeholder} />
            )}

            {f.help && <p className="text-xs text-mist-500 font-body mt-1">{f.help}</p>}
          </div>
        );
      })}
    </div>
  );
}
