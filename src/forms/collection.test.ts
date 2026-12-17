import { expect, test } from "bun:test";
import { collectionOf, collectionResource, effectiveStatus, type Collection } from "./collection";

const ongoing: Collection = {
  id: "fc-requests",
  title: "Publication requests",
  home: "instructions",
  questionnaire: "https://example.org/request|2",
  visibility: "readers",
  submit: "signed-in-readers",
  amend: "author",
  status: "open",
};
const round = { ...ongoing, start: "2027-02-01T08:00:00-06:00", end: "2027-02-01T15:00:00Z" };

test("an ongoing collection needs neither start nor end, and retains the chosen audience", () => {
  for (const visibility of ["readers", "private"] as const) {
    const original = { ...ongoing, visibility };
    const read = collectionOf(collectionResource(original));
    expect(read).toMatchObject(original);
    expect(effectiveStatus(read!, Date.UTC(2040, 11, 31))).toBe("open");
  }
});

test("the opening instant is included and the closing instant excluded, across time zones", () => {
  const start = Date.UTC(2027, 1, 1, 14);
  const end = Date.UTC(2027, 1, 1, 15);
  expect(effectiveStatus(round, start - 1)).toBe("scheduled");
  expect(effectiveStatus(round, start)).toBe("open");
  expect(effectiveStatus(round, end - 1)).toBe("open");
  expect(effectiveStatus(round, end)).toBe("closed");
  for (const status of ["closed", "archived"] as const) {
    expect(effectiveStatus({ ...round, status }, start)).toBe(status);
  }
});

test("ambiguous schedules and unversioned templates cannot be used", () => {
  for (const change of [
    { end: round.start },
    { end: "2026-03-01T11:00:00Z" },
    { start: "2027-02-01T01:20" },
    { questionnaire: "https://example.org/request" },
  ]) {
    expect(collectionOf(collectionResource({ ...round, ...change }))).toBeUndefined();
  }
});
