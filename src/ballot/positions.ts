import type { Issue } from "../model";

// Item and submission are two independent observations. Only count a parent
// once, even when several of its child votes point at this issue.
export function positionTotals(rows: Pick<Issue,"id"|"fields"|"status">[], field: "ballotvote" | "itemvote") {
  const counts = new Map<string, number>();
  for (const v of new Map(rows.map((r) => [r.id, r])).values()) {
    const historical = ["withdrawn", "retracted", "cancelled"].includes(v.status);
    const label = historical ? v.status : (v.fields[field]?.[0] || "unspecified").toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, n]) => n + " " + label)
    .join(" · ");
}
