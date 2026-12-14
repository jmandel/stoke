import type { Rule } from "../src/calendar/types";

type Row = {
  id: number;
  group_id: number;
  title: string;
  listserv: string;
  start_et: string;
  minutes: number;
};
type Run = { ids: number[]; frequency: Rule["frequency"]; from?: string; until: string };
type Group = { anchor: number; ids: number[]; rule: Rule; changed: Set<number> };

const date = (r: Row) => r.start_et.slice(0, 10);
const day = (r: Row) => Date.parse(date(r)) / 86400000;
const slot = (r: Row) => (day(r) % 7) + "|" + r.start_et.slice(11);
function mode<T>(values: T[]) {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0];
}

// Only public occurrences enter these groups. Dates are never generated from a pattern.
export function calendarSeries(rows: Row[], allowed: Set<number>, runs: Run[]): Group[] {
  const eligible = rows
    .filter((r) => allowed.has(r.id))
    .sort((a, b) => a.start_et.localeCompare(b.start_et) || a.id - b.id);
  const byId = new Map(eligible.map((r) => [r.id, r]));
  const assigned = new Set<number>();
  const groups = new Map<string, Row[]>();
  const key = (r: Row) =>
    JSON.stringify([
      r.group_id,
      (r.title.trim() || r.listserv.trim()).normalize("NFC").toLowerCase().replace(/\s+/g, " "),
    ]);
  const seeds = new Map<string, Run[]>();
  for (const run of runs) {
    if (run.ids.length < 2) throw Error("Invalid public recurrence");
    for (const id of run.ids) {
      if (!byId.has(id) || assigned.has(id)) throw Error("Unverified or ambiguous series member");
      assigned.add(id);
    }
    const k = key(byId.get(run.ids[0])!);
    if (!seeds.has(k)) seeds.set(k, []);
    seeds.get(k)!.push(run);
  }
  for (const row of eligible) {
    if (assigned.has(row.id) || row.minutes <= 0) continue;
    if (!row.title.trim() && (!row.listserv.trim() || row.listserv === "Primary List")) continue;
    const k = key(row);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(row);
  }
  const result: Group[] = [];
  function build(dates: Row[], run?: Run) {
    if (dates.length < 2) return;
    dates.sort((a, b) => a.start_et.localeCompare(b.start_et) || a.id - b.id);
    const common = mode(dates.map(slot))[0];
    const normal = dates.filter((r) => slot(r) === common);
    const anchor = run ? byId.get(run.ids[0])! : normal[0];
    const gaps = normal.slice(1).map((r, i) => day(r) - day(normal[i]));
    const [gap, n] = mode(gaps) ?? [0, 0];
    const regular = normal.length >= 3 && normal.length >= dates.length * 0.65 && n >= 0.6 * gaps.length;
    const frequency =
      run?.frequency ??
      (!regular
        ? "dates"
        : gap === 7
        ? "weekly"
        : gap === 14
        ? "fortnightly"
        : gap === 28
        ? "fourweekly"
        : "dates");
    const until = run?.until || date(dates[dates.length - 1]);
    const changed = new Set(
      dates.filter((r) => slot(r) !== slot(anchor) || r.minutes !== anchor.minutes).map((r) => r.id)
    );
    result.push({ anchor: anchor.id, ids: dates.map((r) => r.id), rule: { frequency, until }, changed });
  }
  for (const [k, claims] of seeds) {
    const extra = groups.get(k) ?? [];
    groups.delete(k);
    const remaining = new Set(extra);
    for (const run of claims) {
      const rows = run.ids.map((id) => byId.get(id)!);
      for (const r of extra) {
        const within = claims.filter(
          (c) => (!c.from || date(r) >= c.from) && (!c.until || date(r) <= c.until)
        );
        if (!within.includes(run)) continue;
        const matches = within.filter((c) => slot(byId.get(c.ids[0])!) === slot(r));
        if ((within.length === 1 || (matches.length === 1 && matches[0] === run)) && remaining.delete(r))
          rows.push(r);
      }
      build(rows, run);
    }
    build([...remaining]);
  }
  for (const rows of groups.values()) build(rows);
  return result;
}
