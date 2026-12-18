// Organizer announcements, placed where they apply.
//
// Whova announcements carry no session or day link: just a time, a sender and
// text whose first line is the subject. We infer placement from the subject,
// conservatively:
//   - session: a work group (track code, "(CODE)", or a group's full name) plus a
//     day + quarter ("Monday Q4", "today's Q4") or a clock time ("at 9am"), or a
//     session title named after "for:" or in quotes ("Time change for: FHIR Batch Jobs");
//   - day: the days the subject names (weekday / today / tomorrow), else the post date;
//   - meeting: posts before or after the meeting's dates (Know Before You Go, surveys).
// The source sessions are never changed; matches only add a note.

import type { MeetingCommunication, MeetingEvent, MeetingSession } from "../../src/meetings/model";
import { dayKeyInZone, isLogisticsName, localMinuteOfDay, type QuarterSlot } from "./helpers";

export type AnnouncementKind = "cancelled" | "joining" | "moved" | "general";
export type AnnouncementPhase = "before" | "during" | "after" | "undated";

export interface Announcement {
  id: string;
  subject: string;
  /** Text after the subject line (empty when it only repeats the subject). */
  body: string;
  sent?: string;
  /** Post date in the meeting's timezone. */
  day?: string;
  phase: AnnouncementPhase;
  kind: AnnouncementKind;
  /** Agenda days this post concerns (only for posts during the meeting). */
  days: string[];
  /** Sessions this post names with confidence. */
  sessionIds: string[];
  /** Posts that repeat one subject (Know Before You Go updates, re-posts) share a key. */
  seriesKey: string;
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_WORD =
  /\b(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs?(?:day)?)?|fri(?:day)?|sat(?:urday)?|today(?:['’]s)?|tonight(?:['’]s)?|tomorrow(?:['’]s)?)\b|\bQ([1-4])\b/gi;
const CLOCK = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(\d{1,2}):(\d{2})\b|\b(\d{1,2})(\d{2})\s*(am|pm)\b/i;
const CLAUSE_SPLIT = /\s+&\s+|\s+and\s+|,\s+|;\s+/gi;
const TITLE_CODE_RE = /^(.+?)\s*\(([A-Za-z][A-Za-z0-9&/-]{1,12})\)/;
const PAREN_CODE_RE = /\(([A-Za-z][A-Za-z0-9&/-]{1,12})\)/g;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9&]+/g, " ").trim();
/** Normalize group names so "Orders & Observations" and "Orders and Observations" match, while keeping "BR&R" intact. */
const normGroup = (s: string) => norm(s).replace(/ & /g, " and ");

export function splitAnnouncement(text: string): { subject: string; body: string } {
  const lines = text.replace(/\r/g, "").split("\n");
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return { subject: "", body: "" };
  const subject = lines[first].trim();
  const body = lines.slice(first + 1).join("\n").trim();
  return { subject, body: norm(body) === norm(subject) ? "" : body };
}

export function announcementKind(subject: string): AnnouncementKind {
  if (/cancel/i.test(subject)) return "cancelled";
  if (/time change|\bmoved\b|reschedul|room change|new time|new room/i.test(subject)) return "moved";
  if (/\bjoin(?:ing|ed|s)?\b/i.test(subject)) return "joining";
  return "general";
}

export function seriesKeyOf(subject: string): string {
  if (/know before you go|what you need to know/i.test(subject)) return "know-before-you-go";
  return norm(subject);
}

function addDays(day: string, n: number): string {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const weekdayOf = (day: string) => new Date(day + "T12:00:00Z").getUTCDay();

/** The meeting day with this weekday nearest the post date. */
function resolveWeekday(word: string, postDay: string, days: string[]): string | undefined {
  const w = WEEKDAYS.indexOf(word.slice(0, 3).toLowerCase());
  const candidates = days.filter((d) => weekdayOf(d) === w);
  const dist = (d: string) => Math.abs(Date.parse(d) - Date.parse(postDay));
  return candidates.sort((a, b) => dist(a) - dist(b))[0];
}

interface Ref {
  day?: string;
  quarter?: string;
}
interface Clause {
  text: string;
  groups: string[];
  refs: Ref[];
  days: string[];
}

/** Track names that can stand for a work group in a subject. */
export function groupNames(sessions: MeetingSession[]): string[] {
  const names = new Set<string>();
  for (const s of sessions)
    for (const t of s.tracks) {
      const n = t.name.replace(/^[\s\-–·]+/, "").trim();
      if (n.length >= 2 && !isLogisticsName(n)) names.add(n);
    }
  return [...names];
}

/**
 * Derive exact full-name -> track-name aliases from session titles like
 * "Devices (Dev)", "Security (Sec)", or "Orders and Observations (OO) Hosting: CDS".
 */
export function groupAliases(sessions: MeetingSession[]): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const s of sessions) {
    const m = TITLE_CODE_RE.exec(s.title.trim());
    if (!m) continue;
    const rawFull = m[1].replace(/^[\s\-–·:]+|[\s\-–·:]+$/g, "").trim();
    const codeNorm = normGroup(m[2]);
    if (!rawFull || rawFull.length < 3 || isLogisticsName(rawFull)) continue;
    const fullNorm = normGroup(rawFull);
    if (!fullNorm || fullNorm === codeNorm) continue;
    const track = s.tracks
      .map((t) => t.name.replace(/^[\s\-–·]+/, "").trim())
      .find((t) => normGroup(t) === codeNorm);
    if (track && !aliases.has(fullNorm)) {
      aliases.set(fullNorm, track);
    }
  }
  return aliases;
}

