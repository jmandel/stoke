import { describe, expect, mock, test } from "bun:test";
import {
  documentId,
  meetingId,
  roomLocationId,
  sessionId,
  toMaterialDocumentReference,
  toMeetingAffiliation,
  toMeetingBasic,
  toPollQuestionnaire,
  toRoomLocation,
  toSessionAppointment,
  toVenueLocation,
  venueLocationId,
  affiliationId,
  organizationId,
  pollId,
  type MeetingCommunication,
  type MeetingEvent,
  type MeetingRosterPerson,
  type MeetingSession,
  type RoomLocation,
  type VenueLocation,
} from "../../src/meetings/model";
import { ApiError } from "../api";
import { loadPersonMeetings } from "../personMeetings";
import {
  fetchMeetingAffiliations,
  fetchMeetingPolls,
  fetchSessionPolls,
  parseClientMaterial,
} from "./api";
import {
  agendaRowTracks,
  agendaUrl,
  archiveUrl,
  buildAgendaIcs,
  buildSessionIcs,
  buildSessionIndex,
  defaultAgendaDay,
  filterIndexedSessions,
  findOverlaps,
  buildTrackOptions,
  classifyTrackFacet,
  communityAuthorLabel,
  detectQuarterSlots,
  featuredMeeting,
  foldIcsLine,
  friendlyContentType,
  icsEscape,
  icsFileName,
  isFloorPlanTitle,
  isLogisticsName,
  isLogisticsSession,
  localMinuteOfDay,
  materialGroup,
  meetingPhase,
  meetingPlaceLabel,
  normalizeProse,
  nowAndNext,
  numberPins,
  parseAgendaParams,
  parseArchiveParams,
  primaryTrack,
  quarterForSession,
  relatedTrackSessions,
  sectionForTab,
  spreadPins,
  trackHue,
  venueLines,
  buildThreads,
  classifyVideoProvider,
  collectTracks,
  dayKeyInZone,
  filterMeetings,
  filterRoster,
  formatBytes,
  formatDateRange,
  formatDayTab,
  formatDuration,
  formatTimeRange,
  groupMaterials,
  groupMeetingsByYear,
  groupSessionsByDay,
  meetingKinds,
  groupSessionsByTimeSlot,
  isLocalBinaryUrl,
  isSafeExternalUrl,
  materialDownloadName,
  meetingUrl,
  monogramHue,
  nestSubSessions,
  parseMeetingsRoute,
  personUrl,
  projectFloormapPins,
  resolveMeetingResourceId,
  resolveSessionAppointmentId,
  rosterInitials,
  sessionUrl,
  shortZoneName,
  type MeetingDirectoryEntry,
} from "./helpers";

describe("meetings route parsing & URL builders", () => {
  test("parses directory, event tabs, and session routes", () => {
    expect(parseMeetingsRoute("/meetings")).toEqual({ view: "directory" });
    expect(parseMeetingsRoute("/meetings/")).toEqual({ view: "directory" });
    expect(parseMeetingsRoute("/meetings/septw_202609")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "agenda",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/agenda")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "agenda",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/materials/")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "materials",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/speakers")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "speakers",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/attendees")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "attendees",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/community")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "community",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/photos")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "photos",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/exhibitors")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "exhibitors",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/venue")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "venue",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/sessions/4201")).toEqual({
      view: "session",
      eventId: "septw_202609",
      sessionId: "4201",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/unknown-tab")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "agenda",
    });
  });

  test("builds canonical meeting, session, and person URLs", () => {
    expect(meetingUrl("septw_202609")).toBe("/meetings/septw_202609");
    expect(meetingUrl("septw_202609", "agenda")).toBe("/meetings/septw_202609");
    expect(meetingUrl("septw_202609", "materials")).toBe("/meetings/septw_202609/materials");
    expect(personUrl("cf-jmandel")).toBe("/people/cf-jmandel");

    const sid = sessionId("1234", "5678");
    expect(sessionUrl("1234", { id: sid, sessionId: "5678" })).toBe("/meetings/1234/sessions/5678");
    expect(resolveMeetingResourceId("1234")).toBe(meetingId("1234"));
    expect(resolveMeetingResourceId(meetingId("1234"))).toBe(meetingId("1234"));
    expect(resolveSessionAppointmentId("1234", "5678")).toBe(sid);
    expect(resolveSessionAppointmentId("1234", sid)).toBe(sid);
  });
});

describe("timezone & date formatting", () => {
  test("computes day keys in meeting IANA timezone", () => {
    // 2025-05-12T02:30:00Z is still May 11 in New York (EDT, UTC-4), May 12 in Amsterdam (CEST, UTC+2).
    expect(dayKeyInZone("2025-05-12T02:30:00Z", "America/New_York")).toBe("2025-05-11");
    expect(dayKeyInZone("2025-05-12T02:30:00Z", "Europe/Amsterdam")).toBe("2025-05-12");
    expect(dayKeyInZone("2025-05-12", "America/Los_Angeles")).toBe("2025-05-12");
  });

  test("formats date ranges without UTC off-by-one shift", () => {
    expect(formatDateRange("2025-05-12", "2025-05-16", "America/Los_Angeles")).toBe("May 12 – 16, 2025");
    expect(formatDateRange("2025-09-28", "2025-10-02", "America/New_York")).toBe("Sep 28 – Oct 2, 2025");
    expect(formatDateRange("2025-12-30", "2026-01-02")).toBe("Dec 30, 2025 – Jan 2, 2026");
    expect(formatDateRange("2025-05-12", "2025-05-12")).toBe("May 12, 2025");
    expect(formatDateRange(undefined, undefined)).toBe("Dates TBD");
  });

  test("formats day tabs, time ranges, zones, durations, and byte sizes", () => {
    const tab = formatDayTab("2025-05-12");
    expect(tab.weekday).toBe("Mon");
    expect(tab.monthDay).toBe("May 12");

    const range = formatTimeRange("2025-05-12T13:00:00Z", "2025-05-12T14:30:00Z", "America/New_York");
    expect(range).toBe("9:00 AM – 10:30 AM");
    expect(shortZoneName("2025-05-12T13:00:00Z", "America/New_York")).toContain("EDT");
    expect(formatDuration(45)).toBe("45 min");
    expect(formatDuration(90)).toBe("1h 30m");
    expect(formatDuration(120)).toBe("2h");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(20480)).toBe("20 KB");
    expect(formatBytes(2_621_440)).toBe("2.5 MB");
  });
});

