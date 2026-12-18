// Pure SQLite -> FHIR R4 planner for Whova events.
// Reads whova.db read-only and applies config-driven site redaction from
// deploy/ingestion.json (src/port/sitePolicy.ts) directly in memory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { narrativeOf } from "../../src/narrative";
import { sourceKey } from "../../src/port/reconciliation";
import { WHOVA_JID_SYSTEM, WHOVA_PROFILE_SYSTEM, type WhovaBinding, type WhovaBindingsFile } from "../reconcile-whova";
import {
  MEETING_EXT,
  affiliationId,
  attendeesListId,
  binaryId,
  classifyMeetingKind,
  communityMessageId,
  documentId,
  floormapId,
  meetingId,
  normalizeMeetingMode,
  organizationId,
  photoCommentId,
  photoId,
  pollId,
  qaId,
  roomLocationId,
  sessionCommentId,
  sessionId,
  speakersListId,
  toMaterialDocumentReference,
  toMeetingAffiliation,
  toMeetingBasic,
  toMeetingCommunication,
  toMeetingOrganization,
  toPhotoMedia,
  toPollQuestionnaire,
  toRoomLocation,
  toRosterList,
  toSessionAppointment,
  toTopicBasic,
  toVenueLocation,
  topicId,
  venueLocationId,
  videoId,
  type FloormapPin,
  type MeetingKind,
  type MeetingMaterialKind,
  type MeetingPollOption,
  type MeetingRosterPerson,
  type MeetingTrack,
  type SessionSpeaker,
  type SessionTrackRef,
  type VirtualEndpoint,
} from "../../src/meetings/model";
import { validateResource } from "../../src/engine/wire";
import {
  PUBLIC_EMAIL_OR_JID_RE,
  PUBLIC_INLINE_SECRET_RE,
  PUBLIC_URL_SECRET_RE,
  VIRTUAL_MEETING_LINK_RE,
  siteSettings,
  whovaPolicy,
  type SiteName,
  type WhovaPolicy,
} from "../../src/port/sitePolicy";
import {
  cleanText,
  htmlToMarkdown,
  inferMime,
  isSafeRasterMime,
  redactForSite,
  resolveVideoUrl,
  safeDate,
  safeJson,
  unixToIso,
} from "./helpers";

export const WHOVA_PRIVATE_SCOPE = "whova-private";
export const WHOVA_PRIVATE_PRACTITIONER_PREFIX = "whova-p-";

export function whovaPrivatePractitionerId(jid: string): string {
  const clean = jid.trim();
  assert(clean.length > 0, "Expected non-empty Whova jid");
  const digest = createHash("sha256").update("whova-p\0" + clean).digest("hex").slice(0, 24);
  return `${WHOVA_PRIVATE_PRACTITIONER_PREFIX}${digest}`;
}

export function loadWhovaBindings(bindingsPath: string): WhovaBinding[] {
  const parsed = JSON.parse(readFileSync(bindingsPath, "utf8")) as WhovaBindingsFile | WhovaBinding[];
  const rows = Array.isArray(parsed) ? parsed : parsed?.bindings;
  assert(Array.isArray(rows), `Invalid Whova bindings file: ${bindingsPath}`);
  for (const row of rows) {
    assert(
      typeof row?.key === "string" &&
        typeof row?.target === "string" &&
        /^[A-Za-z0-9.-]{1,64}$/.test(row.target) &&
        !row.target.startsWith(WHOVA_PRIVATE_PRACTITIONER_PREFIX),
      `Invalid Whova binding target: ${row?.target}`,
    );
  }
  return rows;
}

// ---------- Fail-Closed Public Leak Gate (FHIR-aware) ----------

const FORBIDDEN_PUBLIC_KINDS = new Set(["Communication", "Media", "Questionnaire", "Practitioner"]);

export function assertNoWhovaPublicLeak(resource: any, scope: string) {
  assert(scope === "public", `Non-public scope ${scope} on public stoke resource ${resource?.resourceType}/${resource?.id}`);
  assert(
    !FORBIDDEN_PUBLIC_KINDS.has(resource.resourceType),
    `Forbidden public resource type ${resource.resourceType}/${resource.id}`,
  );
  if (resource.resourceType === "List") {
    assert(!String(resource.id).startsWith("whova-attendees-"), `Forbidden public attendee list ${resource.id}`);
  }
  if (resource.resourceType === "Basic") {
    assert(!String(resource.id).startsWith("whova-topic-"), `Forbidden public topic ${resource.id}`);
  }
  if (Array.isArray(resource.extension)) {
    assert(
      !resource.extension.some((e: any) => e?.url === MEETING_EXT.virtualEndpoint),
      `Forbidden virtualEndpoint extension on public resource ${resource.resourceType}/${resource.id}`,
    );
  }
  // Walk all string leaf values (never false-positiving on FHIR JSON keys like "address" or "identifier")
  const walk = (value: unknown, path: string) => {
    if (typeof value === "string") {
      assert(!value.includes("\u0000"), `NUL byte in ${path}`);
      assert(!value.includes(WHOVA_PRIVATE_SCOPE), `whova-private leak in ${path}`);
      assert(!value.includes(WHOVA_PRIVATE_PRACTITIONER_PREFIX), `whova-p- practitioner leak in ${path}`);
      assert(!VIRTUAL_MEETING_LINK_RE.test(value), `Virtual meeting link leak in ${path}`);
      assert(!PUBLIC_URL_SECRET_RE.test(value), `URL secret leak in ${path}`);
      assert(!PUBLIC_INLINE_SECRET_RE.test(value), `Inline passcode leak in ${path}`);
      assert(!PUBLIC_EMAIL_OR_JID_RE.test(value), `Email/JID leak in ${path}`);
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) walk(value[i], `${path}[${i}]`);
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
    }
  };
  walk(resource, `${resource.resourceType}/${resource.id}`);
}

// ---------- Planner Types ----------

export type WhovaScope = "public" | typeof WHOVA_PRIVATE_SCOPE;

export interface PlannedResource {
  key: string;
  scope: WhovaScope;
  resource: any;
}

export interface PlannedBlob {
  id: string;
  sha256: string;
  contentType: string;
  bytes: number;
  scope: WhovaScope;
}

export interface WhovaImportStats {
  events: number;
  venues: number;
  rooms: number;
  sessions: number;
  documents: number;
  videos: number;
  floormaps: number;
  organizations: number;
  affiliations: number;
  speakerRosters: number;
  attendeeRosters: number;
  topics: number;
  communications: number;
  photos: number;
  polls: number;
  binaries: number;
  blobBytes: number;
  skippedZoomVideos: number;
  privatePractitioners: number;
  linkedSpeakerSlots: number;
  linkedRosterSpeakers: number;
  linkedRosterAttendees: number;
  linkedCommunications: number;
  linkedPhotos: number;
}

export interface WhovaImportPlan {
  site: SiteName;
  dbPath: string;
  eventIds: string[];
  blobEventIds: string[];
  resources: PlannedResource[];
  blobs: PlannedBlob[];
  stats: WhovaImportStats;
}

export interface PlanWhovaOptions {
  eventId?: string;
  allBlobs?: boolean;
  slideBlobsMaxMeetings?: number | null;
  bindingsPath?: string;
  bindings?: WhovaBinding[];
}

// ---------- Internal Planning Context & Prepared Queries ----------

interface PrivatePersonInfo {
  name: string;
  title?: string;
  affiliation?: string;
  location?: string;
  picUrl?: string;
  picMime?: string;
}

type ExtraSessionSpeaker = Omit<MeetingRosterPerson, "picUrl"> & { rawPic?: string };

