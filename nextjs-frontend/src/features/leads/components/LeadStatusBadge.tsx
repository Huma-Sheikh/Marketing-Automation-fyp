import { Badge } from "@/components/ui";

const STATUS_COLORS: Record<string, { color: string; bg: string }> = {
  new: { color: "#46700A", bg: "rgba(185,241,47,0.12)" },
  contacted: { color: "#8F5C00", bg: "rgba(143,92,0,0.12)" },
  qualified: { color: "#1A6E8E", bg: "rgba(26,110,142,0.12)" },
  converted: { color: "#157A4F", bg: "rgba(21,122,79,0.12)" },
  rejected: { color: "#566B7B", bg: "rgba(86,107,123,0.12)" },
};

/** Lead pipeline status pill. */
export function LeadStatusBadge({ status }: { status: string }) {
  const c = STATUS_COLORS[status] || STATUS_COLORS.new;
  return (
    <Badge color={c.color} background={c.bg} className="capitalize">
      {status}
    </Badge>
  );
}