describe("directory filtering & year grouping", () => {
  const entries: MeetingDirectoryEntry[] = [
    {
      meeting: {
        id: meetingId("wgm2025"),
        eventId: "wgm2025",
        title: "HL7 May 2025 Working Group Meeting",
        kind: "wgm",
        mode: "in-person",
        startDate: "2025-05-12",
        endDate: "2025-05-16",
        timezone: "Europe/Madrid",
        tracks: [],
      },
      venue: {
        id: venueLocationId("wgm2025"),
        eventId: "wgm2025",
        name: "Meliá Castilla",
        mode: "in-person",
        city: "Madrid",
      },
    },
    {
      meeting: {
        id: meetingId("dd2026"),
        eventId: "dd2026",
        title: "HL7 FHIR DevDays 2026",
        kind: "devdays",
        mode: "hybrid",
        startDate: "2026-06-09",
        endDate: "2026-06-12",
        timezone: "America/New_York",
        tracks: [],
      },
      venue: {
        id: venueLocationId("dd2026"),
        eventId: "dd2026",
        name: "Minneapolis Convention Center",
        mode: "hybrid",
        city: "Minneapolis",
      },
    },
    {
      meeting: {
        id: meetingId("cat2025"),
        eventId: "cat2025",
        title: "FHIR Connectathon 38",
        kind: "connectathon",
        mode: "virtual",
        startDate: "2025-01-14",
        endDate: "2025-01-16",
        tracks: [],
      },
    },
  ];

  test("groups newest year first and newest meeting first within year", () => {
    const grouped = groupMeetingsByYear(entries);
    expect(grouped.map((g) => g.year)).toEqual(["2026", "2025"]);
    expect(grouped[1].entries.map((e) => e.meeting.eventId)).toEqual(["wgm2025", "cat2025"]);
  });

  test("filters by kind and keyword across title, city, and venue", () => {
    expect(filterMeetings(entries, { kind: "devdays", query: "" }).map((e) => e.meeting.eventId)).toEqual(["dd2026"]);
    expect(filterMeetings(entries, { kind: "all", query: "madrid" }).map((e) => e.meeting.eventId)).toEqual(["wgm2025"]);
    expect(filterMeetings(entries, { kind: "all", query: "virtual" }).map((e) => e.meeting.eventId)).toEqual(["cat2025"]);
  });
});

describe("agenda grouping, nesting, tracks & filtering", () => {
  const meeting: MeetingEvent = {
    id: meetingId("ev1"),
    eventId: "ev1",
    title: "DevDays Test",
    kind: "devdays",
    mode: "hybrid",
    timezone: "America/New_York",
    tracks: [{ id: "t1", name: "FHIR Core", kind: "track", color: "#414ec2" }],
  };

  const s1: MeetingSession = {
    id: sessionId("ev1", "1"),
    eventId: "ev1",
    sessionId: "1",
    meetingId: meeting.id,
    title: "Opening Keynote",
    status: "fulfilled",
    kind: "devdays",
    start: "2025-05-12T13:00:00Z", // 9:00 AM EDT
    end: "2025-05-12T14:00:00Z",
    roomLocationId: roomLocationId("ev1", "10"),
    roomDisplay: "Ballroom A",
    tracks: [{ id: "t1", name: "FHIR Core" }],
    speakers: [{ name: "Graham Grieve", practitionerId: "cf-ggrieve" }],
  };

  const s2: MeetingSession = {
    id: sessionId("ev1", "2"),
    eventId: "ev1",
    sessionId: "2",
    meetingId: meeting.id,
    title: "Sub-session Q&A",
    status: "fulfilled",
    kind: "devdays",
    start: "2025-05-12T13:30:00Z",
    end: "2025-05-12T14:00:00Z",
    parentSessionId: s1.id,
    tracks: [],
    speakers: [],
  };

  const s3: MeetingSession = {
    id: sessionId("ev1", "3"),
    eventId: "ev1",
    sessionId: "3",
    meetingId: meeting.id,
    title: "SMART App Launch",
    status: "fulfilled",
    kind: "devdays",
    start: "2025-05-12T13:00:00Z", // concurrent at 9:00 AM EDT
    end: "2025-05-12T13:45:00Z",
    roomLocationId: roomLocationId("ev1", "20"),
    roomDisplay: "Room 201",
    tracks: [{ id: "t2", name: "Security" }],
    speakers: [{ name: "Josh Mandel", practitionerId: "cf-jmandel" }],
  };

  test("groups by day, merges tracks, nests sub-sessions, and builds concurrent time slots", () => {
    const tracks = collectTracks(meeting, [s1, s2, s3]);
    expect(tracks.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(tracks[0].color).toBe("#414ec2");

    const byDay = groupSessionsByDay([s1, s2, s3], meeting.timezone);
    expect(byDay).toHaveLength(1);
    expect(byDay[0].day).toBe("2025-05-12");

    const nested = nestSubSessions([s1, s2, s3]);
    expect(nested).toHaveLength(2);
    expect(nested[0].session.id).toBe(s1.id);
    expect(nested[0].children.map((c) => c.id)).toEqual([s2.id]);

    const slots = groupSessionsByTimeSlot([s1, s2, s3], meeting.timezone);
    expect(slots).toHaveLength(1);
    expect(slots[0].label).toBe("9:00 AM");
    expect(slots[0].items).toHaveLength(2);
  });

  test("filters by track, room, and query", () => {
    const idx = buildSessionIndex([s1, s2, s3]);
    expect(filterIndexedSessions(idx, { trackId: "t2" }).map((s) => s.id)).toEqual([s3.id]);
    expect(filterIndexedSessions(idx, { roomId: s1.roomLocationId }).map((s) => s.id)).toEqual([s1.id]);
    expect(filterIndexedSessions(idx, { query: "mandel" }).map((s) => s.id)).toEqual([s3.id]);
  });
});

describe("material parsing, URL safety & grouping", () => {
  test("validates local binary URLs and safe external URLs strictly", () => {
    expect(isLocalBinaryUrl("/fhir/Binary/whova-b-0123456789abcdef0123456789abcdef")).toBe(true);
    expect(isLocalBinaryUrl("/fhir/Binary/..")).toBe(false);
    expect(isLocalBinaryUrl("https://evil.example.com/x.png")).toBe(false);
    expect(isSafeExternalUrl("https://vimeo.com/123456")).toBe(true);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("data:text/html,hi")).toBe(false);
    expect(classifyVideoProvider("https://vimeo.com/12345")).toBe("vimeo");
    expect(classifyVideoProvider("https://youtu.be/abc")).toBe("youtube");
    expect(classifyVideoProvider("https://fast.wistia.net/embed/xyz")).toBe("wistia");
    expect(materialDownloadName("Intro to FHIR", "application/pdf")).toBe("Intro to FHIR.pdf");
    expect(materialDownloadName("deck.pptx", "application/pdf")).toBe("deck.pptx");
  });

  test("parses binary-backed, multi-session, video, and metadata-only DocumentReferences", () => {
    const mid = meetingId("ev1");
    const sid1 = sessionId("ev1", "1");
    const sid2 = sessionId("ev1", "2");

    const slideDoc = toMaterialDocumentReference({
      id: documentId("ev1", "slide1"),
      eventId: "ev1",
      sourceKey: "slide1",
      meetingId: mid,
      kind: "slide-deck",
      title: "FHIR R6 Roadmap",
      description: "Keynote slides",
      contentType: "application/pdf",
      url: "/fhir/Binary/whova-b-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      sizeBytes: 1_500_000,
      sessionId: sid1,
    });
    // Add a second linked session as deduplicated slides do
    slideDoc.context.related.push({ reference: `Appointment/${sid2}` });

    const parsedSlide = parseClientMaterial(slideDoc)!;
    expect(parsedSlide.hasLocalBlob).toBe(true);
    expect(parsedSlide.metadataOnly).toBe(false);
    expect(parsedSlide.description).toBe("Keynote slides");
    expect(parsedSlide.sessionIds).toEqual([sid1, sid2]);

    // Metadata-only DocumentReference (older meeting beyond slideBlobsMaxMeetings, url omitted)
    const metaOnlyRaw = {
      ...slideDoc,
      id: documentId("ev1", "old-slide"),
      content: [{ attachment: { title: "2022 Archive Deck", contentType: "application/pdf", size: 800_000 } }],
    };
    const parsedMeta = parseClientMaterial(metaOnlyRaw)!;
    expect(parsedMeta.hasLocalBlob).toBe(false);
    expect(parsedMeta.metadataOnly).toBe(true);
    expect(parsedMeta.url).toBeUndefined();

    const videoRaw = toMaterialDocumentReference({
      id: documentId("ev1", "vid1"),
      eventId: "ev1",
      sourceKey: "vid1",
      meetingId: mid,
      kind: "video-recording",
      title: "Opening Recording",
      url: "https://vimeo.com/987654321",
      sessionId: sid1,
    });
    const parsedVideo = parseClientMaterial(videoRaw)!;
    expect(parsedVideo.metadataOnly).toBe(false);
    expect(parsedVideo.hasLocalBlob).toBe(false);

    const grouped = groupMaterials([parsedSlide, parsedMeta, parsedVideo]);
    expect(grouped["slide-deck"]).toHaveLength(2);
    expect(grouped["video-recording"]).toHaveLength(1);
  });
});