interface EventQueries {
  tracks: ReturnType<Database["query"]>;
  floormaps: ReturnType<Database["query"]>;
  sessions: ReturnType<Database["query"]>;
  documents: ReturnType<Database["query"]>;
  slides: ReturnType<Database["query"]>;
  videos: ReturnType<Database["query"]>;
  exhibitors: ReturnType<Database["query"]>;
  sponsors: ReturnType<Database["query"]>;
  people: ReturnType<Database["query"]>;
  topics: ReturnType<Database["query"]>;
  messages: ReturnType<Database["query"]>;
  qa: ReturnType<Database["query"]>;
  sessionComments: ReturnType<Database["query"]>;
  photos: ReturnType<Database["query"]>;
  photoComments: ReturnType<Database["query"]>;
  polls: ReturnType<Database["query"]>;
}

interface PlanContext {
  policy: WhovaPolicy;
  isPublic: boolean;
  stripSecrets: boolean;
  stripVirtual: boolean;
  emitPrivatePeople: boolean;
  blobEventSet: Set<string>;
  blobMeta: Map<string, { contentType: string | null; bytes: number }>;
  urlToSha: Map<string, { sha256: string; mime: string | null }>;
  canonicalByKey: Map<string, string>;
  resources: Map<string, PlannedResource>;
  blobs: Map<string, PlannedBlob>;
  privatePeopleById: Map<string, PrivatePersonInfo>;
  stats: WhovaImportStats;
  queries: EventQueries;
  addResource(resource: any, scope: WhovaScope): string;
  ensureBlob(
    shaRaw: string | null | undefined,
    scope: WhovaScope,
    fallbackMime?: string | null,
  ): { url: string; contentType: string; sizeBytes: number; sha256: string } | undefined;
  resolveAvatarAsset(
    picUrl: string | null | undefined,
    eventId: string,
    scope: WhovaScope,
  ): { url: string; contentType: string } | undefined;
  resolveAvatarUrl(picUrl: string | null | undefined, eventId: string, scope: WhovaScope): string | undefined;
  resolveCanonical(eventId: string, profileId?: string, jid?: string): string | undefined;
  notePrivatePerson(jid: string, info: PrivatePersonInfo): string;
}

interface EventHeader {
  eventId: string;
  evName: string;
  evMeetingId: string;
  evVenueId: string;
  kind: MeetingKind;
  startDate?: string;
  endDate?: string;
  allowBlobs: boolean;
}

interface EventPeopleIndex {
  rows: any[];
  pidToJid: Map<string, string>;
  resolvePrivateByPid(pid?: string): string | undefined;
  resolvePrivateByEventName(name?: string): string | undefined;
}

function emptyStats(): WhovaImportStats {
  return {
    events: 0,
    venues: 0,
    rooms: 0,
    sessions: 0,
    documents: 0,
    videos: 0,
    floormaps: 0,
    organizations: 0,
    affiliations: 0,
    speakerRosters: 0,
    attendeeRosters: 0,
    topics: 0,
    communications: 0,
    photos: 0,
    polls: 0,
    binaries: 0,
    blobBytes: 0,
    skippedZoomVideos: 0,
    privatePractitioners: 0,
    linkedSpeakerSlots: 0,
    linkedRosterSpeakers: 0,
    linkedRosterAttendees: 0,
    linkedCommunications: 0,
    linkedPhotos: 0,
  };
}

function prepareEventQueries(db: Database): EventQueries {
  return {
    tracks: db.query<any, [string]>("SELECT * FROM tracks WHERE event_id = ? ORDER BY track_id ASC"),
    floormaps: db.query<any, [string]>("SELECT * FROM floormaps WHERE event_id = ? ORDER BY map_id ASC"),
    sessions: db.query<any, [string]>("SELECT * FROM sessions WHERE event_id = ? ORDER BY start_unix ASC, session_id ASC"),
    documents: db.query<any, [string]>("SELECT * FROM documents WHERE event_id = ? ORDER BY doc_key ASC"),
    slides: db.query<any, [string]>("SELECT * FROM session_slides WHERE event_id = ? ORDER BY session_id ASC, slide_idx ASC"),
    videos: db.query<any, [string]>("SELECT * FROM videos WHERE event_id = ? ORDER BY video_key ASC"),
    exhibitors: db.query<any, [string]>("SELECT * FROM exhibitors WHERE event_id = ? ORDER BY exhibitor_id ASC"),
    sponsors: db.query<any, [string]>("SELECT * FROM sponsors WHERE event_id = ? ORDER BY sponsor_id ASC"),
    people: db.query<any, [string]>("SELECT * FROM people WHERE event_id = ? ORDER BY sort_lname ASC, name ASC, profile_id ASC"),
    topics: db.query<any, [string]>("SELECT * FROM community_topics WHERE event_id = ? ORDER BY topic_id ASC"),
    messages: db.query<any, [string]>(
      "SELECT * FROM community_messages WHERE event_id = ? AND deleted = 0 ORDER BY ts_unix ASC, message_id ASC",
    ),
    qa: db.query<any, [string]>("SELECT * FROM session_qa WHERE event_id = ? ORDER BY ts_unix ASC, question_id ASC"),
    sessionComments: db.query<any, [string]>(
      "SELECT * FROM session_comments WHERE event_id = ? ORDER BY ts_unix ASC, comment_uid ASC",
    ),
    photos: db.query<any, [string]>("SELECT * FROM photos WHERE event_id = ? AND deleted = 0 ORDER BY ts_unix ASC, slide_id ASC"),
    photoComments: db.query<any, [string]>("SELECT * FROM photo_comments WHERE event_id = ? ORDER BY ts_unix ASC, comment_key ASC"),
    polls: db.query<any, [string]>("SELECT * FROM polls WHERE event_id = ? ORDER BY poll_scope ASC, poll_id ASC"),
  };
}

