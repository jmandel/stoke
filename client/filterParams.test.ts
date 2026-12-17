import { expect, test } from "bun:test";
import { contactQuery, filterPath, recentViewKey } from "./filterParams";

test("URL refinements preserve unrelated fields, replace duplicates, clear defaults and encode user text", () => {
  const path = filterPath("https://stoke.invalid/inbox?view=requests&q=old&q=older&completed=1#results", {
    q: "Orders & Observations + Hôpital #2",
    completed: "",
    group: "x=y",
  });
  const url = new URL(path, "https://stoke.invalid");
  expect(url.pathname).toBe("/inbox");
  expect(url.searchParams.getAll("q")).toEqual(["Orders & Observations + Hôpital #2"]);
  expect(url.searchParams.get("group")).toBe("x=y");
  expect(url.searchParams.get("view")).toBe("requests");
  expect(url.searchParams.has("completed")).toBe(false);
  expect(url.hash).toBe("#results");
  expect(filterPath("/forms?q=test", { q: "" })).toBe("/forms");
});

test("recognize pasted contacts without suppressing dates, years and issue keys", () => {
  for (const q of [
    "a@example.org",
    "Ｍ＠example.org",
    "+1 (555) 010-1234",
    "office １２３４５６７",
    "555.0123",
  ])
    expect(contactQuery(q)).toBe(true);
  for (const q of ["2026", "HL7 2026-12-15", "FHIR-60100", "ABC-1234567", "FHIR Infrastructure", "C++"])
    expect(contactQuery(q)).toBe(false);
});

test("recent items collapse repeated refinements and retain a distinct history entry for explicit revisions", () => {
  expect(recentViewKey("/pages/one?track=Test&list1Sort=2")).toBe("/pages/one");
  expect(recentViewKey("/pages/one?activity=issues&version=2")).toBe("/pages/one?version=2");
  expect(recentViewKey("/pages/one/edit?restore=3")).toBe("/pages/one/edit?restore=3");
  expect(recentViewKey("/s/FHIRI/pages?q=minutes")).toBe("/s/FHIRI/pages");
  expect(recentViewKey("/s/FHIRI/templates?order=date")).toBe("/s/FHIRI/templates");
  expect(recentViewKey("/issues?view=review")).toBe("/issues?view=review");
});