describe("threads, floormap pins & roster helpers", () => {
  test("reconstructs threaded Q&A sorted by votes and attaches nested replies", () => {
    const msgs: MeetingCommunication[] = [
      {
        id: "q1",
        eventId: "ev1",
        meetingId: "whova-ev-ev1",
        kind: "meeting-qa",
        partOfRef: "Appointment/whova-s-ev1-1",
        sent: "2025-05-12T13:10:00Z",
        senderName: "Alice",
        body: "First question",
        qaStats: { votes: 2 },
      },
      {
        id: "q2",
        eventId: "ev1",
        meetingId: "whova-ev-ev1",
        kind: "meeting-qa",
        partOfRef: "Appointment/whova-s-ev1-1",
        sent: "2025-05-12T13:15:00Z",
        senderName: "Bob",
        body: "Popular question",
        qaStats: { votes: 12, answered: true },
      },
      {
        id: "r1",
        eventId: "ev1",
        meetingId: "whova-ev-ev1",
        kind: "meeting-qa",
        partOfRef: "Appointment/whova-s-ev1-1",
        inResponseToRef: "Communication/q2",
        sent: "2025-05-12T13:18:00Z",
        senderName: "Speaker",
        body: "Here is the answer",
      },
      {
        id: "r2",
        eventId: "ev1",
        meetingId: "whova-ev-ev1",
        kind: "meeting-qa",
        partOfRef: "Appointment/whova-s-ev1-1",
        inResponseToRef: "Communication/r1",
        sent: "2025-05-12T13:20:00Z",
        senderName: "Bob",
        body: "Thanks!",
      },
    ];

    const qaThreads = buildThreads(msgs, "qa");
    expect(qaThreads.map((t) => t.root.id)).toEqual(["q2", "q1"]);
    expect(qaThreads[0].replies.map((r) => r.id)).toEqual(["r1", "r2"]);
  });

  test("projects Leaflet image-canvas room pins cleanly", () => {
    const mapId = "whova-map-ev1-1";
    const rooms: RoomLocation[] = [
      {
        id: "r1",
        eventId: "ev1",
        name: "Grand Ballroom",
        venueLocationId: "whova-venue-ev1",
        pin: { mapDocumentId: mapId, x: 68.67, y: -52.03 },
      },
      {
        id: "r2",
        eventId: "ev1",
        name: "Other Map Room",
        venueLocationId: "whova-venue-ev1",
        pin: { mapDocumentId: "whova-map-ev1-2", x: 10, y: -10 },
      },
    ];
    const pins = projectFloormapPins(rooms, mapId);
    expect(pins).toHaveLength(1);
    expect(pins[0].leftPct).toBeCloseTo(68.67, 1);
    expect(pins[0].topPct).toBeCloseTo(52.03, 1);
  });

  test("filters roster people and computes initials & hues", () => {
    const people: MeetingRosterPerson[] = [
      { name: "Josh Mandel", affiliation: "Microsoft", title: "Chief Architect" },
      { name: "Grahame Grieve", affiliation: "HL7", title: "FHIR Product Director" },
    ];
    expect(filterRoster(people, "microsoft")).toHaveLength(1);
    expect(rosterInitials("Josh Mandel")).toBe("JM");
    expect(rosterInitials("Cher")).toBe("C");
    expect(monogramHue("Josh Mandel")).toBe(monogramHue("Josh Mandel"));
  });

  test("verifies FHIR resource builders from src/meetings/model.ts work cleanly", () => {
    const basic = toMeetingBasic({
      id: meetingId("ev9"),
      eventId: "ev9",
      title: "HL7 Test WGM",
      kind: "wgm",
      mode: "hybrid",
      startDate: "2026-09-12",
      endDate: "2026-09-18",
      timezone: "America/Chicago",
      venueLocationId: venueLocationId("ev9"),
      tracks: [],
    });
    const venue = toVenueLocation({
      id: venueLocationId("ev9"),
      eventId: "ev9",
      name: "Hilton Chicago",
      mode: "hybrid",
      city: "Chicago",
    } as VenueLocation);
    const room = toRoomLocation({
      id: roomLocationId("ev9", "1"),
      eventId: "ev9",
      locId: "1",
      name: "Continental A",
      venueLocationId: venueLocationId("ev9"),
    });
    const appt = toSessionAppointment({
      id: sessionId("ev9", "100"),
      eventId: "ev9",
      sessionId: "100",
      meetingId: meetingId("ev9"),
      title: "Plenary",
      status: "booked",
      kind: "wgm",
      tracks: [],
      speakers: [],
      roomLocationId: room.id,
      roomDisplay: room.name,
    });
    expect(basic.resourceType).toBe("Basic");
    expect(venue.resourceType).toBe("Location");
    expect(appt.resourceType).toBe("Appointment");
  });
});

// ---------- Redesign helpers ----------

function wgmSession(id: string, startUtc: string, track: string, extra: Partial<MeetingSession> = {}): MeetingSession {
  return {
    id: sessionId("wg1", id),
    eventId: "wg1",
    sessionId: id,
    meetingId: meetingId("wg1"),
    title: `${track} session ${id}`,
    status: "fulfilled",
    kind: "wgm",
    start: startUtc,
    end: new Date(new Date(startUtc).getTime() + 90 * 60000).toISOString(),
    minutesDuration: 90,
    tracks: [{ id: `t-${track}`, name: track }],
    speakers: [],
    ...extra,
  };
}

