import { test, expect } from "bun:test";
import { type QuestionnaireResponse } from "../../src/forms/model";
import { calendarFile } from "../../src/calendar/ical";
import { sessionOf, sessionMatches, calendarEntry, chronological } from "./sessions";
const schedule = { id: "session", event: "cf-1", tracks: { "2": "cf-44", "Clinical Reasoning": "cf-33" } };
const qr: QuestionnaireResponse = {
  resourceType: "QuestionnaireResponse",
  id: "response",
  status: "completed",
  item: [
    { linkId: "date", answer: [{ valueDate: "2026-05-15" }] },
    { linkId: "timestart", answer: [{ valueTime: "10:00:00" }] },
    { linkId: "timeend", answer: [{ valueTime: "11:15:00" }] },
    { linkId: "speakers", answer: [{ valueString: "Alex Green" }] },
    { linkId: "sessiontitle", answer: [{ valueString: "Testing, results & follow-up" }] },
    {
      linkId: "tracks",
      answer: [
        { valueCoding: { code: "2", display: "FHIR Infrastructure" } },
        { valueString: "Clinical Reasoning;Safety, test;Clinical Reasoning" },
      ],
    },
  ],
};
const session = sessionOf(qr, schedule);
test("coded and earlier text tracks filter a single session once per matching page", () => {
  expect(session.tracks.map((t) => t.label)).toEqual(["FHIR Infrastructure", "Clinical Reasoning", "Safety, test"]);
  for (const page of ["cf-44", "cf-33"]) {
    expect(sessionMatches(session, "2026-05-15", page, "10:30", "gree", "results alex")).toBe(true);
    expect(sessionMatches(session, "", page, "11:15", "", "")).toBe(false);
  }
  expect(sessionMatches(session, "", "cf-22", "", "", "")).toBe(false);
  expect(sessionMatches(session, "", "", "", "Rosa", "")).toBe(false);
  expect(sessionMatches(session, "2026-05-14", "", "", "", "")).toBe(false);
  const missing = sessionOf({ ...qr, item: [] }, schedule);
  expect(sessionMatches(missing, "unknown", "none", "", "", "")).toBe(true);
  expect([missing, session].sort(chronological)[0]).toBe(session);
});
test("calendar export uses the event zone, escapes titles, preserves speaker, and links to the FHIR response", () => {
  const base = "https://example.org";
  const entry = calendarEntry(session, "America/New_York", base)!;
  const result = calendarFile([entry], "Event");
  expect(result).toContain("DTSTART:20260515T140000Z");
  expect(result).toContain("DTEND:20260515T151500Z");
  expect(result).toContain("SUMMARY:Testing\\, results & follow-up");
  expect(result).toContain("DESCRIPTION:Alex Green");
  expect(result).toContain("URL:https://example.org/responses/response");
  expect(calendarEntry(session, "America/Denver", base)?.start).toBe(entry.start + 7200000);
  expect(calendarEntry(session, "UTC", base)?.start).toBe(entry.start - 14400000);
});
test("incomplete, ambiguous or reversed times remain on the schedule without an invented instant", () => {
  const base = "https://example.org";
  for (const zone of [undefined, "Invalid"]) expect(calendarEntry(session, zone, base)).toBeUndefined();
  for (const patch of [
    { day: "2026-03-08", start: "02:30" },
    { day: "2026-11-01", start: "01:30" },
    { start: "14:30" },
    { end: "" },
  ])
    expect(calendarEntry({ ...session, ...patch }, "America/New_York", base)).toBeUndefined();
});
