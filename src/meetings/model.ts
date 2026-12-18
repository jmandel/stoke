// Pure FHIR R4 domain model for Stoke Meetings (Whova WGMs, Connectathons, DevDays).
// Zero I/O and strictly browser-safe: shared by scripts/import-whova.ts,
// the FHIR engine, and client/meetings/.

import { CREDITED_AUTHOR, CS_KIND, NS } from "../model";
import { narrativeOf, paragraphs } from "../narrative";

// ---------- CodeSystems, Identifier Systems & Extensions ----------

export const CS_APPOINTMENT_TYPE = `${NS}/CodeSystem/appointment-type`;
export const CS_MEETING_KIND = `${NS}/CodeSystem/meeting-kind`;
export const CS_MEETING_MODE = `${NS}/CodeSystem/meeting-mode`;
export const CS_MEETING_PARTICIPANT = `${NS}/CodeSystem/meeting-participant`;
export const CS_MEETING_MATERIAL = `${NS}/CodeSystem/meeting-material`;
export const CS_MEETING_COMMUNICATION = `${NS}/CodeSystem/meeting-communication`;
export const CS_MEETING_TOPIC_TYPE = `${NS}/CodeSystem/meeting-topic-type`;
export const CS_MEETING_ORG_TYPE = `${NS}/CodeSystem/meeting-organization-type`;
export const CS_MEETING_LIST = `${NS}/CodeSystem/meeting-list`;
export const CS_LOCATION_PHYSICAL_TYPE = "http://terminology.hl7.org/CodeSystem/location-physical-type";
export const CS_MEDIA_TYPE = "http://terminology.hl7.org/CodeSystem/media-type";

export const SYS_WHOVA_EVENT = "https://whova.com/event";
export const SYS_WHOVA_SESSION = "https://whova.com/session";
export const SYS_WHOVA_LOCATION = "https://whova.com/location";
export const SYS_WHOVA_TRACK = "https://whova.com/track";
export const SYS_WHOVA_PROFILE = "https://whova.com/profile";
export const SYS_WHOVA_DOCUMENT = "https://whova.com/document";
export const SYS_WHOVA_TOPIC = "https://whova.com/topic";
export const SYS_WHOVA_QA = "https://whova.com/qa";
export const SYS_WHOVA_POLL = "https://whova.com/poll";

export const MEETING_APPOINTMENT_CODE = "meeting-session";
export const MEETING_BASIC_CODE = "meeting";
export const MEETING_TOPIC_CODE = "meeting-topic";

export const MEETING_EXT = {
  // Meeting Basic extensions
  title: `${NS}/StructureDefinition/meeting-title`,
  period: `${NS}/StructureDefinition/meeting-period`,
  timezone: `${NS}/StructureDefinition/meeting-timezone`,
  mode: `${NS}/StructureDefinition/meeting-mode`,
  kind: `${NS}/StructureDefinition/meeting-kind`,
  about: `${NS}/StructureDefinition/meeting-about`,
  logo: `${NS}/StructureDefinition/meeting-logo`,
  banner: `${NS}/StructureDefinition/meeting-banner`,
  track: `${NS}/StructureDefinition/meeting-track`,
  relatedPage: `${NS}/StructureDefinition/meeting-related-page`,
  sessionCount: `${NS}/StructureDefinition/meeting-session-count`,
  slideCount: `${NS}/StructureDefinition/meeting-slide-count`,
  videoCount: `${NS}/StructureDefinition/meeting-video-count`,

  // Shared meeting back-reference (List, OrganizationAffiliation, Questionnaire)
  meeting: `${NS}/StructureDefinition/meeting-reference`,

  // Room Location extension (Leaflet / image-canvas pin coordinates, NEVER WGS84)
  floormapPin: `${NS}/StructureDefinition/location-floormap-pin`,

  // Session Appointment extensions
  virtualEndpoint: `${NS}/StructureDefinition/meeting-virtual-endpoint`,
  sessionStats: `${NS}/StructureDefinition/meeting-session-stats`,

  // Topic Basic extensions
  topicTitle: `${NS}/StructureDefinition/meeting-topic-title`,
  topicDescription: `${NS}/StructureDefinition/meeting-topic-description`,
  topicType: `${NS}/StructureDefinition/meeting-topic-type`,
  fromOrganizer: `${NS}/StructureDefinition/meeting-topic-organizer`,
  topicStats: `${NS}/StructureDefinition/meeting-topic-stats`,

  // Q&A Communication extension
  qaStats: `${NS}/StructureDefinition/meeting-qa-stats`,

  // Photo Media extension
  photoStats: `${NS}/StructureDefinition/meeting-photo-stats`,

  // Poll Questionnaire extensions
  pollScope: `${NS}/StructureDefinition/meeting-poll-scope`,
  pollSubject: `${NS}/StructureDefinition/meeting-poll-subject`,
  pollOptionVotes: `${NS}/StructureDefinition/meeting-poll-votes`,

  // Sponsor / Exhibitor OrganizationAffiliation extensions
  orgSlogan: `${NS}/StructureDefinition/meeting-org-slogan`,
  orgDescription: `${NS}/StructureDefinition/meeting-org-description`,
  orgLogo: `${NS}/StructureDefinition/meeting-org-logo`,
  orgBooth: `${NS}/StructureDefinition/meeting-org-booth`,

  // Speaker / Attendee List.entry extension
  personMeta: `${NS}/StructureDefinition/meeting-person-meta`,
} as const;

// ---------- Browser-Safe Pure-JS SHA-256 & Hex/Base64 ----------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) & ~63);
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

// ---------- Deterministic ID Builders (all strictly [A-Za-z0-9.-]{1,64}) ----------

function shaHex(parts: readonly string[], len = 24): string {
  return sha256Hex(JSON.stringify(parts)).slice(0, len);
}

function slugPart(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function boundedId(prefix: string, parts: readonly string[], humanParts?: readonly string[]): string {
  if (humanParts) {
    const joined = humanParts.map(slugPart).filter(Boolean).join("-");
    const candidate = `${prefix}-${joined}`;
    if (joined && candidate.length <= 64 && /^[A-Za-z0-9.-]{1,64}$/.test(candidate)) {
      return candidate;
    }
  }
  return `${prefix}-${shaHex(parts, 24)}`;
}

export const meetingId = (eventId: string) =>
  boundedId("whova-ev", ["event", eventId], [eventId]);

export const venueLocationId = (eventId: string) =>
  boundedId("whova-venue", ["venue", eventId], [eventId]);

export const roomLocationId = (eventId: string, locIdOrName: string) => {
  const safe = slugPart(locIdOrName);
  const direct = `whova-room-${slugPart(eventId)}-${safe}`;
  if (safe && /^\d+$/.test(locIdOrName.trim()) && direct.length <= 64) {
    return direct;
  }
  return `whova-room-${shaHex(["room", eventId, locIdOrName.trim().toLowerCase()], 24)}`;
};

export const sessionId = (eventId: string, rawSessionId: string) =>
  boundedId("whova-s", ["session", eventId, rawSessionId], [eventId, rawSessionId]);

export const documentId = (eventId: string, docKey: string) =>
  `whova-doc-${shaHex(["doc", eventId, docKey], 24)}`;

export const videoId = (eventId: string, videoKey: string) =>
  `whova-vid-${shaHex(["vid", eventId, videoKey], 24)}`;

export const floormapId = (eventId: string, mapId: string) =>
  boundedId("whova-map", ["map", eventId, mapId], [eventId, mapId]);

export const photoId = (eventId: string, slideId: string) =>
  boundedId("whova-ph", ["photo", eventId, slideId], [eventId, slideId]);

export const qaId = (eventId: string, questionId: string) =>
  boundedId("whova-qa", ["qa", eventId, questionId], [eventId, questionId]);

export const sessionCommentId = (eventId: string, rawSessionId: string, commentUid: string) =>
  `whova-sc-${shaHex(["sc", eventId, rawSessionId, commentUid], 24)}`;

export const topicId = (eventId: string, rawTopicId: string) =>
  boundedId("whova-topic", ["topic", eventId, rawTopicId], [eventId, rawTopicId]);

export const communityMessageId = (eventId: string, rawTopicId: string, messageId: string) =>
  `whova-cm-${shaHex(["cm", eventId, rawTopicId, messageId], 24)}`;

export const photoCommentId = (eventId: string, slideId: string, commentKey: string) =>
  `whova-pc-${shaHex(["pc", eventId, slideId, commentKey], 24)}`;

export const pollId = (eventId: string, scope: string, rawPollId: string) =>
  `whova-poll-${shaHex(["poll", eventId, scope, rawPollId], 24)}`;

export const organizationId = (name: string) =>
  `whova-org-${shaHex(["org", name.trim().toLowerCase()], 24)}`;

export const affiliationId = (eventId: string, kind: "exhibitor" | "sponsor", sourceId: string) =>
  `whova-aff-${shaHex(["aff", eventId, kind, sourceId], 24)}`;

export const speakersListId = (eventId: string) =>
  boundedId("whova-speakers", ["speakers", eventId], [eventId]);

export const attendeesListId = (eventId: string) =>
  boundedId("whova-attendees", ["attendees", eventId], [eventId]);

export const binaryId = (sha256: string) => {
  const clean = sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) throw new Error("Expected 64-char hex sha256");
  return `whova-b-${clean.slice(0, 32)}`;
};

