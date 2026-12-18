import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { groupToSpace, isSafeShortcutUrl, spaceToGroup } from "../model";
import { validateResource } from "../engine/wire";
import {
  affiliationId,
  attendeesListId,
  binaryId,
  classifyMeetingKind,
  communityMessageId,
  documentId,
  floormapId,
  fromMaterialDocumentReference,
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
  isMeetingAppointment,
  meetingId,
  MEETING_EXT,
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
} from "./model";

const FHIR_ID_RE = /^[A-Za-z0-9.-]{1,64}$/;
const SAMPLE_SHA = "a".repeat(64);

describe("Meetings FHIR R4 ID builders", () => {
  test("every deterministic ID matches FHIR R4 id regex and length <= 64", () => {
    const longEvent = "very_long_event_identifier_with_special@chars_202609_extra_padding";
    const ids = [
      meetingId("septw_202509"),
      meetingId(longEvent),
      venueLocationId("septw_202509"),
      venueLocationId(longEvent),
      roomLocationId("septw_202509", "967565"),
      roomLocationId("septw_202509", "Grand Ballroom Salon 2 & Foyer"),
      sessionId("septw_202509", "2232357"),
      sessionId(longEvent, "99999999999999999"),
      documentId("septw_202509", "doc-1"),
      videoId("devda_202206", "vimeo:719418781"),
      floormapId("septw_202609", "53739"),
      photoId("septw_202509", "slide-42"),
      qaId("devda_202206", "q-101"),
      sessionCommentId("cmsoc_202210", "2232377", "uid-abc"),
      topicId("maywg_202305", "topic-7"),
      communityMessageId("maywg_202305", "topic-7", "msg-99"),
      photoCommentId("septw_202509", "slide-42", "pc-1"),
      pollId("septw_202509", "session", "poll-12"),
      organizationId("Firely B.V."),
      affiliationId("devda_202206", "sponsor", "sp-1"),
      speakersListId("septw_202509"),
      attendeesListId("septw_202509"),
      binaryId(SAMPLE_SHA),
    ];
    for (const id of ids) {
      expect(id).toMatch(FHIR_ID_RE);
    }
    expect(binaryId(SAMPLE_SHA)).toBe("whova-b-" + "a".repeat(32));
    expect(() => binaryId("not-a-sha")).toThrow();
  });

  test("classifyMeetingKind and normalizeMeetingMode handle real Whova event values", () => {
    expect(classifyMeetingKind("June 2026 DevDays")).toBe("devdays");
    expect(classifyMeetingKind("39th Annual Plenary, Working Group Meeting and HL7 FHIR Connectathon")).toBe("wgm");
    expect(classifyMeetingKind("2026 January HL7 FHIR Connectathon 41 - Virtual Event")).toBe("connectathon");
    expect(classifyMeetingKind("Special Summit")).toBe("other");

    expect(normalizeMeetingMode("in_person", "no")).toBe("in-person");
    expect(normalizeMeetingMode("hybrid", "yes")).toBe("hybrid");
    expect(normalizeMeetingMode("virtual", "yes")).toBe("virtual");
    expect(normalizeMeetingMode(null, "yes")).toBe("virtual");
    expect(normalizeMeetingMode(null, "no")).toBe("in-person");
  });
});

