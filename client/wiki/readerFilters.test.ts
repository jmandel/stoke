import { expect, test } from "bun:test";
import { filterPath } from "../filterParams";
import { listOffset, readerKey } from "./readerFilters";

test("reader reuses the page for list changes but resets on command, document, reader and version changes", () => {
  const key = (url: string, me = "alice") => {
    const { pathname, searchParams } = new URL(url, "https://stoke.invalid");
    return readerKey(me, pathname, searchParams);
  };
  const doc = "/pages/one?version=1&activity=comments&mention=FHIR-1";
  const first = filterPath(doc, { list1: "status = Open", list1Sort: "-1", list1Page: "2" });
  const second = filterPath(first, { list12: "priority = High", track: "Ballot", missingKickoff: "1", trackRole: "Sender" });
  expect(key(second)).toBe(key(doc));
  expect(key(filterPath(second, {
    ct:"schedule", sessions:"1", sessionDay:"2027-01-12", sessionTime:"10:30", sessionTrack:"cf-21", sessionSpeaker:"A", sessionQuery:"FHIR",
  }))).toBe(key(doc));
  expect(filterPath(second, { list12: "", track: "", missingKickoff: "", trackRole: "" })).toBe(first);
  expect(key(filterPath(second, { activity: "issues", mentionsPage: "2" }))).toBe(key(doc));
  expect(key(filterPath(second, { threads: "open" }))).toBe(key(doc));
  for (const change of [{ version: "2" }, { mention: "FHIR-2" }, { join: "1" }] as Record<string, string>[])
    expect(key(filterPath(second, change))).not.toBe(key(doc));
  expect(key(doc, "bob")).not.toBe(key(doc));
  expect(key(doc.replace("/one", "/two"))).not.toBe(key(doc));
});

test("bookmark page numbers are one-based and bounded by the rows visible to the reader", () => {
  for (const invalid of [null, "", "-2", "2.5", "Infinity", "NaN", "1e250"])
    expect(listOffset(invalid, 10, 42)).toBe(0);
  expect(listOffset("2", 10, 42)).toBe(10);
  expect(listOffset("4", 10, 0)).toBe(0);
  expect(listOffset("3", 10, 12)).toBe(10);
  expect(listOffset("3", 10, 20)).toBe(10);
});