describe("legacy tab routes resolve into consolidated sections", () => {
  test("maps every legacy and new tab to a section", () => {
    expect(sectionForTab("agenda")).toBe("agenda");
    expect(sectionForTab("speakers")).toBe("people");
    expect(sectionForTab("attendees")).toBe("people");
    expect(sectionForTab("people")).toBe("people");
    expect(sectionForTab("community")).toBe("discussion");
    expect(sectionForTab("notices")).toBe("discussion");
    expect(sectionForTab("discussion")).toBe("discussion");
    expect(sectionForTab("exhibitors")).toBe("about");
    expect(sectionForTab("materials")).toBe("materials");
    expect(sectionForTab("venue")).toBe("venue");
    expect(sectionForTab("photos")).toBe("photos");
    expect(parseMeetingsRoute("/meetings/septw_202609/notices")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "notices",
    });
    expect(parseMeetingsRoute("/meetings/septw_202609/people")).toEqual({
      view: "event",
      eventId: "septw_202609",
      tab: "people",
    });
  });
});

describe("logistics classification & track facets", () => {
  test("classifies meals, breaks and registration, but not content with speakers", () => {
    for (const n of ["Light Continental Breakfast", "Lunch", "Morning Break", "Afternoon Break", "Registration", "Co-Chair Dinner", "Networking Reception"]) {
      expect(isLogisticsName(n)).toBe(true);
    }
    for (const n of ["FHIR-I", "CDS", "Free Education", "Break-out planning?", "Da Vinci"]) {
      expect(isLogisticsName(n)).toBe(n === "Break-out planning?");
    }
    const lunch = { title: "Lunch", tracks: [{ id: "l", name: "Lunch" }], speakers: [] };
    const reportOut = {
      title: "Lunch - With Accelerator Report Out",
      tracks: [{ id: "l", name: "Lunch" }],
      speakers: [{ name: "Casey Thompson" }],
    };
    const untagged = { title: "Registration", tracks: [], speakers: [] };
    const cds = { title: "CDS Q1", tracks: [{ id: "c", name: "CDS" }], speakers: [] };
    expect(isLogisticsSession(lunch)).toBe(true);
    expect(isLogisticsSession(reportOut)).toBe(false);
    expect(isLogisticsSession(untagged)).toBe(true);
    expect(isLogisticsSession(cds)).toBe(false);
    // DevDays tags meals only with a format ("Social"); a real social event stays content.
    expect(isLogisticsSession({ title: "Breakfast buffet", tracks: [{ id: "s", name: "Social" }], speakers: [] })).toBe(true);
    expect(isLogisticsSession({ title: "First Timers Meeting Point", tracks: [{ id: "s", name: "Social" }], speakers: [] })).toBe(false);
    expect(isLogisticsSession({ title: "CDS Lunch & Learn", tracks: [{ id: "c", name: "CDS" }], speakers: [] })).toBe(false);
  });

  test("groups picker options by facet, drops logistics and unused tracks", () => {
    const tracks = [
      { id: "a", name: "FHIR-I", kind: "track" as const },
      { id: "b", name: "Tutorial", kind: "tag" as const },
      { id: "c", name: "Beginner", kind: "tag" as const },
      { id: "d", name: "Lunch", kind: "track" as const },
      { id: "e", name: "Unused", kind: "track" as const },
      { id: "f", name: "- Touchpoint", kind: "track" as const },
    ];
    const sessions = [
      wgmSession("1", "2026-09-21T13:00:00Z", "FHIR-I", { tracks: [{ id: "a", name: "FHIR-I" }, { id: "b", name: "Tutorial" }, { id: "c", name: "Beginner" }] }),
      wgmSession("2", "2026-09-21T16:30:00Z", "Lunch", { tracks: [{ id: "d", name: "Lunch" }] }),
      wgmSession("3", "2026-09-21T13:00:00Z", "Touchpoint", { tracks: [{ id: "f", name: "- Touchpoint" }] }),
    ];
    const groups = buildTrackOptions(tracks, sessions);
    expect(groups.map((g) => g.facet)).toEqual(["group", "format", "level"]);
    expect(groups[0].options.map((o) => o.name)).toEqual(["FHIR-I", "Touchpoint"]);
    expect(groups[0].options[0].count).toBe(1);
    expect(classifyTrackFacet("Community Talk")).toBe("format");
    expect(classifyTrackFacet("Advanced")).toBe("level");
    expect(classifyTrackFacet("Morning Break")).toBe("logistics");
    expect(trackHue("CDS")).toBe(trackHue("CDS"));
    expect([202, 249, 173, 282, 344, 42, 130, 218]).toContain(trackHue("FHIR-I"));
    expect(primaryTrack([{ name: "Tutorial" }, { name: "CQL" }])?.name).toBe("CQL");
  });

  test("filters by several tracks at once and can hide logistics", () => {
    const a = wgmSession("1", "2026-09-21T13:00:00Z", "CDS");
    const b = wgmSession("2", "2026-09-21T13:00:00Z", "OO");
    const c = wgmSession("3", "2026-09-21T16:30:00Z", "Lunch");
    const idx = buildSessionIndex([a, b, c]);
    expect(filterIndexedSessions(idx, { trackIds: ["t-CDS", "t-OO"] }).map((s) => s.sessionId)).toEqual(["1", "2"]);
    expect(filterIndexedSessions(idx, { hideLogistics: true }).map((s) => s.sessionId)).toEqual(["1", "2"]);
    expect(filterIndexedSessions(idx, { trackIds: [] })).toHaveLength(3);
  });
});

describe("WGM quarter detection", () => {
  // America/New_York in September is UTC-4: Q1 09:00 = 13:00Z, Q2 11:00 = 15:00Z,
  // Q3 13:45 = 17:45Z, Q4 15:30 = 19:30Z; lunch 12:30 = 16:30Z; breakfast 07:00 = 11:00Z.
  const tz = "America/New_York";
  const sessions: MeetingSession[] = [];
  let n = 0;
  for (const day of ["21", "22", "23"]) {
    for (const [utc, count] of [["13:00", 5], ["15:00", 5], ["17:45", 4], ["19:30", 4], ["16:30", 2]] as const) {
      for (let i = 0; i < count; i++) sessions.push(wgmSession(String(++n), `2026-09-${day}T${utc}:00Z`, `WG${i}`));
    }
    sessions.push(wgmSession(String(++n), `2026-09-${day}T11:00:00Z`, "Light Continental Breakfast"));
    sessions.push(wgmSession(String(++n), `2026-09-${day}T11:00:00Z`, "Light Continental Breakfast"));
    sessions.push(wgmSession(String(++n), `2026-09-${day}T11:00:00Z`, "Light Continental Breakfast"));
  }

  test("finds Q1–Q4 from the four most common content start times", () => {
    const q = detectQuarterSlots(sessions, tz, "wgm");
    expect(q.map((s) => s.label)).toEqual(["Q1", "Q2", "Q3", "Q4"]);
    expect(q.map((s) => s.minute)).toEqual([9 * 60, 11 * 60, 13 * 60 + 45, 15 * 60 + 30]);
    expect(quarterForSession({ start: "2026-09-22T17:45:00Z" }, q, tz)?.label).toBe("Q3");
    expect(quarterForSession({ start: "2026-09-22T16:30:00Z" }, q, tz)).toBeUndefined();
    expect(localMinuteOfDay("2026-09-22T13:00:00Z", tz)).toBe(540);
  });

  test("ignores non-WGM meetings and thin schedules", () => {
    expect(detectQuarterSlots(sessions, tz, "devdays")).toEqual([]);
    expect(detectQuarterSlots(sessions.slice(0, 6), tz, "wgm")).toEqual([]);
    const scattered = Array.from({ length: 30 }, (_, i) =>
      wgmSession(`s${i}`, new Date(Date.UTC(2026, 8, 21, 12, i * 7)).toISOString(), "Talk"),
    );
    expect(detectQuarterSlots(scattered, tz, "wgm")).toEqual([]);
  });
});

