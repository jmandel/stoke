import { expect, test } from "bun:test";
import { formTarget } from "../agent/targets";
import {
  reviewVisits,
  schedule,
  scheduleIdOf,
  sessionsOf,
  visitResponse,
  visitsOf,
  parseQuarterBlock,
  quarterBlock,
  visitId,
  type Visits,
} from "./quarters";
const id = "2028-01-11-q2";
const sessions = [
  { id, title: "Tuesday Q2" },
  { id: "2028-01-11-q3", title: "Tuesday Q3" },
];
const q = schedule("wgm-january", "cf-fhiri", "January meeting", sessions);
test("Sessions are independent of a page or display name", () => {
  expect(parseQuarterBlock(quarterBlock(q.id!, id))).toEqual({ form: q.id!, session: id });
  expect(parseQuarterBlock(quarterBlock(q.id!))).toEqual({ form: q.id!, session: "" });
  expect(parseQuarterBlock(quarterBlock("../other"))).toBeUndefined();
  expect(sessionsOf(q)).toEqual(sessions);
  expect(() => sessionsOf({ ...q, item: q.item!.concat(q.item!) })).toThrow();
  expect(() =>
    sessionsOf(schedule("wgm-x", "cf-fmg", "January", [{ id: "2028-02-31-q3", title: "Invalid" }])),
  ).toThrow();
});
test("A participant can have partial marks on concurrent rolls", async () => {
  const input: Visits = { [id]: { mark: "partial", note: "Joined late" } };
  const r = await visitResponse(q, "u-one", input);
  expect(visitsOf(q, r)).toEqual(input);
  expect(r.subject.reference).toBe("Practitioner/u-one");
  expect(r.id).not.toBe(await visitId(schedule("wgm-other", "cf-fmg", "January", sessions), "u-one"));
  expect(r.id).not.toBe(await visitId(q, "u-two"));
  expect(() => visitsOf(q, { ...r, item: r.item!.concat(r.item!) })).toThrow();
  expect(() => visitsOf(q, { ...r, item: [{ linkId: "missing" }] })).toThrow();
  expect(visitsOf(q, await visitResponse(q, "u-one", {}))).toEqual({});
});
test("Two people can edit independent quarters, including clearing a mistaken mark", () => {
  const a: Visits = { q2: { mark: "present" } },
    b: Visits = { q3: { mark: "partial" } };
  expect(reviewVisits(a, {}, { ...a, ...b })).toEqual({merged:b,conflicts:[]});
  expect(reviewVisits({}, a, b)).toEqual({merged:{ ...a, ...b },conflicts:[]});
  expect(reviewVisits(a, {}, { q2: { mark: "partial" } })).toEqual({merged:{},conflicts:["q2"]});
  expect(reviewVisits({}, b, b)).toEqual({merged:b,conflicts:[]});
  expect(reviewVisits({}, {...a,...b}, { q3: { mark: "partial", note: "Left early" }, q4:{mark:"present"} }))
    .toEqual({merged:{...a,...b,q4:{mark:"present"}},conflicts:["q3"]});
});
test("Agent handoff uses the specific group form and stable PUT method", () => {
  const target = formTarget({ form: q });
  const prompt = target.prompt({ origin: "http://localhost" });
  expect(prompt).toContain("visit-");
  expect(prompt).toContain("If-Match");
  expect(prompt).not.toContain("POST http://localhost/fhir/QuestionnaireResponse");
  expect(target.scopes[0].value).toBe("form:" + q.url);
});

test("Only exact single-version WGM canonicals address a cached schedule", () => {
  const canonical = q.url + "|1";
  expect(scheduleIdOf(canonical)).toBe(q.id!);
  for (const invalid of [
    q.url!, q.url + "|2", canonical + "|1", "https://elsewhere.invalid/" + canonical,
    ...["wgm-", "other", "wgm-" + "x".repeat(61), "wgm-one/../../Task", "wgm-x?test=1", "wgm-a%2Fb"]
      .map(id => canonical.replace(q.id!, id)),
  ]) expect(scheduleIdOf(invalid)).toBeUndefined();
});
