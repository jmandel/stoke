import { test, expect } from "bun:test";
import { readingCopy, mentionedKeys } from "./prose";
import { dayAt, meetingId, minutesText, nextWeek } from "../../src/wiki/minutes";
import { compositionToPage, markdownToSections, pageComposition } from "../../src/wiki/model";

test("Reading copy preserves source-like spans and resolves stored references first", () => {
  const original =
    "FHIR-13 `FHIR-14`\n[Example](https://example.org/FHIR-3)\n~~~\nFHIR-4\n~~~\n[[Old title#First visit]]\nABC-1";
  const copy = readingCopy(
    original,
    [{ type: "links to", text: "Old title", target: "Composition/cf-9" }],
    new Set(["FHIR"]),
    () => "another",
  );
  expect(copy).toBe(
    "[FHIR-13](/browse/FHIR-13) `FHIR-14`\n[Example](https://example.org/FHIR-3)\n~~~\nFHIR-4\n~~~\n[Old title#First visit](/p/old-title/9#first-visit)\nABC-1",
  );
});
test("Local meeting identity is stable, specific to a space, series and date", () => {
  const m = { series: "Weekly call", zone: "America/New_York", day: "2028-02-29" };
  expect(dayAt(m.zone, new Date("2028-03-01T04:00:00Z"))).toBe(m.day);
  expect(nextWeek(m.day)).toBe("2028-03-07");
  const id = meetingId("a", m);
  expect(meetingId("a", { ...m, series: " weekly   CALL " })).toBe(id);
  expect(meetingId("b", m)).not.toBe(id);
  expect(meetingId("a", { ...m, day: "2028-03-07" })).not.toBe(id);
  const md = minutesText(m, "", { id: "prior", versionId: "7", title: "Weekly call" });
  expect(md).toContain("/pages/prior?version=7");
  const raw = pageComposition({ id, space: "a", title: "Renamed call", meeting: m, sections: markdownToSections(md) });
  expect(compositionToPage(raw).meeting).toEqual(m);
});

import { seedMinutes } from "./meetings";
test("A minutes template keeps its own sections and agenda text", () => {
  const meeting = { series: "Tuesday call", day: "2027-06-08", zone: "Europe/Paris" };
  const template = compositionToPage(
    pageComposition({
      space: "wg",
      title: "Our work group",
      type: "wiki-template",
      sections: markdownToSections("## Attendance\n\nRoster\n\n## Agenda\n\nIntroductions"),
    }),
  );
  const seeded = seedMinutes(meeting, "- FHIR-17", undefined, template);
  expect(seeded.length).toBe(2);
  expect(seeded[1].markdown).toBe("Introductions\n\n- FHIR-17");
  expect(template.sections[1].markdown).toBe("Introductions");
});

import { proseChunks } from "./prose";

test("Chunking never splits a fence, reference or imported HTML", () => {
  const source = "## First\n\n~~~\n\n## Code\n\n~~~\n\n## Second\n\nLast";
  const chunks = proseChunks(source, 7);
  expect(chunks).toHaveLength(2);
  expect(chunks.join("")).toBe(source);
  expect(chunks[1]).toStartWith("## Second");
  expect(proseChunks(source + "\n\n[id]: /url", 7)).toHaveLength(1);
  expect(proseChunks("<div>\n" + source + "\n</div>", 7)).toHaveLength(1);
});

test("A bare URL stops at an imported table line break before a wiki link", () => {
  const title = "FHIR Structured Data Capture Minutes";
  const url = "https://example.org/j/FHIR-12?pwd=REDACTED";
  const copy = readingCopy(
    `| ${url}<br>[[${title}]] |`,
    [{ type: "links to", text: title, target: "Composition/cf-40743678" }],
    new Set(["FHIR"]),
    () => undefined,
  );
  expect(copy).toBe(`| ${url}<br>[${title}](/p/fhir-structured-data-capture-minutes/40743678) |`);
});

test("published issue mentions follow reader links and ignore examples and live queries",()=>{
  const source=[
    "FHIR-123 twice FHIR-123 and [related](/browse/PSS-54).",
    "UNKNOWN-1 and `FHIR-9`",
    "```issues","key = FHIR-45","```"
  ].join("\n");
  expect(mentionedKeys(source,new Set(["FHIR","PSS"]))).toEqual(["FHIR-123","PSS-54"]);
});