function createPlanContext(
  db: Database,
  site: SiteName,
  blobEventIds: string[],
  bindingRows: WhovaBinding[],
): PlanContext {
  const settings = siteSettings(site);
  const policy = whovaPolicy(site);
  const isPublic = settings.audience === "public";
  const stripSecrets = policy.descriptionSecrets === "strip";
  const stripVirtual = policy.virtualMeetingLinks === "strip";
  const emitPrivatePeople = !isPublic && policy.attendeeRosters === "include";
  const blobEventSet = new Set(blobEventIds);

  const canonicalByKey = new Map<string, string>();
  for (const row of bindingRows) canonicalByKey.set(row.key, row.target);

  // Preload attachment_blobs metadata (never load raw bytes into RAM during planning!)
  const blobMeta = new Map<string, { contentType: string | null; bytes: number }>();
  for (const row of db
    .query<{ sha256: string; content_type: string | null; bytes: number }, []>(
      "SELECT sha256, content_type, bytes FROM attachment_blobs",
    )
    .all()) {
    blobMeta.set(row.sha256.toLowerCase(), { contentType: row.content_type, bytes: row.bytes });
  }

  // Preload attachment url -> sha256 map for fast local avatar & photo resolution
  const urlToSha = new Map<string, { sha256: string; mime: string | null }>();
  for (const row of db
    .query<{ source_url: string; sha256: string | null; mime_type: string | null }, []>(
      "SELECT source_url, sha256, mime_type FROM attachments WHERE download_status = 'done' AND sha256 IS NOT NULL",
    )
    .all()) {
    const sha = row.sha256!.toLowerCase();
    if (blobMeta.has(sha) && !urlToSha.has(row.source_url)) {
      urlToSha.set(row.source_url, { sha256: sha, mime: row.mime_type });
    }
  }

  const resources = new Map<string, PlannedResource>();
  const blobs = new Map<string, PlannedBlob>();
  const privatePeopleById = new Map<string, PrivatePersonInfo>();
  const stats = emptyStats();

  const resolveCanonical = (eventId: string, profileId?: string, jid?: string): string | undefined => {
    if (jid) {
      const hit = canonicalByKey.get(sourceKey(WHOVA_JID_SYSTEM, jid));
      if (hit) return hit;
    }
    if (profileId) {
      const hit = canonicalByKey.get(sourceKey(WHOVA_PROFILE_SYSTEM, `${eventId}:${profileId}`));
      if (hit) return hit;
    }
    return undefined;
  };

  const notePrivatePerson = (jid: string, info: PrivatePersonInfo): string => {
    const id = whovaPrivatePractitionerId(jid);
    const cur = privatePeopleById.get(id);
    if (!cur) {
      privatePeopleById.set(id, { ...info });
    } else {
      if (!cur.title && info.title) cur.title = info.title;
      if (!cur.affiliation && info.affiliation) cur.affiliation = info.affiliation;
      if (!cur.location && info.location) cur.location = info.location;
      if (!cur.picUrl && info.picUrl) {
        cur.picUrl = info.picUrl;
        cur.picMime = info.picMime;
      }
    }
    return id;
  };

  const addResource = (resource: any, scope: WhovaScope) => {
    validateResource(resource);
    if (isPublic) assertNoWhovaPublicLeak(resource, scope);
    const key = `${resource.resourceType}/${resource.id}`;
    resources.set(key, { key, scope, resource });
    return key;
  };

  const ensureBlob = (shaRaw: string | null | undefined, scope: WhovaScope, fallbackMime?: string | null) => {
    if (!shaRaw) return undefined;
    const sha = shaRaw.trim().toLowerCase();
    const meta = blobMeta.get(sha);
    if (!meta) return undefined;
    const id = binaryId(sha);
    const contentType = inferMime(undefined, undefined, meta.contentType || fallbackMime);
    const existing = blobs.get(sha);
    if (existing) {
      // Promote scope to public if any public resource references this blob
      if (scope === "public" && existing.scope !== "public") existing.scope = "public";
    } else {
      blobs.set(sha, { id, sha256: sha, contentType, bytes: meta.bytes, scope });
    }
    return { url: `/fhir/Binary/${id}`, contentType, sizeBytes: meta.bytes, sha256: sha };
  };

  const resolveAvatarAsset = (picUrl: string | null | undefined, eventId: string, scope: WhovaScope) => {
    const clean = cleanText(picUrl);
    if (!clean || !blobEventSet.has(eventId)) return undefined;
    const hit = urlToSha.get(clean);
    if (!hit) return undefined;
    const mime = hit.mime ?? blobMeta.get(hit.sha256)?.contentType;
    if (!isSafeRasterMime(mime)) return undefined;
    const staged = ensureBlob(hit.sha256, scope, mime);
    return staged ? { url: staged.url, contentType: staged.contentType } : undefined;
  };

  return {
    policy,
    isPublic,
    stripSecrets,
    stripVirtual,
    emitPrivatePeople,
    blobEventSet,
    blobMeta,
    urlToSha,
    canonicalByKey,
    resources,
    blobs,
    privatePeopleById,
    stats,
    queries: prepareEventQueries(db),
    addResource,
    ensureBlob,
    resolveAvatarAsset,
    resolveAvatarUrl: (picUrl, eventId, scope) => resolveAvatarAsset(picUrl, eventId, scope)?.url,
    resolveCanonical,
    notePrivatePerson,
  };
}

// ---------- Focused Per-Domain Event Planners ----------

function planEventTracks(ctx: PlanContext, eventId: string) {
  const trackById = new Map<string, MeetingTrack>();
  const tracks: MeetingTrack[] = [];
  for (const t of ctx.queries.tracks.all(eventId) as any[]) {
    const tid = cleanText(t.track_id);
    const tname = cleanText(t.name);
    if (!tid || !tname) continue;
    const tr: MeetingTrack = {
      id: tid,
      name: tname,
      kind: cleanText(t.kind) === "tag" ? "tag" : "track",
      ...(cleanText(t.color) ? { color: cleanText(t.color) } : {}),
    };
    trackById.set(tid, tr);
    tracks.push(tr);
  }
  return { trackById, tracks };
}

