import { expect, test } from "bun:test";
import type { Space } from "../src/model";
import { meetingTitleDate, rankMeetingDay, minutesQuery, rankMinutes, minutesDay, orderMinutes, rankMatches, titleWindow } from "./rank";

test("explicit calendar years expand title candidates only when accompanied by a topic", () => {
  expect(titleWindow("agenda 2026", 20)).toBe(80);
  expect(titleWindow("2025 WG notes", 100)).toBe(100);
  for (const query of ["20261202 notes", "2026-12-02 notes", "minutes", "2026", "FHIR-2026"])
    expect(titleWindow(query, 20)).toBe(20);
});

test("a standalone number in a title is stronger than a date or release fragment", () => {
  const now = Date.parse("2026-12-07");
  for (const [term, fragment, exact] of [
    ["annual 2026", "annual 2026-12-07", "annual 2026 archive"],
    ["release 1", "release 1.1", "release 1 publication"],
    ["cycle 2026", "cycle 20261207", "cycle 2026 minutes"],
  ]) {
    const rows = [
      { to: "/recent", title: fragment, date: "2026-12-07" },
      { to: "/archive", title: exact, date: "2026-01-01" },
      { to: "/direct", title: "unrelated label", direct: true },
    ];
    expect(rankMatches(rows, term, [], now).map((row) => row.to)).toEqual(["/direct", "/archive", "/recent"]);
  }
});

test("dated minutes use complete calendar days and keep future agendas behind recent meetings", () => {
  expect(minutesDay("December 14, 2026 - Co-Chair Meeting Minutes")).toBe("2026-12-14");
  expect(minutesDay("Sept. 3 2026 Minutes")).toBe("2026-09-03");
  expect(minutesDay("Minutes 20261210")).toBe("2026-12-10");
  expect(minutesDay("February 29, 2026")).toBeUndefined();
  expect(minutesDay("2027 January WGM Agenda and Minutes")).toBeUndefined();
  const days = ["2027-01-14", "2026-12-10", "2026-12-15", "2026-12-14", undefined];
  const ranked = days.map(meeting => ({meeting})).sort((a,b) => orderMinutes(a,b,"2026-12-14"));
  expect(ranked.map(x => x.meeting)).toEqual(["2026-12-14","2026-12-10","2026-12-15","2027-01-14",undefined]);
});

test("meeting series are opt-in by a unique name, short code or single scope", () => {
  const space = { key: "FHIRI", name: "FHIR Infrastructure" } as Space;
  const spaces = [space];
  for (const q of ["FHIR-I minutes", "minutes fhiri", "FHIR Infrastructure meeting minutes"]) {
    expect(minutesQuery(q, spaces, [])?.aliases).toEqual(["FHIRI", "FHIR-I", "FHIR Infrastructure"]);
  }
  for (const q of ["FHIR-I minutes 2026", "DICOM minutes", "minutes of meeting", "meeting notes"])
    expect(minutesQuery(q, spaces, [])).toBeUndefined();
  expect(minutesQuery("FHIRI minutes", [space, space], [])).toBeUndefined();
  expect(minutesQuery("minutes", spaces, [space, space])?.aliases).toEqual([]);
});

test("scoped minutes favor the main meeting in its week and global minutes keep calendar order", () => {
  const space = { key: "FHIRI", name: "FHIR Infrastructure" } as Space;
  const rows = [
    { title: "WGM minutes January 2027", when: "2026-12-11" },
    { title: "Subgroup minutes", meeting: "2026-12-10" },
    { title: "FHIR Infrastructure minutes", meeting: "2026-12-07" },
    { title: "FHIR Infrastructure minutes", meeting: "2026-12-14" },
  ];
  const first = (scoped: boolean) =>
    rankMinutes(rows, minutesQuery("minutes", [space], scoped ? [space] : [])!, "2026-12-11")[0];
  expect(first(true)).toBe(rows[2]);
  expect(first(false)).toBe(rows[1]);
  rows[2].meeting = "2026-12-06";
  expect(first(true)).toBe(rows[1]);
});

test("a short group code must be a word to earn a series boost", () => {
  const space = { key: "OO", name: "Orders and Observations" } as Space;
  const rows = [{ title: "Tooling minutes", when: "2026-12-04" }, { title: "OO Meeting Minutes" }];
  expect(rankMinutes(rows, minutesQuery("oo minutes", [space], [])!, "2026-12-07")[0]).toBe(rows[1]);
});

test("remembered meeting dates are optional, calendar-valid and independent of edit date", () => {
  for (const text of ["minutes April 31", "agenda Feb 29 2025", "May 7 proposals", 'minutes "May 3"', "minutes March 2026"])
    expect(meetingTitleDate(text)).toBeUndefined();
  expect(meetingTitleDate("WGM agenda Feb 29")?.forms).toContain("02-29");
  expect(meetingTitleDate("meeting Sept. 9, 2026")?.forms).toContain("Sept. 9");
  const query = meetingTitleDate("minutes December 7")!;
  const hits = [
    {title:"Minutes 20120701", when:"2026-12-15"},
    {title:"Minutes 20271207"},
    {title:"Minutes Dec 7, 2024", when:"2026-12-14"},
    {title:"Minutes 2026-12-07", when:"2026-12-08"},
  ];
  expect(rankMeetingDay(hits, query, "2026-12-14")).toEqual([hits[3],hits[2],hits[1],hits[0]]);
});