// ---------- Domain Types ----------

export type MeetingKind = "wgm" | "connectathon" | "devdays" | "other";
export type MeetingMode = "in-person" | "hybrid" | "virtual";

export interface MeetingTrack {
  id: string;
  name: string;
  kind: "track" | "tag";
  color?: string;
}

export interface MeetingEvent {
  id: string;
  eventId: string;
  title: string;
  kind: MeetingKind;
  mode: MeetingMode;
  startDate?: string;
  endDate?: string;
  timezone?: string;
  venueLocationId?: string;
  aboutMarkdown?: string;
  logoUrl?: string;
  bannerUrl?: string;
  tracks: MeetingTrack[];
  relatedPageIds?: string[];
  sessionCount?: number;
  slideCount?: number;
  videoCount?: number;
}

export interface VenueLocation {
  id: string;
  eventId: string;
  name: string;
  mode: MeetingMode;
  city?: string;
  addressText?: string;
  latitude?: number;
  longitude?: number;
  managingOrganizationRef?: string;
}

export interface FloormapPin {
  mapDocumentId: string;
  x: number;
  y: number;
}

export interface RoomLocation {
  id: string;
  eventId: string;
  locId?: string;
  name: string;
  venueLocationId: string;
  pin?: FloormapPin;
}

export interface SessionSpeaker {
  name: string;
  practitionerId?: string;
  profileId?: string;
  role?: "speaker" | "moderator" | "host";
}

export interface SessionTrackRef {
  id: string;
  name: string;
  kind?: "track" | "tag";
}

export interface VirtualEndpoint {
  service?: string;
  url?: string;
  meetingId?: string;
  password?: string;
  type?: string;
}

export interface SessionStats {
  likes?: number;
  adds?: number;
  comments?: number;
  questions?: number;
}

export interface MeetingSession {
  id: string;
  eventId: string;
  sessionId: string;
  meetingId: string;
  title: string;
  status: "booked" | "fulfilled" | "cancelled";
  kind: MeetingKind;
  start?: string;
  end?: string;
  minutesDuration?: number;
  descriptionMarkdown?: string;
  roomLocationId?: string;
  roomDisplay?: string;
  parentSessionId?: string;
  tracks: SessionTrackRef[];
  speakers: SessionSpeaker[];
  virtualEndpoints?: VirtualEndpoint[];
  stats?: SessionStats;
}

export type MeetingMaterialKind = "slide-deck" | "handout" | "video-recording" | "floormap";

export interface MeetingMaterial {
  id: string;
  eventId: string;
  sourceKey: string;
  meetingId: string;
  kind: MeetingMaterialKind;
  title: string;
  description?: string;
  contentType?: string;
  url: string;
  sizeBytes?: number;
  sha256?: string;
  date?: string;
  sessionId?: string;
  venueLocationId?: string;
  extractedText?: string;
}

export interface MeetingPhoto {
  id: string;
  eventId: string;
  slideId: string;
  meetingId: string;
  venueLocationId?: string;
  caption?: string;
  created?: string;
  sharerName?: string;
  sharerPractitionerId?: string;
  sharerProfileId?: string;
  contentType?: string;
  url: string;
  sizeBytes?: number;
  sha256?: string;
  likes?: number;
  comments?: number;
}

export type MeetingCommunicationKind =
  | "meeting-qa"
  | "meeting-session-comment"
  | "meeting-community"
  | "meeting-photo-comment";

export interface QaStats {
  votes?: number;
  replies?: number;
  answered?: boolean;
  speakerReplied?: boolean;
  status?: string;
}

export interface MeetingCommunication {
  id: string;
  eventId: string;
  meetingId: string;
  kind: MeetingCommunicationKind;
  partOfRef: string;
  inResponseToRef?: string;
  sent?: string;
  senderName?: string;
  senderPractitionerId?: string;
  senderProfileId?: string;
  body: string;
  qaStats?: QaStats;
}

export interface MeetingTopic {
  id: string;
  eventId: string;
  topicId: string;
  meetingId: string;
  title: string;
  description?: string;
  topicType?: string;
  fromOrganizer?: boolean;
  messageCount?: number;
  created?: string;
  lastActivity?: string;
}

export interface MeetingPollOption {
  id: string;
  text: string;
  votes?: number;
}

export interface MeetingPoll {
  id: string;
  eventId: string;
  pollId: string;
  meetingId: string;
  scope: "session" | "community";
  subjectRef?: string;
  title: string;
  helpText?: string;
  created?: string;
  options: MeetingPollOption[];
}

export interface MeetingOrganization {
  id: string;
  name: string;
  kind: "exhibitor" | "sponsor";
}

export interface MeetingAffiliation {
  id: string;
  eventId: string;
  meetingId: string;
  kind: "exhibitor" | "sponsor";
  organizationId: string;
  organizationName: string;
  primaryOrganizationRef?: string;
  tier?: string;
  slogan?: string;
  description?: string;
  booth?: string;
  logoUrl?: string;
  startDate?: string;
  endDate?: string;
}

export interface MeetingRosterPerson {
  name: string;
  practitionerId?: string;
  profileId?: string;
  affiliation?: string;
  title?: string;
  location?: string;
  bio?: string;
  picUrl?: string;
  categories?: string[];
}

export interface MeetingRoster {
  id: string;
  eventId: string;
  meetingId: string;
  venueLocationId?: string;
  date?: string;
  kind: "speakers" | "attendees";
  title: string;
  people: MeetingRosterPerson[];
}

// ---------- Helpers ----------

const coding = (system: string, code: string, display?: string) => ({
  coding: [{ system, code, ...(display ? { display } : {}) }],
  ...(display ? { text: display } : {}),
});

const ext = (list: any[] | undefined, url: string) => list?.find((e) => e.url === url);
const exts = (list: any[] | undefined, url: string) => (list ?? []).filter((e) => e.url === url);
const sub = (parent: any, url: string) => parent?.extension?.find((e: any) => e.url === url);

function sha256Base64(hex: string): string {
  let bin = "";
  for (let i = 0; i < hex.length; i += 2) {
    bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  }
  return btoa(bin);
}