function planEventFloormaps(ctx: PlanContext, h: EventHeader) {
  const roomPinsByLocId = new Map<string, FloormapPin>();
  const roomPinsByName = new Map<string, FloormapPin>();
  if (ctx.policy.floormaps !== "include") return { roomPinsByLocId, roomPinsByName };

  for (const fm of ctx.queries.floormaps.all(h.eventId) as any[]) {
    const mapId = cleanText(fm.map_id);
    if (!mapId) continue;
    const mapDocId = floormapId(h.eventId, mapId);
    const mapName = cleanText(fm.map_name) || `Floor map ${mapId}`;
    const sha = cleanText(fm.sha256).toLowerCase() || undefined;
    // Floormap blobs are tiny (1 active PNG, 450 KB): always stage if downloaded
    const staged = sha ? ctx.ensureBlob(sha, "public", "image/png") : undefined;
    const url = staged?.url ?? (sha ? `urn:sha256:${sha}` : `urn:whova:floormap:${h.eventId}:${mapId}`);
    ctx.addResource(
      toMaterialDocumentReference({
        id: mapDocId,
        eventId: h.eventId,
        sourceKey: `map:${mapId}`,
        meetingId: h.evMeetingId,
        kind: "floormap",
        title: mapName,
        contentType: staged?.contentType ?? inferMime(fm.map_type, undefined, "image/png"),
        url,
        sizeBytes: staged?.sizeBytes,
        sha256: sha,
        venueLocationId: h.evVenueId,
      }),
      "public",
    );
    ctx.stats.floormaps++;
    for (const loc of safeJson<any[]>(fm.locations_json, [])) {
      const lat = Number(loc?.coordination?.lat);
      const lng = Number(loc?.coordination?.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const pin: FloormapPin = { mapDocumentId: mapDocId, x: lng, y: lat };
      const lid = cleanText(loc?.id != null ? String(loc.id) : "");
      const lname = cleanText(loc?.name);
      if (lid) roomPinsByLocId.set(lid, pin);
      if (lname) roomPinsByName.set(lname.toLowerCase(), pin);
    }
  }
  return { roomPinsByLocId, roomPinsByName };
}

function loadEventPeople(ctx: PlanContext, eventId: string): EventPeopleIndex {
  const rows = ctx.queries.people.all(eventId) as any[];
  const pidToJid = new Map<string, string>();
  const pidToPrivateId = new Map<string, string>();
  const nameToPid = new Map<string, string | null>(); // null = ambiguous within this event

  for (const p of rows) {
    const pid = cleanText(p.profile_id);
    const name = cleanText(p.name);
    const jid = cleanText(p.jid);
    if (!pid) continue;
    if (jid) pidToJid.set(pid, jid);
    const canonical = ctx.resolveCanonical(eventId, pid, jid || undefined);
    if (canonical) {
      pidToPrivateId.set(pid, canonical);
    } else if (ctx.emitPrivatePeople && jid && name) {
      const avatar = ctx.resolveAvatarAsset(p.pic_url, eventId, WHOVA_PRIVATE_SCOPE);
      const privId = ctx.notePrivatePerson(jid, {
        name,
        title: cleanText(p.title) || undefined,
        affiliation: cleanText(p.affiliation) || undefined,
        location: cleanText(p.location) || undefined,
        picUrl: avatar?.url,
        picMime: avatar?.contentType,
      });
      pidToPrivateId.set(pid, privId);
    }
    if (name) {
      const lk = name.toLowerCase();
      if (!nameToPid.has(lk)) nameToPid.set(lk, pid);
      else if (nameToPid.get(lk) !== pid) {
        const prevPid = nameToPid.get(lk);
        const prevPract = prevPid ? pidToPrivateId.get(prevPid) : undefined;
        const curPract = pidToPrivateId.get(pid);
        if (!prevPract || prevPract !== curPract) nameToPid.set(lk, null);
      }
    }
  }

  const resolvePrivateByPid = (pid?: string): string | undefined => {
    if (!pid) return undefined;
    return pidToPrivateId.get(pid) ?? ctx.resolveCanonical(eventId, pid, pidToJid.get(pid));
  };

  const resolvePrivateByEventName = (name?: string): string | undefined => {
    const clean = cleanText(name).toLowerCase();
    if (!clean) return undefined;
    const pid = nameToPid.get(clean);
    return pid ? resolvePrivateByPid(pid) : undefined;
  };

  return { rows, pidToJid, resolvePrivateByPid, resolvePrivateByEventName };
}

function planEventSessions(
  ctx: PlanContext,
  h: EventHeader,
  trackById: Map<string, MeetingTrack>,
  roomPinsByLocId: Map<string, FloormapPin>,
  roomPinsByName: Map<string, FloormapPin>,
  people: EventPeopleIndex,
) {
  const sessionRows = ctx.queries.sessions.all(h.eventId) as any[];
  const validSessionIds = new Set<string>(sessionRows.map((s) => cleanText(s.session_id)).filter(Boolean));
  const emittedRoomIds = new Set<string>();
  const sessionIdMap = new Map<string, string>(); // raw session_id -> FHIR Appointment id
  const extraSpeakersFromSessions = new Map<string, ExtraSessionSpeaker>();
  let eventSessionCount = 0;

  for (const s of sessionRows) {
    const rawSid = cleanText(s.session_id);
    if (!rawSid) continue;
    const fhirSid = sessionId(h.eventId, rawSid);
    sessionIdMap.set(rawSid, fhirSid);

    const roomName = cleanText(s.location);
    const locId = cleanText(s.loc_id) || undefined;
    let roomLocId: string | undefined;
    if (roomName || locId) {
      roomLocId = roomLocationId(h.eventId, locId ?? roomName);
      if (!emittedRoomIds.has(roomLocId)) {
        const pin = (locId && roomPinsByLocId.get(locId)) || (roomName && roomPinsByName.get(roomName.toLowerCase())) || undefined;
        ctx.addResource(
          toRoomLocation({
            id: roomLocId,
            eventId: h.eventId,
            locId,
            name: roomName || `Room ${locId}`,
            venueLocationId: h.evVenueId,
            pin,
          }),
          "public",
        );
        emittedRoomIds.add(roomLocId);
        ctx.stats.rooms++;
      }
    }

    const sessionTracks: SessionTrackRef[] = [];
    const seenTrack = new Set<string>();
    for (const [rawJson, defaultKind] of [
      [s.tracks_json, "track"],
      [s.tags_json, "tag"],
    ] as const) {
      for (const item of safeJson<any[]>(rawJson, [])) {
        const tid = cleanText(
          typeof item === "object" && item !== null ? String(item.id ?? item.track_id ?? "") : String(item ?? ""),
        );
        if (!tid || seenTrack.has(tid)) continue;
        const known = trackById.get(tid);
        const tname = known?.name ?? cleanText(typeof item === "object" && item !== null ? item.name : "");
        if (!tname) continue;
        seenTrack.add(tid);
        sessionTracks.push({ id: tid, name: tname, kind: known?.kind ?? defaultKind });
      }
    }

    // Parse speakers (NEVER copy jid or thread! Public Appointment -> canonical public Practitioner ONLY)
    const speakers: SessionSpeaker[] = [];
    const seenSpeaker = new Set<string>();
    for (const group of safeJson<any[]>(s.speakers_json, [])) {
      const label = cleanText(group?.label).toLowerCase();
      const role: SessionSpeaker["role"] = label.includes("mod") ? "moderator" : label.includes("host") ? "host" : "speaker";
      const list = Array.isArray(group?.list) ? group.list : Array.isArray(group) ? group : [group];
      for (const sp of list) {
        const name = cleanText(sp?.name);
        if (!name) continue;
        const pid = cleanText(sp?.pid != null ? String(sp.pid) : "") || undefined;
        const practitionerId = ctx.resolveCanonical(h.eventId, pid, pid ? people.pidToJid.get(pid) : undefined);
        const dedupKey = practitionerId ?? pid ?? name.toLowerCase();
        if (seenSpeaker.has(dedupKey)) continue;
        seenSpeaker.add(dedupKey);
        if (practitionerId) ctx.stats.linkedSpeakerSlots++;
        speakers.push({ name, ...(practitionerId ? { practitionerId } : {}), profileId: pid, role });
        if (pid && !extraSpeakersFromSessions.has(pid)) {
          const bio = redactForSite(htmlToMarkdown(sp?.bio), ctx.stripSecrets, ctx.stripVirtual) || undefined;
          extraSpeakersFromSessions.set(pid, {
            name,
            ...(practitionerId ? { practitionerId } : {}),
            profileId: pid,
            affiliation: cleanText(sp?.aff) || undefined,
            title: cleanText(sp?.title) || undefined,
            location: cleanText(sp?.loc) || undefined,
            bio,
            rawPic: typeof sp?.pic === "string" ? sp.pic : undefined,
          });
        }
      }
    }

    // Virtual endpoints: ONLY include when policy allows (woodear)
    let virtualEndpoints: VirtualEndpoint[] | undefined;
    if (!ctx.stripVirtual && s.virtual_meeting_json) {
      const parsed = safeJson<any[]>(s.virtual_meeting_json, []);
      const eps: VirtualEndpoint[] = [];
      for (const v of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!v || typeof v !== "object") continue;
        const ep: VirtualEndpoint = {
          ...(cleanText(v.service) ? { service: cleanText(v.service) } : {}),
          ...(cleanText(v.url) && /^https?:\/\//i.test(cleanText(v.url)) ? { url: cleanText(v.url) } : {}),
          ...(cleanText(v.meeting_number ?? v.meeting_id)
            ? { meetingId: cleanText(String(v.meeting_number ?? v.meeting_id)) }
            : {}),
          ...(cleanText(v.password) ? { password: cleanText(v.password) } : {}),
          ...(cleanText(v.type) ? { type: cleanText(v.type) } : {}),
        };
        if (Object.keys(ep).length) eps.push(ep);
      }
      if (eps.length) virtualEndpoints = eps;
    }

    const startIso = unixToIso(s.start_unix);
    const hasValidEnd = typeof s.start_unix === "number" && typeof s.end_unix === "number" && s.end_unix > s.start_unix;
    const endIso = hasValidEnd ? unixToIso(s.end_unix) : undefined;
    const minutesDuration = hasValidEnd ? Math.round((s.end_unix - s.start_unix) / 60) : undefined;

    const descSource = htmlToMarkdown(s.desc_html) || cleanText(s.desc_text);
    const descriptionMarkdown = redactForSite(descSource, ctx.stripSecrets, ctx.stripVirtual) || undefined;
    const rawParent = cleanText(s.parent_id);
    const parentSessionId = rawParent && validSessionIds.has(rawParent) ? sessionId(h.eventId, rawParent) : undefined;
    const sessionTitle = redactForSite(cleanText(s.title) || `Session ${rawSid}`, ctx.stripSecrets, ctx.stripVirtual);

    const statsObj =
      s.like_count || s.add_count || s.comment_count || s.question_count
        ? {
            ...(s.like_count ? { likes: Number(s.like_count) } : {}),
            ...(s.add_count ? { adds: Number(s.add_count) } : {}),
            ...(s.comment_count ? { comments: Number(s.comment_count) } : {}),
            ...(s.question_count ? { questions: Number(s.question_count) } : {}),
          }
        : undefined;

    ctx.addResource(
      toSessionAppointment({
        id: fhirSid,
        eventId: h.eventId,
        sessionId: rawSid,
        meetingId: h.evMeetingId,
        title: sessionTitle,
        status: "fulfilled",
        kind: h.kind,
        start: startIso,
        end: endIso,
        minutesDuration,
        descriptionMarkdown,
        roomLocationId: roomLocId,
        roomDisplay: roomName || undefined,
        parentSessionId,
        tracks: sessionTracks,
        speakers,
        virtualEndpoints,
        stats: statsObj,
      }),
      "public",
    );
    ctx.stats.sessions++;
    eventSessionCount++;
  }

  return { sessionIdMap, extraSpeakersFromSessions, sessionCount: eventSessionCount };
}

function planEventDocuments(ctx: PlanContext, h: EventHeader, sessionIdMap: Map<string, string>): { slideCount: number } {
  if (ctx.policy.slides !== "include") return { slideCount: 0 };

  type DocAgg = {
    sourceKey: string;
    title: string;
    description?: string;
    kind: MeetingMaterialKind;
    docType?: string;
    sizeBytes?: number;
    sha256?: string;
    sessionIds: Set<string>;
  };
  const docsByKey = new Map<string, DocAgg>();

  for (const d of ctx.queries.documents.all(h.eventId) as any[]) {
    const sha = cleanText(d.sha256).toLowerCase() || undefined;
    const aggKey = sha ? `sha:${sha}` : `doc:${cleanText(d.doc_key)}`;
    const rawSid = cleanText(d.session_id);
    const fhirSid = rawSid ? sessionIdMap.get(rawSid) : undefined;
    const title = redactForSite(cleanText(d.title) || cleanText(d.doc_key) || "Document", ctx.stripSecrets, ctx.stripVirtual);
    const description = redactForSite(cleanText(d.description), ctx.stripSecrets, ctx.stripVirtual) || undefined;
    const matKind: MeetingMaterialKind = fhirSid ? "slide-deck" : "handout";
    const existing = docsByKey.get(aggKey);
    if (existing) {
      if (fhirSid) {
        existing.sessionIds.add(fhirSid);
        existing.kind = "slide-deck";
      }
      if (!existing.description && description) existing.description = description;
    } else {
      const sessionIds = new Set<string>();
      if (fhirSid) sessionIds.add(fhirSid);
      docsByKey.set(aggKey, {
        sourceKey: sha ?? cleanText(d.doc_key),
        title,
        description,
        kind: matKind,
        docType: cleanText(d.doc_type) || undefined,
        sizeBytes: typeof d.size_bytes === "number" && d.size_bytes >= 0 ? d.size_bytes : undefined,
        sha256: sha,
        sessionIds,
      });
    }
  }

  for (const sl of ctx.queries.slides.all(h.eventId) as any[]) {
    const sha = cleanText(sl.sha256).toLowerCase() || undefined;
    const fallbackKey = `slide:${cleanText(sl.session_id)}:${sl.slide_idx}`;
    const aggKey = sha ? `sha:${sha}` : fallbackKey;
    const fhirSid = sessionIdMap.get(cleanText(sl.session_id));
    const title = redactForSite(cleanText(sl.title) || "Presentation slides", ctx.stripSecrets, ctx.stripVirtual);
    const description = redactForSite(cleanText(sl.description), ctx.stripSecrets, ctx.stripVirtual) || undefined;
    const existing = docsByKey.get(aggKey);
    if (existing) {
      if (fhirSid) existing.sessionIds.add(fhirSid);
      existing.kind = "slide-deck";
      if (!existing.description && description) existing.description = description;
    } else {
      const sessionIds = new Set<string>();
      if (fhirSid) sessionIds.add(fhirSid);
      docsByKey.set(aggKey, {
        sourceKey: sha ?? fallbackKey,
        title,
        description,
        kind: "slide-deck",
        docType: cleanText(sl.doc_type) || undefined,
        sha256: sha,
        sessionIds,
      });
    }
  }

  let slideCount = 0;
  for (const doc of docsByKey.values()) {
    const staged =
      h.allowBlobs && doc.sha256 ? ctx.ensureBlob(doc.sha256, "public", inferMime(doc.docType, doc.title)) : undefined;
    const meta = doc.sha256 ? ctx.blobMeta.get(doc.sha256) : undefined;
    const contentType = staged?.contentType ?? inferMime(doc.docType, doc.title, meta?.contentType);
    const sizeBytes = staged?.sizeBytes ?? doc.sizeBytes ?? meta?.bytes;
    const url = staged?.url ?? (doc.sha256 ? `urn:sha256:${doc.sha256}` : `urn:whova:document:${h.eventId}:${doc.sourceKey}`);
    const sids = [...doc.sessionIds].sort();
    const res = toMaterialDocumentReference({
      id: documentId(h.eventId, doc.sourceKey),
      eventId: h.eventId,
      sourceKey: doc.sourceKey,
      meetingId: h.evMeetingId,
      kind: doc.kind,
      title: doc.title,
      description: doc.description,
      contentType,
      url,
      sizeBytes,
      sha256: doc.sha256,
      sessionId: sids[0],
    });
    for (const extraSid of sids.slice(1)) {
      res.context.related.push({ reference: `Appointment/${extraSid}` });
    }
    ctx.addResource(res, "public");
    ctx.stats.documents++;
    if (doc.kind === "slide-deck") slideCount++;
  }
  return { slideCount };
}

function planEventVideos(ctx: PlanContext, h: EventHeader, sessionIdMap: Map<string, string>): { videoCount: number } {
  if (ctx.policy.videos !== "include") return { videoCount: 0 };
  let videoCount = 0;
  for (const v of ctx.queries.videos.all(h.eventId) as any[]) {
    if (cleanText(v.service).toLowerCase() === "zoom") {
      ctx.stats.skippedZoomVideos++;
      continue;
    }
    const url = resolveVideoUrl(v);
    if (!url) continue;
    const videoKey = cleanText(v.video_key);
    const fhirSid = cleanText(v.program_id) ? sessionIdMap.get(cleanText(v.program_id)) : undefined;
    const title = redactForSite(
      cleanText(v.program_title) || `Recording (${cleanText(v.service) || "video"})`,
      ctx.stripSecrets,
      ctx.stripVirtual,
    );
    ctx.addResource(
      toMaterialDocumentReference({
        id: videoId(h.eventId, videoKey),
        eventId: h.eventId,
        sourceKey: `video:${videoKey}`,
        meetingId: h.evMeetingId,
        kind: "video-recording",
        title,
        contentType: "text/html",
        url,
        sessionId: fhirSid,
      }),
      "public",
    );
    ctx.stats.videos++;
    videoCount++;
  }
  return { videoCount };
}

function planEventExhibitorsAndSponsors(ctx: PlanContext, h: EventHeader) {
  if (ctx.policy.exhibitors !== "include") return;
  const emitOrgAff = (row: any, orgKind: "exhibitor" | "sponsor", sourceId: string) => {
    const name = redactForSite(cleanText(row.name), ctx.stripSecrets, ctx.stripVirtual);
    if (!name) return;
    const oid = organizationId(name);
    if (!ctx.resources.has(`Organization/${oid}`)) {
      ctx.addResource(toMeetingOrganization({ id: oid, name, kind: orgKind }), "public");
      ctx.stats.organizations++;
    }
    const description = redactForSite(htmlToMarkdown(row.description), ctx.stripSecrets, ctx.stripVirtual) || undefined;
    const slogan = redactForSite(cleanText(row.slogan), ctx.stripSecrets, ctx.stripVirtual) || undefined;
    const logoUrl = ctx.resolveAvatarUrl(row.logo_url, h.eventId, "public");
    ctx.addResource(
      toMeetingAffiliation({
        id: affiliationId(h.eventId, orgKind, sourceId),
        eventId: h.eventId,
        meetingId: h.evMeetingId,
        kind: orgKind,
        organizationId: oid,
        organizationName: name,
        tier: cleanText(row.tier) || undefined,
        slogan,
        description,
        booth: cleanText(row.location) || undefined,
        logoUrl,
        startDate: h.startDate,
        endDate: h.endDate,
      }),
      "public",
    );
    ctx.stats.affiliations++;
  };
  for (const ex of ctx.queries.exhibitors.all(h.eventId) as any[]) emitOrgAff(ex, "exhibitor", cleanText(ex.exhibitor_id));
  for (const sp of ctx.queries.sponsors.all(h.eventId) as any[]) emitOrgAff(sp, "sponsor", cleanText(sp.sponsor_id));
}

function mergeRosterEntry(
  list: MeetingRosterPerson[],
  byPract: Map<string, MeetingRosterPerson>,
  entry: MeetingRosterPerson,
): boolean {
  if (entry.practitionerId) {
    const existing = byPract.get(entry.practitionerId);
    if (existing) {
      if (!existing.affiliation && entry.affiliation) existing.affiliation = entry.affiliation;
      if (!existing.title && entry.title) existing.title = entry.title;
      if (!existing.location && entry.location) existing.location = entry.location;
      if (!existing.bio && entry.bio) existing.bio = entry.bio;
      if (!existing.picUrl && entry.picUrl) existing.picUrl = entry.picUrl;
      if (entry.categories?.length) {
        existing.categories = [...new Set([...(existing.categories ?? []), ...entry.categories])];
      }
      return false;
    }
    byPract.set(entry.practitionerId, entry);
  }
  list.push(entry);
  return true;
}

function planEventRosters(
  ctx: PlanContext,
  h: EventHeader,
  people: EventPeopleIndex,
  extraSpeakersFromSessions: Map<string, ExtraSessionSpeaker>,
) {
  const speakersList: MeetingRosterPerson[] = [];
  const attendeesList: MeetingRosterPerson[] = [];
  const seenSpeakerPid = new Set<string>();
  const speakerByPractitioner = new Map<string, MeetingRosterPerson>();
  const attendeeByPractitioner = new Map<string, MeetingRosterPerson>();

  for (const p of people.rows) {
    const name = cleanText(p.name);
    if (!name) continue;
    const pid = cleanText(p.profile_id) || undefined;
    const jid = cleanText(p.jid) || undefined;
    const isSpeaker = Boolean(p.is_speaker);
    const cats = safeJson<string[]>(p.categories_json, []).map(cleanText).filter(Boolean);
    const personBase = (scope: WhovaScope, doScrub: boolean, practitionerId?: string): MeetingRosterPerson => ({
      name: doScrub ? redactForSite(name, true, true) : name,
      ...(practitionerId ? { practitionerId } : {}),
      profileId: pid,
      affiliation: (doScrub ? redactForSite(cleanText(p.affiliation), true, true) : cleanText(p.affiliation)) || undefined,
      title: (doScrub ? redactForSite(cleanText(p.title), true, true) : cleanText(p.title)) || undefined,
      location: (doScrub ? redactForSite(cleanText(p.location), true, true) : cleanText(p.location)) || undefined,
      bio: (doScrub ? redactForSite(htmlToMarkdown(p.bio), true, true) : htmlToMarkdown(p.bio)) || undefined,
      picUrl: ctx.resolveAvatarUrl(p.pic_url, h.eventId, scope),
      ...(cats.length ? { categories: cats } : {}),
    });
    if (isSpeaker) {
      if (pid) seenSpeakerPid.add(pid);
      const canonicalId = ctx.resolveCanonical(h.eventId, pid, jid);
      const added = mergeRosterEntry(speakersList, speakerByPractitioner, personBase("public", ctx.stripSecrets, canonicalId));
      if (added && canonicalId) ctx.stats.linkedRosterSpeakers++;
    }
    if (ctx.policy.attendeeRosters === "include") {
      const privId = pid ? people.resolvePrivateByPid(pid) : ctx.resolveCanonical(h.eventId, undefined, jid);
      const added = mergeRosterEntry(attendeesList, attendeeByPractitioner, personBase(WHOVA_PRIVATE_SCOPE, false, privId));
      if (added && privId) ctx.stats.linkedRosterAttendees++;
    }
  }
  for (const [pid, { rawPic, ...sp }] of extraSpeakersFromSessions) {
    if (!seenSpeakerPid.has(pid)) {
      const added = mergeRosterEntry(speakersList, speakerByPractitioner, {
        ...sp,
        picUrl: ctx.resolveAvatarUrl(rawPic, h.eventId, "public"),
      });
      if (added && sp.practitionerId) ctx.stats.linkedRosterSpeakers++;
    }
  }
  if (speakersList.length) {
    ctx.addResource(
      toRosterList({
        id: speakersListId(h.eventId),
        eventId: h.eventId,
        meetingId: h.evMeetingId,
        venueLocationId: h.evVenueId,
        date: h.startDate,
        kind: "speakers",
        title: `${h.evName} — Speakers`,
        people: speakersList,
      }),
      "public",
    );
    ctx.stats.speakerRosters++;
  }
  if (ctx.policy.attendeeRosters === "include" && attendeesList.length) {
    ctx.addResource(
      toRosterList({
        id: attendeesListId(h.eventId),
        eventId: h.eventId,
        meetingId: h.evMeetingId,
        venueLocationId: h.evVenueId,
        date: h.startDate,
        kind: "attendees",
        title: `${h.evName} — Attendees`,
        people: attendeesList,
      }),
      WHOVA_PRIVATE_SCOPE,
    );
    ctx.stats.attendeeRosters++;
  }
}

function planEventPhotos(ctx: PlanContext, h: EventHeader, people: EventPeopleIndex): Set<string> {
  const emittedPhotoIds = new Set<string>();
  if (ctx.policy.photos !== "include") return emittedPhotoIds;

  for (const ph of ctx.queries.photos.all(h.eventId) as any[]) {
    const slideId = cleanText(ph.slide_id);
    if (!slideId) continue;
    const phId = photoId(h.eventId, slideId);
    const urlHit = ctx.urlToSha.get(cleanText(ph.full_url)) ?? ctx.urlToSha.get(cleanText(ph.thumb_url));
    const sha = urlHit?.sha256;
    const staged = h.allowBlobs && sha ? ctx.ensureBlob(sha, WHOVA_PRIVATE_SCOPE, urlHit?.mime ?? "image/jpeg") : undefined;
    const url = staged?.url ?? (sha ? `urn:sha256:${sha}` : `urn:whova:photo:${h.eventId}:${slideId}`);
    const sharerName = cleanText(ph.sharer_name) || undefined;
    const sharerPid = cleanText(ph.sharer_pid) || undefined;
    const sharerPractitionerId = people.resolvePrivateByPid(sharerPid) ?? people.resolvePrivateByEventName(sharerName);
    if (sharerPractitionerId) ctx.stats.linkedPhotos++;
    ctx.addResource(
      toPhotoMedia({
        id: phId,
        eventId: h.eventId,
        slideId,
        meetingId: h.evMeetingId,
        venueLocationId: h.evVenueId,
        caption: cleanText(ph.caption) || undefined,
        created: unixToIso(ph.ts_unix),
        sharerName,
        ...(sharerPractitionerId ? { sharerPractitionerId } : {}),
        sharerProfileId: sharerPid,
        contentType: staged?.contentType ?? inferMime(undefined, undefined, urlHit?.mime ?? "image/jpeg"),
        url,
        sizeBytes: staged?.sizeBytes ?? (sha ? ctx.blobMeta.get(sha)?.bytes : undefined),
        sha256: sha,
        likes: ph.total_like ? Number(ph.total_like) : undefined,
        comments: ph.total_comment ? Number(ph.total_comment) : undefined,
      }),
      WHOVA_PRIVATE_SCOPE,
    );
    emittedPhotoIds.add(slideId);
    ctx.stats.photos++;
  }
  return emittedPhotoIds;
}

function planEventCommunications(
  ctx: PlanContext,
  h: EventHeader,
  sessionIdMap: Map<string, string>,
  people: EventPeopleIndex,
  emittedPhotoIds: Set<string>,
) {
  if (ctx.policy.communications !== "include") return;

  const emittedTopics = new Set<string>();
  for (const t of ctx.queries.topics.all(h.eventId) as any[]) {
    const rawTid = cleanText(t.topic_id);
    if (!rawTid) continue;
    const fhirTid = topicId(h.eventId, rawTid);
    ctx.addResource(
      toTopicBasic({
        id: fhirTid,
        eventId: h.eventId,
        topicId: rawTid,
        meetingId: h.evMeetingId,
        title: cleanText(t.title) || `Topic ${rawTid}`,
        description: htmlToMarkdown(t.description) || undefined,
        topicType: cleanText(t.topic_type) || undefined,
        fromOrganizer:
          t.from_organizer != null
            ? String(t.from_organizer).toLowerCase() === "yes" ||
              String(t.from_organizer) === "1" ||
              String(t.from_organizer) === "true"
            : undefined,
        messageCount: typeof t.message_count === "number" ? t.message_count : undefined,
        created: unixToIso(t.create_ts),
        lastActivity: unixToIso(t.last_ts),
      }),
      WHOVA_PRIVATE_SCOPE,
    );
    emittedTopics.add(rawTid);
    ctx.stats.topics++;
  }

  // Session Q&A questions (emitted before community_messages so Q&A replies stored in
  // community_messages with m.thread_id = q.question_id can attach via inResponseToRef)
  const emittedQaByQid = new Map<string, { fhirId: string; partOfRef: string }>();
  for (const q of ctx.queries.qa.all(h.eventId) as any[]) {
    const qid = cleanText(q.question_id);
    const body = cleanText(q.title);
    if (!qid || !body) continue;
    const fhirSid = sessionIdMap.get(cleanText(q.program_id));
    const partOfRef = fhirSid ? `Appointment/${fhirSid}` : `Basic/${h.evMeetingId}`;
    const fhirQaId = qaId(h.eventId, qid);
    const senderProfileId = cleanText(q.asker_pid) || undefined;
    const senderPractitionerId = people.resolvePrivateByPid(senderProfileId);
    if (senderPractitionerId) ctx.stats.linkedCommunications++;
    ctx.addResource(
      toMeetingCommunication({
        id: fhirQaId,
        eventId: h.eventId,
        meetingId: h.evMeetingId,
        kind: "meeting-qa",
        partOfRef,
        sent: unixToIso(q.ts_unix),
        senderName: cleanText(q.asker_name) || undefined,
        ...(senderPractitionerId ? { senderPractitionerId } : {}),
        senderProfileId,
        body,
        qaStats: {
          votes: Number(q.votes ?? 0),
          replies: Number(q.replies ?? 0),
          answered: Boolean(q.answered),
          speakerReplied: Boolean(q.speaker_replied),
          ...(cleanText(q.status) ? { status: cleanText(q.status) } : {}),
        },
      }),
      WHOVA_PRIVATE_SCOPE,
    );
    emittedQaByQid.set(qid, { fhirId: fhirQaId, partOfRef });
    ctx.stats.communications++;
  }

  // Community messages + Q&A replies (two-pass so inResponseToRef only targets actually emitted messages)
  const preparedMsgs: { raw: any; fhirId: string; topicRef: string; body: string }[] = [];
  const emittedMsgKeySet = new Set<string>();
  for (const m of ctx.queries.messages.all(h.eventId) as any[]) {
    const rawTid = cleanText(m.topic_id);
    const rawMid = cleanText(m.message_id);
    if (!rawTid || !rawMid) continue;
    let body = cleanText(m.body) || htmlToMarkdown(m.html);
    if (!body && m.special_type) body = `[${cleanText(m.special_type)}]`;
    if (!body) continue;
    if (emittedTopics.has(rawTid)) {
      preparedMsgs.push({
        raw: m,
        fhirId: communityMessageId(h.eventId, rawTid, rawMid),
        topicRef: `Basic/${topicId(h.eventId, rawTid)}`,
        body,
      });
      emittedMsgKeySet.add(`${rawTid}:${rawMid}`);
    } else {
      const rawThread = cleanText(m.thread_id);
      const qaParent = rawThread ? emittedQaByQid.get(rawThread) : undefined;
      if (!qaParent) continue;
      const senderProfileId = cleanText(m.sender_pid) || undefined;
      const senderPractitionerId = people.resolvePrivateByPid(senderProfileId);
      if (senderPractitionerId) ctx.stats.linkedCommunications++;
      ctx.addResource(
        toMeetingCommunication({
          id: communityMessageId(h.eventId, rawTid, rawMid),
          eventId: h.eventId,
          meetingId: h.evMeetingId,
          kind: "meeting-qa",
          partOfRef: qaParent.partOfRef,
          inResponseToRef: `Communication/${qaParent.fhirId}`,
          sent: unixToIso(m.ts_unix),
          senderName: cleanText(m.sender_name) || undefined,
          ...(senderPractitionerId ? { senderPractitionerId } : {}),
          senderProfileId,
          body,
        }),
        WHOVA_PRIVATE_SCOPE,
      );
      ctx.stats.communications++;
    }
  }
  for (const item of preparedMsgs) {
    const m = item.raw;
    const rawTid = cleanText(m.topic_id);
    const rawThread = cleanText(m.thread_id);
    const inResponseToRef =
      rawThread && rawThread !== cleanText(m.message_id) && emittedMsgKeySet.has(`${rawTid}:${rawThread}`)
        ? `Communication/${communityMessageId(h.eventId, rawTid, rawThread)}`
        : undefined;
    const senderProfileId = cleanText(m.sender_pid) || undefined;
    const senderPractitionerId = people.resolvePrivateByPid(senderProfileId);
    if (senderPractitionerId) ctx.stats.linkedCommunications++;
    ctx.addResource(
      toMeetingCommunication({
        id: item.fhirId,
        eventId: h.eventId,
        meetingId: h.evMeetingId,
        kind: "meeting-community",
        partOfRef: item.topicRef,
        inResponseToRef,
        sent: unixToIso(m.ts_unix),
        senderName: cleanText(m.sender_name) || undefined,
        ...(senderPractitionerId ? { senderPractitionerId } : {}),
        senderProfileId,
        body: item.body,
      }),
      WHOVA_PRIVATE_SCOPE,
    );
    ctx.stats.communications++;
  }

  for (const sc of ctx.queries.sessionComments.all(h.eventId) as any[]) {
    const rawSid = cleanText(sc.session_id);
    const uid = cleanText(sc.comment_uid);
    const body = cleanText(sc.body);
    const fhirSid = sessionIdMap.get(rawSid);
    if (!uid || !body || !fhirSid) continue;
    const senderProfileId = cleanText(sc.author_pid) || undefined;
    const senderPractitionerId = people.resolvePrivateByPid(senderProfileId);
    if (senderPractitionerId) ctx.stats.linkedCommunications++;
    ctx.addResource(
      toMeetingCommunication({
        id: sessionCommentId(h.eventId, rawSid, uid),
        eventId: h.eventId,
        meetingId: h.evMeetingId,
        kind: "meeting-session-comment",
        partOfRef: `Appointment/${fhirSid}`,
        sent: unixToIso(sc.ts_unix),
        senderName: cleanText(sc.author_name) || undefined,
        ...(senderPractitionerId ? { senderPractitionerId } : {}),
        senderProfileId,
        body,
      }),
      WHOVA_PRIVATE_SCOPE,
    );
    ctx.stats.communications++;
  }

  if (ctx.policy.photos === "include") {
    for (const pc of ctx.queries.photoComments.all(h.eventId) as any[]) {
      const slideId = cleanText(pc.slide_id);
      const ckey = cleanText(pc.comment_key);
      const body = cleanText(pc.body);
      if (!ckey || !body || !emittedPhotoIds.has(slideId)) continue;
      const senderName = cleanText(pc.author_name) || undefined;
      const senderProfileId = cleanText(pc.author_pid) || undefined;
      const senderPractitionerId = people.resolvePrivateByPid(senderProfileId) ?? people.resolvePrivateByEventName(senderName);
      if (senderPractitionerId) ctx.stats.linkedCommunications++;
      ctx.addResource(
        toMeetingCommunication({
          id: photoCommentId(h.eventId, slideId, ckey),
          eventId: h.eventId,
          meetingId: h.evMeetingId,
          kind: "meeting-photo-comment",
          partOfRef: `Media/${photoId(h.eventId, slideId)}`,
          sent: unixToIso(pc.ts_unix),
          senderName,
          ...(senderPractitionerId ? { senderPractitionerId } : {}),
          senderProfileId,
          body,
        }),
        WHOVA_PRIVATE_SCOPE,
      );
      ctx.stats.communications++;
    }
  }
}

function planEventPolls(ctx: PlanContext, h: EventHeader) {
  if (ctx.policy.polls !== "include") return;
  for (const pl of ctx.queries.polls.all(h.eventId) as any[]) {
    const pid = cleanText(pl.poll_id);
    const title = cleanText(pl.title);
    if (!pid || !title) continue;
    const scope: "session" | "community" = cleanText(pl.poll_scope) === "session" ? "session" : "community";
    const options: MeetingPollOption[] = safeJson<any[]>(pl.options_json, [])
      .map((o, idx) => ({
        id: cleanText(o?.id != null ? String(o.id) : "") || `opt-${idx + 1}`,
        text: cleanText(o?.text ?? o?.label ?? o?.content) || `Option ${idx + 1}`,
        ...(typeof o?.votes === "number" ? { votes: o.votes } : typeof o?.count === "number" ? { votes: o.count } : {}),
      }))
      .filter((o) => o.text);
    const pollRes = toPollQuestionnaire({
      id: pollId(h.eventId, scope, pid),
      eventId: h.eventId,
      pollId: pid,
      meetingId: h.evMeetingId,
      scope,
      title,
      helpText: cleanText(pl.help_text) || undefined,
      created: unixToIso(pl.created_at),
      options,
    });
    if (!options.length) delete pollRes.item;
    ctx.addResource(pollRes, WHOVA_PRIVATE_SCOPE);
    ctx.stats.polls++;
  }
}

function emitPrivatePractitioners(ctx: PlanContext) {
  if (!ctx.emitPrivatePeople) return;
  for (const [id, info] of [...ctx.privatePeopleById.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const metaSub: any[] = [];
    if (info.affiliation) metaSub.push({ url: "affiliation", valueString: info.affiliation });
    if (info.title) metaSub.push({ url: "title", valueString: info.title });
    if (info.location) metaSub.push({ url: "location", valueString: info.location });
    const practitioner = {
      resourceType: "Practitioner",
      id,
      text: narrativeOf([[0, info.name]], info.name),
      active: false,
      name: [{ text: info.name }],
      ...(info.picUrl ? { photo: [{ ...(info.picMime ? { contentType: info.picMime } : {}), url: info.picUrl }] } : {}),
      ...(metaSub.length ? { extension: [{ url: MEETING_EXT.personMeta, extension: metaSub }] } : {}),
    };
    ctx.addResource(practitioner, WHOVA_PRIVATE_SCOPE);
    ctx.stats.privatePractitioners++;
  }
}

// ---------- Top-Level Whova Import Planner ----------

export function planWhovaImport(dbPath: string, site: SiteName, opts: PlanWhovaOptions = {}): WhovaImportPlan {
  const policy = whovaPolicy(site);
  const bindingRows = opts.bindings ?? (opts.bindingsPath ? loadWhovaBindings(opts.bindingsPath) : []);

  const db = new Database(dbPath, { readonly: true });
  try {
    const events = opts.eventId
      ? db.query<any, [string]>("SELECT * FROM events WHERE event_id = ? ORDER BY start_date DESC, event_id ASC").all(opts.eventId)
      : db.query<any, []>("SELECT * FROM events ORDER BY start_date DESC, event_id ASC").all();
    const eventIds = events.map((e) => String(e.event_id));
    const maxMeetings = opts.allBlobs
      ? null
      : opts.slideBlobsMaxMeetings !== undefined
        ? opts.slideBlobsMaxMeetings
        : policy.slideBlobsMaxMeetings;
    const blobEventIds = maxMeetings === null ? [...eventIds] : eventIds.slice(0, maxMeetings);

    const ctx = createPlanContext(db, site, blobEventIds, bindingRows);

    for (const ev of events) {
      const eventId = cleanText(ev.event_id);
      const evName = cleanText(ev.name) || eventId;
      const evMeetingId = meetingId(eventId);
      const evVenueId = venueLocationId(eventId);
      const kind = classifyMeetingKind(evName);
      const mode = normalizeMeetingMode(ev.event_mode, ev.is_virtual);
      const startDate = safeDate(ev.start_date);
      const endDate = safeDate(ev.end_date);
      const header: EventHeader = {
        eventId,
        evName,
        evMeetingId,
        evVenueId,
        kind,
        startDate,
        endDate,
        allowBlobs: ctx.blobEventSet.has(eventId),
      };

      const { trackById, tracks } = planEventTracks(ctx, eventId);

      // Venue Location
      const city = cleanText(ev.city) || undefined;
      const addressText = cleanText(ev.address) || undefined;
      const venueName = addressText || city || (mode === "virtual" ? `${evName} (Virtual)` : evName);
      ctx.addResource(
        toVenueLocation({
          id: evVenueId,
          eventId,
          name: venueName,
          mode,
          city,
          addressText,
          latitude: typeof ev.gps_lat === "number" && Number.isFinite(ev.gps_lat) ? ev.gps_lat : undefined,
          longitude: typeof ev.gps_lng === "number" && Number.isFinite(ev.gps_lng) ? ev.gps_lng : undefined,
        }),
        "public",
      );
      ctx.stats.venues++;

      const { roomPinsByLocId, roomPinsByName } = planEventFloormaps(ctx, header);
      const people = loadEventPeople(ctx, eventId);
      const { sessionIdMap, extraSpeakersFromSessions, sessionCount } = planEventSessions(
        ctx,
        header,
        trackById,
        roomPinsByLocId,
        roomPinsByName,
        people,
      );
      const { slideCount } = planEventDocuments(ctx, header, sessionIdMap);
      const { videoCount } = planEventVideos(ctx, header, sessionIdMap);

      // Meeting Basic (emitted with exact denormalized sessionCount / slideCount / videoCount)
      const aboutMarkdown = redactForSite(htmlToMarkdown(ev.about_html), ctx.stripSecrets, ctx.stripVirtual) || undefined;
      const logoUrl = ctx.resolveAvatarUrl(ev.logo_url, eventId, "public");
      const bannerUrl = ctx.resolveAvatarUrl(ev.banner_url, eventId, "public");
      ctx.addResource(
        toMeetingBasic({
          id: evMeetingId,
          eventId,
          title: evName,
          kind,
          mode,
          startDate,
          endDate,
          timezone: cleanText(ev.timezone) || undefined,
          venueLocationId: evVenueId,
          aboutMarkdown,
          logoUrl,
          bannerUrl,
          tracks,
          sessionCount,
          slideCount,
          videoCount,
        }),
        "public",
      );
      ctx.stats.events++;

      planEventExhibitorsAndSponsors(ctx, header);
      planEventRosters(ctx, header, people, extraSpeakersFromSessions);
      const emittedPhotoIds = planEventPhotos(ctx, header, people);
      planEventCommunications(ctx, header, sessionIdMap, people, emittedPhotoIds);
      planEventPolls(ctx, header);
    }

    emitPrivatePractitioners(ctx);

    for (const b of ctx.blobs.values()) {
      if (ctx.isPublic) assert(b.scope === "public", `Non-public Binary ${b.id} on public site`);
      ctx.stats.binaries++;
      ctx.stats.blobBytes += b.bytes;
    }

    return {
      site,
      dbPath,
      eventIds,
      blobEventIds,
      resources: [...ctx.resources.values()],
      blobs: [...ctx.blobs.values()],
      stats: ctx.stats,
    };
  } finally {
    db.close();
  }
}
