"use client";
import React from "react";
import { Alert, Button, SkeletonList, Spinner } from "@/components/ui";
import type { ScriptProvider } from "../types";
import { WrittenBy } from "./WrittenBy";

type DraftCardProps = {
  icon: string;
  title: string;
  subtitle: string;
  /** Personalisation keys this channel can fill in when it sends. */
  keys: string[];
  provider?: ScriptProvider;
  loading: boolean;
  error: string;
  hasDraft: boolean;
  approved: boolean;
  editing: boolean;
  /** Warning shown above the draft, e.g. missing sending keys. */
  warning?: React.ReactNode;
  onEdit: () => void;
  onApprove: () => void;
  onRewrite: () => void;
  onSave: () => void;
  onCancel: () => void;
  /** The draft, formatted for its channel. */
  view: React.ReactNode;
  /** The draft's edit form. */
  editor: React.ReactNode;
};

/**
 * Shared frame for one channel's AI-written content in the campaign wizard:
 * shows the draft formatted for its channel with **Edit** and **Approve**
 * (plus "Rewrite with AI"); Edit swaps in the channel's editor with Save /
 * Cancel. Editing withdraws approval, so what is sent is what was approved.
 */
export function DraftCard(p: DraftCardProps) {
  return (
    <div className={`rounded-xl border p-4 transition-colors ${p.approved ? "border-neon-green/40 bg-neon-green/5" : "border-neon-purple/30 bg-neon-purple/5"}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span>{p.icon}</span>
            <span className="text-sm font-display font-semibold text-mist-100">{p.title}</span>
            {p.approved && (
              <span className="text-[10px] font-mono uppercase tracking-wider text-neon-green bg-neon-green/10 border border-neon-green/30 px-1.5 py-0.5 rounded">
                ✓ Approved
              </span>
            )}
          </div>
          <p className="text-xs text-mist-400 font-body mt-0.5">{p.subtitle}</p>
        </div>
        {!p.editing && !p.loading && (
          <button type="button" onClick={p.onRewrite}
            className="flex-shrink-0 text-xs text-neon-purple hover:underline font-body">
            ↻ Rewrite with AI
          </button>
        )}
      </div>

      {p.warning && <div className="mt-3">{p.warning}</div>}

      <div className="mt-4">
        {p.loading ? (
          <div className="space-y-3">
            <p className="text-xs text-mist-400 font-body flex items-center gap-2">
              <Spinner className="w-3.5 h-3.5" /> The AI is writing this from your business profile…
            </p>
            <SkeletonList count={3} className="h-10 rounded-lg" />
          </div>
        ) : p.error && !p.hasDraft ? (
          <Alert icon={false} onRetry={p.onRewrite}>{p.error}</Alert>
        ) : !p.hasDraft ? null : p.editing ? (
          <div className="space-y-4">
            <p className="text-xs text-mist-500 font-body">
              Personalisation keys for this channel:{" "}
              {p.keys.map((k) => <code key={k} className="font-mono text-electric-400 mr-1.5">{k}</code>)}
            </p>
            {p.editor}
            <div className="flex gap-3 pt-1">
              <Button variant="secondary" onClick={p.onCancel} className="px-5 py-2.5 text-sm">Cancel</Button>
              <Button onClick={p.onSave} className="flex-1 py-2.5 text-sm">Save changes</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {p.view}
            <WrittenBy provider={p.provider} />
            <div className="flex gap-3 pt-1">
              <Button variant="secondary" onClick={p.onEdit} className="px-5 py-2.5 text-sm">✎ Edit</Button>
              <Button variant={p.approved ? "secondary" : "success"} onClick={p.onApprove} disabled={p.approved}
                className="flex-1 py-2.5 text-sm">
                {p.approved ? "✓ Approved" : "Approve"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Small uppercase label used inside draft views. */
export function FieldLabel({ children }: { children: React.ReactNode }) {
  return <div className="text-[10px] font-mono uppercase tracking-wider text-mist-500 mb-1.5">{children}</div>;
}
