// Pure domain helpers for Stoke Meetings (/meetings): routing, IANA timezone
// formatting, filtering, grouping, URL safety, thread building, and floormap pins.
// Zero React, DOM, or network dependencies.

import { escapeIcsText, fold, formatIcsUtc, sanitizeIcsUri } from "../../src/calendar/ical";
import {
  meetingId as buildMeetingId,
  sessionId as buildSessionId,
  type MeetingCommunication,
  type MeetingEvent,
  type MeetingKind,
  type MeetingMaterial,
  type MeetingMaterialKind,
  type MeetingMode,
  type MeetingRosterPerson,
  type MeetingSession,
  type MeetingTrack,
  type RoomLocation,
  type VenueLocation,
} from "../../src/meetings/model";

// ---------- Routing ----------

export type EventTab =
  | "agenda"
  | "speakers"
  | "attendees"
  | "materials"
  | "community"
  | "photos"
  | "exhibitors"
  | "venue"
  | "people"
  | "notices"
  | "discussion";

export const EVENT_TABS: readonly EventTab[] = [
  "agenda",
  "speakers",
  "attendees",
  "materials",
  "community",
  "photos",
  "exhibitors",
  "venue",
  "people",
  "notices",
  "discussion",
] as const;

/** The consolidated section a (possibly legacy) tab route belongs to. */
export type EventSection = "agenda" | "people" | "materials" | "venue" | "discussion" | "photos" | "about";

export function sectionForTab(tab: EventTab): EventSection {
  switch (tab) {
    case "speakers":
    case "attendees":
    case "people":
      return "people";
    case "community":
    case "notices":
    case "discussion":
      return "discussion";
    case "exhibitors":
      return "about";
    default:
      return tab;
  }
}

export type MeetingsRoute =
  | { view: "directory" }
  | { view: "event"; eventId: string; tab: EventTab }
  | { view: "session"; eventId: string; sessionId: string };

export function parseMeetingsRoute(pathname: string): MeetingsRoute {
  const clean = pathname.replace(/\/+$/, "") || "/";
  const parts = clean.split("/").filter(Boolean);
  if (parts[0] !== "meetings" || parts.length < 2) {
    return { view: "directory" };
  }
  const eventId = safeDecode(parts[1]);
  if (!eventId) return { view: "directory" };
  if (parts.length === 2) {
    return { view: "event", eventId, tab: "agenda" };
  }
  const section = safeDecode(parts[2]);
  if (section === "sessions" && parts[3]) {
    const sid = safeDecode(parts[3]);
    if (sid) return { view: "session", eventId, sessionId: sid };
  }
  if ((EVENT_TABS as readonly string[]).includes(section)) {
    return { view: "event", eventId, tab: section as EventTab };
  }
  return { view: "event", eventId, tab: "agenda" };
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function meetingUrl(eventId: string, tab?: EventTab): string {
  const base = `/meetings/${encodeURIComponent(eventId)}`;
  return !tab || tab === "agenda" ? base : `${base}/${tab}`;
}

export function sessionUrl(eventId: string, session: Pick<MeetingSession, "id" | "sessionId">): string {
  // Prefer compact raw sessionId when its deterministic Appointment ID matches `session.id`,
  // otherwise use the full Appointment resource ID so direct O(1) reads always resolve.
  const deterministic = buildSessionId(eventId, session.sessionId);
  const slug = deterministic === session.id ? session.sessionId : session.id;
  return `/meetings/${encodeURIComponent(eventId)}/sessions/${encodeURIComponent(slug)}`;
}

export function resolveMeetingResourceId(eventParam: string): string {
  return eventParam.startsWith("whova-ev-") ? eventParam : buildMeetingId(eventParam);
}

export function resolveSessionAppointmentId(eventId: string, sessionParam: string): string {
  return sessionParam.startsWith("whova-s-") ? sessionParam : buildSessionId(eventId, sessionParam);
}

export function personUrl(practitionerId: string): string {
  return `/people/${encodeURIComponent(practitionerId)}`;
}

// ---------- URL & Binary Safety ----------

export const LOCAL_BINARY_RE = /^\/fhir\/Binary\/(?!\.{1,2}$)[A-Za-z0-9.-]{1,64}$/;

export function isLocalBinaryUrl(url?: string | null): url is string {
  return Boolean(url && LOCAL_BINARY_RE.test(url));
}

export function isSafeExternalUrl(url?: string | null): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export type VideoProvider = "vimeo" | "youtube" | "wistia" | "external";

export function classifyVideoProvider(url?: string): VideoProvider {
  if (!url) return "external";
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "vimeo.com" || host.endsWith(".vimeo.com")) return "vimeo";
    if (host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com")) return "youtube";
    if (host === "wistia.com" || host.endsWith(".wistia.com") || host.endsWith(".wistia.net")) return "wistia";
  } catch {
    // ignore malformed URL
  }
  return "external";
}

export function videoProviderLabel(provider: VideoProvider): string {
  switch (provider) {
    case "vimeo":
      return "Vimeo";
    case "youtube":
      return "YouTube";
    case "wistia":
      return "Wistia";
    default:
      return "Video";
  }
}

export interface ClientMaterial extends Omit<MeetingMaterial, "url"> {
  url?: string;
  sessionIds: string[];
  hasLocalBlob: boolean;
  metadataOnly: boolean;
}

export function isMetadataOnlyMaterial(m: Pick<ClientMaterial, "kind" | "url">): boolean {
  if (m.kind === "video-recording") return !isSafeExternalUrl(m.url) && !isLocalBinaryUrl(m.url);
  return !isLocalBinaryUrl(m.url);
}

export function materialDownloadName(title: string, contentType?: string): string {
  const clean = title
    .replace(/[\u0000-\u001f\u007f/\\\u202a-\u202e\u2066-\u2069]+/g, " ")
    .trim()
    .slice(0, 180) || "material";
  if (/\.[a-z0-9]{2,5}$/i.test(clean)) return clean;
  if (contentType === "application/pdf") return `${clean}.pdf`;
  if (contentType?.includes("presentationml")) return `${clean}.pptx`;
  if (contentType?.includes("powerpoint")) return `${clean}.ppt`;
  if (contentType?.includes("wordprocessingml")) return `${clean}.docx`;
  if (contentType === "image/png") return `${clean}.png`;
  if (contentType === "image/jpeg") return `${clean}.jpg`;
  return clean;
}