describe("live phase and Now / Next", () => {
  const m = { startDate: "2026-09-19", endDate: "2026-09-24", timezone: "America/New_York" };
  test("classifies meeting phase in the meeting timezone", () => {
    expect(meetingPhase(m, new Date("2026-09-18T12:00:00Z"))).toBe("upcoming");
    expect(meetingPhase(m, new Date("2026-09-19T05:00:00Z"))).toBe("live");
    expect(meetingPhase(m, new Date("2026-09-25T03:30:00Z"))).toBe("live"); // still Sep 24 in New York
    expect(meetingPhase(m, new Date("2026-09-25T12:00:00Z"))).toBe("past");
    expect(meetingPhase({ timezone: "UTC" })).toBe("undated");
  });

  test("returns running sessions and the next start, skipping logistics", () => {
    const a = wgmSession("1", "2026-09-22T13:00:00Z", "CDS");
    const b = wgmSession("2", "2026-09-22T15:00:00Z", "OO");
    const c = wgmSession("3", "2026-09-22T15:00:00Z", "PA");
    const lunch = wgmSession("4", "2026-09-22T14:00:00Z", "Lunch");
    const res = nowAndNext([a, b, c, lunch], new Date("2026-09-22T14:10:00Z"));
    expect(res.current.map((s) => s.sessionId)).toEqual(["1"]);
    expect(res.next.map((s) => s.sessionId).sort()).toEqual(["2", "3"]);
  });

  test("features only live or upcoming meetings (no duplicate past row)", () => {
    const mk = (id: string, start: string, end: string): MeetingDirectoryEntry => ({
      meeting: { id, eventId: id, title: id, kind: "wgm", mode: "in-person", startDate: start, endDate: end, timezone: "UTC", tracks: [] },
    });
    const list = [mk("a", "2026-01-10", "2026-01-15"), mk("b", "2026-05-01", "2026-05-05"), mk("c", "2026-09-01", "2026-09-05")];
    expect(featuredMeeting(list, new Date("2026-05-03T12:00:00Z"))).toMatchObject({ phase: "live", entry: { meeting: { id: "b" } } });
    expect(featuredMeeting(list, new Date("2026-06-01T12:00:00Z"))).toMatchObject({ phase: "upcoming", entry: { meeting: { id: "c" } } });
    expect(featuredMeeting(list, new Date("2026-12-17T12:00:00Z"))).toBeUndefined();
  });

  test("dual-kind WGM+Connectathon events match both filters", () => {
    const entry: MeetingDirectoryEntry = {
      meeting: {
        id: "wgm-cat",
        eventId: "wgm-cat",
        title: "May 2026 HL7 WGM+ & FHIR Connectathon 42",
        kind: "wgm",
        mode: "in-person",
        startDate: "2026-05-09",
        endDate: "2026-05-15",
        timezone: "UTC",
        tracks: [],
      },
    };
    expect(meetingKinds(entry.meeting)).toEqual(["wgm", "connectathon"]);
    expect(filterMeetings([entry], { kind: "wgm", query: "" })).toHaveLength(1);
    expect(filterMeetings([entry], { kind: "connectathon", query: "" })).toHaveLength(1);
    expect(filterMeetings([entry], { kind: "devdays", query: "" })).toHaveLength(0);
  });
});

describe("iCalendar export", () => {
  const session = wgmSession("42", "2026-09-22T16:30:00Z", "Lunch", {
    title: "Lunch - With Accelerator Report Out; Da Vinci, CARIN",
    descriptionMarkdown: "Da Vinci - Casey Thompson\nCaliper - Todd Cooper",
  });

  test("builds an RFC 5545 VEVENT with UTC times, escaping and CRLF", () => {
    const ics = buildSessionIcs({
      session,
      meetingTitle: "40th Annual Plenary WGM",
      location: "Salon DE, Rockville, MD",
      url: "https://stoke.example/meetings/wg1/sessions/42",
      now: new Date("2026-12-17T00:00:00Z"),
    })!;
    expect(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics).toContain("DTSTART:20260922T163000Z\r\n");
    expect(ics).toContain("DTEND:20260922T180000Z\r\n");
    expect(ics).toContain("DTSTAMP:20261217T000000Z\r\n");
    expect(ics).toContain(`UID:${session.id}@stoke-meetings`);
    expect(ics).toContain("SUMMARY:Lunch - With Accelerator Report Out\\; Da Vinci\\, CARIN");
    expect(ics).toContain("LOCATION:Salon DE\\, Rockville\\, MD");
    const unfolded = ics.replace(/\r\n /g, "");
    expect(unfolded).toContain("Da Vinci - Casey Thompson\\nCaliper - Todd Cooper");
    for (const line of ics.split("\r\n")) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
  });

  test("falls back to duration, flags cancellations, and refuses undated sessions", () => {
    const noEnd = { ...session, end: undefined, minutesDuration: 45, status: "cancelled" as const };
    const ics = buildSessionIcs({ session: noEnd, meetingTitle: "M" })!;
    expect(ics).toContain("DTEND:20260922T171500Z");
    expect(ics).toContain("STATUS:CANCELLED");
    expect(buildSessionIcs({ session: { ...session, start: undefined }, meetingTitle: "M" })).toBeUndefined();
    expect(icsEscape("a\\b;c,d\ne")).toBe("a\\\\b\\;c\\,d\\ne");
    expect(icsFileName("Lunch - With Accelerator Report Out!")).toBe("Lunch-With-Accelerator-Report-Out.ics");
    const folded = foldIcsLine("DESCRIPTION:" + "é".repeat(80));
    expect(folded.split("\r\n ").join("")).toBe("DESCRIPTION:" + "é".repeat(80));
    for (const part of folded.split("\r\n")) expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75);
  });
});

