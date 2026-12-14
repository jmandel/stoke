import { test, expect } from "bun:test";
import { EXT } from "../../model";
import { EXT_PAGE } from "../../wiki/model";
import { EXT_ACTION } from "../../blocks/checklist";
import { EXT_PROP } from "../../blocks/properties";
import { EXT_MENTION } from "../../blocks/model";
import { SEARCH_PARAMS } from "../../conformance/search-params";
import { extract, extractLocated, parametersFor, generation } from "./index";
import core from "./r4.json";

const ref = (reference: string) => ({ reference });
const link = (url: string, r: string) => ({ url, valueReference: ref(r) });
const indexed = (url: string, system: string, code: string) => ({
  url,
  extension: [{ url: "index", valueCoding: { system, code } }],
});
const action = (owner: string, done: boolean) => ({
  url: EXT_ACTION,
  extension: [
    link("owner", owner),
    { url: "done", valueBoolean: done },
    { url: "index", valueCoding: { system: "https://example.org/" + owner, code: String(done) } },
  ],
});
const task = {
  resourceType: "Task",
  id: "t",
  meta: { lastUpdated: "2026-03-02T11:30:01.000+01:00", tag: [{ system: "urn:a", code: "a" }] },
  status: "in-progress",
  intent: "order",
  authoredOn: "2026-03",
  priority: "urgent",
  identifier: [{ value: "OPS-1", system: "urn:ops" }],
  owner: ref("Practitioner/a"),
  requester: ref("Practitioner/b"),
  partOf: [ref("Task/root/_history/8")],
  description: "A test",
  note: [{ text: "Review" }],
  businessStatus: {
    coding: [
      { code: "a", system: "urn:one" },
      { code: "a", system: "urn:two" },
      { code: "a", system: "urn:two" },
    ],
  },
  statusReason: { coding: [{ code: "changed" }] },
  restriction: { period: { end: "2026-05-01" } },
  extension: [
    link(EXT.issueTracker, "Basic/ops"),
    link(EXT.issueSpace, "Group/admin"),
    link(EXT.sprint, "Basic/s"),
    { url: EXT.label, valueCode: "example" },
    indexed(EXT.issueField, "urn:key", "one"),
    { url: EXT.link, extension: [link("target", "Task/r")] },
    { url: EXT.rank, valueDecimal: 0 },
  ],
};
const page = {
  resourceType: "Composition",
  status: "final",
  date: "2026-05-10T16:30:02.000Z",
  author: [ref("Practitioner/w"), ref("Practitioner/c")],
  title: "Résumé",
  identifier: { value: "doc" },
  extension: [
    link(EXT_PAGE.parent, "Composition/root"),
    { url: EXT_PAGE.fromTemplate, valueUri: "Composition/t/_history/3" },
    indexed(EXT_PROP, "urn:property", "test"),
    { url: EXT.link, extension: [link("target", "Task/z")] },
    link(EXT_MENTION, "Practitioner/a"),
    action("Practitioner/a", false),
    action("Practitioner/b", true),
    action("Practitioner/a", false),
  ],
};
test("R4 and Stoke definitions compile and all Stoke expressions emit expected values", () => {
  expect(generation).toMatch(/^[a-f0-9]{64}$/);
  expect(core.package).toBe("hl7.fhir.r4.core#4.0.1");
  const fixtures: any[] = [
    task,
    page,
    { resourceType: "Group", extension: [link(EXT.spaceTracker, "Basic/ops")] },
    {
      resourceType: "Basic",
      extension: [link(EXT.trackerWorkflow, "Basic/w"), link(EXT.trackerFieldSet, "Basic/f")],
    },
    { resourceType: "Questionnaire", useContext: [{ valueReference: ref("Group/a") }] },
    {
      resourceType: "QuestionnaireResponse",
      extension: [{ url: EXT.transitionRecord, extension: [{ url: "code", valueCode: "resolve" }] }],
    },
  ];
  for (const sp of SEARCH_PARAMS) {
    const fixture = fixtures.find((f) => f.resourceType === sp.base);
    expect(parametersFor(sp.base).find((p) => p.code === sp.code)?.expression).toBe(sp.expression);
    expect(
      extract(fixture).some((v) => v.code === sp.code && v.type === sp.type),
      sp.id
    ).toBe(true);
  }
  for (const base of new Set(core.definitions.flatMap((d) => d.base))) {
    if (base !== "Resource") expect(extract({ resourceType: base })).toEqual([]);
  }
});
test("Task indexing preserves values, lexical dates, systems and version references", () => {
  const before = JSON.stringify(task);
  const rows = extract(task);
  expect(JSON.stringify(task)).toBe(before);
  expect(rows).toEqual(
    expect.arrayContaining([
      { code: "_id", type: "token", value: "t" },
      { code: "_lastUpdated", type: "date", value: "2026-03-02T11:30:01.000+01:00" },
      { code: "_tag", type: "token", system: "urn:a", value: "a" },
      { code: "status", type: "token", value: "in-progress" },
      { code: "authored-on", type: "date", value: "2026-03" },
      { code: "identifier", type: "token", system: "urn:ops", value: "OPS-1" },
      { code: "tracker", type: "reference", value: "Basic/ops" },
      { code: "space", type: "reference", value: "Group/admin" },
      { code: "owner", type: "reference", value: "Practitioner/a" },
      { code: "part-of", type: "reference", value: "Task/root/_history/8" },
      { code: "field", type: "token", system: "urn:key", value: "one" },
      { code: "rank", type: "number", value: "0" },
      { code: "priority-order", type: "number", value: "3" },
      { code: "status-order", type: "number", value: "3" },
    ])
  );
  expect(rows.filter((r) => r.code === "business-status").map((r) => r.system)).toEqual(["urn:one", "urn:two"]);
});
test("Page indexing keeps distinct repetition paths, including repeated false flags", () => {
  const rows = extract(page);
  expect(rows).toEqual(
    expect.arrayContaining([
      { code: "identifier", type: "token", value: "doc" },
      { code: "status", type: "token", value: "final" },
      { code: "title", type: "string", value: "Résumé" },
      { code: "date", type: "date", value: page.date },
      { code: "author", type: "reference", value: "Practitioner/c" },
      { code: "action-done", type: "token", value: "false" },
    ])
  );
  const located = extractLocated(page);
  expect(located.filter((x) => x.code === "action-done").map((x) => [x.path, x.value])).toEqual([
    ["Composition.extension[5].extension[1].value", "false"],
    ["Composition.extension[6].extension[1].value", "true"],
    ["Composition.extension[7].extension[1].value", "false"],
  ]);
  expect(located.filter((x) => x.code === "action-owner")[1]).toMatchObject({
    path: "Composition.extension[6].extension[0].value",
    value: "Practitioner/b",
  });
  expect(rows.filter((r) => r.code === "action-owner-done").map((r) => [r.system, r.value])).toEqual([
    ["https://example.org/Practitioner/a", "false"],
    ["https://example.org/Practitioner/b", "true"],
  ]);
});
test("Primitive extensions, empty codings and display-only references do not invent values", () => {
  const person = {
    resourceType: "Practitioner",
    active: false,
    name: [
      { family: "García", given: ["José", "Luis"] },
      { _family: { extension: [{ url: "urn:example", valueCode: "x" }] } },
    ],
  };
  const rows = extract(person);
  expect(rows.filter((r) => r.code === "family")).toEqual([{ code: "family", type: "string", value: "García" }]);
  expect(rows.filter((r) => r.code === "name").map((r) => r.value)).toEqual(["García", "José", "Luis"]);
  expect(rows).toContainEqual({ code: "active", type: "token", value: "false" });
  expect(
    extract({
      resourceType: "Task",
      owner: { display: "Alice" },
      code: { text: "Empty", coding: [{ display: "Text" }] },
    })
  ).toEqual([]);
  expect(() => extract({})).toThrow("resourceType");
});
