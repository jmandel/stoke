import type { Call, Filter, Personal } from "../../src/calendar/types";

export const eastern = "America/New_York";
const pad = (x: number) => String(x).padStart(2, "0");
export const iso = (d: Date) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
export const at = (day: string) => new Date(day + "T00:00:00");
export function valid(day: string | null): day is string {
  return (
    !!day &&
    /^\d{4}-\d\d-\d\d$/.test(day) &&
    iso(at(day)) === day &&
    day >= "1900-01-01" &&
    day < "2200-01-01"
  );
}
export function add(day: string, n: number) {
  const d = at(day);
  d.setDate(d.getDate() + n);
  return iso(d);
}
export function startOfWeek(day: string) {
  return add(day, -((at(day).getDay() + 6) % 7));
}
export type View = "agenda" | "week" | "month";
export function range(date: string, view: View) {
  const first = date.slice(0, 7) + "-01";
  const start = view === "month" ? startOfWeek(first) : view === "week" ? startOfWeek(date) : date;
  const d = at(first);
  d.setMonth(d.getMonth() + 1);
  d.setDate(0);
  const end = view === "month" ? add(startOfWeek(iso(d)), 7) : add(start, view === "week" ? 7 : 14);
  const days: string[] = [];
  for (let day = start; day < end; day = add(day, 1)) days.push(day);
  return { start, end, days };
}
export function move(date: string, view: View, direction: number) {
  if (view !== "month") return add(date, direction * (view === "agenda" ? 14 : 7));
  const d = at(date.slice(0, 7) + "-01");
  d.setMonth(d.getMonth() + direction);
  return iso(d);
}
const options = (timeZone?: string): Intl.DateTimeFormatOptions => ({
  timeZone,
  hour: "numeric",
  minute: "2-digit",
});
const time = new Intl.DateTimeFormat("en-US", options());
const et = new Intl.DateTimeFormat("en-US", options(eastern));
export const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
export const zoneName = zone?.replaceAll("_", " ") || "Local time";
export function clock(c: Call, end = false, east = false) {
  return (east ? et : time).format(new Date(Date.parse(c.start) + (end ? c.minutes : 0) * 60000));
}
const wall = new Intl.DateTimeFormat("sv-SE", {
  timeZone: eastern,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
});
export function eastWall(date: Date) {
  return wall.format(date).replace(" ", "T");
}
// Eastern wall times may occur zero or twice on DST transition days.
export function utcFromWall(input: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(input) || !valid(input.slice(0, 10)))
    throw Error("Choose a valid date and time.");
  const instants = ["-04:00", "-05:00"]
    .map((offset) => new Date(input + offset))
    .filter((d) => Number.isFinite(+d) && eastWall(d) === input);
  if (instants.length !== 1)
    throw Error(
      instants.length
        ? "That Eastern time occurs twice when clocks move back. Choose another time."
        : "That Eastern time does not exist when clocks move forward. Choose another time."
    );
  return instants[0].toISOString();
}
const fmt = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", opts);
const month = fmt({ month: "long", year: "numeric" });
const span = fmt({ month: "short", year: "numeric", day: "numeric" });
const full = fmt({ weekday: "long", month: "long", day: "numeric", year: "numeric" });
const short = fmt({ weekday: "long", month: "short", day: "numeric" });
export const nameOf = (day: string, long = false) => (long ? full : short).format(at(day));
export const rangeName = (day: string, view: View) => {
  const { days } = range(day, view);
  return view === "month" ? month.format(at(day)) : span.formatRange(at(days[0]), at(days[days.length - 1]));
};
export const localDay = (c: Call) => iso(new Date(c.start));
export function reasons(c: Call, p: Personal) {
  return [
    p.dates.includes(c.id) && "this date",
    c.series && p.series.includes(c.series) && "this series",
    p.owners.includes(c.owner) && "calendar of " + c.ownerName,
    ...(c.invites || []).filter((i) => p.owners.includes(i.owner)).map((i) => "invited list " + i.list),
  ]
    .filter(Boolean)
    .join(", ");
}
export function filterFrom(q: URLSearchParams): Filter {
  const read = (key: string) => q.get(key)?.split(",").filter(Boolean);
  return {
    owners: read("owners"),
    series: read("series"),
    ids: read("ids"),
    mine: q.has("mine"),
    hideCancelled: q.has("hideCancelled"),
    q: q.get("q")?.slice(0, 200) || undefined,
  };
}
export function link(path: string, date: string, view: View, filter: Filter, call?: string) {
  const p = new URLSearchParams({ date, view });
  for (const [key, value] of Object.entries(filter)) {
    if (Array.isArray(value) ? value.length : !!value) p.set(key, value === true ? "1" : String(value));
  }
  if (call) p.set("call", call);
  return path + "?" + p;
}