export function groupMaterials(materials: ClientMaterial[]): Record<MeetingMaterialKind, ClientMaterial[]> {
  const out: Record<MeetingMaterialKind, ClientMaterial[]> = {
    "slide-deck": [],
    handout: [],
    "video-recording": [],
    floormap: [],
  };
  for (const m of materials) {
    const bucket = out[m.kind] ?? out.handout;
    bucket.push(m);
  }
  for (const key of Object.keys(out) as MeetingMaterialKind[]) {
    out[key].sort((a, b) => a.title.localeCompare(b.title));
  }
  return out;
}

// ---------- Timezone & Date Formatting ----------

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const validZoneCache = new Map<string, string | undefined>();
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(cacheKey: string, locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  let fmt = formatterCache.get(cacheKey);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options);
    formatterCache.set(cacheKey, fmt);
  }
  return fmt;
}

const UTC_FULL_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const UTC_MONTH_SHORT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short" });
const UTC_WEEKDAY_SHORT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" });
const UTC_MONTH_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const UTC_DAY_FULL = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
});

export function safeTimeZone(tz?: string): string | undefined {
  if (!tz) return undefined;
  if (validZoneCache.has(tz)) return validZoneCache.get(tz);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date(0));
    validZoneCache.set(tz, tz);
    return tz;
  } catch {
    validZoneCache.set(tz, undefined);
    return undefined;
  }
}

