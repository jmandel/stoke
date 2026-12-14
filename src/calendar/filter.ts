import type { Call, Filter, Personal } from "./types";
export function includesGroup(call: Call, ids: string[]) {
  return (
    ids.includes(call.owner) ||
    !!call.invites?.some((i) => ids.includes(i.owner))
  );
}
export function matches(c: Call, f: Filter, p: Personal): boolean {
  if (c.isTemplate) return false;
  if (
    f.mine &&
    !p.dates.includes(c.id) &&
    !includesGroup(c, p.owners) &&
    !(c.series && p.series.includes(c.series))
  )
    return false;
  if (f.hideCancelled && c.cancelled) return false;
  if (f.owners?.length && !includesGroup(c, f.owners)) return false;
  if (f.series?.length && (!c.series || !f.series.includes(c.series)))
    return false;
  if (f.ids?.length && !f.ids.includes(c.id)) return false;
  const text = [c.title, c.ownerName, c.list, c.space, c.notes]
    .join(" ")
    .toLowerCase();
  return (
    !f.q ||
    f.q
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .every((word) => text.includes(word))
  );
}
