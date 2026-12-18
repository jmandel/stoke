import { publicMeeting } from "./meeting";
import type { Call } from "./types";
// RFC 5545 section 3.1. Each continuation space consumes one octet.
const encoder = new TextEncoder();
export function fold(line: string) {
  if (encoder.encode(line).length <= 75) return line;
  let result = "",
    used = 0;
  for (const char of line) {
    const cp = char.codePointAt(0)!;
    const count = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (used + count > 75) {
      result += "\r\n ";
      used = 1;
    }
    result += char;
    used += count;
  }
  return result;
}
export const escapeIcsText = (s: string) =>
  s
    .replace(/[\\;,]/g, (c) => "\\" + c)
    .replace(/\r\n?|\n/g, "\\n")
    .replace(/[\x00-\x1f\x7f]/g, " ");
const text = escapeIcsText;
export const formatIcsUtc = (time: number) =>
  new Date(time)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
const utc = formatIcsUtc;
export function ical(rows: Call[], base: string, name: string) {
  const events = rows
    .filter((c) => !c.isTemplate && c.audience === "public")
    .map((c) => {
      const start = Date.parse(c.start);
      return {
        id: c.id,
        title: c.title,
        description: c.ownerName,
        start,
        end: c.minutes > 0 ? start + c.minutes * 60000 : undefined,
        updated: Date.parse(c.updated || c.start),
        version: Number(c.version) || 0,
        url: new URL("/calendar?call=" + encodeURIComponent(c.id), base).href,
        location: publicMeeting(c),
        cancelled: c.cancelled,
      };
    });
  return calendarFile(events, name);
}

export type CalendarEntry = {
  id: string;
  title: string;
  description: string;
  url: string;
  start: number;
  end?: number;
  updated: number;
  version: number;
  location?: string;
  cancelled?: boolean;
};

// Callers select entries visible to this reader before serialization.
export function calendarFile(rows: CalendarEntry[], name: string) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Stoke//HL7 Calls//EN",
    "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:" + text(name),
  ];
  for (const c of rows) {
    const { start, url } = c;
    lines.push(
      "BEGIN:VEVENT",
      "UID:" + text(c.id) + "@calendar.stoke",
      "DTSTAMP:" + utc(c.updated),
      "SEQUENCE:" + (Number(c.version) || 0),
      "DTSTART:" + utc(start),
    );
    if (c.end !== undefined) lines.push("DTEND:" + utc(c.end));
    const meeting = c.location;
    if (meeting) lines.push("LOCATION:" + text(meeting));
    lines.push(
      "STATUS:" + (c.cancelled ? "CANCELLED" : "CONFIRMED"),
      "SUMMARY:" + text(c.title),
      "DESCRIPTION:" + text(c.description + "\n" + url),
      "URL:" + url,
      "END:VEVENT",
    );
  }
  return [...lines, "END:VCALENDAR", ""].map(fold).join("\r\n");
}