describe("venue & place display", () => {
  test("deduplicates Whova's repeated name, address and city", () => {
    expect(
      venueLines({
        name: "5701 Marinelli Road, Rockville, MD, 20852, US",
        addressText: "5701 Marinelli Road, Rockville, MD, 20852, US",
        city: "Rockville, MD",
      }),
    ).toEqual({ name: "5701 Marinelli Road, Rockville, MD, 20852, US", address: undefined, city: undefined });
    expect(
      venueLines({ name: "Hilton Chicago", addressText: "720 S Michigan Ave, Chicago, IL", city: "Chicago" }),
    ).toEqual({ name: "Hilton Chicago", address: "720 S Michigan Ave, Chicago, IL", city: undefined });
    expect(venueLines({ name: "Hilton Chicago", city: "Chicago, IL" })).toEqual({
      name: "Hilton Chicago",
      address: undefined,
      city: "Chicago, IL",
    });
    expect(venueLines(undefined)).toEqual({});
  });

  test("labels places as city, Online, or a short venue name", () => {
    const m = { mode: "in-person" as const, title: "2026 May WGM" };
    expect(meetingPlaceLabel(m, { name: "5701 Marinelli Road", city: "Rockville, MD" })).toBe("Rockville, MD");
    expect(meetingPlaceLabel({ mode: "virtual", title: "2026 January HL7 WGM - Virtual Only" }, {
      name: "2026 January HL7 WGM - Virtual Only (Virtual)",
    })).toBe("Online");
    expect(meetingPlaceLabel(m, { name: "2026 May WGM venue" })).toBe("");
    expect(meetingPlaceLabel(m, { name: "US" })).toBe("US");
    expect(meetingPlaceLabel(m, undefined)).toBe("");
  });
});

describe("floormap numbering & spreading", () => {
  const room = (id: string, name = id): RoomLocation => ({ id, eventId: "ev1", name, venueLocationId: "v" });
  test("numbers pins in reading order", () => {
    const pins = [
      { room: room("c"), leftPct: 10, topPct: 60 },
      { room: room("b"), leftPct: 70, topPct: 11 },
      { room: room("a"), leftPct: 20, topPct: 10 },
    ];
    const n = numberPins(pins);
    expect([n.get("a"), n.get("b"), n.get("c")]).toEqual([1, 2, 3]);
  });

  test("pushes overlapping markers apart deterministically and within bounds", () => {
    const pins = [
      { room: room("a"), leftPct: 40, topPct: 40 },
      { room: room("b"), leftPct: 40.5, topPct: 40.2 },
      { room: room("c"), leftPct: 40, topPct: 40 },
      { room: room("d"), leftPct: 99, topPct: 1 },
    ];
    const out = spreadPins(pins, 2.6, 1.6);
    const again = spreadPins(pins, 2.6, 1.6);
    expect(out).toEqual(again);
    for (let i = 0; i < out.length; i++) {
      expect(out[i].leftPct).toBeGreaterThanOrEqual(2);
      expect(out[i].leftPct).toBeLessThanOrEqual(98);
      for (let j = i + 1; j < out.length; j++) {
        const d = Math.hypot(out[i].leftPct - out[j].leftPct, (out[i].topPct - out[j].topPct) / 1.6);
        expect(d).toBeGreaterThan(2.4);
      }
    }
    expect(pins[0].leftPct).toBe(40); // input untouched
  });
});

describe("materials grouping & prose", () => {
  test("sends floor plans to the venue whatever their type", () => {
    expect(materialGroup({ kind: "slide-deck", title: "CAT43 Floor Plan" })).toBe("venue");
    expect(materialGroup({ kind: "floormap", title: "Ballroom level" })).toBe("venue");
    expect(materialGroup({ kind: "slide-deck", title: "Tuesday General Session" })).toBe("slides");
    expect(materialGroup({ kind: "video-recording", title: "Plenary" })).toBe("recordings");
    expect(materialGroup({ kind: "handout", title: "Agenda" })).toBe("documents");
    expect(isFloorPlanTitle("Venue map")).toBe(true);
    expect(friendlyContentType("application/pdf")).toBe("PDF");
  });

  test("keeps imported line breaks and drops Whova's non-breaking indentation", () => {
    expect(normalizeProse("Line one\nLine two")).toBe("Line one  \nLine two");
    expect(normalizeProse("a\n\n\n\nb")).toBe("a\n\nb");
    expect(normalizeProse("9:00am\n\n\u00a0\u00a0\u00a0 1) Roll call\n\n\u00a0\u00a0 2) Consent")).toBe(
      "9:00am\n\n1) Roll call\n\n2) Consent",
    );
    expect(normalizeProse("- one\n- two")).toBe("- one\n- two");
    expect(normalizeProse("Intro\n  - nested")).toBe("Intro\n  - nested");
    expect(normalizeProse("        too deep")).toBe("too deep");
  });

  test("signs organizer posts as Organizers", () => {
    const title = "40th Annual Plenary, Working Group Meeting & HL7 FHIR Connectathon";
    expect(communityAuthorLabel(title, title)).toBe("Organizers");
    expect(communityAuthorLabel("Jane Doe", title)).toBe("Jane Doe");
    expect(communityAuthorLabel(undefined, title)).toBe("Participant");
  });
});

describe("agenda URL state & related sessions", () => {
  test("round-trips day, tracks, room, query and the logistics toggle", () => {
    const url = agendaUrl("septw_202609", { day: "2026-09-22", tracks: ["t1", "t2"], room: "r9", q: "da vinci", logistics: false });
    expect(url).toBe("/meetings/septw_202609?day=2026-09-22&tracks=t1%2Ct2&room=r9&q=da+vinci&logistics=hide");
    expect(parseAgendaParams(url.split("?")[1])).toEqual({
      day: "2026-09-22",
      tracks: ["t1", "t2"],
      room: "r9",
      q: "da vinci",
      logistics: false,
      mine: false,
    });
    expect(agendaUrl("x", { day: "2026-09-22", mine: true })).toBe("/meetings/x?day=2026-09-22&mine=1");
    expect(parseAgendaParams("mine=1").mine).toBe(true);
    expect(parseAgendaParams("")).toEqual({ tracks: [], logistics: true, mine: false });
    expect(agendaUrl("x", {})).toBe("/meetings/x");
  });

  test("lists other sessions on the same primary track", () => {
    const a = wgmSession("1", "2026-09-21T13:00:00Z", "CDS");
    const b = wgmSession("2", "2026-09-22T13:00:00Z", "CDS");
    const c = wgmSession("3", "2026-09-21T15:00:00Z", "OO");
    const rel = relatedTrackSessions(a, [a, b, c]);
    expect(rel.track?.name).toBe("CDS");
    expect(rel.sessions.map((s) => s.sessionId)).toEqual(["2"]);
    expect(relatedTrackSessions({ ...a, tracks: [] }, [a, b]).sessions).toEqual([]);
  });
});

describe("directory URL state", () => {
  test("round-trips query and kind in the URL and ignores legacy cross-event tabs", () => {
    expect(archiveUrl({})).toBe("/meetings");
    expect(archiveUrl({ q: "Atlanta" })).toBe("/meetings?q=Atlanta");
    expect(archiveUrl({ kind: "wgm" })).toBe("/meetings?kind=wgm");
    expect(archiveUrl({ kind: "devdays", q: "2026" })).toBe("/meetings?q=2026&kind=devdays");
    expect(parseArchiveParams("?q=CQL&kind=devdays")).toEqual({ q: "CQL", kind: "devdays" });
    expect(parseArchiveParams("?in=materials&tab=sessions&kind=nope")).toEqual({ q: "", kind: "all" });
  });
});