function base64ToHex(b64: string): string {
  const bin = atob(b64);
  let hex = "";
  for (let i = 0; i < bin.length; i++) {
    hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
  }
  return hex;
}

export function classifyMeetingKind(name: string): MeetingKind {
  const n = name.toLowerCase();
  if (n.includes("devdays")) return "devdays";
  const hasWgm = /\bwgm\b|working group meeting|plenary/.test(n);
  const hasCat = n.includes("connectathon");
  if (hasWgm) return "wgm";
  if (hasCat) return "connectathon";
  return "other";
}

export function normalizeMeetingMode(mode?: string | null, isVirtual?: string | null): MeetingMode {
  const m = (mode ?? "").trim().toLowerCase();
  if (m === "hybrid") return "hybrid";
  if (m === "virtual") return "virtual";
  if (m === "in_person" || m === "in-person") return "in-person";
  return (isVirtual ?? "").trim().toLowerCase() === "yes" ? "virtual" : "in-person";
}

export function isMeetingAppointment(r: any): boolean {
  if (r?.resourceType !== "Appointment") return false;
  return Boolean(
    r.appointmentType?.coding?.some(
      (c: any) => c.system === CS_APPOINTMENT_TYPE && c.code === MEETING_APPOINTMENT_CODE,
    ),
  );
}

// ---------- 1. Meeting Event (Basic) ----------

export function toMeetingBasic(m: MeetingEvent): any {
  const extension: any[] = [
    { url: MEETING_EXT.title, valueString: m.title },
    { url: MEETING_EXT.kind, valueCode: m.kind },
    { url: MEETING_EXT.mode, valueCode: m.mode },
  ];
  if (m.startDate || m.endDate) {
    extension.push({
      url: MEETING_EXT.period,
      valuePeriod: {
        ...(m.startDate ? { start: m.startDate } : {}),
        ...(m.endDate ? { end: m.endDate } : {}),
      },
    });
  }
  if (m.timezone) extension.push({ url: MEETING_EXT.timezone, valueString: m.timezone });
  if (m.aboutMarkdown) extension.push({ url: MEETING_EXT.about, valueMarkdown: m.aboutMarkdown });
  if (m.logoUrl) extension.push({ url: MEETING_EXT.logo, valueUrl: m.logoUrl });
  if (m.bannerUrl) extension.push({ url: MEETING_EXT.banner, valueUrl: m.bannerUrl });
  for (const t of m.tracks) {
    extension.push({
      url: MEETING_EXT.track,
      extension: [
        { url: "id", valueString: t.id },
        { url: "name", valueString: t.name },
        { url: "kind", valueCode: t.kind },
        ...(t.color ? [{ url: "color", valueString: t.color }] : []),
      ],
    });
  }
  for (const pageId of m.relatedPageIds ?? []) {
    extension.push({
      url: MEETING_EXT.relatedPage,
      valueReference: { reference: `Composition/${pageId}` },
    });
  }
  if (typeof m.sessionCount === "number" && Number.isFinite(m.sessionCount)) {
    extension.push({ url: MEETING_EXT.sessionCount, valueInteger: Math.trunc(m.sessionCount) });
  }
  if (typeof m.slideCount === "number" && Number.isFinite(m.slideCount)) {
    extension.push({ url: MEETING_EXT.slideCount, valueInteger: Math.trunc(m.slideCount) });
  }
  if (typeof m.videoCount === "number" && Number.isFinite(m.videoCount)) {
    extension.push({ url: MEETING_EXT.videoCount, valueInteger: Math.trunc(m.videoCount) });
  }
  return {
    resourceType: "Basic",
    id: m.id,
    text: narrativeOf([[1, m.title], ...paragraphs(m.aboutMarkdown)], m.title),
    identifier: [{ system: SYS_WHOVA_EVENT, value: m.eventId }],
    code: coding(CS_KIND, MEETING_BASIC_CODE, "Meeting"),
    ...(m.venueLocationId ? { subject: { reference: `Location/${m.venueLocationId}` } } : {}),
    ...(m.startDate ? { created: m.startDate.slice(0, 10) } : {}),
    extension,
  };
}

