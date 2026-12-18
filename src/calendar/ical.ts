import { publicMeeting } from "./meeting";
import type { Call } from "./types";
// RFC 5545 section 3.1. Each continuation space consumes one octet.
const encoder = new TextEncoder();
export function fold(line: string) {
  // Defense-in-depth: an unfolded content line must never contain raw CR/LF.
  const clean = line.replace(/\r\n?|\n/g, " ");
  if (encoder.encode(clean).length <= 75) return clean;
  let result = "",
    used = 0;
  for (const char of clean) {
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
  String(s ?? "")
    .replace(/[\\;,]/g, (c) => "\\" + c)
    .replace(/\r\n?|\n|\u0085|\u2028|\u2029/g, "\\n")
    .replace(/[\x00-\x1f\x7f]/g, " ");
/**
 * Sanitize an RFC 5545 URI property value (e.g. `URL:`).
 * Rejects any URI containing CR, LF, whitespace, or control characters (or non-http(s) schemes)
 * so untrusted URLs can never inject new iCalendar properties/components.
 */
export function sanitizeIcsUri(s: string | undefined): string {
  if (typeof s !== "string") return "";
  // Strip any injected line breaks and everything after them or reject outright:
  // a URI containing CR/LF/control chars or whitespace is invalid RFC 3986 / RFC 5545 URI.
  const trimmed = s.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f\u0085\u2028\u2029]/.test(trimmed)) return "";
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return "";
  return parsed.href;
}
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
    const { start } = c;
    if (!Number.isFinite(start)) continue;
    const updated = Number.isFinite(c.updated) ? c.updated : start;
    const seq = Number.isFinite(Number(c.version)) && Number(c.version) >= 0 ? Math.floor(Number(c.version)) : 0;
    const safeUrl = sanitizeIcsUri(c.url);
    lines.push(
      "BEGIN:VEVENT",
      "UID:" + text(c.id) + "@calendar.stoke",
      "DTSTAMP:" + utc(updated),
      "SEQUENCE:" + seq,
      "DTSTART:" + utc(start),
    );
    if (c.end !== undefined && Number.isFinite(c.end)) lines.push("DTEND:" + utc(c.end));
    const meeting = c.location;
    if (meeting) lines.push("LOCATION:" + text(meeting));
    lines.push(
      "STATUS:" + (c.cancelled ? "CANCELLED" : "CONFIRMED"),
      "SUMMARY:" + text(c.title),
      "DESCRIPTION:" + text((c.description ?? "") + (safeUrl ? "\n" + safeUrl : "")),
    );
    if (safeUrl) lines.push("URL:" + safeUrl);
    lines.push("END:VEVENT");
  }
  return [...lines, "END:VCALENDAR", ""].map(fold).join("\r\n");
}
