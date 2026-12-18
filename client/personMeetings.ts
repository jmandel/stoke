// Pure FHIR R4 loaders for a person's Meetings & Talks history on client/Person.tsx,
// plus direct Practitioner/<id> fallback for whova-private attendees on woodear.

import { ApiError, collectPages, read } from "./api";
import {
  CS_APPOINTMENT_TYPE,
  CS_MEETING_COMMUNICATION,
  CS_MEETING_LIST,
  MEETING_APPOINTMENT_CODE,
  MEETING_EXT,
  SYS_WHOVA_EVENT,
  fromMeetingCommunication,
  fromSessionAppointment,
  type MeetingCommunication,
  type MeetingSession,
} from "../src/meetings/model";

export interface PersonFallbackProfile {
  id: string;
  name: string;
  title?: string;
  affiliation?: string;
  location?: string;
  isWhovaPrivate: boolean;
}

export interface PersonMeetingSessionGroup {
  first: MeetingSession;
  count: number;
}

export interface PersonMeetingEntry {
  eventId: string;
  meetingId: string;
  title: string;
  date?: string;
  attended: boolean;
  spoke: boolean;
  sessions: MeetingSession[];
  sessionGroups: PersonMeetingSessionGroup[];
}

export interface PersonMeetingsData {
  meetings: PersonMeetingEntry[];
  posts: MeetingCommunication[];
  attendedCount: number;
  spokeCount: number;
  totalSessions: number;
}

type Getter = (path: string, signal: AbortSignal) => Promise<any>;

function subString(parent: any, url: string): string | undefined {
  const val = parent?.extension?.find((e: any) => e?.url === url)?.valueString;
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

export function parsePractitionerFallback(r: any, id: string): PersonFallbackProfile | null {
  if (r?.resourceType !== "Practitioner" || r.id !== id) return null;
  const name = (r.name ?? [])
    .map((n: any) => (typeof n?.text === "string" ? n.text.trim() : [n?.given?.join(" "), n?.family].filter(Boolean).join(" ").trim()))
    .find(Boolean);
  if (!name) return null;
  const meta = (r.extension ?? []).find((e: any) => e?.url === MEETING_EXT.personMeta);
  const title = subString(meta, "title");
  const affiliation = subString(meta, "affiliation");
  const location = subString(meta, "location");
  return {
    id,
    name,
    ...(title ? { title } : {}),
    ...(affiliation ? { affiliation } : {}),
    ...(location ? { location } : {}),
    isWhovaPrivate: id.startsWith("whova-p-"),
  };
}

export async function loadPractitionerFallback(
  id: string,
  signal: AbortSignal,
  get: Getter = read,
): Promise<PersonFallbackProfile | null> {
  try {
    const raw = await get(`Practitioner/${encodeURIComponent(id)}`, signal);
    return parsePractitionerFallback(raw, id);
  } catch (e) {
    if (e instanceof ApiError && [401, 403, 404, 410].includes(e.status)) return null;
    throw e;
  }
}

function cleanRosterTitle(title: string | undefined, eventId: string): string {
  const raw = (title ?? "").trim();
  if (!raw) return eventId;
  return raw.replace(/\s+[—–-]\s+(?:Speakers|Attendees)$/i, "").trim() || raw;
}

export function parseRosterSummary(r: any): {
  eventId: string;
  meetingId: string;
  title: string;
  date?: string;
  kind: "speakers" | "attendees";
} | null {
  if (r?.resourceType !== "List") return null;
  const code = r.code?.coding?.find((c: any) => c?.system === CS_MEETING_LIST)?.code;
  if (code !== "meeting-speakers" && code !== "meeting-attendees") return null;
  const meetingRef: string | undefined = (r.extension ?? []).find((e: any) => e?.url === MEETING_EXT.meeting)?.valueReference?.reference;
  if (!meetingRef?.startsWith("Basic/")) return null;
  const meetingId = meetingRef.slice("Basic/".length);
  const eventId =
    r.identifier?.find((i: any) => i?.system === SYS_WHOVA_EVENT)?.value ??
    (meetingId.startsWith("whova-ev-") ? meetingId.slice("whova-ev-".length) : "");
  if (!eventId) return null;
  const date = typeof r.date === "string" && r.date.trim() ? r.date.trim().slice(0, 10) : undefined;
  return {
    eventId,
    meetingId,
    title: cleanRosterTitle(r.title, eventId),
    ...(date ? { date } : {}),
    kind: code === "meeting-speakers" ? "speakers" : "attendees",
  };
}

export function buildPersonMeetings(
  listResources: readonly any[],
  appointmentResources: readonly any[],
  commResources: readonly any[],
): PersonMeetingsData {
  const byEvent = new Map<string, PersonMeetingEntry>();

  const ensureMeeting = (eventId: string, meetingId: string, title?: string, date?: string): PersonMeetingEntry => {
    let row = byEvent.get(eventId);
    if (!row) {
      row = {
        eventId,
        meetingId,
        title: title || eventId,
        date,
        attended: false,
        spoke: false,
        sessions: [],
        sessionGroups: [],
      };
      byEvent.set(eventId, row);
    } else {
      if (title && row.title === row.eventId) row.title = title;
      if (date && !row.date) row.date = date;
    }
    return row;
  };

  for (const r of listResources) {
    const summary = parseRosterSummary(r);
    if (!summary) continue;
    const row = ensureMeeting(summary.eventId, summary.meetingId, summary.title, summary.date);
    if (summary.kind === "attendees") row.attended = true;
    if (summary.kind === "speakers") row.spoke = true;
  }

  const seenSessions = new Set<string>();
  for (const r of appointmentResources) {
    const s = fromSessionAppointment(r);
    if (!s || seenSessions.has(s.id)) continue;
    seenSessions.add(s.id);
    const date = s.start?.slice(0, 10);
    const row = ensureMeeting(s.eventId, s.meetingId, undefined, date);
    row.spoke = true;
    row.sessions.push(s);
  }

  let totalSessions = 0;
  for (const row of byEvent.values()) {
    row.sessions.sort((a, b) => (a.start ?? "").localeCompare(b.start ?? "") || a.title.localeCompare(b.title));
    totalSessions += row.sessions.length;
    const groups: PersonMeetingSessionGroup[] = [];
    for (const s of row.sessions) {
      const hit = groups.find((g) => g.first.title === s.title);
      if (hit) hit.count += 1;
      else groups.push({ first: s, count: 1 });
    }
    row.sessionGroups = groups;
  }

  const meetings = [...byEvent.values()].sort(
    (a, b) => (b.date ?? "").localeCompare(a.date ?? "") || a.title.localeCompare(b.title),
  );

  const seenPosts = new Set<string>();
  const posts: MeetingCommunication[] = [];
  for (const r of commResources) {
    const c = fromMeetingCommunication(r);
    if (!c || seenPosts.has(c.id)) continue;
    seenPosts.add(c.id);
    posts.push(c);
  }
  posts.sort((a, b) => (b.sent ?? "").localeCompare(a.sent ?? ""));

  return {
    meetings,
    posts,
    attendedCount: meetings.filter((m) => m.attended).length,
    spokeCount: meetings.filter((m) => m.spoke).length,
    totalSessions,
  };
}

export const PERSON_APPOINTMENT_ELEMENTS =
  "id,identifier,status,serviceCategory,serviceType,appointmentType,description,supportingInformation,start,end,minutesDuration,participant";

function isRestricted(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 401 || e.status === 403);
}