describe("My agenda: overlaps & multi-event .ics", () => {
  const a = wgmSession("a", "2026-09-21T13:00:00Z", "CDS"); // 13:00–14:30
  const b = wgmSession("b", "2026-09-21T14:00:00Z", "OO"); // 14:00–15:30 overlaps a
  const c = wgmSession("c", "2026-09-21T15:30:00Z", "PA"); // starts as b ends: no overlap
  const d = wgmSession("d", "2026-09-21T13:30:00Z", "FM", { status: "cancelled" });

  test("pairs overlapping picks both ways; edges and cancelled sessions don't conflict", () => {
    const o = findOverlaps([c, b, a, d]);
    expect(o.get(a.id)).toEqual([b.id]);
    expect(o.get(b.id)).toEqual([a.id]);
    expect(o.has(c.id)).toBe(false);
    expect(o.has(d.id)).toBe(false);
    expect(findOverlaps([]).size).toBe(0);
  });

  test("uses the duration when a session has no end", () => {
    const x = wgmSession("x", "2026-09-21T13:00:00Z", "CDS", { end: undefined, minutesDuration: 30 });
    const y = wgmSession("y", "2026-09-21T13:20:00Z", "OO");
    const z = wgmSession("z", "2026-09-21T13:30:00Z", "PA");
    const o = findOverlaps([x, y, z]);
    expect(o.get(x.id)).toEqual([y.id]);
    expect(o.get(z.id)).toEqual([y.id]);
  });

  test("one VCALENDAR with a VEVENT per pick, sorted, same UIDs as the single export", () => {
    const ics = buildAgendaIcs({
      sessions: [c, a, wgmSession("n", "2026-09-21T13:00:00Z", "X", { start: undefined })],
      meetingTitle: "September 2026 WGM",
      location: (s) => (s.id === a.id ? "Salon A, Rockville" : undefined),
      url: (s) => `https://stoke.example/meetings/septw_202609/sessions/${s.id}`,
      now: new Date("2026-09-01T00:00:00Z"),
    })!;
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics.match(/BEGIN:VEVENT/g)?.length).toBe(2);
    expect(ics.match(/BEGIN:VCALENDAR/g)?.length).toBe(1);
    expect(ics).toContain("X-WR-CALNAME:September 2026 WGM: my agenda");
    expect(ics.indexOf(`UID:${a.id}@stoke-meetings`)).toBeLessThan(ics.indexOf(`UID:${c.id}@stoke-meetings`));
    expect(ics).toContain("LOCATION:Salon A\\, Rockville");
    expect(ics).toContain("DTSTAMP:20260901T000000Z");
    expect(ics.split("\r\n").every((l) => new TextEncoder().encode(l).length <= 75)).toBe(true);
    const single = buildSessionIcs({ session: a, meetingTitle: "September 2026 WGM" })!;
    expect(single).toContain(`UID:${a.id}@stoke-meetings`);
    expect(buildAgendaIcs({ sessions: [], meetingTitle: "M" })).toBeUndefined();
  });
});

