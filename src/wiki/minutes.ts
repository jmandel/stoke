// Meeting minutes are ordinary wiki pages. A series and local calendar date
// identify the page even when its author changes the title or moves it.
import { hashText } from "../live/doc";
import { tableMarkdown } from "./table";
import { issueKey } from "./format";

export interface Meeting { series: string; day: string; zone: string }

export function dayAt(zone: string, instant = new Date()): string {
  const parts = new Intl.DateTimeFormat("en", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: zone }).formatToParts(instant);
  return ["year", "month", "day"].map((k) => parts.find((p) => p.type === k)?.value).join("-");
}

export function nextWeek(day: string): string {
  const date = new Date(day + "T12:00:00Z");
  date.setUTCDate(date.getUTCDate() + 7);
  return date.toISOString().slice(0, 10);
}

export const seriesKey = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
export function meetingId(space: string, meeting: Meeting) {
  const name = seriesKey(meeting.series);
  // Use two stable text fingerprints rather than putting unchecked titles in
  // resource ids. Check the stored series, day AND owning space before reusing.
  return "minutes-" + meeting.day + "-" + hashText(space, name) + "-" + hashText(name, space);
}

export function meetingDate(title: string) {
  const m = /\b(20\d\d)[-‐ ]?(0[1-9]|1[0-2])[-‐ ]?([0-3]\d)\b/.exec(title);
  if (!m) return;
  const day = m.slice(1).join("-");
  const date = new Date(day + "T12:00:00Z");
  return !Number.isNaN(+date) && date.toISOString().startsWith(day) ? day : undefined;
}

/** Preserve prose and fixed order. Only recognized issue URLs become keys. */
export function agendaReferences(lines: string) {
  return lines.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    .map((s) => "- " + (issueKey(s) && !/\s/.test(s) ? issueKey(s) : s)).join("\n");
}

export const issueAgenda = "```issues\nin this space\ntracker = FHIR AND done = false\nORDER BY updated DESC\nshow key, summary, status, assignee\n```";
export const openActions = "```actions\nin this space\ndone = false\nshow item, owner, due, page\n```";

export function minutesText(m: Meeting, agenda: string, prior?: { id: string; versionId?: string; title: string }) {
  const previous = prior?.versionId ? `## Previous minutes\n\n[${prior.title.replace(/[[\]\\]/g, "\\$&")} · version ${prior.versionId}](/pages/${prior.id}?version=${prior.versionId})\n\nApproval pending.\n\n` : "";
  return `${m.day} · ${m.zone}

## Attendance

${tableMarkdown([["Name", "Present, absent or guest", "Time or notes"], ["", "", ""]])}

Quorum not yet recorded.

${previous}## Agenda

${agenda}

## Notes

## Decisions

## Actions

## Open actions in this space

${openActions}
`;
}

export interface Motion {
  question: string; moved: string; seconded: string; outcome: string;
  yes: number; no: number; abstain: number; keys: string;
}
export function motionText(m: Motion) {
  return [
    "**Motion** · " + m.question.trim(),
    `Moved by ${m.moved.trim()} · Seconded by ${m.seconded.trim()}`,
    `**${m.outcome}** · ${m.yes} for, ${m.no} against, ${m.abstain} abstaining`,
    agendaReferences(m.keys),
  ].filter(Boolean).join("\n\n");
}
