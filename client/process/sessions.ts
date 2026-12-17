import { answersByLinkId, answerText, type QuestionnaireResponse } from "../../src/forms/model";
import type { CalendarEntry } from "../../src/calendar/ical";
import type { scheduleOn } from "../../src/connectathon/schedule";
import { sessionTracks } from "../../src/connectathon/sessionTracks";

export type Schedule = NonNullable<ReturnType<typeof scheduleOn>>;
export const schedulePath = (event: string) => "/pages/" + event + "?sessions=1#sessions";

function localTime(time: string) {
  return /^\d\d:\d\d:00$/.test(time) ? time.slice(0, 5) : time;
}

export function sessionOf(qr: QuestionnaireResponse, schedule: Schedule) {
  const answers = answersByLinkId(qr);
  const text = (id: string) => (answers.get(id) ?? []).map(answerText).join(", ").trim();
  const tracks = sessionTracks(qr).map(({ key, label }) => {
    const page = /^Composition\/[a-zA-Z0-9.-]{1,64}$/.test(key) ? key.slice(12) :
      Object.hasOwn(schedule.tracks, key) ? schedule.tracks[key] : undefined;
    return { label, page, id: page ?? "track:" + key };
  });
  return {
    qr,
    tracks,
    day: text("date"),
    start: localTime(text("timestart")),
    end: localTime(text("timeend")),
    title: text("sessiontitle") || "Untitled session",
    type: text("tracktype"),
    speakers: text("speakers"),
    description: text("description"),
  };
}
export type Session = ReturnType<typeof sessionOf>;
export function chronological(a: Session, b: Session) {
  return (
    (a.day || "9999").localeCompare(b.day || "9999") ||
    (a.start || "99").localeCompare(b.start || "99") ||
    a.title.localeCompare(b.title)
  );
}
export function sessionMatches(s: Session, day: string, track: string, at: string, speaker: string, query: string) {
  if (day && day !== (s.day || "unknown")) return false;
  if (track && (track === "none" ? s.tracks.length : !s.tracks.some((t) => t.id === track))) return false;
  // A session ending at this instant has finished. Missing ends only match their start.
  if (at && (!s.start || (s.end > s.start ? at < s.start || at >= s.end : at !== s.start))) return false;
  const contains = (text: string, words: string) =>
    words
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .every((word) => text.toLowerCase().includes(word));
  return (
    contains(s.speakers, speaker) &&
    contains([s.title, s.type, s.speakers, s.description, ...s.tracks.map((t) => t.label)].join(" "), query)
  );
}

// Collection times are event-local wall clocks. Test both adjacent offsets
// and round-trip the result to reject duplicated or missing DST clock times.
let previousFormatter: { zone: string; formatter: Intl.DateTimeFormat } | undefined;
export function calendarEntry(s: Session, zone: string | undefined, base: string): CalendarEntry | undefined {
  if (!zone || !s.qr.id || !s.day || !s.start || !s.end) return;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter =
      previousFormatter?.zone === zone
        ? previousFormatter.formatter
        : new Intl.DateTimeFormat("en-US", {
            timeZone: zone,
            hourCycle: "h23",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          });
    previousFormatter = { zone, formatter };
  } catch {
    return;
  }
  const wall = (instant: number) => {
    const t = Object.fromEntries(formatter.formatToParts(instant).map((part) => [part.type, part.value]));
    return Date.UTC(+t.year, +t.month - 1, +t.day, +t.hour, +t.minute, +t.second);
  };
  const instant = (time: string) => {
    if (!/^\d{4}-\d\d-\d\d$/.test(s.day) || !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(time)) return;
    const naive = Date.parse(s.day + "T" + time + "Z");
    if (!Number.isFinite(naive) || new Date(naive).toISOString().slice(0, 10) !== s.day) return;
    const options = new Set([naive - 86400000, naive + 86400000].map((t) => naive - (wall(t) - t)));
    const valid = [...options].filter((t) => wall(t) === naive);
    if (valid.length === 1) return valid[0];
  };
  const start = instant(s.start),
    end = instant(s.end);
  if (start === undefined || end === undefined || end <= start) return;
  return {
    id: "session-" + s.qr.id,
    title: s.title,
    start,
    end,
    description: [s.speakers, s.tracks.map((t) => t.label).join(", "), s.description].filter(Boolean).join("\n"),
    url: new URL("/responses/" + s.qr.id, base).href,
    updated: Date.parse(s.qr.meta?.lastUpdated || s.qr.authored || "") || start,
    version: Number(s.qr.meta?.versionId) || 0,
  };
}

// Launch context is a hint. Only select a track if it is a reviewed
// choice for this particular event. Do not mutate the pinned template.
export function proposalDefaults(q: import("../../src/forms/model").Questionnaire, directory: Schedule, params:URLSearchParams) {
  const track=params.get("track"), day=params.get("day");
  return {...q, item:q.item?.map(i=>{
    if (i.linkId==="tracks" && track && i.type === "reference")
      return {...i,initial:[{valueReference:{reference:"Composition/"+track}}]};
    if (i.linkId==="tracks" && track) return {...i,answerOption:i.answerOption?.map(o=>{
      const key=o.valueCoding?.code;
      return key && directory.tracks[key]===track ? {...o,initialSelected:true}:o;
    })};
    if (i.linkId==="date" && day && /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) &&
        new Date(day).toISOString().slice(0,10)===day) return {...i,initial:[{valueDate:day}]};
    return i;
  })};
}