export function fromMeetingBasic(r: any): MeetingEvent | null {
  if (
    r?.resourceType !== "Basic" ||
    !r.code?.coding?.some((c: any) => c.system === CS_KIND && c.code === MEETING_BASIC_CODE)
  )
    return null;
  const eventId = r.identifier?.find((i: any) => i.system === SYS_WHOVA_EVENT)?.value;
  const title = ext(r.extension, MEETING_EXT.title)?.valueString;
  if (!eventId || !title) return null;
  const period = ext(r.extension, MEETING_EXT.period)?.valuePeriod;
  const tracks: MeetingTrack[] = exts(r.extension, MEETING_EXT.track)
    .map((e) => ({
      id: sub(e, "id")?.valueString,
      name: sub(e, "name")?.valueString,
      kind: (sub(e, "kind")?.valueCode ?? "track") as "track" | "tag",
      color: sub(e, "color")?.valueString,
    }))
    .filter((t) => t.id && t.name);
  const relatedPageIds = exts(r.extension, MEETING_EXT.relatedPage)
    .map((e) => e.valueReference?.reference?.replace(/^Composition\//, ""))
    .filter(Boolean);
  const sessionCount = ext(r.extension, MEETING_EXT.sessionCount)?.valueInteger;
  const slideCount = ext(r.extension, MEETING_EXT.slideCount)?.valueInteger;
  const videoCount = ext(r.extension, MEETING_EXT.videoCount)?.valueInteger;
  return {
    id: r.id,
    eventId,
    title,
    kind: (ext(r.extension, MEETING_EXT.kind)?.valueCode ?? "other") as MeetingKind,
    mode: (ext(r.extension, MEETING_EXT.mode)?.valueCode ?? "in-person") as MeetingMode,
    startDate: period?.start,
    endDate: period?.end,
    timezone: ext(r.extension, MEETING_EXT.timezone)?.valueString,
    venueLocationId: r.subject?.reference?.replace(/^Location\//, ""),
    aboutMarkdown: ext(r.extension, MEETING_EXT.about)?.valueMarkdown,
    logoUrl: ext(r.extension, MEETING_EXT.logo)?.valueUrl,
    bannerUrl: ext(r.extension, MEETING_EXT.banner)?.valueUrl,
    tracks,
    ...(relatedPageIds.length ? { relatedPageIds } : {}),
    ...(typeof sessionCount === "number" ? { sessionCount } : {}),
    ...(typeof slideCount === "number" ? { slideCount } : {}),
    ...(typeof videoCount === "number" ? { videoCount } : {}),
  };
}

// ---------- 2. Venue & Room Locations ----------

export function toVenueLocation(v: VenueLocation): any {
  const physCode = v.mode === "virtual" ? "vi" : "si";
  const physDisplay = v.mode === "virtual" ? "Virtual" : "Site";
  const hasPos = typeof v.latitude === "number" && Number.isFinite(v.latitude) &&
    typeof v.longitude === "number" && Number.isFinite(v.longitude);
  return {
    resourceType: "Location",
    id: v.id,
    text: narrativeOf([[1, v.name], [0, [v.addressText, v.city].filter(Boolean).join(" · ")]], v.name),
    identifier: [{ system: SYS_WHOVA_LOCATION, value: `${v.eventId}:venue` }],
    status: "active",
    name: v.name,
    mode: "instance",
    physicalType: coding(CS_LOCATION_PHYSICAL_TYPE, physCode, physDisplay),
    ...(v.city || v.addressText
      ? { address: { ...(v.addressText ? { text: v.addressText } : {}), ...(v.city ? { city: v.city } : {}) } }
      : {}),
    ...(hasPos ? { position: { longitude: v.longitude, latitude: v.latitude } } : {}),
    ...(v.managingOrganizationRef ? { managingOrganization: { reference: v.managingOrganizationRef } } : {}),
  };
}

export function fromVenueLocation(r: any): VenueLocation | null {
  if (r?.resourceType !== "Location" || !r.name) return null;
  const idVal = r.identifier?.find((i: any) => i.system === SYS_WHOVA_LOCATION)?.value as string | undefined;
  if (!idVal?.endsWith(":venue")) return null;
  const eventId = idVal.slice(0, -":venue".length);
  const isVirt = r.physicalType?.coding?.some((c: any) => c.code === "vi");
  return {
    id: r.id,
    eventId,
    name: r.name,
    mode: isVirt ? "virtual" : "in-person",
    city: r.address?.city,
    addressText: r.address?.text,
    latitude: r.position?.latitude,
    longitude: r.position?.longitude,
    managingOrganizationRef: r.managingOrganization?.reference,
  };
}

export function toRoomLocation(room: RoomLocation): any {
  const extension: any[] = [];
  if (room.pin) {
    extension.push({
      url: MEETING_EXT.floormapPin,
      extension: [
        { url: "map", valueReference: { reference: `DocumentReference/${room.pin.mapDocumentId}` } },
        { url: "x", valueDecimal: room.pin.x },
        { url: "y", valueDecimal: room.pin.y },
      ],
    });
  }
  return {
    resourceType: "Location",
    id: room.id,
    text: narrativeOf([[0, room.name]], room.name),
    identifier: [
      {
        system: SYS_WHOVA_LOCATION,
        value: `${room.eventId}:${room.locId ?? room.name}`,
      },
    ],
    status: "active",
    name: room.name,
    mode: "instance",
    physicalType: coding(CS_LOCATION_PHYSICAL_TYPE, "ro", "Room"),
    partOf: { reference: `Location/${room.venueLocationId}` },
    ...(extension.length ? { extension } : {}),
  };
}

export function fromRoomLocation(r: any): RoomLocation | null {
  if (r?.resourceType !== "Location" || !r.partOf?.reference || !r.name) return null;
  const idVal = r.identifier?.find((i: any) => i.system === SYS_WHOVA_LOCATION)?.value as string | undefined;
  if (!idVal || idVal.endsWith(":venue")) return null;
  const sep = idVal.indexOf(":");
  if (sep < 0) return null;
  const eventId = idVal.slice(0, sep);
  const rawLoc = idVal.slice(sep + 1);
  const pinExt = ext(r.extension, MEETING_EXT.floormapPin);
  const pin: FloormapPin | undefined = pinExt
    ? {
        mapDocumentId: sub(pinExt, "map")?.valueReference?.reference?.replace(/^DocumentReference\//, ""),
        x: sub(pinExt, "x")?.valueDecimal,
        y: sub(pinExt, "y")?.valueDecimal,
      }
    : undefined;
  return {
    id: r.id,
    eventId,
    locId: rawLoc !== r.name ? rawLoc : undefined,
    name: r.name,
    venueLocationId: r.partOf.reference.replace(/^Location\//, ""),
    ...(pin?.mapDocumentId && typeof pin.x === "number" && typeof pin.y === "number" ? { pin } : {}),
  };
}

// ---------- 3. Session (Appointment) ----------

export function toSessionAppointment(s: MeetingSession): any {
  const participant: any[] = [];
  for (const sp of s.speakers) {
    const actor: any = { display: sp.name };
    if (sp.practitionerId) {
      actor.reference = `Practitioner/${sp.practitionerId}`;
    } else if (sp.profileId) {
      actor.identifier = { system: SYS_WHOVA_PROFILE, value: `${s.eventId}:${sp.profileId}` };
    }
    participant.push({
      type: [coding(CS_MEETING_PARTICIPANT, sp.role ?? "speaker", sp.role ?? "Speaker")],
      actor,
      status: "accepted",
    });
  }
  if (s.roomLocationId) {
    participant.push({
      actor: {
        reference: `Location/${s.roomLocationId}`,
        ...(s.roomDisplay ? { display: s.roomDisplay } : {}),
      },
      status: "accepted",
    });
  }
  if (!participant.length) {
    participant.push({
      type: [coding(CS_MEETING_PARTICIPANT, "host", "Host")],
      status: "accepted",
    });
  }

  const supportingInformation: any[] = [{ reference: `Basic/${s.meetingId}` }];
  if (s.parentSessionId) {
    supportingInformation.push({ reference: `Appointment/${s.parentSessionId}` });
  }

  const extension: any[] = [];
  for (const ep of s.virtualEndpoints ?? []) {
    const subExts: any[] = [];
    if (ep.service) subExts.push({ url: "service", valueString: ep.service });
    if (ep.url) subExts.push({ url: "url", valueUrl: ep.url });
    if (ep.meetingId) subExts.push({ url: "meetingId", valueString: ep.meetingId });
    if (ep.password) subExts.push({ url: "password", valueString: ep.password });
    if (ep.type) subExts.push({ url: "type", valueString: ep.type });
    if (subExts.length) extension.push({ url: MEETING_EXT.virtualEndpoint, extension: subExts });
  }
  if (s.stats) {
    const subExts: any[] = [];
    if (typeof s.stats.likes === "number") subExts.push({ url: "likes", valueInteger: s.stats.likes });
    if (typeof s.stats.adds === "number") subExts.push({ url: "adds", valueInteger: s.stats.adds });
    if (typeof s.stats.comments === "number") subExts.push({ url: "comments", valueInteger: s.stats.comments });
    if (typeof s.stats.questions === "number") subExts.push({ url: "questions", valueInteger: s.stats.questions });
    if (subExts.length) extension.push({ url: MEETING_EXT.sessionStats, extension: subExts });
  }

  const narrativeBlocks: [number, string][] = [
    [1, s.title],
    ...(s.tracks.length ? [[0, s.tracks.map((t) => t.name).join(" · ")] as [number, string]] : []),
    ...(s.speakers.length ? [[0, s.speakers.map((sp) => sp.name).join(", ")] as [number, string]] : []),
    ...(s.roomDisplay ? [[0, s.roomDisplay] as [number, string]] : []),
    ...paragraphs(s.descriptionMarkdown),
  ];

  const validDuration = typeof s.minutesDuration === "number" && s.minutesDuration > 0 ? s.minutesDuration : undefined;

  return {
    resourceType: "Appointment",
    id: s.id,
    text: narrativeOf(narrativeBlocks, s.title),
    identifier: [{ system: SYS_WHOVA_SESSION, value: `${s.eventId}:${s.sessionId}` }],
    status: s.status,
    serviceCategory: [coding(CS_MEETING_KIND, s.kind, s.kind)],
    ...(s.tracks.length
      ? {
          serviceType: s.tracks.map((t) =>
            coding(`${SYS_WHOVA_TRACK}/${s.eventId}`, t.id, t.name),
          ),
        }
      : {}),
    appointmentType: coding(CS_APPOINTMENT_TYPE, MEETING_APPOINTMENT_CODE, "Meeting session"),
    description: s.title,
    supportingInformation,
    ...(s.start ? { start: s.start } : {}),
    ...(s.end ? { end: s.end } : {}),
    ...(validDuration ? { minutesDuration: validDuration } : {}),
    ...(s.descriptionMarkdown ? { comment: s.descriptionMarkdown } : {}),
    participant,
    ...(extension.length ? { extension } : {}),
  };
}

export function fromSessionAppointment(r: any): MeetingSession | null {
  if (!isMeetingAppointment(r)) return null;
  const idVal = r.identifier?.find((i: any) => i.system === SYS_WHOVA_SESSION)?.value as string | undefined;
  const sep = idVal?.indexOf(":") ?? -1;
  if (!idVal || sep < 0) return null;
  const eventId = idVal.slice(0, sep);
  const rawSessionId = idVal.slice(sep + 1);
  const meetingRef = r.supportingInformation?.find((s: any) => s.reference?.startsWith("Basic/"))?.reference;
  if (!meetingRef) return null;
  const parentRef = r.supportingInformation?.find((s: any) => s.reference?.startsWith("Appointment/"))?.reference;

  const speakers: SessionSpeaker[] = [];
  let roomLocationId: string | undefined;
  let roomDisplay: string | undefined;
  for (const p of r.participant ?? []) {
    const ref: string | undefined = p.actor?.reference;
    if (ref?.startsWith("Location/")) {
      roomLocationId = ref.slice("Location/".length);
      roomDisplay = p.actor.display;
      continue;
    }
    const roleCode = p.type?.[0]?.coding?.find((c: any) => c.system === CS_MEETING_PARTICIPANT)?.code;
    if (roleCode === "host" && !p.actor) continue;
    if (p.actor?.display || ref?.startsWith("Practitioner/")) {
      const profVal = p.actor?.identifier?.system === SYS_WHOVA_PROFILE ? p.actor.identifier.value : undefined;
      speakers.push({
        name: p.actor?.display ?? ref ?? "",
        practitionerId: ref?.startsWith("Practitioner/") ? ref.slice("Practitioner/".length) : undefined,
        profileId: profVal?.includes(":") ? profVal.split(":").slice(1).join(":") : undefined,
        role: (roleCode as SessionSpeaker["role"]) ?? "speaker",
      });
    }
  }

  const tracks: SessionTrackRef[] = (r.serviceType ?? [])
    .map((cc: any) => {
      const c = cc.coding?.[0];
      return c?.code ? { id: c.code, name: c.display ?? cc.text ?? c.code } : null;
    })
    .filter(Boolean);

  const virtualEndpoints: VirtualEndpoint[] = exts(r.extension, MEETING_EXT.virtualEndpoint).map((e) => ({
    service: sub(e, "service")?.valueString,
    url: sub(e, "url")?.valueUrl,
    meetingId: sub(e, "meetingId")?.valueString,
    password: sub(e, "password")?.valueString,
    type: sub(e, "type")?.valueString,
  }));

  const statsExt = ext(r.extension, MEETING_EXT.sessionStats);
  const stats: SessionStats | undefined = statsExt
    ? {
        likes: sub(statsExt, "likes")?.valueInteger,
        adds: sub(statsExt, "adds")?.valueInteger,
        comments: sub(statsExt, "comments")?.valueInteger,
        questions: sub(statsExt, "questions")?.valueInteger,
      }
    : undefined;

  return {
    id: r.id,
    eventId,
    sessionId: rawSessionId,
    meetingId: meetingRef.slice("Basic/".length),
    title: r.description ?? "",
    status: r.status,
    kind: (r.serviceCategory?.[0]?.coding?.[0]?.code ?? "other") as MeetingKind,
    start: r.start,
    end: r.end,
    minutesDuration: r.minutesDuration,
    descriptionMarkdown: r.comment,
    roomLocationId,
    roomDisplay,
    parentSessionId: parentRef?.slice("Appointment/".length),
    tracks,
    speakers,
    ...(virtualEndpoints.length ? { virtualEndpoints } : {}),
    ...(stats ? { stats } : {}),
  };
}

// ---------- 4. Slides, Handouts, Recordings, Floormaps (DocumentReference) ----------

export function toMaterialDocumentReference(d: MeetingMaterial): any {
  const related: any[] = [{ reference: `Basic/${d.meetingId}` }];
  if (d.sessionId) related.push({ reference: `Appointment/${d.sessionId}` });
  if (d.venueLocationId) related.push({ reference: `Location/${d.venueLocationId}` });

  const attachment: any = {
    url: d.url,
    title: d.title,
    ...(d.contentType ? { contentType: d.contentType } : {}),
    ...(typeof d.sizeBytes === "number" && d.sizeBytes >= 0 ? { size: d.sizeBytes } : {}),
    ...(d.sha256 && /^[a-f0-9]{64}$/i.test(d.sha256) ? { hash: sha256Base64(d.sha256) } : {}),
  };

  const blocks: [number, string][] = [
    [1, d.title],
    ...(d.description ? paragraphs(d.description) : []),
    ...(d.extractedText ? paragraphs(d.extractedText) : []),
  ];

  return {
    resourceType: "DocumentReference",
    id: d.id,
    text: narrativeOf(blocks, d.title),
    identifier: [{ system: SYS_WHOVA_DOCUMENT, value: `${d.eventId}:${d.sourceKey}` }],
    status: "current",
    type: coding(CS_MEETING_MATERIAL, d.kind, d.kind),
    category: [coding(CS_MEETING_MATERIAL, "meeting-material", "Meeting material")],
    ...(d.date ? { date: d.date } : {}),
    description: d.description ? `${d.title} — ${d.description}` : d.title,
    content: [{ attachment }],
    context: { related },
  };
}

export interface ParsedMaterialDocument extends Omit<MeetingMaterial, "url"> {
  url?: string;
  sessionIds: string[];
}

/**
 * Shared parser for meeting material DocumentReferences. Supports both binary-backed
 * records and metadata-only records (where `attachment.url` may be omitted) as well
 * as multi-session `context.related` references.
 */
export function parseMaterialDocumentReference(r: any): ParsedMaterialDocument | null {
  if (r?.resourceType !== "DocumentReference") return null;
  const idVal = r.identifier?.find((i: any) => i.system === SYS_WHOVA_DOCUMENT)?.value as string | undefined;
  const sep = idVal?.indexOf(":") ?? -1;
  if (!idVal || sep < 0) return null;
  const att = r.content?.[0]?.attachment;
  const related: any[] = r.context?.related ?? [];
  const meetingRef = related.find((x) => x.reference?.startsWith("Basic/"))?.reference as string | undefined;
  if (!meetingRef) return null;

  const sessionIds = related
    .map((x) => x.reference as string | undefined)
    .filter((ref): ref is string => Boolean(ref?.startsWith("Appointment/")))
    .map((ref) => ref.slice("Appointment/".length));
  const venueRef = related.find((x) => x.reference?.startsWith("Location/"))?.reference as string | undefined;
  const kind = (r.type?.coding?.find((c: any) => c.system === CS_MEETING_MATERIAL)?.code ??
    "handout") as MeetingMaterialKind;
  const title = att?.title ?? r.description ?? r.id;
  const rawDesc: string | undefined = r.description;
  const prefix = `${title} — `;
  const description =
    rawDesc && rawDesc !== title
      ? rawDesc.startsWith(prefix)
        ? rawDesc.slice(prefix.length)
        : rawDesc
      : undefined;
  const url: string | undefined = typeof att?.url === "string" && att.url.trim() ? att.url.trim() : undefined;
  return {
    id: r.id,
    eventId: idVal.slice(0, sep),
    sourceKey: idVal.slice(sep + 1),
    meetingId: meetingRef.slice("Basic/".length),
    kind,
    title,
    ...(description ? { description } : {}),
    ...(att?.contentType ? { contentType: att.contentType } : {}),
    ...(url ? { url } : {}),
    ...(typeof att?.size === "number" ? { sizeBytes: att.size } : {}),
    ...(att?.hash ? { sha256: base64ToHex(att.hash) } : {}),
    ...(r.date ? { date: r.date } : {}),
    ...(sessionIds[0] ? { sessionId: sessionIds[0] } : {}),
    sessionIds,
    ...(venueRef ? { venueLocationId: venueRef.slice("Location/".length) } : {}),
  };
}

export function fromMaterialDocumentReference(r: any): MeetingMaterial | null {
  const parsed = parseMaterialDocumentReference(r);
  if (!parsed?.url) return null;
  const { sessionIds: _sessionIds, url, ...rest } = parsed;
  return { ...rest, url };
}

// ---------- 5. Event Photos (Media — woodear-only) ----------

export function toPhotoMedia(p: MeetingPhoto): any {
  const extension: any[] = [];
  if (typeof p.likes === "number" || typeof p.comments === "number") {
    extension.push({
      url: MEETING_EXT.photoStats,
      extension: [
        ...(typeof p.likes === "number" ? [{ url: "likes", valueInteger: p.likes }] : []),
        ...(typeof p.comments === "number" ? [{ url: "comments", valueInteger: p.comments }] : []),
      ],
    });
  }
  const operator = p.sharerPractitionerId || p.sharerName
    ? {
        ...(p.sharerPractitionerId ? { reference: `Practitioner/${p.sharerPractitionerId}` } : {}),
        ...(p.sharerName ? { display: p.sharerName } : {}),
        ...(!p.sharerPractitionerId && p.sharerProfileId
          ? { identifier: { system: SYS_WHOVA_PROFILE, value: `${p.eventId}:${p.sharerProfileId}` } }
          : {}),
      }
    : undefined;
  return {
    resourceType: "Media",
    id: p.id,
    text: narrativeOf([[0, p.caption ?? "Event photo"]], "Event photo"),
    identifier: [{ system: SYS_WHOVA_DOCUMENT, value: `${p.eventId}:photo:${p.slideId}` }],
    partOf: [{ reference: `Basic/${p.meetingId}` }],
    status: "completed",
    type: coding(CS_MEDIA_TYPE, "image", "Image"),
    ...(p.venueLocationId ? { subject: { reference: `Location/${p.venueLocationId}` } } : {}),
    ...(p.created ? { createdDateTime: p.created } : {}),
    ...(operator ? { operator } : {}),
    ...(p.caption ? { note: [{ text: p.caption }] } : {}),
    content: {
      url: p.url,
      ...(p.contentType ? { contentType: p.contentType } : {}),
      ...(typeof p.sizeBytes === "number" ? { size: p.sizeBytes } : {}),
      ...(p.sha256 && /^[a-f0-9]{64}$/i.test(p.sha256) ? { hash: sha256Base64(p.sha256) } : {}),
      ...(p.caption ? { title: p.caption.slice(0, 140) } : {}),
    },
    ...(extension.length ? { extension } : {}),
  };
}

export function fromPhotoMedia(r: any): MeetingPhoto | null {
  if (r?.resourceType !== "Media" || !r.content?.url) return null;
  const idVal = r.identifier?.find((i: any) => i.system === SYS_WHOVA_DOCUMENT)?.value as string | undefined;
  const match = /^([^:]+):photo:(.+)$/.exec(idVal ?? "");
  const meetingRef = r.partOf?.find((x: any) => x.reference?.startsWith("Basic/"))?.reference;
  if (!match || !meetingRef) return null;
  const statsExt = ext(r.extension, MEETING_EXT.photoStats);
  const opProf = r.operator?.identifier?.system === SYS_WHOVA_PROFILE ? r.operator.identifier.value : undefined;
  return {
    id: r.id,
    eventId: match[1],
    slideId: match[2],
    meetingId: meetingRef.slice("Basic/".length),
    venueLocationId: r.subject?.reference?.replace(/^Location\//, ""),
    caption: r.note?.[0]?.text,
    created: r.createdDateTime,
    sharerName: r.operator?.display,
    sharerPractitionerId: r.operator?.reference?.replace(/^Practitioner\//, ""),
    sharerProfileId: opProf?.includes(":") ? opProf.split(":").slice(1).join(":") : undefined,
    contentType: r.content.contentType,
    url: r.content.url,
    sizeBytes: r.content.size,
    sha256: r.content.hash ? base64ToHex(r.content.hash) : undefined,
    likes: sub(statsExt, "likes")?.valueInteger,
    comments: sub(statsExt, "comments")?.valueInteger,
  };
}

// ---------- 6. Community Topics (Basic) & Communications (Q&A, Chat, Board, Photo comments) ----------

export function toTopicBasic(t: MeetingTopic): any {
  const extension: any[] = [{ url: MEETING_EXT.topicTitle, valueString: t.title }];
  if (t.description) extension.push({ url: MEETING_EXT.topicDescription, valueMarkdown: t.description });
  if (t.topicType) extension.push({ url: MEETING_EXT.topicType, valueCode: t.topicType });
  if (typeof t.fromOrganizer === "boolean") {
    extension.push({ url: MEETING_EXT.fromOrganizer, valueBoolean: t.fromOrganizer });
  }
  if (typeof t.messageCount === "number" || t.lastActivity) {
    extension.push({
      url: MEETING_EXT.topicStats,
      extension: [
        ...(typeof t.messageCount === "number" ? [{ url: "messages", valueInteger: t.messageCount }] : []),
        ...(t.lastActivity ? [{ url: "lastActivity", valueDateTime: t.lastActivity }] : []),
      ],
    });
  }
  return {
    resourceType: "Basic",
    id: t.id,
    text: narrativeOf([[1, t.title], ...paragraphs(t.description)], t.title),
    identifier: [{ system: SYS_WHOVA_TOPIC, value: `${t.eventId}:${t.topicId}` }],
    code: coding(CS_KIND, MEETING_TOPIC_CODE, "Meeting community topic"),
    subject: { reference: `Basic/${t.meetingId}` },
    ...(t.created ? { created: t.created.slice(0, 10) } : {}),
    extension,
  };
}

export function fromTopicBasic(r: any): MeetingTopic | null {
  if (
    r?.resourceType !== "Basic" ||
    !r.code?.coding?.some((c: any) => c.system === CS_KIND && c.code === MEETING_TOPIC_CODE)
  )
    return null;
  const idVal = r.identifier?.find((i: any) => i.system === SYS_WHOVA_TOPIC)?.value as string | undefined;
  const sep = idVal?.indexOf(":") ?? -1;
  const title = ext(r.extension, MEETING_EXT.topicTitle)?.valueString;
  const meetingRef = r.subject?.reference;
  if (!idVal || sep < 0 || !title || !meetingRef?.startsWith("Basic/")) return null;
  const stats = ext(r.extension, MEETING_EXT.topicStats);
  return {
    id: r.id,
    eventId: idVal.slice(0, sep),
    topicId: idVal.slice(sep + 1),
    meetingId: meetingRef.slice("Basic/".length),
    title,
    description: ext(r.extension, MEETING_EXT.topicDescription)?.valueMarkdown,
    topicType: ext(r.extension, MEETING_EXT.topicType)?.valueCode,
    fromOrganizer: ext(r.extension, MEETING_EXT.fromOrganizer)?.valueBoolean,
    messageCount: sub(stats, "messages")?.valueInteger,
    created: r.created,
    lastActivity: sub(stats, "lastActivity")?.valueDateTime,
  };
}

export function toMeetingCommunication(c: MeetingCommunication): any {
  const extension: any[] = [];
  if (c.senderPractitionerId) {
    extension.push({
      url: CREDITED_AUTHOR,
      valueReference: {
        reference: `Practitioner/${c.senderPractitionerId}`,
        ...(c.senderName ? { display: c.senderName } : {}),
      },
    });
  }
  if (c.qaStats) {
    const qSub: any[] = [];
    if (typeof c.qaStats.votes === "number") qSub.push({ url: "votes", valueInteger: c.qaStats.votes });
    if (typeof c.qaStats.replies === "number") qSub.push({ url: "replies", valueInteger: c.qaStats.replies });
    if (typeof c.qaStats.answered === "boolean") qSub.push({ url: "answered", valueBoolean: c.qaStats.answered });
    if (typeof c.qaStats.speakerReplied === "boolean") {
      qSub.push({ url: "speakerReplied", valueBoolean: c.qaStats.speakerReplied });
    }
    if (c.qaStats.status) qSub.push({ url: "status", valueCode: c.qaStats.status });
    if (qSub.length) extension.push({ url: MEETING_EXT.qaStats, extension: qSub });
  }

  const sender = c.senderPractitionerId || c.senderName
    ? {
        ...(c.senderPractitionerId ? { reference: `Practitioner/${c.senderPractitionerId}` } : {}),
        ...(c.senderName ? { display: c.senderName } : {}),
        ...(!c.senderPractitionerId && c.senderProfileId
          ? { identifier: { system: SYS_WHOVA_PROFILE, value: `${c.eventId}:${c.senderProfileId}` } }
          : {}),
      }
    : undefined;

  return {
    resourceType: "Communication",
    id: c.id,
    text: narrativeOf(paragraphs(c.body), "(empty)"),
    identifier: [{ system: SYS_WHOVA_EVENT, value: c.eventId }],
    status: "completed",
    category: [coding(CS_MEETING_COMMUNICATION, c.kind, c.kind)],
    partOf: [{ reference: c.partOfRef }],
    ...(c.inResponseToRef ? { inResponseTo: [{ reference: c.inResponseToRef }] } : {}),
    about: [{ reference: `Basic/${c.meetingId}` }],
    ...(c.sent ? { sent: c.sent } : {}),
    ...(sender ? { sender } : {}),
    payload: [{ contentString: c.body }],
    ...(extension.length ? { extension } : {}),
  };
}

export function fromMeetingCommunication(r: any): MeetingCommunication | null {
  if (r?.resourceType !== "Communication") return null;
  const kind = r.category?.[0]?.coding?.find((c: any) => c.system === CS_MEETING_COMMUNICATION)?.code as
    | MeetingCommunicationKind
    | undefined;
  const partOfRef = r.partOf?.[0]?.reference as string | undefined;
  const meetingRef = r.about?.find((a: any) => a.reference?.startsWith("Basic/"))?.reference as string | undefined;
  if (!kind || !partOfRef || !meetingRef) return null;
  const qaExt = ext(r.extension, MEETING_EXT.qaStats);
  const qaStats: QaStats | undefined = qaExt
    ? {
        ...(sub(qaExt, "votes")?.valueInteger !== undefined ? { votes: sub(qaExt, "votes").valueInteger } : {}),
        ...(sub(qaExt, "replies")?.valueInteger !== undefined ? { replies: sub(qaExt, "replies").valueInteger } : {}),
        ...(sub(qaExt, "answered")?.valueBoolean !== undefined ? { answered: sub(qaExt, "answered").valueBoolean } : {}),
        ...(sub(qaExt, "speakerReplied")?.valueBoolean !== undefined
          ? { speakerReplied: sub(qaExt, "speakerReplied").valueBoolean }
          : {}),
        ...(sub(qaExt, "status")?.valueCode ? { status: sub(qaExt, "status").valueCode } : {}),
      }
    : undefined;
  const senderProf = r.sender?.identifier?.system === SYS_WHOVA_PROFILE ? r.sender.identifier.value : undefined;
  const meetingIdVal = meetingRef.slice("Basic/".length);
  const eventId =
    r.identifier?.find((i: any) => i.system === SYS_WHOVA_EVENT)?.value ??
    (meetingIdVal.startsWith("whova-ev-") ? meetingIdVal.slice("whova-ev-".length) : "");
  const inResponseToRef = r.inResponseTo?.[0]?.reference;
  const senderPractitionerId = r.sender?.reference?.replace(/^Practitioner\//, "");
  const senderProfileId = senderProf?.includes(":") ? senderProf.split(":").slice(1).join(":") : undefined;
  return {
    id: r.id,
    eventId,
    meetingId: meetingIdVal,
    kind,
    partOfRef,
    ...(inResponseToRef ? { inResponseToRef } : {}),
    ...(r.sent ? { sent: r.sent } : {}),
    ...(r.sender?.display ? { senderName: r.sender.display } : {}),
    ...(senderPractitionerId ? { senderPractitionerId } : {}),
    ...(senderProfileId ? { senderProfileId } : {}),
    body: r.payload?.[0]?.contentString ?? "",
    ...(qaStats ? { qaStats } : {}),
  };
}

// ---------- 7. Polls (Questionnaire) ----------

export function toPollQuestionnaire(p: MeetingPoll): any {
  const extension: any[] = [
    { url: MEETING_EXT.meeting, valueReference: { reference: `Basic/${p.meetingId}` } },
    { url: MEETING_EXT.pollScope, valueCode: p.scope },
    ...(p.subjectRef ? [{ url: MEETING_EXT.pollSubject, valueReference: { reference: p.subjectRef } }] : []),
  ];
  return {
    resourceType: "Questionnaire",
    id: p.id,
    text: narrativeOf(
      [[1, p.title], ...paragraphs(p.helpText), ...p.options.map((o) => [0, o.text] as [number, string])],
      p.title,
    ),
    url: `${NS}/Questionnaire/${p.id}`,
    identifier: [{ system: SYS_WHOVA_POLL, value: `${p.eventId}:${p.scope}:${p.pollId}` }],
    title: p.title,
    status: "retired",
    ...(p.created ? { date: p.created } : {}),
    ...(p.helpText ? { description: p.helpText } : {}),
    extension,
    item: p.options.map((o) => ({
      linkId: o.id,
      text: o.text,
      type: "display",
      ...(typeof o.votes === "number"
        ? { extension: [{ url: MEETING_EXT.pollOptionVotes, valueInteger: o.votes }] }
        : {}),
    })),
  };
}

export function fromPollQuestionnaire(r: any): MeetingPoll | null {
  if (r?.resourceType !== "Questionnaire") return null;
  const idVal = r.identifier?.find((i: any) => i.system === SYS_WHOVA_POLL)?.value as string | undefined;
  const parts = idVal?.split(":");
  const meetingRef = ext(r.extension, MEETING_EXT.meeting)?.valueReference?.reference;
  if (!parts || parts.length < 3 || !meetingRef?.startsWith("Basic/")) return null;
  return {
    id: r.id,
    eventId: parts[0],
    scope: (parts[1] === "session" ? "session" : "community") as "session" | "community",
    pollId: parts.slice(2).join(":"),
    meetingId: meetingRef.slice("Basic/".length),
    subjectRef: ext(r.extension, MEETING_EXT.pollSubject)?.valueReference?.reference,
    title: r.title ?? "",
    helpText: r.description,
    created: r.date,
    options: (r.item ?? []).map((it: any) => ({
      id: it.linkId,
      text: it.text ?? "",
      votes: ext(it.extension, MEETING_EXT.pollOptionVotes)?.valueInteger,
    })),
  };
}

// ---------- 8. Exhibitors & Sponsors (Organization + OrganizationAffiliation) ----------

export function toMeetingOrganization(o: MeetingOrganization): any {
  const code = o.kind === "sponsor" ? "meeting-sponsor" : "meeting-exhibitor";
  return {
    resourceType: "Organization",
    id: o.id,
    text: narrativeOf([[0, o.name]], o.name),
    active: true,
    type: [coding(CS_MEETING_ORG_TYPE, code, o.kind)],
    name: o.name,
  };
}

export function toMeetingAffiliation(a: MeetingAffiliation): any {
  const code = a.kind === "sponsor" ? "meeting-sponsor" : "meeting-exhibitor";
  const extension: any[] = [
    { url: MEETING_EXT.meeting, valueReference: { reference: `Basic/${a.meetingId}` } },
    ...(a.slogan ? [{ url: MEETING_EXT.orgSlogan, valueString: a.slogan }] : []),
    ...(a.description ? [{ url: MEETING_EXT.orgDescription, valueMarkdown: a.description }] : []),
    ...(a.logoUrl ? [{ url: MEETING_EXT.orgLogo, valueUrl: a.logoUrl }] : []),
    ...(a.booth ? [{ url: MEETING_EXT.orgBooth, valueString: a.booth }] : []),
  ];
  return {
    resourceType: "OrganizationAffiliation",
    id: a.id,
    text: narrativeOf([[1, a.organizationName], ...paragraphs(a.description)], a.organizationName),
    identifier: [{ system: SYS_WHOVA_EVENT, value: a.eventId }],
    active: true,
    ...(a.startDate || a.endDate
      ? { period: { ...(a.startDate ? { start: a.startDate } : {}), ...(a.endDate ? { end: a.endDate } : {}) } }
      : {}),
    ...(a.primaryOrganizationRef ? { organization: { reference: a.primaryOrganizationRef } } : {}),
    participatingOrganization: {
      reference: `Organization/${a.organizationId}`,
      display: a.organizationName,
    },
    code: [coding(CS_MEETING_ORG_TYPE, code, a.tier ?? a.kind)],
    extension,
  };
}

export function fromMeetingAffiliation(r: any): MeetingAffiliation | null {
  if (r?.resourceType !== "OrganizationAffiliation") return null;
  const meetingRef = ext(r.extension, MEETING_EXT.meeting)?.valueReference?.reference;
  const orgRef = r.participatingOrganization?.reference;
  if (!meetingRef?.startsWith("Basic/") || !orgRef?.startsWith("Organization/")) return null;
  const codeObj = r.code?.[0]?.coding?.find((c: any) => c.system === CS_MEETING_ORG_TYPE);
  if (!codeObj) return null;
  const kind = codeObj.code === "meeting-sponsor" ? "sponsor" : "exhibitor";
  const meetingIdVal = meetingRef.slice("Basic/".length);
  const eventId =
    r.identifier?.find((i: any) => i.system === SYS_WHOVA_EVENT)?.value ??
    (meetingIdVal.startsWith("whova-ev-") ? meetingIdVal.slice("whova-ev-".length) : "");
  const tier = codeObj.display !== kind ? codeObj.display : undefined;
  const slogan = ext(r.extension, MEETING_EXT.orgSlogan)?.valueString;
  const description = ext(r.extension, MEETING_EXT.orgDescription)?.valueMarkdown;
  const booth = ext(r.extension, MEETING_EXT.orgBooth)?.valueString;
  const logoUrl = ext(r.extension, MEETING_EXT.orgLogo)?.valueUrl;
  return {
    id: r.id,
    eventId,
    meetingId: meetingIdVal,
    kind,
    organizationId: orgRef.slice("Organization/".length),
    organizationName: r.participatingOrganization.display ?? "",
    ...(r.organization?.reference ? { primaryOrganizationRef: r.organization.reference } : {}),
    ...(tier ? { tier } : {}),
    ...(slogan ? { slogan } : {}),
    ...(description ? { description } : {}),
    ...(booth ? { booth } : {}),
    ...(logoUrl ? { logoUrl } : {}),
    ...(r.period?.start ? { startDate: r.period.start } : {}),
    ...(r.period?.end ? { endDate: r.period.end } : {}),
  };
}

// ---------- 9. Speaker & Attendee Rosters (List) ----------

export function toRosterList(roster: MeetingRoster): any {
  const code = roster.kind === "speakers" ? "meeting-speakers" : "meeting-attendees";
  return {
    resourceType: "List",
    id: roster.id,
    text: narrativeOf([[1, roster.title]], roster.title),
    identifier: [{ system: SYS_WHOVA_EVENT, value: roster.eventId }],
    status: "current",
    mode: "snapshot",
    title: roster.title,
    code: coding(CS_MEETING_LIST, code, roster.title),
    ...(roster.date ? { date: roster.date } : {}),
    ...(roster.venueLocationId ? { subject: { reference: `Location/${roster.venueLocationId}` } } : {}),
    extension: [{ url: MEETING_EXT.meeting, valueReference: { reference: `Basic/${roster.meetingId}` } }],
    entry: roster.people.map((p) => {
      const metaSub: any[] = [];
      if (p.affiliation) metaSub.push({ url: "affiliation", valueString: p.affiliation });
      if (p.title) metaSub.push({ url: "title", valueString: p.title });
      if (p.location) metaSub.push({ url: "location", valueString: p.location });
      if (p.bio) metaSub.push({ url: "bio", valueMarkdown: p.bio });
      if (p.picUrl) metaSub.push({ url: "picUrl", valueUrl: p.picUrl });
      for (const cat of p.categories ?? []) metaSub.push({ url: "category", valueString: cat });
      const item: any = { display: p.name };
      if (p.practitionerId) {
        item.reference = `Practitioner/${p.practitionerId}`;
      } else if (p.profileId) {
        item.identifier = { system: SYS_WHOVA_PROFILE, value: `${roster.eventId}:${p.profileId}` };
      }
      return {
        ...(metaSub.length ? { extension: [{ url: MEETING_EXT.personMeta, extension: metaSub }] } : {}),
        item,
      };
    }),
  };
}

export function fromRosterList(r: any): MeetingRoster | null {
  if (r?.resourceType !== "List") return null;
  const code = r.code?.coding?.find((c: any) => c.system === CS_MEETING_LIST)?.code;
  const meetingRef = ext(r.extension, MEETING_EXT.meeting)?.valueReference?.reference;
  if ((code !== "meeting-speakers" && code !== "meeting-attendees") || !meetingRef?.startsWith("Basic/")) {
    return null;
  }
  const meetingIdVal = meetingRef.slice("Basic/".length);
  const eventId =
    r.identifier?.find((i: any) => i.system === SYS_WHOVA_EVENT)?.value ??
    (meetingIdVal.startsWith("whova-ev-") ? meetingIdVal.slice("whova-ev-".length) : "");
  const venueLocationId = r.subject?.reference?.replace(/^Location\//, "");
  return {
    id: r.id,
    eventId,
    meetingId: meetingIdVal,
    ...(venueLocationId ? { venueLocationId } : {}),
    ...(r.date ? { date: r.date } : {}),
    kind: code === "meeting-speakers" ? "speakers" : "attendees",
    title: r.title ?? "",
    people: (r.entry ?? []).map((e: any) => {
      const m = ext(e.extension, MEETING_EXT.personMeta);
      const profVal = e.item?.identifier?.system === SYS_WHOVA_PROFILE ? e.item.identifier.value : undefined;
      const cats = exts(m?.extension, "category").map((c: any) => c.valueString).filter(Boolean);
      const practitionerId = e.item?.reference?.replace(/^Practitioner\//, "");
      const profileId = profVal?.includes(":") ? profVal.split(":").slice(1).join(":") : undefined;
      const affiliation = sub(m, "affiliation")?.valueString;
      const title = sub(m, "title")?.valueString;
      const location = sub(m, "location")?.valueString;
      const bio = sub(m, "bio")?.valueMarkdown;
      const picUrl = sub(m, "picUrl")?.valueUrl;
      return {
        name: e.item?.display ?? "",
        ...(practitionerId ? { practitionerId } : {}),
        ...(profileId ? { profileId } : {}),
        ...(affiliation ? { affiliation } : {}),
        ...(title ? { title } : {}),
        ...(location ? { location } : {}),
        ...(bio ? { bio } : {}),
        ...(picUrl ? { picUrl } : {}),
        ...(cats.length ? { categories: cats } : {}),
      };
    }),
  };
}