/** Parse a YYYY-MM-DD calendar date at UTC noon so formatting in UTC never shifts a day. */
function calendarDateAtNoonUtc(ymd: string): Date | null {
  const m = DATE_ONLY_RE.exec(ymd.slice(0, 10));
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function dayKeyInZone(iso?: string, tz?: string): string | undefined {
  if (!iso) return undefined;
  if (DATE_ONLY_RE.test(iso)) return iso;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const zone = safeTimeZone(tz);
  const fmt = getFormatter(`day:${zone ?? ""}`, "en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(date);
  const y = parts.find((p) => p.type === "year")?.value;
  const mo = parts.find((p) => p.type === "month")?.value;
  const d = parts.find((p) => p.type === "day")?.value;
  return y && mo && d ? `${y}-${mo}-${d}` : undefined;
}

export function formatDateRange(start?: string, end?: string, tz?: string): string {
  const sDay = start ? (DATE_ONLY_RE.test(start) ? start : dayKeyInZone(start, tz)) : undefined;
  const eDay = end ? (DATE_ONLY_RE.test(end) ? end : dayKeyInZone(end, tz)) : undefined;
  if (!sDay && !eDay) return "Dates TBD";
  const a = calendarDateAtNoonUtc(sDay ?? eDay!);
  if (!a) return sDay ?? eDay ?? "Dates TBD";
  if (!eDay || eDay === sDay) {
    return UTC_FULL_DATE.format(a);
  }
  const b = calendarDateAtNoonUtc(eDay);
  if (!b) return sDay ?? eDay;
  const sameYear = a.getUTCFullYear() === b.getUTCFullYear();
  const sameMonth = sameYear && a.getUTCMonth() === b.getUTCMonth();
  const monthA = UTC_MONTH_SHORT.format(a);
  const monthB = UTC_MONTH_SHORT.format(b);
  if (sameMonth) {
    return `${monthA} ${a.getUTCDate()} – ${b.getUTCDate()}, ${a.getUTCFullYear()}`;
  }
  if (sameYear) {
    return `${monthA} ${a.getUTCDate()} – ${monthB} ${b.getUTCDate()}, ${a.getUTCFullYear()}`;
  }
  return `${monthA} ${a.getUTCDate()}, ${a.getUTCFullYear()} – ${monthB} ${b.getUTCDate()}, ${b.getUTCFullYear()}`;
}

export function formatDayTab(dayKey: string): { weekday: string; monthDay: string; full: string } {
  const d = calendarDateAtNoonUtc(dayKey);
  if (!d) return { weekday: "", monthDay: dayKey, full: dayKey };
  return {
    weekday: UTC_WEEKDAY_SHORT.format(d),
    monthDay: UTC_MONTH_DAY.format(d),
    full: UTC_DAY_FULL.format(d),
  };
}

export function shortZoneName(iso?: string, tz?: string): string {
  const zone = safeTimeZone(tz);
  if (!zone) return "";
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return zone.replaceAll("_", " ");
  try {
    const fmt = getFormatter(`tz:${zone}`, "en-US", {
      timeZone: zone,
      timeZoneName: "short",
    });
    const parts = fmt.formatToParts(date);
    return parts.find((p) => p.type === "timeZoneName")?.value ?? zone;
  } catch {
    return zone;
  }
}

export function formatTimeRange(start?: string, end?: string, tz?: string): string {
  if (!start) return "Time TBD";
  const s = new Date(start);
  if (Number.isNaN(s.getTime())) return "Time TBD";
  const zone = safeTimeZone(tz);
  const fmt = getFormatter(`clock:${zone ?? ""}`, "en-US", {
    timeZone: zone,
    hour: "numeric",
    minute: "2-digit",
  });
  const sText = fmt.format(s);
  if (!end) return sText;
  const e = new Date(end);
  if (Number.isNaN(e.getTime())) return sText;
  return `${sText} – ${fmt.format(e)}`;
}

export function formatClock(iso?: string, tz?: string): string {
  if (!iso) return "TBD";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "TBD";
  const zone = safeTimeZone(tz);
  const fmt = getFormatter(`clock:${zone ?? ""}`, "en-US", {
    timeZone: zone,
    hour: "numeric",
    minute: "2-digit",
  });
  return fmt.format(d);
}

export function formatTimestamp(iso?: string, tz?: string): string {
  if (!iso) return "";
  if (DATE_ONLY_RE.test(iso)) return formatDateRange(iso);
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const zone = safeTimeZone(tz);
  const fmt = getFormatter(`ts:${zone ?? ""}`, "en-US", {
    timeZone: zone,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return fmt.format(d);
}

export function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export function formatDuration(minutes?: number): string {
  if (typeof minutes !== "number" || minutes <= 0) return "";
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// ---------- Directory Filtering & Grouping ----------

export interface MeetingDirectoryEntry {
  meeting: MeetingEvent;
  venue?: VenueLocation;
}

export function meetingKindLabel(kind: MeetingKind): string {
  switch (kind) {
    case "wgm":
      return "WGM";
    case "connectathon":
      return "Connectathon";
    case "devdays":
      return "DevDays";
    default:
      return "Meeting";
  }
}

export function meetingModeLabel(mode: MeetingMode): string {
  switch (mode) {
    case "in-person":
      return "In-person";
    case "hybrid":
      return "Hybrid";
    case "virtual":
      return "Virtual";
  }
}

export function yearOfMeeting(m: MeetingEvent): string {
  const y = m.startDate?.slice(0, 4);
  return y && /^\d{4}$/.test(y) ? y : "Undated";
}

export function filterMeetings(
  entries: MeetingDirectoryEntry[],
  opts: { kind: MeetingKind | "all"; query: string },
): MeetingDirectoryEntry[] {
  const q = opts.query.trim().toLowerCase();
  return entries.filter(({ meeting, venue }) => {
    if (opts.kind !== "all" && meeting.kind !== opts.kind) return false;
    if (!q) return true;
    const haystack = [
      meeting.title,
      meeting.eventId,
      meetingKindLabel(meeting.kind),
      meetingModeLabel(meeting.mode),
      venue?.name,
      venue?.city,
      venue?.addressText,
      meeting.startDate,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function groupMeetingsByYear(
  entries: MeetingDirectoryEntry[],
): { year: string; entries: MeetingDirectoryEntry[] }[] {
  const sorted = [...entries].sort((a, b) => {
    const da = a.meeting.startDate ?? "";
    const db = b.meeting.startDate ?? "";
    if (da !== db) return db.localeCompare(da);
    return a.meeting.title.localeCompare(b.meeting.title);
  });
  const byYear = new Map<string, MeetingDirectoryEntry[]>();
  for (const entry of sorted) {
    const year = yearOfMeeting(entry.meeting);
    const list = byYear.get(year) ?? [];
    list.push(entry);
    byYear.set(year, list);
  }
  return [...byYear.entries()]
    .sort(([a], [b]) => {
      if (a === "Undated") return 1;
      if (b === "Undated") return -1;
      return b.localeCompare(a);
    })
    .map(([year, list]) => ({ year, entries: list }));
}

// ---------- Agenda Grouping, Tracks, Nesting & Filtering ----------

export interface SessionWithChildren {
  session: MeetingSession;
  children: MeetingSession[];
}

export function collectTracks(meeting: MeetingEvent, sessions: MeetingSession[]): MeetingTrack[] {
  const byId = new Map<string, MeetingTrack>();
  for (const t of meeting.tracks) {
    byId.set(t.id, t);
  }
  for (const s of sessions) {
    for (const t of s.tracks) {
      if (!byId.has(t.id)) {
        byId.set(t.id, { id: t.id, name: t.name, kind: t.kind ?? "track" });
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function groupSessionsByDay(
  sessions: MeetingSession[],
  tz?: string,
): { day: string; sessions: MeetingSession[] }[] {
  const map = new Map<string, MeetingSession[]>();
  for (const s of sessions) {
    const key = dayKeyInZone(s.start, tz) ?? "unscheduled";
    const list = map.get(key) ?? [];
    list.push(s);
    map.set(key, list);
  }
  return [...map.entries()]
    .sort(([a], [b]) => {
      if (a === "unscheduled") return 1;
      if (b === "unscheduled") return -1;
      return a.localeCompare(b);
    })
    .map(([day, list]) => ({
      day,
      sessions: [...list].sort(compareSessions),
    }));
}

export function compareSessions(a: MeetingSession, b: MeetingSession): number {
  const sa = a.start ?? "";
  const sb = b.start ?? "";
  if (sa !== sb) return sa.localeCompare(sb);
  return a.title.localeCompare(b.title);
}

export function nestSubSessions(sessions: MeetingSession[]): SessionWithChildren[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const childrenOf = new Map<string, MeetingSession[]>();
  const topLevel: MeetingSession[] = [];
  for (const s of sessions) {
    if (s.parentSessionId && byId.has(s.parentSessionId)) {
      const list = childrenOf.get(s.parentSessionId) ?? [];
      list.push(s);
      childrenOf.set(s.parentSessionId, list);
    } else {
      topLevel.push(s);
    }
  }
  return topLevel.sort(compareSessions).map((session) => ({
    session,
    children: (childrenOf.get(session.id) ?? []).sort(compareSessions),
  }));
}

export interface TimeSlotGroup {
  key: string;
  label: string;
  items: SessionWithChildren[];
}

export function groupSessionsByTimeSlot(
  sessions: MeetingSession[],
  tz?: string,
): TimeSlotGroup[] {
  const nested = nestSubSessions(sessions);
  const byKey = new Map<string, TimeSlotGroup>();
  for (const item of nested) {
    const start = item.session.start;
    const label = start ? formatClock(start, tz) : "Unscheduled";
    const key = start ? `${dayKeyInZone(start, tz) ?? ""}|${label}` : "unscheduled";
    const slot = byKey.get(key) ?? { key, label, items: [] };
    slot.items.push(item);
    byKey.set(key, slot);
  }
  return [...byKey.values()];
}

export interface IndexedSessionMeta {
  session: MeetingSession;
  dayKey: string;
  localMinute?: number;
  searchText: string;
  isLogistics: boolean;
}

/** Precompute timezone day/minute and folded search text once per session for fast filtering. */
export function buildSessionIndex(
  sessions: MeetingSession[],
  tz?: string,
  roomsById?: Map<string, RoomLocation>,
): IndexedSessionMeta[] {
  return sessions.map((s) => {
    const roomName = s.roomLocationId ? roomsById?.get(s.roomLocationId)?.name ?? s.roomDisplay : s.roomDisplay;
    const searchText = [
      s.title,
      s.descriptionMarkdown,
      roomName,
      ...s.tracks.map((t) => t.name),
      ...s.speakers.map((sp) => sp.name),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return {
      session: s,
      dayKey: dayKeyInZone(s.start, tz) ?? "unscheduled",
      localMinute: localMinuteOfDay(s.start, tz),
      searchText,
      isLogistics: isLogisticsSession(s),
    };
  });
}

export function filterIndexedSessions(
  indexed: readonly IndexedSessionMeta[],
  opts: {
    day?: string;
    trackId?: string;
    trackIds?: readonly string[];
    hideLogistics?: boolean;
    roomId?: string;
    query?: string;
  },
): MeetingSession[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const trackSet = opts.trackIds?.length ? new Set(opts.trackIds) : undefined;
  const out: MeetingSession[] = [];
  for (const item of indexed) {
    const s = item.session;
    if (opts.day && opts.day !== "all" && item.dayKey !== opts.day) continue;
    if (opts.trackId && !s.tracks.some((t) => t.id === opts.trackId)) continue;
    if (trackSet && !s.tracks.some((t) => trackSet.has(t.id))) continue;
    if (opts.hideLogistics && item.isLogistics) continue;
    if (opts.roomId && s.roomLocationId !== opts.roomId) continue;
    if (q && !item.searchText.includes(q)) continue;
    out.push(s);
  }
  return out;
}

export function filterSessions(
  sessions: MeetingSession[],
  opts: {
    day?: string;
    trackId?: string;
    trackIds?: readonly string[];
    hideLogistics?: boolean;
    roomId?: string;
    query?: string;
    tz?: string;
    roomsById?: Map<string, RoomLocation>;
  },
): MeetingSession[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const trackSet = opts.trackIds?.length ? new Set(opts.trackIds) : undefined;
  return sessions.filter((s) => {
    if (opts.day && opts.day !== "all") {
      const d = dayKeyInZone(s.start, opts.tz) ?? "unscheduled";
      if (d !== opts.day) return false;
    }
    if (opts.trackId && !s.tracks.some((t) => t.id === opts.trackId)) {
      return false;
    }
    if (trackSet && !s.tracks.some((t) => trackSet.has(t.id))) {
      return false;
    }
    if (opts.hideLogistics && isLogisticsSession(s)) {
      return false;
    }
    if (opts.roomId && s.roomLocationId !== opts.roomId) {
      return false;
    }
    if (!q) return true;
    const roomName = s.roomLocationId ? opts.roomsById?.get(s.roomLocationId)?.name ?? s.roomDisplay : s.roomDisplay;
    const haystack = [
      s.title,
      s.descriptionMarkdown,
      roomName,
      ...s.tracks.map((t) => t.name),
      ...s.speakers.map((sp) => sp.name),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

// ---------- Threaded Communications ----------

export interface CommunicationThread {
  root: MeetingCommunication;
  replies: MeetingCommunication[];
}

export function buildThreads(
  messages: MeetingCommunication[],
  mode: "chronological" | "qa" = "chronological",
): CommunicationThread[] {
  const byRef = new Map<string, MeetingCommunication>();
  for (const m of messages) byRef.set(`Communication/${m.id}`, m);

  const repliesOf = new Map<string, MeetingCommunication[]>();
  const roots: MeetingCommunication[] = [];

  for (const m of messages) {
    const target = m.inResponseToRef;
    if (target && byRef.has(target) && target !== `Communication/${m.id}`) {
      // Walk up one or more levels so deep chains attach to the root post.
      let rootRef = target;
      const seen = new Set<string>([`Communication/${m.id}`]);
      while (rootRef && !seen.has(rootRef)) {
        seen.add(rootRef);
        const parent = byRef.get(rootRef);
        if (parent?.inResponseToRef && byRef.has(parent.inResponseToRef)) {
          rootRef = parent.inResponseToRef;
        } else {
          break;
        }
      }
      const list = repliesOf.get(rootRef) ?? [];
      list.push(m);
      repliesOf.set(rootRef, list);
    } else {
      roots.push(m);
    }
  }

  const compareTime = (a: MeetingCommunication, b: MeetingCommunication) =>
    (a.sent ?? "").localeCompare(b.sent ?? "") || a.id.localeCompare(b.id);

  roots.sort((a, b) => {
    if (mode === "qa") {
      const va = a.qaStats?.votes ?? 0;
      const vb = b.qaStats?.votes ?? 0;
      if (va !== vb) return vb - va;
    }
    return compareTime(a, b);
  });

  return roots.map((root) => ({
    root,
    replies: (repliesOf.get(`Communication/${root.id}`) ?? []).sort(compareTime),
  }));
}

// ---------- Floormap Pin Projection ----------

export interface ProjectedPin {
  room: RoomLocation;
  leftPct: number;
  topPct: number;
}

/**
 * Project Leaflet image-canvas room coordinates (from `location-floormap-pin`, never WGS84)
 * onto percentage coordinates `[6..94]` over the floormap image.
 * Whova Leaflet CRS.Simple uses `x` increasing rightwards and `y` increasing upwards (often negative).
 */
export function projectFloormapPins(rooms: RoomLocation[], mapDocumentId: string): ProjectedPin[] {
  const matched = rooms.filter((r) => r.pin && r.pin.mapDocumentId === mapDocumentId);
  if (!matched.length) return [];

  const xs = matched.map((r) => r.pin!.x);
  const ys = matched.map((r) => r.pin!.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  // If coordinates already sit comfortably in standard [0..100] x [-100..0] Leaflet canvas space,
  // respect that framing; otherwise normalize cleanly across the observed bounding box with margin.
  const inLeaflet100 = minX >= 0 && maxX <= 100 && minY >= -100 && maxY <= 0;
  const inUnit100 = minX >= 0 && maxX <= 100 && minY >= 0 && maxY <= 100;

  return matched.map((room) => {
    const { x, y } = room.pin!;
    let leftPct: number;
    let topPct: number;
    if (inLeaflet100) {
      leftPct = clamp(x, 4, 96);
      topPct = clamp(-y, 4, 96);
    } else if (inUnit100) {
      leftPct = clamp(x, 4, 96);
      topPct = clamp(100 - y, 4, 96);
    } else {
      const spanX = maxX - minX;
      const spanY = maxY - minY;
      leftPct = spanX > 0 ? 8 + ((x - minX) / spanX) * 84 : 50;
      topPct = spanY > 0 ? 8 + ((maxY - y) / spanY) * 84 : 50;
    }
    return { room, leftPct, topPct };
  });
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

// ---------- Roster Helpers ----------

export function filterRoster(people: MeetingRosterPerson[], query: string): MeetingRosterPerson[] {
  const q = query.trim().toLowerCase();
  if (!q) return people;
  return people.filter((p) => {
    const haystack = [
      p.name,
      p.affiliation,
      p.title,
      p.location,
      p.bio,
      ...(p.categories ?? []),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function rosterInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const first = words[0][0] ?? "";
  const last = words.length > 1 ? words[words.length - 1][0] ?? "" : "";
  return (first + last).toUpperCase();
}

export function monogramHue(seed: string): number {
  let n = 0;
  for (let i = 0; i < seed.length; i++) {
    n = (n * 31 + seed.charCodeAt(i)) % 65536;
  }
  return n % 360;
}

// ---------- Logistics, Track Facets & Hues ----------

const LOGISTICS_RE =
  /\b(breakfast|lunch|luncheon|break|breaks|registration|reception|dinner|coffee|refreshments?|happy hour|check-in)\b/i;

/** Track/tag names that describe meals, breaks or registration rather than content. */
export function isLogisticsName(name?: string): boolean {
  return Boolean(name && LOGISTICS_RE.test(name));
}

/**
 * A session is logistics when it is named or tagged as a meal, break or registration
 * and carries no speakers (a "Lunch – With Accelerator Report Out" with speakers is content).
 */
export function isLogisticsSession(s: Pick<MeetingSession, "title" | "tracks" | "speakers">): boolean {
  if (s.speakers.length > 0) return false;
  if (s.tracks.length > 0 && s.tracks.every((t) => isLogisticsName(t.name))) return true;
  // "Breakfast buffet" tagged only as a format (DevDays' "Social") is still a meal.
  return isLogisticsName(s.title) && s.tracks.every((t) => classifyTrackFacet(t.name) !== "group");
}

export type TrackFacet = "group" | "format" | "level" | "logistics";

const FORMAT_RE =
  /^(community talk|tutorial|social|plenary( session)?|general session|keynote|panel|workshop|birds of a feather|bof|sponsored session|free education|let'?s build!?|student (track|launchpad)|first time attendee|networking.*|hackathon|lightning talks?|poster.*)$/i;
const LEVEL_RE = /^(beginner|intermediate|advanced|novice|expert)$/i;

export function classifyTrackFacet(name: string): TrackFacet {
  const n = name.trim();
  if (isLogisticsName(n)) return "logistics";
  if (LEVEL_RE.test(n)) return "level";
  if (FORMAT_RE.test(n)) return "format";
  return "group";
}

export const TRACK_FACET_LABELS: Record<TrackFacet, string> = {
  group: "Groups & topics",
  format: "Formats",
  level: "Levels",
  logistics: "Meals & logistics",
};

export interface TrackOption {
  id: string;
  name: string;
  facet: TrackFacet;
  count: number;
  color?: string;
}

/** Picker options (logistics excluded), grouped by facet and ordered by name within each. */
export function buildTrackOptions(
  tracks: MeetingTrack[],
  sessions: MeetingSession[],
): { facet: TrackFacet; options: TrackOption[] }[] {
  const counts = new Map<string, number>();
  for (const s of sessions) for (const t of s.tracks) counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
  const byFacet = new Map<TrackFacet, TrackOption[]>();
  for (const t of tracks) {
    const name = t.name.replace(/^[\s\-–·]+/, "").trim() || t.name;
    const facet = classifyTrackFacet(name);
    if (facet === "logistics") continue;
    const count = counts.get(t.id) ?? 0;
    if (!count) continue;
    const list = byFacet.get(facet) ?? [];
    list.push({ id: t.id, name, facet, count, ...(t.color ? { color: t.color } : {}) });
    byFacet.set(facet, list);
  }
  return (["group", "format", "level"] as const)
    .filter((f) => byFacet.has(f))
    .map((facet) => ({
      facet,
      options: byFacet.get(facet)!.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    }));
}

/** The same eight hues /calendar uses for owner rules, so a work group reads alike in both. */
const CALENDAR_HUES = [202, 249, 173, 282, 344, 42, 130, 218];

export function trackHue(name: string): number {
  return CALENDAR_HUES[(Array.from(name).reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) | 0, 0) >>> 0) & 7];
}

/** The session's primary (first non-logistics) track, for the colored rule. */
export function primaryTrack<T extends { name: string }>(tracks: readonly T[]): T | undefined {
  return tracks.find((t) => classifyTrackFacet(t.name) === "group") ??
    tracks.find((t) => classifyTrackFacet(t.name) !== "logistics") ??
    tracks[0];
}

const labelKey = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Tracks worth showing beside a title: no logistics, nothing that duplicates the title. */
export function agendaRowTracks<T extends { name: string }>(s: { title: string; tracks: readonly T[] }): T[] {
  const title = labelKey(s.title);
  return s.tracks.filter((t) => !isLogisticsName(t.name) && labelKey(t.name) !== title);
}

export function safeHexColor(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(trimmed) ? trimmed : undefined;
}

// ---------- WGM Quarters ----------

/** Minutes after local midnight in the meeting timezone. */
export function localMinuteOfDay(iso?: string, tz?: string): number | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  const zone = safeTimeZone(tz);
  const fmt = getFormatter(`min:${zone ?? ""}`, "en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(d);
  const h = Number(parts.find((p) => p.type === "hour")?.value);
  const m = Number(parts.find((p) => p.type === "minute")?.value);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : undefined;
}

export interface QuarterSlot {
  label: string; // "Q1"
  minute: number; // local start minute of day
}

/**
 * HL7 WGMs run in four quarters (09:00, 11:00, 13:45, 15:30 at every WGM so far).
 * Detect them from the data: the four most common content-session start times,
 * accepted only for WGMs and only when they cover at least half the content sessions.
 */
export function detectQuarterSlots(
  sessions: MeetingSession[],
  tz: string | undefined,
  kind: MeetingKind,
): QuarterSlot[] {
  if (kind !== "wgm") return [];
  const counts = new Map<number, number>();
  let content = 0;
  for (const s of sessions) {
    if (isLogisticsSession(s)) continue;
    const m = localMinuteOfDay(s.start, tz);
    if (m === undefined) continue;
    content += 1;
    counts.set(m, (counts.get(m) ?? 0) + 1);
  }
  if (content < 12) return [];
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 4);
  if (top.length < 4) return [];
  const covered = top.reduce((n, [, c]) => n + c, 0);
  if (covered < content * 0.5 || top.some(([, c]) => c < content * 0.05)) return [];
  return top
    .map(([minute]) => minute)
    .sort((a, b) => a - b)
    .map((minute, i) => ({ label: `Q${i + 1}`, minute }));
}

export function quarterForSession(
  s: Pick<MeetingSession, "start">,
  quarters: QuarterSlot[],
  tz?: string,
): QuarterSlot | undefined {
  if (!quarters.length) return undefined;
  const m = localMinuteOfDay(s.start, tz);
  return m === undefined ? undefined : quarters.find((q) => q.minute === m);
}

// ---------- Live "Now / Next" ----------

export type MeetingPhase = "upcoming" | "live" | "past" | "undated";

export function meetingPhase(
  m: Pick<MeetingEvent, "startDate" | "endDate" | "timezone">,
  now: Date = new Date(),
): MeetingPhase {
  if (!m.startDate) return "undated";
  const today = dayKeyInZone(now.toISOString(), m.timezone) ?? now.toISOString().slice(0, 10);
  const start = m.startDate.slice(0, 10);
  const end = (m.endDate ?? m.startDate).slice(0, 10);
  if (today < start) return "upcoming";
  if (today > end) return "past";
  return "live";
}

/**
 * Default agenda day selection:
 * - Honor an explicit requestedDay ("all" or a valid day key).
 * - When the meeting is happening today (in its timezone) and today is one of the days, select today.
 * - When the meeting hasn't started yet (upcoming) or is already over (past), default to "all".
 */
export function defaultAgendaDay(
  meeting: Pick<MeetingEvent, "startDate" | "endDate" | "timezone">,
  days: readonly { day: string }[],
  requestedDay?: string,
  now: Date = new Date(),
): string {
  if (requestedDay === "all") return "all";
  if (requestedDay && days.some((d) => d.day === requestedDay)) return requestedDay;
  if (meetingPhase(meeting, now) === "live") {
    const todayKey = dayKeyInZone(now.toISOString(), meeting.timezone);
    if (todayKey && days.some((d) => d.day === todayKey)) return todayKey;
  }
  return "all";
}

export function nowAndNext(
  sessions: MeetingSession[],
  now: Date = new Date(),
): { current: MeetingSession[]; next: MeetingSession[] } {
  const t = now.getTime();
  const content = sessions.filter((s) => s.start && s.status !== "cancelled" && !isLogisticsSession(s));
  const current = content.filter((s) => {
    const a = new Date(s.start!).getTime();
    const b = s.end ? new Date(s.end).getTime() : a + (s.minutesDuration ?? 60) * 60000;
    return a <= t && t < b && b - a <= 6 * 3600000;
  });
  const upcoming = content
    .filter((s) => new Date(s.start!).getTime() > t)
    .sort(compareSessions);
  const firstStart = upcoming[0]?.start;
  const next = firstStart ? upcoming.filter((s) => s.start === firstStart) : [];
  return { current: current.sort(compareSessions), next };
}

/** The most recent or upcoming entry for the directory's lead line. */
export function featuredMeeting(
  entries: MeetingDirectoryEntry[],
  now: Date = new Date(),
): { entry: MeetingDirectoryEntry; phase: MeetingPhase } | undefined {
  const dated = entries.filter((e) => e.meeting.startDate);
  const live = dated.find((e) => meetingPhase(e.meeting, now) === "live");
  if (live) return { entry: live, phase: "live" };
  const upcoming = dated
    .filter((e) => meetingPhase(e.meeting, now) === "upcoming")
    .sort((a, b) => a.meeting.startDate!.localeCompare(b.meeting.startDate!));
  if (upcoming[0]) return { entry: upcoming[0], phase: "upcoming" };
  const past = dated.sort((a, b) => b.meeting.startDate!.localeCompare(a.meeting.startDate!));
  return past[0] ? { entry: past[0], phase: "past" } : undefined;
}

// ---------- iCalendar (.ics) ----------
// Shares RFC 5545 escaping, UTC formatting, and O(L) octet folding with src/calendar/ical.ts.

export function icsEscape(text: string): string {
  return escapeIcsText(text);
}

export function icsUtc(iso: string): string | undefined {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : formatIcsUtc(t);
}

/** Fold content lines at 75 octets (RFC 5545 §3.1) in O(L) without splitting UTF-8 sequences. */
export function foldIcsLine(line: string): string {
  return fold(line);
}

type IcsSession = Pick<MeetingSession, "id" | "title" | "start" | "end" | "minutesDuration" | "descriptionMarkdown" | "status">;

function sessionEndIso(session: Pick<MeetingSession, "start" | "end" | "minutesDuration">): string | undefined {
  if (!session.start) return undefined;
  return session.end ?? new Date(new Date(session.start).getTime() + (session.minutesDuration ?? 60) * 60000).toISOString();
}

function icsEvent(
  session: IcsSession,
  meetingTitle: string,
  stamp: string | undefined,
  location?: string,
  url?: string,
): string[] | undefined {
  if (!session.start) return undefined;
  const start = icsUtc(session.start);
  const end = icsUtc(sessionEndIso(session)!);
  if (!start || !end) return undefined;
  const safeUrl = sanitizeIcsUri(url);
  const desc = [meetingTitle, safeUrl, session.descriptionMarkdown ? normalizeProse(session.descriptionMarkdown).replace(/ {2}\n/g, "\n") : ""]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, 4000);
  return [
    "BEGIN:VEVENT",
    // Same UID for the single-session and My agenda exports, so re-importing updates instead of duplicating.
    `UID:${icsEscape(session.id)}@stoke-meetings`,
    `DTSTAMP:${stamp ?? start}`,
    `DTSTART:${start}`,
    `DTEND:${end}`,
    `SUMMARY:${icsEscape(session.title)}`,
    ...(location ? [`LOCATION:${icsEscape(location)}`] : []),
    ...(desc ? [`DESCRIPTION:${icsEscape(desc)}`] : []),
    ...(safeUrl ? [`URL:${safeUrl}`] : []),
    ...(session.status === "cancelled" ? ["STATUS:CANCELLED"] : []),
    "END:VEVENT",
  ];
}

function icsCalendar(events: string[][], name?: string): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Stoke//Meetings//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    ...(name ? [`X-WR-CALNAME:${icsEscape(name)}`] : []),
    ...events.flat(),
    "END:VCALENDAR",
  ];
  return lines.map(foldIcsLine).join("\r\n") + "\r\n";
}

export function buildSessionIcs(opts: {
  session: IcsSession;
  meetingTitle: string;
  location?: string;
  url?: string;
  now?: Date;
}): string | undefined {
  const ev = icsEvent(opts.session, opts.meetingTitle, icsUtc((opts.now ?? new Date()).toISOString()), opts.location, opts.url);
  return ev ? icsCalendar([ev]) : undefined;
}

/** One VCALENDAR with a VEVENT per planned session (sessions without a start are skipped). */
export function buildAgendaIcs(opts: {
  sessions: IcsSession[];
  meetingTitle: string;
  location?: (s: IcsSession) => string | undefined;
  url?: (s: IcsSession) => string | undefined;
  now?: Date;
}): string | undefined {
  const stamp = icsUtc((opts.now ?? new Date()).toISOString());
  const events = [...opts.sessions]
    .sort((a, b) => (a.start ?? "").localeCompare(b.start ?? "") || a.id.localeCompare(b.id))
    .map((s) => icsEvent(s, opts.meetingTitle, stamp, opts.location?.(s), opts.url?.(s)))
    .filter((e): e is string[] => Boolean(e));
  return events.length ? icsCalendar(events, `${opts.meetingTitle}: my agenda`) : undefined;
}

// ---------- My agenda: overlaps ----------

/**
 * For each planned session, the other planned sessions it overlaps in time.
 * Touching edges (one ends as the next starts) are not overlaps; cancelled
 * sessions and sessions without a start never conflict.
 */
export function findOverlaps(
  sessions: Pick<MeetingSession, "id" | "start" | "end" | "minutesDuration" | "status">[],
): Map<string, string[]> {
  const spans = sessions
    .filter((s) => s.start && s.status !== "cancelled")
    .map((s) => ({ id: s.id, a: Date.parse(s.start!), b: Date.parse(sessionEndIso(s)!) }))
    .filter((x) => Number.isFinite(x.a) && Number.isFinite(x.b))
    .sort((x, y) => x.a - y.a || x.id.localeCompare(y.id));
  const out = new Map<string, string[]>();
  const add = (k: string, v: string) => out.set(k, [...(out.get(k) ?? []), v]);
  for (let i = 0; i < spans.length; i++) {
    for (let j = i + 1; j < spans.length && spans[j].a < spans[i].b; j++) {
      if (spans[j].b > spans[i].a && spans[i].b > spans[j].a) {
        add(spans[i].id, spans[j].id);
        add(spans[j].id, spans[i].id);
      }
    }
  }
  return out;
}

export function icsFileName(title: string): string {
  const base = title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "session";
  return `${base}.ics`;
}

// ---------- Venue & Place Display ----------

function normPlace(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * The venue as at most three distinct lines: a name, a street address, and a city.
 * Whova often repeats the address as the name and the city inside the address.
 */
export function venueLines(venue?: Pick<VenueLocation, "name" | "addressText" | "city">): {
  name?: string;
  address?: string;
  city?: string;
} {
  if (!venue) return {};
  const name = venue.name?.trim() || undefined;
  const address = venue.addressText?.trim() || undefined;
  const city = venue.city?.trim() || undefined;
  const seen: string[] = [];
  const fresh = (v?: string) => {
    if (!v) return undefined;
    const n = normPlace(v);
    if (!n || seen.some((s) => s.includes(n))) return undefined;
    seen.push(n);
    return v;
  };
  return { name: fresh(name), address: fresh(address), city: fresh(city) };
}

/** A short "where" for lists: the city, "Online" for virtual events, or the venue name. */
export function meetingPlaceLabel(
  meeting: Pick<MeetingEvent, "mode" | "title">,
  venue?: Pick<VenueLocation, "name" | "city" | "addressText">,
): string {
  if (meeting.mode === "virtual") return "Online";
  const city = venue?.city?.trim();
  if (city) return city;
  const name = venue?.name?.trim();
  if (!name || normPlace(name).includes(normPlace(meeting.title))) return "";
  return name.length > 40 ? `${name.slice(0, 38)}…` : name;
}

// ---------- Floormap Numbering ----------

/** Number pinned rooms in reading order (top-to-bottom, then left-to-right, in 6% bands). */
export function numberPins(pins: ProjectedPin[]): Map<string, number> {
  const ordered = [...pins].sort((a, b) => {
    const ba = Math.floor(a.topPct / 6);
    const bb = Math.floor(b.topPct / 6);
    return ba - bb || a.leftPct - b.leftPct || a.room.name.localeCompare(b.room.name);
  });
  return new Map(ordered.map((p, i) => [p.room.id, i + 1]));
}

/**
 * Push markers apart so no two sit closer than `minGap` percent (x measured in
 * width-percent, y scaled by `aspect` = width / height). Deterministic and bounded.
 */
export function spreadPins(pins: ProjectedPin[], minGap = 2.6, aspect = 1.6): ProjectedPin[] {
  const pts = pins.map((p) => ({ ...p, leftPct: clamp(p.leftPct, 2, 98), topPct: clamp(p.topPct, 2, 98) }));
  for (let iter = 0; iter < 40; iter++) {
    let moved = false;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const a = pts[i];
        const b = pts[j];
        let dx = b.leftPct - a.leftPct;
        let dy = (b.topPct - a.topPct) / aspect;
        let dist = Math.hypot(dx, dy);
        if (dist >= minGap) continue;
        if (dist < 1e-6) {
          dx = 1;
          dy = 0;
          dist = 1;
        }
        const push = (minGap - dist) / 2;
        const ux = dx / dist;
        const uy = dy / dist;
        a.leftPct = clamp(a.leftPct - ux * push, 2, 98);
        a.topPct = clamp(a.topPct - uy * push * aspect, 2, 98);
        b.leftPct = clamp(b.leftPct + ux * push, 2, 98);
        b.topPct = clamp(b.topPct + uy * push * aspect, 2, 98);
        moved = true;
      }
    }
    if (!moved) break;
  }
  return pts;
}

// ---------- Materials ----------

export function isFloorPlanTitle(title: string): boolean {
  return /\bfloor\s*(plan|map)s?\b|\bvenue\s*map\b/i.test(title);
}

export type MaterialGroup = "slides" | "recordings" | "documents" | "venue";

/** Honest grouping: floor plans belong with the venue, whatever Whova typed them as. */
export function materialGroup(m: Pick<ClientMaterial, "kind" | "title">): MaterialGroup {
  if (m.kind === "floormap" || isFloorPlanTitle(m.title)) return "venue";
  if (m.kind === "video-recording") return "recordings";
  if (m.kind === "slide-deck") return "slides";
  return "documents";
}

export function friendlyContentType(ct?: string): string {
  if (!ct) return "";
  if (ct === "application/pdf") return "PDF";
  if (ct.includes("presentationml") || ct.includes("powerpoint")) return "PowerPoint";
  if (ct.includes("wordprocessingml") || ct.includes("msword")) return "Word";
  if (ct.includes("spreadsheet") || ct.includes("excel")) return "Spreadsheet";
  if (ct.startsWith("image/")) return ct.slice(6).toUpperCase();
  return ct;
}

// ---------- Prose & Community ----------

/**
 * Prepare imported plain text for Stoke's Markdown renderer: drop Whova's
 * non-breaking indentation, collapse runs of blank lines, and keep single
 * line breaks as hard breaks (marked would otherwise join them).
 */
export function normalizeProse(text: string): string {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) =>
      l
        .replace(/^[ \t\u00a0]+(?=\S)/, (lead, offset, line: string) =>
          lead.includes("\u00a0") || (lead.length >= 4 && !/^\s*([-*+]|\d+[.)])\s/.test(line)) ? "" : lead)
        .replace(/[ \t\u00a0]+$/, ""));
  const joined = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  // Single newline between two non-empty, non-list, non-fence lines → hard break.
  return joined.replace(/([^\n])\n(?!\n|\s*([-*+]|\d+[.)])\s|```|>|#|\|)/g, "$1  \n");
}

/** Organizer posts arrive signed with the event's own title; show them as "Organizers". */
/** The organizers' announcement topic(s) on a meeting's community board. */
export function isAnnouncementTopic(t: { topicType?: string; title: string }): boolean {
  return t.topicType === "announcement" || /\bannouncements?\b/i.test(t.title);
}

export function communityAuthorLabel(senderName: string | undefined, meetingTitle: string): string {
  const name = senderName?.trim();
  if (!name) return "Participant";
  if (normPlace(name) === normPlace(meetingTitle)) return "Organizers";
  return name;
}

// ---------- Agenda URL State ----------

export interface AgendaParams {
  day?: string;
  tracks: string[];
  room?: string;
  q?: string;
  logistics: boolean;
  /** Show only the sessions on the viewer's own agenda. */
  mine: boolean;
}

export function parseAgendaParams(search: string): AgendaParams {
  const p = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const tracks = (p.get("tracks") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  return {
    ...(p.get("day") ? { day: p.get("day")! } : {}),
    tracks: [...new Set(tracks)],
    ...(p.get("room") ? { room: p.get("room")! } : {}),
    ...(p.get("q") ? { q: p.get("q")! } : {}),
    logistics: p.get("logistics") !== "hide",
    mine: p.get("mine") === "1",
  };
}

export function agendaUrl(eventId: string, params: Partial<AgendaParams>): string {
  const p = new URLSearchParams();
  if (params.day) p.set("day", params.day);
  if (params.tracks?.length) p.set("tracks", params.tracks.join(","));
  if (params.room) p.set("room", params.room);
  if (params.q) p.set("q", params.q);
  if (params.logistics === false) p.set("logistics", "hide");
  if (params.mine) p.set("mine", "1");
  const qs = p.toString();
  return `${meetingUrl(eventId)}${qs ? `?${qs}` : ""}`;
}

/** Other sessions at the same meeting that share the session's primary track. */
export function relatedTrackSessions(
  session: MeetingSession,
  sessions: MeetingSession[],
  limit = 8,
): { track?: SessionTrackLike; sessions: MeetingSession[] } {
  const track = primaryTrack(session.tracks.filter((t) => !isLogisticsName(t.name)));
  if (!track) return { sessions: [] };
  const list = sessions
    .filter((s) => s.id !== session.id && s.tracks.some((t) => t.id === track.id))
    .sort(compareSessions)
    .slice(0, limit);
  return { track, sessions: list };
}

type SessionTrackLike = { id: string; name: string };

// ---------- Directory URL State ----------

export function parseArchiveParams(search: string): { q: string; kind: MeetingKind | "all" } {
  const p = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const kind = p.get("kind");
  return {
    q: p.get("q") ?? "",
    kind: kind === "wgm" || kind === "connectathon" || kind === "devdays" ? kind : "all",
  };
}

export function archiveUrl(params: { q?: string; kind?: MeetingKind | "all" }): string {
  const p = new URLSearchParams();
  if (params.q?.trim()) p.set("q", params.q.trim());
  if (params.kind && params.kind !== "all") p.set("kind", params.kind);
  const qs = p.toString();
  return `/meetings${qs ? `?${qs}` : ""}`;
}

/** A compact date like "Sep 22, 2026" in the meeting zone. */
export function formatShortDate(iso?: string, tz?: string): string {
  const day = dayKeyInZone(iso, tz);
  return day ? formatDateRange(day) : "";
}
