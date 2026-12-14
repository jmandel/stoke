import {publicMeeting} from "./meeting";
import type { Call } from "./types";
// RFC 5545 section 3.1. Each continuation space consumes one octet.
export function fold(line: string) {
  if (Buffer.byteLength(line) <= 75) return line;
  let result = "",
    used = 0;
  for (const char of line) {
    const count = Buffer.byteLength(char);
    if (used + count > 75) {
      result += "\r\n ";
      used = 1;
    }
    result += char;
    used += count;
  }
  return result;
}
const text = (s: string) =>
  s
    .replace(/[\\;,]/g, (c) => "\\" + c)
    .replace(/\r\n?|\n/g, "\\n")
    .replace(/[\x00-\x1f\x7f]/g, " ");
const utc = (time: number) =>
  new Date(time)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
export function ical(rows: Call[], base: string, name: string) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Stoke//HL7 Calls//EN",
    "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:" + text(name),
  ];
  for (const c of rows) {
    if (c.isTemplate || c.audience !== "public") continue;
    const start = Date.parse(c.start),
      url = new URL("/calendar?call=" + encodeURIComponent(c.id), base).href;
    lines.push(
      "BEGIN:VEVENT",
      "UID:" + text(c.id) + "@calendar.stoke",
      "DTSTAMP:" + utc(Date.parse(c.updated || c.start)),
      "SEQUENCE:" + (Number(c.version) || 0),
      "DTSTART:" + utc(start)
    );
    if (c.minutes > 0) lines.push("DTEND:" + utc(start + c.minutes * 60000));
    const meeting=publicMeeting(c);
    if (meeting) lines.push("LOCATION:"+text(meeting));
    lines.push(
      "STATUS:" + (c.cancelled ? "CANCELLED" : "CONFIRMED"),
      "SUMMARY:" + text(c.title),
      "DESCRIPTION:" + text(c.ownerName + "\n" + url),
      "URL:" + url,
      "END:VEVENT"
    );
  }
  return [...lines, "END:VCALENDAR", ""].map(fold).join("\r\n");
}
