"use client";
import { useEffect } from "react";
import type { WebCallParams } from "../types";
import { WebCallPanel } from "./WebCallPanel";

type WebCallModalProps = {
  open: boolean;
  onClose: () => void;
  params: WebCallParams;
  title?: string;
  subtitle?: string;
};

/**
 * The web call in a dialog, opened from a campaign. Closing it unmounts the
 * panel, which hangs up and releases the microphone.
 */
export function WebCallModal({ open, onClose, params, title, subtitle }: WebCallModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-brand-maritime/40 backdrop-blur-sm animate-fade-in"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      role="dialog" aria-modal="true" aria-label="Web call">
      <div className="w-full max-w-4xl max-h-[92vh] overflow-y-auto relative">
        <button type="button" onClick={onClose} aria-label="Close"
          className="absolute -top-1 -right-1 z-10 w-8 h-8 rounded-full bg-ink-900 border border-ink-600 text-mist-400 hover:text-mist-100 shadow">
          ✕
        </button>
        <WebCallPanel params={params} title={title} subtitle={subtitle} />
      </div>
    </div>
  );
}
