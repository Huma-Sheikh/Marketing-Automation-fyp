import { Fragment } from "react";
import { Card, EmptyState, Skeleton } from "@/components/ui";
import type { Lead } from "../types";

/** What the AI recorded from calls with this lead: summary + the campaign's collect fields. */
function LastCallRow({ lead }: { lead: Lead }) {
  const facts = Object.values(lead.callData ?? {}).filter((f) => f?.value);
  if (!lead.lastCallSummary && !facts.length) return null;
  return (
    <tr className="border-b border-ink-700/30">
      <td colSpan={7} className="px-4 pb-3.5 pt-0">
        <div className="rounded-lg bg-ink-800/50 border border-ink-700/60 px-3 py-2.5">
          <div className="text-[10px] font-mono uppercase tracking-wider text-mist-500 mb-1">
            Last call{lead.lastCalledAt ? ` · ${new Date(lead.lastCalledAt).toLocaleString()}` : ""}
          </div>
          {lead.lastCallSummary && <p className="text-sm text-mist-300 font-body">{lead.lastCallSummary}</p>}
          {facts.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-2">
              {facts.map((f) => (
                <span key={f.label} className="px-2 py-0.5 rounded-md bg-ink-700/70 border border-ink-600 text-xs font-body">
                  <span className="text-mist-500">{f.label}:</span> <span className="text-mist-200">{f.value}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      </td>
    </tr>
  );
}
import { LeadStatusBadge } from "./LeadStatusBadge";
import { ScoreBadge } from "./ScoreBadge";

const HEADERS = ["Name", "Company", "Title", "Contact", "Score", "Status", ""];

function SkeletonRow() {
  return (
    <tr>
      {[1, 2, 3, 4, 5, 6].map((i) => (
        <td key={i} className="px-4 py-3.5"><Skeleton className="h-4 rounded" style={{ width: `${60 + i * 10}%` }} /></td>
      ))}
    </tr>
  );
}

type LeadsTableProps = {
  leads: Lead[];
  loading: boolean;
  deleteId: string;
  onDelete: (id: string) => void;
};

/** Table of leads with score gauge, status pill and delete action. */
export function LeadsTable({ leads, loading, deleteId, onDelete }: LeadsTableProps) {
  return (
    <Card className="overflow-hidden">
      <table className="w-full">
        <thead>
          <tr className="border-b border-ink-700/50">
            {HEADERS.map((h) => (
              <th key={h} className="text-left px-4 py-3.5 text-xs font-body font-semibold text-mist-500 uppercase tracking-widest">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-ink-800/50">
          {loading ? (
            [1, 2, 3, 4, 5].map((i) => <SkeletonRow key={i} />)
          ) : leads.length === 0 ? (
            <tr>
              <td colSpan={7} className="text-center py-16">
                <EmptyState size="small" icon="◈" description="No leads yet — search above to find your first leads" />
              </td>
            </tr>
          ) : leads.map((lead) => (
            <Fragment key={lead.id}>
            <tr className={`hover:bg-ink-800/30 transition-colors ${deleteId === lead.id ? "opacity-30" : ""}`}>
              <td className="px-4 py-3.5">
                <div className="font-body font-medium text-mist-200 text-sm">{lead.firstName} {lead.lastName}</div>
                {lead.location && <div className="text-xs text-mist-600 mt-0.5 font-body">{lead.location}</div>}
              </td>
              <td className="px-4 py-3.5 text-sm text-mist-400 font-body">{lead.company || "—"}</td>
              <td className="px-4 py-3.5 text-sm text-mist-400 font-body">{lead.jobTitle || "—"}</td>
              <td className="px-4 py-3.5">
                <div className="space-y-0.5">
                  {lead.email && <div className="text-xs text-mist-400 font-mono flex items-center gap-1"><span className="text-mist-600">@</span> {lead.email}</div>}
                  {lead.phone && <div className="text-xs text-mist-400 font-mono flex items-center gap-1"><span className="text-mist-600">#</span> {lead.phone}</div>}
                </div>
              </td>
              <td className="px-4 py-3.5"><ScoreBadge score={lead.score} /></td>
              <td className="px-4 py-3.5"><LeadStatusBadge status={lead.status} /></td>
              <td className="px-4 py-3.5">
                <button onClick={() => onDelete(lead.id)} disabled={deleteId === lead.id}
                  className="text-mist-500 hover:text-neon-red transition-colors text-xs font-mono px-2 py-1 rounded-lg hover:bg-neon-red/10">
                  del
                </button>
              </td>
            </tr>
            <LastCallRow lead={lead} />
            </Fragment>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
