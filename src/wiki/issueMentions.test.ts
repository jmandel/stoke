import { expect, test } from "bun:test";
import { mentionPassage, mentionSearch, pageMention } from "./issueMentions";

test("quoted search is followed by exact verification, including link targets", () => {
  expect(new URLSearchParams(mentionSearch("FHIR-12").split("?")[1]).get("_text")).toBe('"FHIR-12"');
  expect(mentionPassage("FHIR 12 FHIR-123 [short](/browse/FHIR-123)", "FHIR-12")).toBeUndefined();
  expect(mentionPassage("[short](/browse/FHIR-12)", "FHIR-12")?.match).toBe("FHIR-12");
  expect(()=>mentionSearch("FHIR-12 OR *")).toThrow();
});

test("cite the decision line in its publication without pulling in unrelated sections", () => {
  const page={resourceType:"Composition",id:"cf-123",meta:{versionId:"4"},status:"final",
    text:{div:"<p>Agenda FHIR-12</p><p>Attendance</p><p>- FHIR-12 was resolved.\n- Another item.</p>"}};
  const mention=pageMention(page,"FHIR-12");
  expect(mention?.snippet.after).toBe(" was resolved.");
  expect(mention?.url).toEndWith("?version=4&mention=FHIR-12&occurrence=2");
  expect(pageMention({...page,status:"preliminary"},"FHIR-12")).toBeUndefined();
});
