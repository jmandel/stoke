// Pure /fhir R4 data loaders for Stoke Meetings (/meetings).
// Reuses Stoke's client/api.ts (read, all, ApiError) and src/meetings/model.ts parsers.

import { all, ApiError, read, request } from "../api";
import { CS_KIND } from "../../src/model";
import {
  attendeesListId,
  CS_MEETING_MATERIAL,
  fromMeetingAffiliation,
  fromMeetingBasic,
  fromMeetingCommunication,
  fromPhotoMedia,
  fromPollQuestionnaire,
  fromRoomLocation,
  fromRosterList,
  fromSessionAppointment,
  fromTopicBasic,
  fromVenueLocation,
  MEETING_BASIC_CODE,
  MEETING_TOPIC_CODE,
  parseMaterialDocumentReference,
  speakersListId,
  SYS_WHOVA_EVENT,
  SYS_WHOVA_POLL,
  type MeetingAffiliation,
  type MeetingCommunication,
  type MeetingEvent,
  type MeetingPhoto,
  type MeetingPoll,
  type MeetingRoster,
  type MeetingSession,
  type MeetingTopic,
  type RoomLocation,
  type VenueLocation,
} from "../../src/meetings/model";
import {
  isAnnouncementTopic,
  isLocalBinaryUrl,
  isMetadataOnlyMaterial,
  resolveMeetingResourceId,
  resolveSessionAppointmentId,
  type ClientMaterial,
  type MeetingDirectoryEntry,
} from "./helpers";

export type OptionalResult<T> =
  | { status: "ok"; data: T }
  | { status: "restricted" }
  | { status: "unavailable" };

export function isRestrictedError(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 401 || e.status === 403);
}

export function isNotFoundError(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 404 || e.status === 410);
}

export const AGENDA_APPOINTMENT_ELEMENTS =
  "id,identifier,status,serviceCategory,serviceType,appointmentType,description,supportingInformation,start,end,minutesDuration,participant,extension";

/**
 * Parse a DocumentReference representing a meeting material, supporting both
 * binary-backed resources and metadata-only records (where `attachment.url` may be
 * omitted for older meetings beyond `slideBlobsMaxMeetings`) as well as multi-session
 * `context.related` references.
 */
export function parseClientMaterial(r: any): ClientMaterial | null {
  const parsed = parseMaterialDocumentReference(r);
  if (!parsed) return null;
  const hasLocalBlob = isLocalBinaryUrl(parsed.url);
  return {
    ...parsed,
    hasLocalBlob,
    metadataOnly: isMetadataOnlyMaterial({ kind: parsed.kind, url: parsed.url }),
  };
}

let cachedMeetingCounts: Record<string, MeetingCounts> | undefined;

/**
 * 1. Meetings Directory (/meetings)
 * Hydrates from SSR boot data when available, otherwise fetches compact /api/meetings (~8 KB)
 * with fallback to FHIR Basic?code=meeting.
 */
