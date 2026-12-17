import { expect, test } from "bun:test";
import { canonicalOf, ownerOf, spaceOf } from "../forms/model";
import { isPageQuestionnaire } from "../forms/pageEligibility";
import { sessionTemplate } from "./proposals";
import { proposalEvent } from "./schedule";

const event = { event: "event", zone: "America/New_York", tracks: {} };
const fresh = () => sessionTemplate(event, "fhir", "Practitioner/u-you", "Session proposals");

test("a new event accepts proposals before any tracks exist", () => {
  const q = fresh();
  expect(isPageQuestionnaire(q)).toBe(true);
  expect(q.derivedFrom).toBeUndefined();
  expect([proposalEvent(q), ownerOf(q), spaceOf(q)]).toEqual(["event", "u-you", "fhir"]);
  expect(q.item!.filter((i) => i.required).map((i) => i.linkId)).toEqual(["sessiontitle", "speakers", "tracks"]);
  expect(q.item!.find((i) => i.linkId === "tracks")).toMatchObject({ type: "reference", repeats: true });
  expect(q.item!.filter((i) => i.type === "time").map((i) => i.item?.[0].text)).toEqual([
    "America/New York",
    "America/New York",
  ]);
});

test("a continued proposal template keeps its original session types and references live track pages", () => {
  const source = fresh();
  source.status = "retired";
  source.item!.find((i) => i.linkId === "tracktype")!.answerOption = [
    { valueCoding: { code: "demo", display: "Demo" } },
  ];
  source.item!.find((i) => i.linkId === "tracks")!.type = "string";
  const next = sessionTemplate(event, "fhir", "Practitioner/u-importer", "Session proposals", source);
  expect(next.derivedFrom).toEqual([canonicalOf(source)]);
  expect(next.version).toBe("2");
  expect(next.item!.find((i) => i.linkId === "tracktype")!.answerOption).toEqual([
    { valueCoding: { code: "demo", display: "Demo" } },
  ]);
  expect(next.item!.find((i) => i.linkId === "tracks")!.type).toBe("reference");
  expect(source.item!.find((i) => i.linkId === "tracks")!.type).toBe("string");
});
