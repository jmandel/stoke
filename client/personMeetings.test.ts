import { expect, test } from "bun:test";
import {
  MEETING_EXT,
  toMeetingCommunication,
  toRosterList,
  toSessionAppointment,
} from "../src/meetings/model";
import {
  buildPersonMeetings,
  loadPersonMeetings,
  loadPractitionerFallback,
  meetingPostLink,
  parsePractitionerFallback,
} from "./personMeetings";
import { ApiError } from "./api";

test("buildPersonMeetings merges speaker and attendee lists with session talks and Q&A posts", () => {
  const spList = toRosterList({
    id: "whova-speakers-ev1",
    eventId: "ev1",
    meetingId: "whova-ev-ev1",
    date: "2026-09-19",
    kind: "speakers",
    title: "40th Annual HL7 WGM — Speakers",
    people: [{ name: "Alex Chen", practitionerId: "jira-alex" }],
  });
  // Simulate _elements stripping entry
  delete spList.entry;

  const attList1 = toRosterList({
    id: "whova-attendees-ev1",
    eventId: "ev1",
    meetingId: "whova-ev-ev1",
    date: "2026-09-19",
    kind: "attendees",
    title: "40th Annual HL7 WGM — Attendees",
    people: [{ name: "Alex Chen", practitionerId: "jira-alex" }],
  });
  delete attList1.entry;

  const attList2 = toRosterList({
    id: "whova-attendees-ev2",
    eventId: "ev2",
    meetingId: "whova-ev-ev2",
    date: "2026-06-15",
    kind: "attendees",
    title: "June 2026 FHIR DevDays — Attendees",
    people: [{ name: "Alex Chen", practitionerId: "jira-alex" }],
  });
  delete attList2.entry;

  const s1 = toSessionAppointment({
    id: "whova-s-ev1-1",
    eventId: "ev1",
    sessionId: "1",
    meetingId: "whova-ev-ev1",
    title: "FHIR Infrastructure",
    status: "fulfilled",
    kind: "wgm",
    start: "2026-09-21T13:00:00Z",
    tracks: [],
    speakers: [{ name: "Alex Chen", practitionerId: "jira-alex" }],
  });
  const s2 = toSessionAppointment({
    id: "whova-s-ev1-2",
    eventId: "ev1",
    sessionId: "2",
    meetingId: "whova-ev-ev1",
    title: "FHIR Infrastructure",
    status: "fulfilled",
    kind: "wgm",
    start: "2026-09-21T15:00:00Z",
    tracks: [],
    speakers: [{ name: "Alex Chen", practitionerId: "jira-alex" }],
  });
  const qa = toMeetingCommunication({
    id: "whova-qa-ev1-q1",
    eventId: "ev1",
    meetingId: "whova-ev-ev1",
    kind: "meeting-qa",
    partOfRef: "Appointment/whova-s-ev1-1",
    sent: "2026-09-21T13:30:00Z",
    senderName: "Alex Chen",
    senderPractitionerId: "jira-alex",
    body: "How does R5 handle SearchParameters?",
  });

  const data = buildPersonMeetings([spList, attList1, attList2], [s2, s1], [qa]);
  expect(data.attendedCount).toBe(2);
  expect(data.spokeCount).toBe(1);
  expect(data.totalSessions).toBe(2);
  expect(data.meetings.map((m) => m.eventId)).toEqual(["ev1", "ev2"]);
  expect(data.meetings[0]).toMatchObject({
    title: "40th Annual HL7 WGM",
    date: "2026-09-19",
    attended: true,
    spoke: true,
  });
  expect(data.meetings[0]!.sessionGroups).toEqual([{ first: expect.objectContaining({ id: "whova-s-ev1-1" }), count: 2 }]);
  expect(data.meetings[1]).toMatchObject({
    title: "June 2026 FHIR DevDays",
    attended: true,
    spoke: false,
  });
  expect(data.posts).toHaveLength(1);
  expect(meetingPostLink(data.posts[0]!)).toBe("/meetings/ev1/sessions/whova-s-ev1-1");
});

test("parsePractitionerFallback extracts whova-private attendee profile and handles 404 cleanly", async () => {
  const priv = {
    resourceType: "Practitioner",
    id: "whova-p-0123456789abcdef01234567",
    active: false,
    name: [{ text: "Taylor Attendee" }],
    extension: [
      {
        url: MEETING_EXT.personMeta,
        extension: [
          { url: "title", valueString: "Architect" },
          { url: "affiliation", valueString: "Health Org" },
          { url: "location", valueString: "Boston, MA" },
        ],
      },
    ],
  };
  expect(parsePractitionerFallback(priv, priv.id)).toEqual({
    id: priv.id,
    name: "Taylor Attendee",
    title: "Architect",
    affiliation: "Health Org",
    location: "Boston, MA",
    isWhovaPrivate: true,
  });

  const ac = new AbortController();
  const missing = await loadPractitionerFallback("whova-p-missing", ac.signal, async () => {
    throw new ApiError(404, "Not found");
  });
  expect(missing).toBeNull();
});

test("loadPersonMeetings issues indexed List.item, Appointment.practitioner, and Communication.sender queries", async () => {
  const seen: string[] = [];
  const ac = new AbortController();
  const data = await loadPersonMeetings("jira-alex", ac.signal, async (path) => {
    seen.push(path);
    return { resourceType: "Bundle", entry: [] };
  });
  expect(data.meetings).toEqual([]);
  expect(seen).toHaveLength(3);
  expect(seen[0]).toContain("List?item=Practitioner%2Fjira-alex");
  expect(seen[0]).toContain("_elements=id,title,code,date,identifier,extension");
  expect(seen[1]).toContain("Appointment?practitioner=Practitioner%2Fjira-alex");
  expect(seen[2]).toContain("Communication?sender=Practitioner%2Fjira-alex");
});
