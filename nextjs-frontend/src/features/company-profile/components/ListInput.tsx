"use client";
import { useState } from "react";
import { inputClass } from "@/components/ui";

type ListInputProps = {
  value: string[];
  onChange: (value: string[]) => void;
  placeholder?: string;
  max?: number;
};

/** Text box that turns each entry into a removable chip (Enter or "Add"). */
export function ListInput({ value, onChange, placeholder, max = 20 }: ListInputProps) {
  const [text, setText] = useState("");
  const full = value.length >= max;

  const add = () => {
    const item = text.trim();
    if (!item || full) return;
    if (!value.some((v) => v.toLowerCase() === item.toLowerCase())) onChange([...value, item]);
    setText("");
  };

  return (
    <div>
      <div className="flex gap-2">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          className={inputClass}
          placeholder={full ? `Up to ${max} items` : placeholder}
          disabled={full}
          maxLength={200}
        />
        <button
          type="button"
          onClick={add}
          disabled={!text.trim() || full}
          className="btn-press px-4 rounded-xl text-sm font-display font-semibold border border-ink-600 text-mist-300 hover:text-mist-100 hover:border-ink-500 disabled:opacity-40 transition-all"
        >
          Add
        </button>
      </div>
      {value.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-2.5">
          {value.map((item) => (
            <span key={item}
              className="inline-flex items-center gap-1.5 pl-3 pr-1.5 py-1 rounded-lg bg-electric-500/10 border border-electric-500/25 text-sm text-mist-200 font-body">
              {item}
              <button
                type="button"
                aria-label={`Remove ${item}`}
                onClick={() => onChange(value.filter((v) => v !== item))}
                className="w-5 h-5 rounded text-mist-500 hover:text-neon-red hover:bg-neon-red/10 transition-colors"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
