import type { Call, Filter, Personal } from "./types";

type Lookup = readonly string[] | ReadonlySet<string>;
const hasId = (ids: Lookup, id: string) => (ids instanceof Set ? ids.has(id) : (ids as readonly string[]).includes(id));

export function includesGroup(call: Call, ids: Lookup) {
  return (
    hasId(ids, call.owner) ||
    !!call.invites?.some((i) => hasId(ids, i.owner))
  );
}

export function compileMatcher(f: Filter, p: Personal): (c: Call) => boolean {
  const myDates = f.mine ? new Set(p.dates) : undefined;
  const myOwners = f.mine ? new Set(p.owners) : undefined;
  const mySeries = f.mine ? new Set(p.series) : undefined;
  const owners = f.owners?.length ? new Set(f.owners) : undefined;
  const series = f.series?.length ? new Set(f.series) : undefined;
  const ids = f.ids?.length ? new Set(f.ids) : undefined;
  const words = f.q?.trim() ? f.q.trim().toLowerCase().split(/\s+/) : undefined;
  return (c: Call) => {
    if (c.isTemplate) return false;
    if (
      f.mine &&
      !myDates!.has(c.id) &&
      !includesGroup(c, myOwners!) &&
      !(c.series && mySeries!.has(c.series))
    )
      return false;
    if (f.hideCancelled && c.cancelled) return false;
    if (owners && !includesGroup(c, owners)) return false;
    if (series && (!c.series || !series.has(c.series))) return false;
    if (ids && !ids.has(c.id)) return false;
    if (!words) return true;
    const text = [c.title, c.ownerName, c.list, c.space, c.notes]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  };
}

export function matches(c: Call, f: Filter, p: Personal): boolean {
  return compileMatcher(f, p)(c);
}