export async function fetchMeetingsDirectory(signal?: AbortSignal): Promise<MeetingDirectoryEntry[]> {
  const ssr = (globalThis as any).__stokeSsr;
  if (ssr?.meetings?.entries && Array.isArray(ssr.meetings.entries)) {
    const { entries, counts } = ssr.meetings;
    delete ssr.meetings;
    if (counts && typeof counts === "object") cachedMeetingCounts = counts;
    return entries as MeetingDirectoryEntry[];
  }
  try {
    const data = await request<{ entries?: MeetingDirectoryEntry[]; counts?: Record<string, MeetingCounts> }>(
      "GET",
      "/api/meetings",
      undefined,
      {},
      signal,
    );
    if (data && Array.isArray(data.entries)) {
      if (data.counts && typeof data.counts === "object") cachedMeetingCounts = data.counts;
      return data.entries;
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    if (!(e instanceof ApiError) || ![404, 405, 501].includes(e.status)) {
      // Fallback to FHIR search if /api/meetings is unavailable (e.g. unit test mocks).
    }
  }
  const code = encodeURIComponent(`${CS_KIND}|${MEETING_BASIC_CODE}`);
  const resources = await all<any>(
    `Basic?code=${code}&_sort=-meeting-date&_include=Basic:subject&_count=100`,
    signal,
  );
  const venuesById = new Map<string, VenueLocation>();
  const meetings: MeetingEvent[] = [];
  for (const r of resources) {
    if (r?.resourceType === "Location") {
      const v = fromVenueLocation(r);
      if (v) venuesById.set(v.id, v);
    } else if (r?.resourceType === "Basic") {
      const m = fromMeetingBasic(r);
      if (m) meetings.push(m);
    }
  }
  return meetings.map((meeting) => ({
    meeting,
    venue: meeting.venueLocationId ? venuesById.get(meeting.venueLocationId) : undefined,
  }));
}

/**
 * 2. Meeting Event Header + Venue Location (fetched in 1 round-trip via _include=Basic:subject)
 */
export async function fetchMeetingEvent(
  eventParam: string,
  signal?: AbortSignal,
): Promise<MeetingDirectoryEntry | null> {
  const ssr = (globalThis as any).__stokeSsr;
  if (ssr?.meetingEvent && ssr.meetingEvent.param === eventParam && ssr.meetingEvent.entry) {
    const entry = ssr.meetingEvent.entry as MeetingDirectoryEntry;
    delete ssr.meetingEvent;
    return entry;
  }
  const resourceId = resolveMeetingResourceId(eventParam);
  let meeting: MeetingEvent | null = null;
  let venue: VenueLocation | undefined;

  const extractBundle = (resources: any[]) => {
    for (const r of resources) {
      if (r?.resourceType === "Basic" && !meeting) meeting = fromMeetingBasic(r);
      if (r?.resourceType === "Location" && !venue) venue = fromVenueLocation(r) ?? undefined;
    }
  };

  const byIdRes = await read<any>(`Basic?_id=${encodeURIComponent(resourceId)}&_include=Basic:subject&_count=1`, signal).catch((e) => {
    if (isNotFoundError(e)) return null;
    throw e;
  });
  if (byIdRes) {
    extractBundle((byIdRes?.entry ?? []).map((e: any) => e?.resource).filter(Boolean));
  }
  if (!meeting) {
    const code = encodeURIComponent(`${CS_KIND}|${MEETING_BASIC_CODE}`);
    const ident = encodeURIComponent(`${SYS_WHOVA_EVENT}|${eventParam}`);
    const byIdentRes = await all<any>(`Basic?code=${code}&identifier=${ident}&_include=Basic:subject&_count=10`, signal).catch((e) => {
      if (isNotFoundError(e)) return [] as any[];
      throw e;
    });
    if (byIdentRes.length) extractBundle(byIdentRes);
  }

  if (!meeting) return null;

  const found: MeetingEvent = meeting;
  if (!venue && found.venueLocationId) {
    try {
      const loc = await read<any>(`Location/${encodeURIComponent(found.venueLocationId)}`, signal);
      venue = fromVenueLocation(loc) ?? undefined;
    } catch (e) {
      if (!isNotFoundError(e) && !isRestrictedError(e)) throw e;
    }
  }

  return { meeting: found, venue };
}

/**
 * 3. Agenda: Sessions + Included Room Locations (paginates automatically via `next` link).
 * Uses _elements to omit Appointment.text narrative and Appointment.comment (loaded on SessionView).
 */
export async function fetchMeetingAgenda(
  meetingId: string,
  signal?: AbortSignal,
): Promise<{ sessions: MeetingSession[]; roomsById: Map<string, RoomLocation> }> {
  const resources = await all<any>(
    `Appointment?supporting-info=${encodeURIComponent(`Basic/${meetingId}`)}&_sort=date&_include=Appointment:location&_elements=${AGENDA_APPOINTMENT_ELEMENTS}&_count=200`,
    signal,
  );
  const sessions: MeetingSession[] = [];
  const roomsById = new Map<string, RoomLocation>();
  const seenSessions = new Set<string>();
  for (const r of resources) {
    if (r?.resourceType === "Appointment") {
      const s = fromSessionAppointment(r);
      if (s && !seenSessions.has(s.id)) {
        seenSessions.add(s.id);
        sessions.push(s);
      }
    } else if (r?.resourceType === "Location") {
      const room = fromRoomLocation(r);
      if (room) roomsById.set(room.id, room);
    }
  }
  return { sessions, roomsById };
}

/**
 * 4. Materials (Slide Decks, Handouts, Playable Recordings, Floormaps) for a Meeting
 * GET /fhir/DocumentReference?related=Basic/whova-ev-<id>&_count=200
 */
export async function fetchMeetingMaterials(
  meetingId: string,
  signal?: AbortSignal,
): Promise<ClientMaterial[]> {
  const resources = await all<any>(
    `DocumentReference?related=${encodeURIComponent(`Basic/${meetingId}`)}&_count=200`,
    signal,
  );
  const seen = new Set<string>();
  const out: ClientMaterial[] = [];
  for (const r of resources) {
    const m = parseClientMaterial(r);
    if (m && !seen.has(m.id)) {
      seen.add(m.id);
      out.push(m);
    }
  }
  return out;
}

/**
 * 5. Session Detail Bundle: Appointment + Room + Attached Materials + Q&A/Comments + Polls
 */
export interface SessionDetailData {
  session: MeetingSession;
  room?: RoomLocation;
  materials: ClientMaterial[];
  qa: MeetingCommunication[];
  comments: MeetingCommunication[];
  communicationsRestricted: boolean;
  polls: MeetingPoll[];
}

export async function fetchSessionDetail(
  eventId: string,
  sessionParam: string,
  signal?: AbortSignal,
): Promise<SessionDetailData | null> {
  const appointmentId = resolveSessionAppointmentId(eventId, sessionParam);
  let session: MeetingSession | null = null;
  try {
    const raw = await read<any>(`Appointment/${encodeURIComponent(appointmentId)}`, signal);
    session = fromSessionAppointment(raw);
  } catch (e) {
    if (!isNotFoundError(e)) throw e;
  }
  if (!session) return null;

  const sessionRef = `Appointment/${session.id}`;
  const [roomRes, matRes, commRes, pollRes] = await Promise.allSettled([
    session.roomLocationId
      ? read<any>(`Location/${encodeURIComponent(session.roomLocationId)}`, signal)
      : Promise.resolve(null),
    all<any>(`DocumentReference?related=${encodeURIComponent(sessionRef)}&_count=100`, signal),
    all<any>(`Communication?part-of=${encodeURIComponent(sessionRef)}&_sort=sent&_count=200`, signal),
    fetchSessionPolls(session.meetingId, sessionRef, signal),
  ]);

  const room =
    roomRes.status === "fulfilled" && roomRes.value ? fromRoomLocation(roomRes.value) ?? undefined : undefined;

  const materials: ClientMaterial[] = [];
  if (matRes.status === "fulfilled") {
    const seen = new Set<string>();
    for (const r of matRes.value) {
      const m = parseClientMaterial(r);
      if (m && !seen.has(m.id)) {
        seen.add(m.id);
        materials.push(m);
      }
    }
  }

  let communicationsRestricted = false;
  const qa: MeetingCommunication[] = [];
  const comments: MeetingCommunication[] = [];
  if (commRes.status === "fulfilled") {
    for (const r of commRes.value) {
      const c = fromMeetingCommunication(r);
      if (!c) continue;
      if (c.kind === "meeting-qa") qa.push(c);
      else if (c.kind === "meeting-session-comment") comments.push(c);
    }
  } else if (isRestrictedError(commRes.reason)) {
    communicationsRestricted = true;
  }

  const polls =
    pollRes.status === "fulfilled" && pollRes.value.status === "ok"
      ? pollRes.value.data.filter((p) => p.subjectRef === sessionRef)
      : [];

  return {
    session,
    room,
    materials,
    qa,
    comments,
    communicationsRestricted,
    polls,
  };
}

/**
 * 6. Speaker & Attendee Rosters
 * GET /fhir/List/whova-speakers-<id> and /fhir/List/whova-attendees-<id>
 */
export async function fetchMeetingRoster(
  eventId: string,
  kind: "speakers" | "attendees",
  signal?: AbortSignal,
): Promise<OptionalResult<MeetingRoster>> {
  const id = kind === "speakers" ? speakersListId(eventId) : attendeesListId(eventId);
  try {
    const raw = await read<any>(`List/${encodeURIComponent(id)}`, signal);
    const parsed = fromRosterList(raw);
    return parsed ? { status: "ok", data: parsed } : { status: "unavailable" };
  } catch (e) {
    if (isRestrictedError(e)) return { status: "restricted" };
    if (isNotFoundError(e)) return { status: "unavailable" };
    throw e;
  }
}

/**
 * 7. Community Board Topics & Messages
 */
export async function fetchCommunityTopics(
  meetingId: string,
  signal?: AbortSignal,
): Promise<OptionalResult<MeetingTopic[]>> {
  const code = encodeURIComponent(`${CS_KIND}|${MEETING_TOPIC_CODE}`);
  try {
    const resources = await all<any>(
      `Basic?code=${code}&subject=${encodeURIComponent(`Basic/${meetingId}`)}&_count=100`,
      signal,
    );
    const topics = resources
      .map(fromTopicBasic)
      .filter((t): t is MeetingTopic => Boolean(t))
      .sort((a, b) => {
        if (Boolean(a.fromOrganizer) !== Boolean(b.fromOrganizer)) {
          return a.fromOrganizer ? -1 : 1;
        }
        return (b.lastActivity ?? b.created ?? "").localeCompare(a.lastActivity ?? a.created ?? "") ||
          a.title.localeCompare(b.title);
      });
    return { status: "ok", data: topics };
  } catch (e) {
    if (isRestrictedError(e)) return { status: "restricted" };
    if (isNotFoundError(e)) return { status: "unavailable" };
    throw e;
  }
}

export async function fetchTopicMessages(
  topicId: string,
  signal?: AbortSignal,
): Promise<OptionalResult<MeetingCommunication[]>> {
  try {
    const resources = await all<any>(
      `Communication?part-of=${encodeURIComponent(`Basic/${topicId}`)}&_sort=sent&_count=200`,
      signal,
    );
    const msgs = resources
      .map(fromMeetingCommunication)
      .filter((c): c is MeetingCommunication => Boolean(c));
    return { status: "ok", data: msgs };
  } catch (e) {
    if (isRestrictedError(e)) return { status: "restricted" };
    if (isNotFoundError(e)) return { status: "unavailable" };
    throw e;
  }
}

/**
 * 8. Event Photos & Photo Comments (woodear-only Media)
 */
export async function fetchMeetingPhotos(
  meetingId: string,
  signal?: AbortSignal,
): Promise<OptionalResult<MeetingPhoto[]>> {
  try {
    const resources = await all<any>(
      `Media?part-of=${encodeURIComponent(`Basic/${meetingId}`)}&_sort=-created&_count=200`,
      signal,
    );
    const photos = resources
      .map(fromPhotoMedia)
      .filter((p): p is MeetingPhoto => Boolean(p));
    return { status: "ok", data: photos };
  } catch (e) {
    if (isRestrictedError(e)) return { status: "restricted" };
    if (isNotFoundError(e)) return { status: "unavailable" };
    throw e;
  }
}

export async function fetchPhotoComments(
  photoId: string,
  signal?: AbortSignal,
): Promise<OptionalResult<MeetingCommunication[]>> {
  try {
    const resources = await all<any>(
      `Communication?part-of=${encodeURIComponent(`Media/${photoId}`)}&_sort=sent&_count=200`,
      signal,
    );
    const comments = resources
      .map(fromMeetingCommunication)
      .filter((c): c is MeetingCommunication => Boolean(c));
    return { status: "ok", data: comments };
  } catch (e) {
    if (isRestrictedError(e)) return { status: "restricted" };
    if (isNotFoundError(e)) return { status: "unavailable" };
    throw e;
  }
}

/**
 * 9. Venue Rooms
 */
export async function fetchVenueRooms(
  venueLocationId: string,
  signal?: AbortSignal,
): Promise<RoomLocation[]> {
  const resources = await all<any>(
    `Location?partof=${encodeURIComponent(`Location/${venueLocationId}`)}&_count=200`,
    signal,
  );
  return resources
    .map(fromRoomLocation)
    .filter((r): r is RoomLocation => Boolean(r))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 10. Exhibitors & Sponsors (OrganizationAffiliation) — filtered server-side by `meeting` SearchParameter.
 */
export async function fetchMeetingAffiliations(
  meetingId: string,
  signal?: AbortSignal,
  getAll: (path: string, signal?: AbortSignal) => Promise<any[]> = all,
): Promise<MeetingAffiliation[]> {
  let resources: any[];
  try {
    resources = await getAll(
      `OrganizationAffiliation?meeting=${encodeURIComponent(`Basic/${meetingId}`)}&active=true&_count=200`,
      signal,
    );
  } catch (e) {
    // Graceful fallback against older pre-gen-20 servers lacking OrganizationAffiliation.meeting
    if (e instanceof ApiError && e.status === 400) {
      resources = await getAll("OrganizationAffiliation?active=true&_count=200", signal);
    } else {
      throw e;
    }
  }
  return resources
    .map(fromMeetingAffiliation)
    .filter((a): a is MeetingAffiliation => Boolean(a && a.meetingId === meetingId))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "sponsor" ? -1 : 1;
      return (a.tier ?? "").localeCompare(b.tier ?? "") || a.organizationName.localeCompare(b.organizationName);
    });
}