describe("Meetings FHIR R4 wire validation & round-trips", () => {
  test("Meeting Basic validates and round-trips", () => {
    const input = {
      id: meetingId("septw_202509"),
      eventId: "septw_202509",
      title: "39th Annual Plenary, Working Group Meeting and HL7 FHIR Connectathon",
      kind: "wgm" as const,
      mode: "in-person" as const,
      startDate: "2025-09-13",
      endDate: "2025-09-19",
      timezone: "America/New_York",
      venueLocationId: venueLocationId("septw_202509"),
      aboutMarkdown: "Annual HL7 plenary and working group sessions.",
      logoUrl: "https://example.org/logo.png",
      bannerUrl: "https://example.org/banner.png",
      tracks: [
        { id: "101", name: "FHIR-I", kind: "track" as const, color: "#1d4ed8" },
        { id: "102", name: "Security", kind: "tag" as const },
      ],
      relatedPageIds: ["cf-345085617"],
    };
    const r = toMeetingBasic(input);
    expect(() => validateResource(r)).not.toThrow();
    expect(fromMeetingBasic(r)).toEqual(input);
  });

  test("Venue and Room Locations validate and round-trip (Floormap pin separate from WGS84 position)", () => {
    const venue = {
      id: venueLocationId("septw_202609"),
      eventId: "septw_202609",
      name: "Bethesda North Marriott Hotel & Conference Center",
      mode: "in-person" as const,
      city: "Rockville, MD",
      addressText: "5701 Marinelli Rd, Rockville, MD 20852",
      latitude: 39.048,
      longitude: -77.114,
      managingOrganizationRef: "Organization/hl7",
    };
    const vr = toVenueLocation(venue);
    expect(() => validateResource(vr)).not.toThrow();
    expect(fromVenueLocation(vr)).toEqual(venue);

    const room = {
      id: roomLocationId("septw_202609", "1150711"),
      eventId: "septw_202609",
      locId: "1150711",
      name: "Brookside A",
      venueLocationId: venue.id,
      pin: { mapDocumentId: floormapId("septw_202609", "53739"), x: -37.719, y: 14.954 },
    };
    const rr = toRoomLocation(room);
    expect(() => validateResource(rr)).not.toThrow();
    expect(rr.position).toBeUndefined(); // Leaflet canvas coords never go in WGS84 position
    expect(fromRoomLocation(rr)).toEqual(room);
  });

  test("Session Appointment validates, identifies as meeting-session, and round-trips", () => {
    const session = {
      id: sessionId("septw_202509", "5001"),
      eventId: "septw_202509",
      sessionId: "5001",
      meetingId: meetingId("septw_202509"),
      title: "FHIR Infrastructure Q1",
      status: "fulfilled" as const,
      kind: "wgm" as const,
      start: "2025-09-15T13:00:00Z",
      end: "2025-09-15T14:30:00Z",
      minutesDuration: 90,
      descriptionMarkdown: "Ballot reconciliation and tracker triage.",
      roomLocationId: roomLocationId("septw_202509", "967565"),
      roomDisplay: "Benedum",
      tracks: [{ id: "101", name: "FHIR-I" }],
      speakers: [
        { name: "Josh Mandel", practitionerId: "p-josh", role: "speaker" as const },
        { name: "Guest Speaker", profileId: "21429676", role: "moderator" as const },
      ],
      virtualEndpoints: [{ service: "zoom", url: "https://hl7-org.zoom.us/j/123", meetingId: "123" }],
      stats: { likes: 4, adds: 32, comments: 2, questions: 1 },
    };
    const r = toSessionAppointment(session);
    expect(() => validateResource(r)).not.toThrow();
    expect(isMeetingAppointment(r)).toBe(true);
    expect(fromSessionAppointment(r)).toEqual(session);

    // Session without speakers or room still satisfies R4 participant 1..*
    const minimal = toSessionAppointment({
      id: sessionId("septw_202509", "5002"),
      eventId: "septw_202509",
      sessionId: "5002",
      meetingId: meetingId("septw_202509"),
      title: "Afternoon Break",
      status: "fulfilled",
      kind: "wgm",
      tracks: [],
      speakers: [],
    });
    expect(() => validateResource(minimal)).not.toThrow();
    expect(fromSessionAppointment(minimal)?.speakers).toEqual([]);
  });

  test("DocumentReference (slides/videos/floormaps) and Media (photos) validate and round-trip", () => {
    const doc = {
      id: documentId("devda_202206", "slide-1"),
      eventId: "devda_202206",
      sourceKey: "slide-1",
      meetingId: meetingId("devda_202206"),
      kind: "slide-deck" as const,
      title: "SMART on FHIR Deep Dive.pdf",
      description: "Annotated slide deck with code walkthrough.",
      contentType: "application/pdf",
      url: `/fhir/Binary/${binaryId(SAMPLE_SHA)}`,
      sizeBytes: 7_500_000,
      sha256: SAMPLE_SHA,
      date: "2022-06-07T15:00:00Z",
      sessionId: sessionId("devda_202206", "2227751"),
    };
    const dr = toMaterialDocumentReference(doc);
    expect(() => validateResource(dr)).not.toThrow();
    expect(dr.description).toBe("SMART on FHIR Deep Dive.pdf — Annotated slide deck with code walkthrough.");
    expect(fromMaterialDocumentReference(dr)).toEqual(doc);

    const docNoDesc = { ...doc, description: undefined };
    delete docNoDesc.description;
    expect(fromMaterialDocumentReference(toMaterialDocumentReference(docNoDesc))).toEqual(docNoDesc);

    const photo = {
      id: photoId("septw_202509", "slide-42"),
      eventId: "septw_202509",
      slideId: "slide-42",
      meetingId: meetingId("septw_202509"),
      venueLocationId: venueLocationId("septw_202509"),
      caption: "Connectathon table!",
      created: "2025-09-14T18:00:00Z",
      sharerName: "Jane Doe",
      sharerProfileId: "99123",
      contentType: "image/jpeg",
      url: `/fhir/Binary/${binaryId(SAMPLE_SHA)}`,
      sizeBytes: 340_000,
      sha256: SAMPLE_SHA,
      likes: 7,
      comments: 2,
    };
    const mr = toPhotoMedia(photo);
    expect(() => validateResource(mr)).not.toThrow();
    expect(fromPhotoMedia(mr)).toEqual(photo);
  });

  test("Topics, Q&A, Session Comments, Community Messages, Polls, Sponsors, and Rosters validate and round-trip", () => {
    const topic = {
      id: topicId("maywg_202305", "t-1"),
      eventId: "maywg_202305",
      topicId: "t-1",
      meetingId: meetingId("maywg_202305"),
      title: "Organizer Announcements",
      description: "Official updates",
      topicType: "announcement",
      fromOrganizer: true,
      messageCount: 12,
      created: "2023-05-06",
      lastActivity: "2023-05-12T16:00:00Z",
    };
    const tr = toTopicBasic(topic);
    expect(() => validateResource(tr)).not.toThrow();
    expect(fromTopicBasic(tr)).toEqual(topic);

    const qa = {
      id: qaId("devda_202206", "q-1"),
      eventId: "devda_202206",
      meetingId: meetingId("devda_202206"),
      kind: "meeting-qa" as const,
      partOfRef: `Appointment/${sessionId("devda_202206", "2227792")}`,
      sent: "2022-06-07T16:15:00Z",
      senderName: "Alice",
      senderPractitionerId: "p-alice",
      body: "Does this support R5 subscriptions?",
      qaStats: { votes: 15, replies: 4, answered: true, speakerReplied: true, status: "active" },
    };
    const qr = toMeetingCommunication(qa);
    expect(() => validateResource(qr)).not.toThrow();
    expect(fromMeetingCommunication(qr)).toEqual(qa);

    const msg = {
      id: communityMessageId("maywg_202305", "t-1", "m-2"),
      eventId: "maywg_202305",
      meetingId: meetingId("maywg_202305"),
      kind: "meeting-community" as const,
      partOfRef: `Basic/${topic.id}`,
      inResponseToRef: `Communication/${communityMessageId("maywg_202305", "t-1", "m-1")}`,
      sent: "2023-05-07T12:00:00Z",
      senderName: "Bob",
      senderProfileId: "555",
      body: "Thanks for the room update!",
    };
    const cmr = toMeetingCommunication(msg);
    expect(() => validateResource(cmr)).not.toThrow();
    expect(fromMeetingCommunication(cmr)).toEqual(msg);

    const poll = {
      id: pollId("septw_202509", "session", "p-7"),
      eventId: "septw_202509",
      pollId: "p-7",
      meetingId: meetingId("septw_202509"),
      scope: "session" as const,
      subjectRef: `Appointment/${sessionId("septw_202509", "5001")}`,
      title: "Which FHIR version are you deploying?",
      helpText: "Select one",
      created: "2025-09-15T13:10:00Z",
      options: [
        { id: "opt-1", text: "R4", votes: 42 },
        { id: "opt-2", text: "R5", votes: 9 },
      ],
    };
    const plr = toPollQuestionnaire(poll);
    expect(() => validateResource(plr)).not.toThrow();
    expect(fromPollQuestionnaire(plr)).toEqual(poll);

    const org = toMeetingOrganization({ id: organizationId("Firely"), name: "Firely", kind: "sponsor" });
    expect(() => validateResource(org)).not.toThrow();

    const aff = {
      id: affiliationId("devda_202206", "sponsor", "sp-1"),
      eventId: "devda_202206",
      meetingId: meetingId("devda_202206"),
      kind: "sponsor" as const,
      organizationId: org.id,
      organizationName: "Firely",
      primaryOrganizationRef: "Organization/hl7",
      tier: "Platinum",
      slogan: "Building FHIR together",
      description: "Core FHIR tooling.",
      booth: "Booth 1",
      logoUrl: "https://example.org/firely.png",
      startDate: "2022-06-06",
      endDate: "2022-06-09",
    };
    const afr = toMeetingAffiliation(aff);
    expect(() => validateResource(afr)).not.toThrow();
    expect(fromMeetingAffiliation(afr)).toEqual(aff);

    const roster = {
      id: speakersListId("septw_202509"),
      eventId: "septw_202509",
      meetingId: meetingId("septw_202509"),
      venueLocationId: venueLocationId("septw_202509"),
      kind: "speakers" as const,
      title: "Speakers",
      people: [
        {
          name: "Josh Mandel",
          practitionerId: "p-josh",
          affiliation: "Microsoft",
          title: "Chief Architect",
          location: "Madison, WI",
          bio: "FHIR architect.",
          categories: ["Speaker", "Track Lead"],
        },
        {
          name: "Guest Presenter",
          profileId: "888",
          affiliation: "Acme Health",
        },
      ],
    };
    const lr = toRosterList(roster);
    expect(() => validateResource(lr)).not.toThrow();
    expect(fromRosterList(lr)).toEqual(roster);
  });

  test("src/meetings/model.ts is strictly browser-safe and SHA-256 matches node:crypto bit-for-bit", async () => {
    const src = readFileSync(new URL("./model.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\bnode:/);
    expect(src).not.toMatch(/\bBuffer\b/);

    // Verify pure-JS SHA-256 IDs match node:crypto across ASCII, UTF-8, and long multi-block strings
    const samples: [string, string][] = [
      ["septw_202509", "doc-1"],
      ["fhird_202306", "Café — Ümlaut 🚀 " + "x".repeat(200)],
      ["", ""],
    ];
    for (const [ev, key] of samples) {
      const expected = "whova-doc-" + createHash("sha256").update(JSON.stringify(["doc", ev, key])).digest("hex").slice(0, 24);
      expect(documentId(ev, key)).toBe(expected);
    }

    // Verify Bun browser bundle contains zero node:crypto / Buffer polyfills
    const built = await Bun.build({
      entrypoints: [new URL("./model.ts", import.meta.url).pathname],
      target: "browser",
    });
    expect(built.success).toBe(true);
    const out = await built.outputs[0].text();
    expect(out).not.toContain("node:crypto");
    expect(out).not.toMatch(/\bBuffer\.from\b/);
  });

  test("Meeting Basic denormalized sessionCount/slideCount/videoCount extensions validate and round-trip", () => {
    const ev = {
      id: meetingId("septw_202609"),
      eventId: "septw_202609",
      title: "40th Annual WGM",
      kind: "wgm" as const,
      mode: "hybrid" as const,
      startDate: "2026-09-19",
      endDate: "2026-09-24",
      timezone: "America/New_York",
      tracks: [],
      sessionCount: 412,
      slideCount: 185,
      videoCount: 64,
    };
    const basic = toMeetingBasic(ev);
    expect(() => validateResource(basic)).not.toThrow();
    expect(basic.extension).toEqual(
      expect.arrayContaining([
        { url: MEETING_EXT.sessionCount, valueInteger: 412 },
        { url: MEETING_EXT.slideCount, valueInteger: 185 },
        { url: MEETING_EXT.videoCount, valueInteger: 64 },
      ]),
    );
    expect(fromMeetingBasic(basic)).toEqual(ev);
  });
});

describe("Security #6: space.shortcuts URL validation", () => {
  test("allows only safe relative paths and http(s) URLs; rejects javascript:, data:, and protocol-relative URLs", () => {
    expect(isSafeShortcutUrl("/s/fhir")).toBe(true);
    expect(isSafeShortcutUrl("/meetings/septw_202609?day=all")).toBe(true);
    expect(isSafeShortcutUrl("https://hl7.org/fhir")).toBe(true);
    expect(isSafeShortcutUrl("http://example.com/docs")).toBe(true);

    // Unsafe URLs must be rejected
    expect(isSafeShortcutUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeShortcutUrl("  JAVASCRIPT:alert(document.cookie)")).toBe(false);
    expect(isSafeShortcutUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeShortcutUrl("vbscript:msgbox(1)")).toBe(false);
    expect(isSafeShortcutUrl("//evil.example/phish")).toBe(false);
    expect(isSafeShortcutUrl("/\\evil.example/phish")).toBe(false);
    expect(isSafeShortcutUrl("https:evil.example")).toBe(false);
    expect(isSafeShortcutUrl("javascript\n:alert(1)")).toBe(false);
    expect(isSafeShortcutUrl("")).toBe(false);
  });

  test("groupToSpace and spaceToGroup strip unsafe shortcut URLs", () => {
    const raw = spaceToGroup({
      id: "space-fhir",
      key: "FHIR",
      name: "FHIR Infrastructure",
      description: "",
      color: "#0C66E4",
      trackers: [],
      members: [],
      shortcuts: [
        { title: "Safe relative", url: "/s/fhir/pages" },
        { title: "Safe https", url: "https://hl7.org/fhir" },
        { title: "XSS", url: "javascript:alert(1)" },
        { title: "Proto-rel", url: "//evil.example" },
      ],
    });
    const parsedFromSafe = groupToSpace(raw);
    expect(parsedFromSafe.shortcuts).toEqual([
      { title: "Safe relative", url: "/s/fhir/pages" },
      { title: "Safe https", url: "https://hl7.org/fhir" },
    ]);

    // Even if a malicious Group resource already exists in the DB, groupToSpace drops unsafe URLs
    const poisoned = {
      ...raw,
      extension: [
        ...raw.extension,
        {
          url: "https://stoke.exe.xyz/fhir/StructureDefinition/space-shortcut",
          extension: [
            { url: "title", valueString: "Stored XSS" },
            { url: "url", valueUrl: "javascript:alert(origin)" },
          ],
        },
        {
          url: "https://stoke.exe.xyz/fhir/StructureDefinition/space-shortcut",
          extension: [
            { url: "title", valueString: "Backslash bypass" },
            { url: "url", valueUrl: "/\\evil.example" },
          ],
        },
      ],
    };
    expect(groupToSpace(poisoned).shortcuts).toEqual([
      { title: "Safe relative", url: "/s/fhir/pages" },
      { title: "Safe https", url: "https://hl7.org/fhir" },
    ]);
  });
});
