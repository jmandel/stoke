import { expect, test } from "bun:test";
import { parseResource, serializeResource, validateResource } from "./index";
import r4 from "./r4.json";

test("unmodified numeric tokens survive storage metadata, reference resolution and resource copies", () => {
  const resource =
    parseResource(`{"resourceType":"Task","status":"requested","intent":"order","owner":{"reference":"urn:uuid:abc"},"input":[
    {"type":{"text":"score"},"valueDecimal":2.00},
    {"type":{"text":"mass"},"valueQuantity":{"unit":"kg","value":1.234567890123456789}},
    {"type":{"text":"one"},"valueDecimal":1e+0},
    {"type":{"text":"tiny"},"valueDecimal":1e-500},
    {"type":{"text":"zero"},"valueDecimal":-0.0}
  ]}`);
  expect(resource.input[0].valueDecimal).toBe(2);
  const next = {
    ...resource,
    id: "new",
    meta: { versionId: "2" },
    owner: { ...resource.owner, reference: "Practitioner/p" },
    input: resource.input.map((x: any) => ({ ...x })),
  };
  validateResource(next);
  const text = serializeResource(next);
  for (const expected of [
    '"valueDecimal":2.00',
    '"value":1.234567890123456789',
    '"valueDecimal":1e+0',
    '"valueDecimal":1e-500',
    '"valueDecimal":-0.0',
    '"versionId":"2"',
    '"reference":"Practitioner/p"',
  ])
    expect(text).toContain(expected);
  expect(serializeResource(parseResource(text))).toEqual(text);
});
test("a changed value never reuses an old rounded token", () => {
  const resource = parseResource(`{"resourceType":"Basic","code":{"text":"Example"},"extension":[
    {"url":"urn:d","valueDecimal":1.0000000000000000000001},
    {"url":"urn:n","valueDecimal":9007199254740993},
    {"url":"urn:s","valueDecimal":42.00}
  ]}`);
  validateResource(resource);
  expect(serializeResource(resource)).toContain("9007199254740993");
  resource.extension[0].valueDecimal = 1;
  resource.extension[2].valueDecimal = 43;
  expect(serializeResource(resource)).not.toContain("1.0000");
  expect(serializeResource(resource)).toContain('"valueDecimal":43');
  for (const invalid of [NaN, Infinity, -Infinity, Number("9007199254740993")]) {
    resource.extension[1].valueDecimal = invalid;
    expect(() => serializeResource(resource)).toThrow();
    expect(() => validateResource(resource)).toThrow();
  }
});
test("reject ambiguous JSON names, invalid input and excessive nesting before entry processing", () => {
  expect(() => parseResource('{"resourceType":"Task","meta":{"v":1,"\\u0076":2}}')).toThrow("Duplicate");
  expect(() => parseResource("not json")).toThrow("Invalid FHIR JSON");
  expect(() => parseResource("[]")).toThrow();
  expect(() => parseResource("[".repeat(100) + "]".repeat(100))).toThrow("nesting");
  const body = { resourceType: "Basic", code: { text: 'Text with } and " escaped \\ and {"a":1}' } };
  expect(parseResource(JSON.stringify(body))).toEqual(body);
});
test("primitive extensions and recursive choice elements use the pinned R4 snapshots", () => {
  expect(r4.resources.length).toBe(146);
  const extension = [{ url: "urn:unknown", valueString: "suppressed" }];
  validateResource({
    resourceType: "Practitioner",
    name: [{ given: ["A", null], _given: [null, { extension }] }],
    _active: { extension },
  });
  validateResource({
    resourceType: "QuestionnaireResponse",
    status: "completed",
    item: [
      { linkId: "q", answer: [{ valueBoolean: false, item: [{ linkId: "r", answer: [{ valueInteger: 0 }] }] }] },
    ],
  });
  validateResource({
    resourceType: "Bundle",
    type: "transaction",
    entry: [{ resource: { resourceType: "Basic", code: { text: "example" } } }],
  });
  validateResource({ resourceType: "Task", status: "requested", intent: "order", authoredOn: "2024-02-29" });
});
test("reject wrong cardinality, primitive types, choices and nested resource shapes", () => {
  const task = { resourceType: "Task", status: "requested", intent: "order" };
  for (const row of [
    { resourceType: "Imaginary" },
    { resourceType: "Task", status: "requested" },
    { ...task, owner: "Practitioner/a" },
    { ...task, id: "a/b" },
    { ...task, unknown: 1 },
    { ...task, status: ["requested"] },
    { ...task, description: null },
    { ...task, authoredOn: "2023-02-29" },
    { ...task, authoredOn: "2026-01-01T11:00:00" },
    { ...task, owner: {} },
    { ...task, contained: [{ resourceType: "Task" }] },
    { ...task, partOf: [] },
    { ...task, input: [{ type: { text: "score" }, valueDecimal: "2.0" }] },
    { ...task, input: [{ type: { text: "score" }, valueInteger: 2147483648 }] },
    { ...task, input: [{ type: { text: "score" }, valueInteger: 2, valueString: "a" }] },
    { ...task, input: [{ type: { text: "score" } }] },
    {
      ...task,
      extension: [{ url: "urn:a", extension: [{ url: "urn:b", valueString: "b" }], valueBoolean: true }],
    },
    { ...task, extension: [{ url: "urn:a" }] },
    { resourceType: "Practitioner", name: [{ given: [null] }] },
    parseResource(
      '{"resourceType":"Task","status":"requested","intent":"order","input":[{"type":{"text":"a"},"valueInteger":1.00}]}'
    ),
  ])
    expect(() => validateResource(row)).toThrow();
});