/**
 * 11. Polls (Questionnaire) — filtered server-side by `meeting` and `poll-subject` SearchParameters.
 */
export async function fetchMeetingPolls(
  meetingId: string,
  signal?: AbortSignal,
  getAll: (path: string, signal?: AbortSignal) => Promise<any[]> = all,
): Promise<OptionalResult<MeetingPoll[]>> {
  try {
    let resources: any[];
    try {
      resources = await getAll(
        `Questionnaire?meeting=${encodeURIComponent(`Basic/${meetingId}`)}&_count=200`,
        signal,
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        const ident = encodeURIComponent(`${SYS_WHOVA_POLL}|`);
        resources = await getAll(`Questionnaire?identifier=${ident}&_count=200`, signal);
      } else {
        throw e;
      }
    }
    const polls = resources
      .map(fromPollQuestionnaire)
      .filter((p): p is MeetingPoll => Boolean(p && p.meetingId === meetingId));
    return { status: "ok", data: polls };
  } catch (e) {
    if (isRestrictedError(e)) return { status: "restricted" };
    if (isNotFoundError(e)) return { status: "unavailable" };
    throw e;
  }
}

export async function fetchSessionPolls(
  meetingId: string,
  sessionRef: string,
  signal?: AbortSignal,
  getAll: (path: string, signal?: AbortSignal) => Promise<any[]> = all,
): Promise<OptionalResult<MeetingPoll[]>> {
  try {
    let resources: any[];
    try {
      resources = await getAll(
        `Questionnaire?poll-subject=${encodeURIComponent(sessionRef)}&_count=100`,
        signal,
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        return fetchMeetingPolls(meetingId, signal, getAll);
      }
      throw e;
    }
    const polls = resources
      .map(fromPollQuestionnaire)
      .filter((p): p is MeetingPoll => Boolean(p && p.meetingId === meetingId && p.subjectRef === sessionRef));
    return { status: "ok", data: polls };
  } catch (e) {
    if (isRestrictedError(e)) return { status: "restricted" };
    if (isNotFoundError(e)) return { status: "unavailable" };
    throw e;
  }
}