/** Work groups named in a piece of text: exact codes, "(CODE)", multi-word names, and session-derived full-name aliases. */
export function groupsIn(
  text: string,
  names: string[],
  aliases?: ReadonlyMap<string, string>,
): string[] {
  const lower = ` ${normGroup(text)} `;
  const tokens = (text.match(/[A-Za-z][A-Za-z0-9&-]*/g) ?? []).map((t) => t.toLowerCase());
  const bestByCanonical = new Map<string, { name: string; at: number; matchedNorm: string }>();

  const consider = (canonical: string, candidateNorm: string) => {
    if (!candidateNorm) return;
    let at = -1;
    if (candidateNorm.includes(" ")) {
      const idx = lower.indexOf(` ${candidateNorm} `);
      if (idx >= 0) at = lower.slice(0, idx).split(" ").filter(Boolean).length;
    } else {
      at = tokens.findIndex((t) => t === candidateNorm);
    }
    if (at < 0) return;
    const prev = bestByCanonical.get(canonical);
    if (!prev || at < prev.at || (at === prev.at && candidateNorm.length > prev.matchedNorm.length)) {
      bestByCanonical.set(canonical, { name: canonical, at, matchedNorm: candidateNorm });
    }
  };

  for (const name of names) {
    consider(name, normGroup(name));
  }
  if (aliases) {
    for (const [aliasNorm, canonical] of aliases) {
      consider(canonical, aliasNorm);
    }
  }

  // In subject order (the first group is the one acting); prefer "International Council" over a code inside it.
  const ordered = [...bestByCanonical.values()].sort((x, y) => x.at - y.at);
  return ordered
    .filter(
      (x) =>
        !ordered.some(
          (y) =>
            y.name !== x.name &&
            y.matchedNorm.includes(" ") &&
            ` ${y.matchedNorm} `.includes(` ${x.matchedNorm} `),
        ),
    )
    .map((x) => x.name);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Split subject into clauses without breaking multi-word WG names that contain "&" or "and". */
function splitClauses(subject: string, names: string[], aliases?: ReadonlyMap<string, string>): string[] {
  const protectedPhrases = new Set<string>();
  const addIfCompound = (raw: string) => {
    const ng = normGroup(raw);
    if (ng.includes(" and ")) protectedPhrases.add(ng);
  };
  for (const n of names) addIfCompound(n);
  if (aliases) {
    for (const aliasNorm of aliases.keys()) {
      if (aliasNorm.includes(" and ")) protectedPhrases.add(aliasNorm);
    }
  }

  const protectedSpans: [number, number][] = [];
  for (const phrase of protectedPhrases) {
    const pattern = phrase
      .split(" ")
      .map((w) => (w === "and" ? "(?:&|and)" : escapeRegex(w)))
      .join("\\s+");
    const re = new RegExp(`\\b${pattern}\\b`, "gi");
    for (const m of subject.matchAll(re)) {
      if (m.index !== undefined) protectedSpans.push([m.index, m.index + m[0].length]);
    }
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const m of subject.matchAll(CLAUSE_SPLIT)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (protectedSpans.some(([ps, pe]) => ps < end && start < pe)) continue;
    parts.push(subject.slice(cursor, start));
    cursor = end;
  }
  parts.push(subject.slice(cursor));
  return parts;
}

function clausesOf(
  subject: string,
  names: string[],
  postDay: string,
  days: string[],
  aliases?: ReadonlyMap<string, string>,
): Clause[] {
  const parts = splitClauses(subject, names, aliases);
  const actor = groupsIn(subject, names, aliases)[0];
  let lastDay: string | undefined;
  const resolve = (word: string) => {
    const w = word.toLowerCase();
    return w.startsWith("tod") || w.startsWith("ton") ? postDay : w.startsWith("tom") ? addDays(postDay, 1) : resolveWeekday(w, postDay, days);
  };
  return parts.map((text) => {
    const groups = groupsIn(text, names, aliases);
    const refs: Ref[] = [];
    const mentioned: string[] = [];
    const matches = [...text.matchAll(DAY_WORD)];
    // "Q4 Cancelled for Today" / "Q4 cancelled for Tuesday": a quarter named before its day takes THIS clause's day,
    // never bleeding a previous clause's day when this clause specifies its own day.
    const clauseDayMatch = matches.find((m) => m[1]);
    const clauseDay = clauseDayMatch ? resolve(clauseDayMatch[1]) : undefined;
    let clauseCurrent: string | undefined;
    for (const m of matches) {
      if (m[2]) {
        refs.push({ day: clauseCurrent ?? clauseDay ?? lastDay ?? postDay, quarter: "Q" + m[2] });
        continue;
      }
      const d = resolve(m[1]);
      if (d) {
        clauseCurrent = d;
        lastDay = d;
        mentioned.push(d);
      }
    }
    return { text, groups: groups.length ? groups : actor ? [actor] : [], refs, days: mentioned };
  });
}

export function clockMinute(text: string): number | undefined {
  const m = CLOCK.exec(text);
  if (!m) return undefined;
  let h: number, min: number, ap: string | undefined;
  if (m[1]) [h, min, ap] = [+m[1], +(m[2] ?? 0), m[3]];
  else if (m[4]) [h, min, ap] = [+m[4], +m[5], undefined];
  else [h, min, ap] = [+m[6], +m[7], m[8]];
  if (min > 59) return undefined;
  if (ap) {
    if (h < 1 || h > 12) return undefined;
    const low = ap.toLowerCase();
    if (low === "pm" && h < 12) h += 12;
    if (low === "am" && h === 12) h = 0;
  } else {
    if (h > 23) return undefined;
    // Bare "1:30" during a conference day means the afternoon.
    if (h >= 1 && h <= 6) h += 12;
  }
  return h * 60 + min;
}

/** Session titles named in the post: after "for:" in the subject, or in quotes. */
function titleCandidates(subject: string, body: string): string[] {
  const out: string[] = [];
  const colon = /^(.*?):\s*(.+)$/.exec(subject);
  if (colon && /change|moved|update|cancel|reschedul|room|time|for\b/i.test(colon[1])) out.push(colon[2]);
  for (const m of `${subject}\n${body}`.matchAll(/["“]([^"”\n]{8,160})["”]/g)) out.push(m[1]);
  return out.map(norm).filter((c) => c.length >= 8 && c.includes(" "));
}

interface IndexedAnnouncementSession {
  session: MeetingSession;
  day?: string;
  localMinute?: number;
  quarter?: string;
  normTitle: string;
  groups: Set<string>;
}

export interface AnnouncementSessionIndex {
  entries: IndexedAnnouncementSession[];
  byId: Map<string, IndexedAnnouncementSession>;
  byDayQuarter: Map<string, IndexedAnnouncementSession[]>;
  byDay: Map<string, IndexedAnnouncementSession[]>;
  days: string[];
  names: string[];
  aliases: Map<string, string>;
}

/** Pre-index sessions once by (day, quarter) and day so matching A announcements over S sessions is O(A + S). */
export function buildAnnouncementSessionIndex(
  sessions: MeetingSession[],
  quarters: QuarterSlot[],
  tz?: string,
): AnnouncementSessionIndex {
  const entries: IndexedAnnouncementSession[] = [];
  const byId = new Map<string, IndexedAnnouncementSession>();
  const byDayQuarter = new Map<string, IndexedAnnouncementSession[]>();
  const byDay = new Map<string, IndexedAnnouncementSession[]>();
  const daySet = new Set<string>();
  const quarterByMinute = new Map(quarters.map((q) => [q.minute, q.label]));

  for (const session of sessions) {
    const day = dayKeyInZone(session.start, tz);
    const localMinute = localMinuteOfDay(session.start, tz);
    const quarter = localMinute !== undefined ? quarterByMinute.get(localMinute) : undefined;
    const groups = new Set<string>();
    for (const t of session.tracks) {
      const g = normGroup(t.name.replace(/^[\s\-–·]+/, ""));
      if (g) groups.add(g);
    }
    for (const m of session.title.matchAll(PAREN_CODE_RE)) {
      const g = normGroup(m[1]);
      if (g) groups.add(g);
    }
    const entry: IndexedAnnouncementSession = {
      session,
      day,
      localMinute,
      quarter,
      normTitle: norm(session.title),
      groups,
    };
    entries.push(entry);
    byId.set(session.id, entry);
    if (day) {
      daySet.add(day);
      let dList = byDay.get(day);
      if (!dList) {
        dList = [];
        byDay.set(day, dList);
      }
      dList.push(entry);
      if (quarter) {
        const dqKey = `${day}|${quarter}`;
        let dqList = byDayQuarter.get(dqKey);
        if (!dqList) {
          dqList = [];
          byDayQuarter.set(dqKey, dqList);
        }
        dqList.push(entry);
      }
    }
  }

  return {
    entries,
    byId,
    byDayQuarter,
    byDay,
    days: [...daySet].sort(),
    names: groupNames(sessions),
    aliases: groupAliases(sessions),
  };
}

export function matchAnnouncement(
  message: Pick<MeetingCommunication, "id" | "body" | "sent">,
  ctx: {
    meeting: Pick<MeetingEvent, "startDate" | "endDate" | "timezone">;
    sessions: MeetingSession[];
    quarters: QuarterSlot[];
    names?: string[];
    days?: string[];
    aliases?: ReadonlyMap<string, string>;
    index?: AnnouncementSessionIndex;
  },
): Announcement {
  const { subject, body } = splitAnnouncement(message.body);
  const tz = ctx.meeting.timezone;
  const day = dayKeyInZone(message.sent, tz);
  const start = dayKeyInZone(ctx.meeting.startDate, tz);
  const end = dayKeyInZone(ctx.meeting.endDate, tz) ?? start;
  const phase: AnnouncementPhase = !day || !start ? "undated" : day < start ? "before" : end && day > end ? "after" : "during";
  const base = { id: message.id, subject, body, sent: message.sent, day, phase, kind: announcementKind(subject), seriesKey: seriesKeyOf(subject) };
  if (phase !== "during" || !day) return { ...base, days: [], sessionIds: [] };

  const index = ctx.index ?? buildAnnouncementSessionIndex(ctx.sessions, ctx.quarters, tz);
  const days = ctx.days ?? index.days;
  const names = ctx.names ?? index.names;
  const aliases = ctx.aliases ?? index.aliases;
  const clauses = clausesOf(subject, names, day, days, aliases);
  const ids = new Set<string>();

  // 1. Named session titles (DevDays posts rarely use quarters).
  const candidates = titleCandidates(subject, body);
  for (const cand of candidates) {
    const hits = index.entries.filter(
      (e) => e.normTitle.includes(cand) || (cand.length >= 12 && cand.includes(e.normTitle) && e.normTitle.length >= 12),
    );
    const sameDay = hits.filter((e) => e.day === day);
    const pick = hits.length === 1 ? hits : sameDay.length === 1 ? sameDay : [];
    for (const e of pick) ids.add(e.session.id);
  }
  // 2. Group + day + quarter (O(1) lookup by day|quarter).
  for (const c of clauses) {
    if (!c.groups.length) continue;
    const normGroups = c.groups.map(normGroup);
    for (const ref of c.refs) {
      if (!ref.day || !ref.quarter) continue;
      const bucket = index.byDayQuarter.get(`${ref.day}|${ref.quarter}`);
      if (!bucket) continue;
      for (const e of bucket) {
        if (normGroups.some((g) => e.groups.has(g))) ids.add(e.session.id);
      }
    }
  }
  // 3. Group + clock time on the day named (or the post date) (O(1) lookup by day).
  if (!clauses.some((c) => c.refs.length)) {
    const minute = clockMinute(subject);
    const groups = groupsIn(subject, names, aliases);
    const target = clauses.flatMap((c) => c.days)[0] ?? day;
    if (minute !== undefined && groups.length) {
      const normGroups = groups.map(normGroup);
      const dayBucket = index.byDay.get(target);
      if (dayBucket) {
        for (const e of dayBucket) {
          if (e.localMinute !== undefined && Math.abs(e.localMinute - minute) <= 15 && normGroups.some((g) => e.groups.has(g))) {
            ids.add(e.session.id);
          }
        }
      }
    }
  }

  const sessionDays: string[] = [];
  for (const id of ids) {
    const d = index.byId.get(id)?.day;
    if (d) sessionDays.push(d);
  }
  const named = clauses.flatMap((c) => [...c.days, ...c.refs.map((r) => r.day).filter((d): d is string => Boolean(d))]);
  const concerned = [...new Set([...named, ...sessionDays])].filter((d) => days.includes(d)).sort();
  return { ...base, days: concerned.length ? concerned : [day], sessionIds: [...ids] };
}

export function matchAnnouncements(
  messages: Pick<MeetingCommunication, "id" | "body" | "sent">[],
  ctx: Parameters<typeof matchAnnouncement>[1],
): Announcement[] {
  const index = ctx.index ?? buildAnnouncementSessionIndex(ctx.sessions, ctx.quarters, ctx.meeting.timezone);
  const names = ctx.names ?? index.names;
  const days = ctx.days ?? index.days;
  const aliases = ctx.aliases ?? index.aliases;
  return messages
    .map((m) => matchAnnouncement(m, { ...ctx, index, names, days, aliases }))
    .filter((a) => a.subject)
    .sort((a, b) => (b.sent ?? "").localeCompare(a.sent ?? ""));
}

export function announcementsBySession(list: Announcement[]): Map<string, Announcement[]> {
  const out = new Map<string, Announcement[]>();
  for (const a of list) for (const id of a.sessionIds) out.set(id, [...(out.get(id) ?? []), a]);
  return out;
}

export function announcementsForDay(list: Announcement[], day: string): Announcement[] {
  return list.filter((a) => a.phase === "during" && a.days.includes(day));
}

/** Newest post per series, with the earlier versions kept beside it. Input newest first. */
export function collapseSeries(list: Announcement[]): { latest: Announcement; earlier: Announcement[] }[] {
  const out = new Map<string, { latest: Announcement; earlier: Announcement[] }>();
  for (const a of list) {
    const cur = out.get(a.seriesKey);
    if (cur) cur.earlier.push(a);
    else out.set(a.seriesKey, { latest: a, earlier: [] });
  }
  return [...out.values()];
}