export async function loadPersonMeetings(
  id: string,
  signal: AbortSignal,
  get: Getter = read,
): Promise<PersonMeetingsData> {
  const ref = encodeURIComponent(`Practitioner/${id}`);
  const listCodes = encodeURIComponent(`${CS_MEETING_LIST}|meeting-speakers,${CS_MEETING_LIST}|meeting-attendees`);
  const apptType = encodeURIComponent(`${CS_APPOINTMENT_TYPE}|${MEETING_APPOINTMENT_CODE}`);
  const commCats = encodeURIComponent(
    [
      `${CS_MEETING_COMMUNICATION}|meeting-qa`,
      `${CS_MEETING_COMMUNICATION}|meeting-session-comment`,
      `${CS_MEETING_COMMUNICATION}|meeting-community`,
    ].join(","),
  );
  const origin = typeof location !== "undefined" ? location.origin : "http://localhost";
  const fetchAll = (path: string) => collectPages<any>(path, (p) => get(p, signal), origin);

  const allowRestricted = async <T>(p: Promise<T>, empty: T): Promise<T> => {
    try {
      return await p;
    } catch (e) {
      if (isRestricted(e)) return empty;
      throw e;
    }
  };

  const [lists, appts, commsBundle] = await Promise.all([
    allowRestricted(
      fetchAll(
        `List?item=${ref}&code=${listCodes}&_sort=-date&_elements=id,title,code,date,identifier,extension&_count=200`,
      ),
      [],
    ),
    allowRestricted(
      fetchAll(
        `Appointment?practitioner=${ref}&appointment-type=${apptType}&_sort=-date&_elements=${PERSON_APPOINTMENT_ELEMENTS}&_count=200`,
      ),
      [],
    ),
    allowRestricted(
      get(`Communication?sender=${ref}&category=${commCats}&_sort=-sent&_count=20`, signal),
      { entry: [] },
    ),
  ]);

  if (signal.aborted) throw new DOMException("Aborted", "AbortError");

  const comms = Array.isArray(commsBundle?.entry)
    ? commsBundle.entry.map((e: any) => e?.resource).filter(Boolean)
    : [];

  return buildPersonMeetings(lists, appts, comms);
}

export function meetingPostLink(post: MeetingCommunication): string {
  const ev = encodeURIComponent(post.eventId);
  if (post.partOfRef.startsWith("Appointment/")) {
    const apptId = post.partOfRef.slice("Appointment/".length);
    return `/meetings/${ev}/sessions/${encodeURIComponent(apptId)}`;
  }
  return `/meetings/${ev}/discussion`;
}