/**
 * Lightweight feature probe for optional / site-policy-gated tabs
 * (Attendees roster, Community Board topics, Event Photos).
 * Uses _count=1&_elements=id searches to avoid 404 noise and keep initial loads fast.
 */
export interface EventFeatures {
  hasAttendees: boolean;
  hasCommunity: boolean;
  hasPhotos: boolean;
}

export async function probeEventFeatures(
  meetingId: string,
  eventId: string,
  signal?: AbortSignal,
): Promise<EventFeatures> {
  const attId = attendeesListId(eventId);
  const topicCode = encodeURIComponent(`${CS_KIND}|${MEETING_TOPIC_CODE}`);
  const ref = encodeURIComponent(`Basic/${meetingId}`);
  const [att, topics, photos] = await Promise.allSettled([
    read<any>(`List?_id=${encodeURIComponent(attId)}&_elements=id&_count=1`, signal),
    read<any>(`Basic?code=${topicCode}&subject=${ref}&_elements=id&_count=1`, signal),
    read<any>(`Media?part-of=${ref}&_elements=id&_count=1`, signal),
  ]);
  const hasEntry = (r: PromiseSettledResult<any>) =>
    r.status === "fulfilled" && Array.isArray(r.value?.entry) && r.value.entry.some((e: any) => e?.resource);
  return {
    hasAttendees: hasEntry(att),
    hasCommunity: hasEntry(topics),
    hasPhotos: hasEntry(photos),
  };
}

