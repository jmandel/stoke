import type { Definition } from "./model";

// Older Basic cycles and Questionnaire schedules may contain a signup cap.
// Ignore it on read so copies and amendments also drop the obsolete field.
export function parseScheduleJson(value: string) {
  return JSON.parse(value, (key, item) => key === "seats" ? undefined : item);
}

export type Dates = { signup: string; cutoff: string; opens: string; ends: string };
export type Schedule = Pick<Dates, "signup" | "cutoff"> & {
  cycle: string;
  code: string;
  version: string;
  scope: string;
  level: string;
  group: string;
  packageUrl: string;
  trackerUrl: string;
  state: "scheduled" | "postponed" | "cancelled";
  outOfCycle: boolean;
  policy: string;
  exception: string;
};
export type Draft = Omit<Schedule, "cycle" | "policy" | "signup" | "cutoff"> & {
  title: string;
  specification: string;
  dates?: Dates;
};
export type Cycle = Dates & {
  code: string;
  name: string;
  announcement: string;
  policy: string;
  outOfCycle: boolean;
  ballots: Draft[];
  published: boolean;
};
export type Listing = Cycle & { owner: string; revision: string };
export const interests = ["Producer", "Consumer", "General Interest", "Consultant"];
export const levels = ["Informative", "STU", "Normative", "Comment-only", "Reaffirmation", "Retirement"];
export const states = ["scheduled", "postponed", "cancelled"] as const;
export const dates = ({ signup, cutoff, opens, ends }: Dates): Dates => ({ signup, cutoff, opens, ends });
export function accepting(r: Definition, now: number) {
  const s = r.schedule;
  return s
    ? s.state === "scheduled" && r.phase === "open" && Date.parse(s.signup) <= now && now < Date.parse(s.cutoff)
    : r.phase === "registration";
}
export function periodLabel(r: Definition, now: number) {
  if (r.schedule?.state === "cancelled") return "Cancelled";
  if (r.schedule?.state === "postponed") return "Postponed";
  if (r.phase === "reconciling") return "Reconciliation";
  if (r.phase === "final") return "Final";
  if (accepting(r, now)) return "Accepting signups";
  if (r.schedule && now < Date.parse(r.schedule.signup)) return "Upcoming";
  if (now < Date.parse(r.opens)) return "Signup closed";
  return now < Date.parse(r.ends) ? "Open for voting" : "Voting ended";
}
// Only normalized UTC instants enter the schedule. Local wall time is ambiguous at the fall transition.
export function validDates(d: Dates) {
  if (
    !d ||
    !Object.values(dates(d)).every(
      (v) => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v,
    )
  )
    return false;
  return d.signup < d.cutoff && d.cutoff <= d.opens && d.opens < d.ends;
}
export function clock(value: string) {
  const format = (timeZone?: string) =>
    new Date(value).toLocaleString("en-US", {
      timeZone,
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
    });
  const eastern = format("America/New_York"),
    local = format();
  return local === eastern ? eastern : eastern + " · " + local + " local";
}