describe("Perf & Correctness: server-side poll/affiliation queries, personMeetings pagination, DataLruCache, and session index", () => {
  test("fetchMeetingAffiliations, fetchMeetingPolls, and fetchSessionPolls filter server-side and fall back on 400", async () => {
    const mId = meetingId("septw_202509");
    const sId = sessionId("septw_202509", "5001");
    const aff = toMeetingAffiliation({
      id: affiliationId("septw_202509", "sponsor", "sp-1"),
      eventId: "septw_202509",
      meetingId: mId,
      kind: "sponsor",
      organizationId: organizationId("Firely"),
      organizationName: "Firely",
    });
    const poll = toPollQuestionnaire({
      id: pollId("septw_202509", "session", "p-1"),
      eventId: "septw_202509",
      pollId: "p-1",
      meetingId: mId,
      scope: "session",
      subjectRef: `Appointment/${sId}`,
      title: "FHIR Version?",
      options: [{ id: "1", text: "R4", votes: 10 }],
    });

    const seenAff: string[] = [];
    const affs = await fetchMeetingAffiliations(mId, undefined, async (path) => {
      seenAff.push(path);
      return [aff];
    });
    expect(seenAff).toEqual([`OrganizationAffiliation?meeting=${encodeURIComponent(`Basic/${mId}`)}&active=true&_count=200`]);
    expect(affs).toHaveLength(1);

    const seenPolls: string[] = [];
    const polls = await fetchMeetingPolls(mId, undefined, async (path) => {
      seenPolls.push(path);
      return [poll];
    });
    expect(seenPolls).toEqual([`Questionnaire?meeting=${encodeURIComponent(`Basic/${mId}`)}&_count=200`]);
    expect(polls).toEqual({ status: "ok", data: [expect.objectContaining({ id: poll.id })] });

    const seenSessionPolls: string[] = [];
    const sPolls = await fetchSessionPolls(mId, `Appointment/${sId}`, undefined, async (path) => {
      seenSessionPolls.push(path);
      return [poll];
    });
    expect(seenSessionPolls).toEqual([`Questionnaire?poll-subject=${encodeURIComponent(`Appointment/${sId}`)}&_count=100`]);
    expect(sPolls).toEqual({ status: "ok", data: [expect.objectContaining({ id: poll.id })] });

    // Graceful 400 fallback for older servers lacking the SearchParameter
    const fallbackCalls: string[] = [];
    const fallbackRes = await fetchSessionPolls(mId, `Appointment/${sId}`, undefined, async (path) => {
      fallbackCalls.push(path);
      if (path.includes("poll-subject=") || path.includes("meeting=")) throw new ApiError(400, "Unknown param");
      return [poll];
    });
    expect(fallbackCalls.length).toBe(3);
    expect(fallbackRes).toEqual({ status: "ok", data: [expect.objectContaining({ id: poll.id })] });
  });

  test("loadPersonMeetings paginates next links, uses _elements, ignores 403 optional slices, and surfaces 500 errors", async () => {
    const s1 = toSessionAppointment({
      id: "whova-s-ev1-1",
      eventId: "ev1",
      sessionId: "1",
      meetingId: "whova-ev-ev1",
      title: "Page 1 Session",
      status: "fulfilled",
      kind: "wgm",
      start: "2026-09-21T13:00:00Z",
      tracks: [],
      speakers: [{ name: "Alex", practitionerId: "p1" }],
    });
    const s2 = toSessionAppointment({
      id: "whova-s-ev1-2",
      eventId: "ev1",
      sessionId: "2",
      meetingId: "whova-ev-ev1",
      title: "Page 2 Session",
      status: "fulfilled",
      kind: "wgm",
      start: "2026-09-22T13:00:00Z",
      tracks: [],
      speakers: [{ name: "Alex", practitionerId: "p1" }],
    });

    const seen: string[] = [];
    const ac = new AbortController();
    const data = await loadPersonMeetings("p1", ac.signal, async (path) => {
      seen.push(path);
      if (path.startsWith("Appointment?") && !path.includes("page=2")) {
        return {
          resourceType: "Bundle",
          entry: [{ resource: s1 }],
          link: [{ relation: "next", url: "http://localhost/fhir/Appointment?practitioner=Practitioner/p1&page=2" }],
        };
      }
      if (path.includes("page=2")) {
        return { resourceType: "Bundle", entry: [{ resource: s2 }] };
      }
      if (path.startsWith("Communication?")) {
        throw new ApiError(403, "Restricted");
      }
      return { resourceType: "Bundle", entry: [] };
    });
    expect(seen.some((p) => p.startsWith("Appointment?") && p.includes("_elements="))).toBe(true);
    expect(seen.some((p) => p.includes("page=2"))).toBe(true);
    expect(data.totalSessions).toBe(2);
    expect(data.posts).toEqual([]);

    // Non-restricted 500 error must NOT be silently swallowed
    await expect(
      loadPersonMeetings("p1", ac.signal, async (path) => {
        if (path.startsWith("Appointment?")) throw new ApiError(500, "Server error");
        return { resourceType: "Bundle", entry: [] };
      }),
    ).rejects.toThrow();
  });

  test("DataLruCache evicts LRU entries and separates live revision invalidation from static queries", async () => {
    mock.module("../workspace", () => ({
      useWorkspace: Object.assign(() => "", { getState: () => ({ me: "", revision: 0 }) }),
    }));
    const { DataLruCache } = await import("../useData");
    const cache = new DataLruCache(2);
    cache.set("a", { data: 1, fetchedAt: 1000, rev: 1 });
    cache.set("b", { data: 2, fetchedAt: 1000, rev: 1 });
    // Touch "a" so "b" becomes least recently used
    expect(cache.get("a")?.data).toBe(1);
    cache.set("c", { data: 3, fetchedAt: 1000, rev: 1 });
    expect(cache.peek("b")).toBeUndefined();
    expect(cache.peek("a")?.data).toBe(1);
    expect(cache.peek("c")?.data).toBe(3);

    // Live queries invalidate on revision bump or stale window
    expect(cache.isFresh(cache.peek("a"), { live: true, rev: 1, staleMs: 30_000, now: 10_000 })).toBe(true);
    expect(cache.isFresh(cache.peek("a"), { live: true, rev: 2, staleMs: 30_000, now: 10_000 })).toBe(false);
    expect(cache.isFresh(cache.peek("a"), { live: true, rev: 1, staleMs: 30_000, now: 35_000 })).toBe(false);

    // Static queries ignore unrelated workspace.revision ticks
    expect(cache.isFresh(cache.peek("a"), { live: false, rev: 99, staleMs: Infinity, now: 999_999 })).toBe(true);
  });

  test("buildSessionIndex + filterIndexedSessions matches filterSessions and precomputes day/searchText", () => {
    const s1 = wgmSession("1", "2026-09-21T13:00:00Z", "CDS", { title: "FHIR CDS Hooks", roomDisplay: "Salon A" });
    const s2 = wgmSession("2", "2026-09-22T15:00:00Z", "OO", { title: "Lunch Break", tracks: [{ id: "meal", name: "Lunch" }] });
    const idx = buildSessionIndex([s1, s2], "America/New_York");
    expect(idx[0].dayKey).toBe("2026-09-21");
    expect(idx[0].localMinute).toBe(9 * 60);
    expect(filterIndexedSessions(idx, { day: "2026-09-21", query: "salon a" })).toEqual([s1]);
    expect(filterIndexedSessions(idx, { hideLogistics: true })).toEqual([s1]);
  });

  test("foldIcsLine handles long multi-byte lines in O(L) without splitting UTF-8 characters", () => {
    const longLine = "DESCRIPTION:" + "é🚀".repeat(2000);
    const t0 = performance.now();
    const folded = foldIcsLine(longLine);
    const elapsed = performance.now() - t0;
    const lines = folded.split("\r\n");
    expect(lines.length).toBeGreaterThan(100);
    expect(lines.every((l) => new TextEncoder().encode(l).length <= 75)).toBe(true);
    expect(folded.replace(/\r\n /g, "")).toBe(longLine);
    expect(elapsed).toBeLessThan(200);
  });
});

describe("defaultAgendaDay & agendaRowTracks", () => {
  const meeting = {
    startDate: "2026-09-19",
    endDate: "2026-09-25",
    timezone: "America/New_York",
  };
  const days = [
    { day: "2026-09-19" },
    { day: "2026-09-20" },
    { day: "2026-09-21" },
    { day: "2026-09-22" },
    { day: "2026-09-23" },
  ];

  test("defaults to 'all' for future meetings that haven't started yet", () => {
    const before = new Date("2026-09-10T15:00:00Z");
    expect(defaultAgendaDay(meeting, days, undefined, before)).toBe("all");
  });

  test("defaults to today's day key when the meeting is active today", () => {
    // 2026-09-21T16:00:00Z is 2026-09-21 12:00 PM EDT
    const during = new Date("2026-09-21T16:00:00Z");
    expect(defaultAgendaDay(meeting, days, undefined, during)).toBe("2026-09-21");

    // Timezone edge: 2026-09-22T02:00:00Z is still 2026-09-21 10:00 PM EDT
    const lateEveningEdt = new Date("2026-09-22T02:00:00Z");
    expect(defaultAgendaDay(meeting, days, undefined, lateEveningEdt)).toBe("2026-09-21");

    // Live meeting on a date that has no scheduled sessions falls back to "all"
    const gapDay = new Date("2026-09-24T16:00:00Z");
    expect(defaultAgendaDay(meeting, days, undefined, gapDay)).toBe("all");
  });

  test("defaults to 'all' for past meetings that are already over", () => {
    const after = new Date("2026-10-05T15:00:00Z");
    expect(defaultAgendaDay(meeting, days, undefined, after)).toBe("all");
  });

  test("honors explicit requestedDay ('all' or valid day key)", () => {
    const during = new Date("2026-09-21T16:00:00Z");
    expect(defaultAgendaDay(meeting, days, "all", during)).toBe("all");
    expect(defaultAgendaDay(meeting, days, "2026-09-22", during)).toBe("2026-09-22");
    expect(defaultAgendaDay(meeting, days, "2026-09-99", during)).toBe("2026-09-21");
  });

  test("agendaRowTracks suppresses logistics and tracks duplicating the session title", () => {
    expect(
      agendaRowTracks({ title: "FCPCC", tracks: [{ id: "1", name: "FCPCC" }] }),
    ).toEqual([]);
    expect(
      agendaRowTracks({ title: "FHIR-I", tracks: [{ id: "1", name: "- FHIR-I" }, { id: "2", name: "Meals & Breaks" }] }),
    ).toEqual([]);
    expect(
      agendaRowTracks({ title: "CDS Hooks", tracks: [{ id: "1", name: "CDS" }, { id: "2", name: "FHIR-I" }] }),
    ).toEqual([
      { id: "1", name: "CDS" },
      { id: "2", name: "FHIR-I" },
    ]);
  });
});