/**
 * 12. Per-meeting counts for the directory rows (three `_summary=count` reads each).
 */
export interface MeetingCounts {
  sessions?: number;
  slides?: number;
  videos?: number;
}

async function countOf(path: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    const b = await read<any>(`${path}${path.includes("?") ? "&" : "?"}_summary=count`, signal);
    return typeof b?.total === "number" ? b.total : undefined;
  } catch (e) {
    if (signal?.aborted) throw e;
    return undefined;
  }
}

export async function fetchMeetingCounts(meetingIds: string[], signal?: AbortSignal): Promise<Map<string, MeetingCounts>> {
  const out = new Map<string, MeetingCounts>();
  if (!meetingIds.length) return out;
  if (cachedMeetingCounts) {
    let matched = 0;
    for (const id of meetingIds) {
      const entry = cachedMeetingCounts[id];
      if (entry) {
        out.set(id, entry);
        matched++;
      }
    }
    if (matched > 0) return out;
  }
  try {
    const res = await read<{ counts?: Record<string, MeetingCounts> }>("Basic/$meeting-counts", signal);
    if (res && typeof res.counts === "object" && res.counts !== null) {
      for (const id of meetingIds) {
        const entry = res.counts[id];
        if (entry) out.set(id, entry);
      }
      return out;
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    if (!(e instanceof ApiError) || ![404, 405, 501].includes(e.status)) throw e;
  }
  const queue = [...meetingIds];
  const typeToken = (code: string) => encodeURIComponent(`${CS_MEETING_MATERIAL}|${code}`);
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const ref = encodeURIComponent(`Basic/${id}`);
      const [sessions, slides, videos] = await Promise.all([
        countOf(`Appointment?supporting-info=${ref}`, signal),
        countOf(`DocumentReference?related=${ref}&type=${typeToken("slide-deck")}`, signal),
        countOf(`DocumentReference?related=${ref}&type=${typeToken("video-recording")}`, signal),
      ]);
      out.set(id, { sessions, slides, videos });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, meetingIds.length) }, worker));
  return out;
}

/**
 * 13. Organizer announcements (whova-private): every post in the meeting's
 * announcement topics. Empty when the viewer can't read the community board.
 */
export async function fetchAnnouncements(meetingId: string, signal?: AbortSignal): Promise<MeetingCommunication[]> {
  const topics = await fetchCommunityTopics(meetingId, signal);
  if (topics.status !== "ok") return [];
  const lists = await Promise.all(
    topics.data.filter(isAnnouncementTopic).map((t) => fetchTopicMessages(t.id, signal)),
  );
  return lists.flatMap((r) => (r.status === "ok" ? r.data.filter((m) => !m.inResponseToRef) : []));
}
