import { expect, test } from "bun:test";
import { addProjectionFields, parseResource, parseRevision, serializeResource, validateResource } from "./index";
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

test("finite required code bindings distinguish R4 Task states from local workflow codes", () => {
  expect(Object.keys(r4.bindings)).toHaveLength(339);
  expect(Object.keys(r4.codes)).toHaveLength(211);
  expect(Object.keys(r4.deferred)).toHaveLength(13);
  const task = { resourceType: "Task", status: "requested", intent: "order" };
  validateResource({ ...task, businessStatus: { coding: [{ system: "urn:workflow", code: "triaged" }] } });
  expect(() => validateResource({ ...task, status: "triaged" })).toThrow("outside required");
  expect(() => validateResource({ ...task, intent: "directive" })).toThrow("outside required");
  expect(() =>
    validateResource({
      resourceType: "Questionnaire",
      status: "active",
      item: [{ linkId: "item", type: "textarea" }],
    })
  ).toThrow("outside required");
});

test("contained references can point forward or back to their parent, never across entry boundaries", () => {
  const p = { resourceType: "Practitioner", id: "p" };
  const task = { resourceType: "Task", status: "requested", intent: "order", owner: { reference: "#p" } };
  validateResource({ ...task, contained: [p] });
  const member = (reference: string) => ({
    resourceType: "Group",
    type: "practitioner",
    actual: true,
    member: [{ entity: { reference } }],
  });
  validateResource({ ...member("#child"), contained: [{ ...member("#"), id: "child" }] });
  expect(() => validateResource(member("#"))).toThrow("unresolved local");
  expect(() => validateResource({ ...task, contained: [p, p] })).toThrow("duplicate contained");
  expect(() => validateResource({ ...task, contained: [{ ...p, contained: [p] }] })).toThrow("nested contained");
  expect(() => validateResource({ ...task, contained: [{ ...p, meta: { versionId: "1" } }] })).toThrow(
    "contained metadata"
  );
  expect(() =>
    validateResource({
      resourceType: "Bundle",
      type: "collection",
      entry: [{ resource: { ...task, contained: [p] } }, { resource: task }],
    })
  ).toThrow("unresolved local");
});

test("primitive metadata and attachment data respect element invariants", () => {
  const p = { resourceType: "Practitioner" };
  validateResource({ ...p, name: [{ given: ["A\u00a0B"], _given: [{ id: "n" }] }] });
  expect(() => validateResource({ ...p, _birthDate: { id: "d" } })).toThrow("empty element");
  expect(() => validateResource({ ...p, name: [{ id: "n" }] })).toThrow("empty element");
  expect(() => validateResource({ ...p, name: [{ text: "a\u0002b" }] })).toThrow("expected string");
  expect(() => validateResource({ ...p, name: [{ text: "\ud800" }] })).toThrow("invalid Unicode");
  expect(() => validateResource({ ...p, photo: [{ data: "AQ==" }] })).toThrow("requires contentType");
});

test("the entry contract stays R4 where 6.0.0-snapshot1 differs", () => {
  const task = { resourceType: "Task", status: "requested", intent: "order" };
  const ref = { reference: "Patient/p" };
  validateResource({ ...task, focus: ref });
  expect(() => validateResource({ ...task, focus: [{ valueReference: ref }] })).toThrow("single value");
  const composition = {
    resourceType: "Composition",
    status: "final",
    type: { text: "Minutes" },
    date: "2026-01-01",
  };
  const authorship = { title: "Agenda", author: [{ display: "Secretary" }] };
  validateResource({ ...composition, ...authorship, subject: ref });
  expect(() => validateResource({ ...composition, ...authorship, subject: [ref] })).toThrow("single value");
  expect(() => validateResource(composition)).toThrow("missing author");
  expect(() => validateResource({ ...composition, author: authorship.author })).toThrow("missing title");
  validateResource({ resourceType: "QuestionnaireResponse", status: "completed" });
  const photo = (size: number | string) => ({
    resourceType: "Practitioner",
    photo: [{ contentType: "image/png", data: "AQ==", size }],
  });
  validateResource(photo(1));
  expect(() => validateResource(photo("1"))).toThrow("expected unsignedInt");
});

test("committed and incoming resources preserve number tokens in every JSON value position", () => {
  for (const token of ["0","-0","-9","123456789012345","9007199254740993","-9007199254740995",
    "1.000","-0.0001","0.1234567890123456789","1e-100","-42E+2","4.20e3","1E400"]) {
    for (const value of [token, `[ ${token} ]`, `[0, ${token}, 0]`, `{"x": ${token} }`]) {
      const text = `{"resourceType":"Basic","v":${value}}`;
      for (const parse of [parseResource,parseRevision])
        expect(serializeResource(parse(text))).toBe(text.replaceAll(" ",""));
      const encoding = { exactNumbers: false };
      const projected = parseRevision(text, encoding);
      // A later plain revision cannot clear a previous precision requirement.
      parseRevision('{"resourceType":"Basic","v":42}', encoding);
      expect(encoding.exactNumbers ? serializeResource(projected) : JSON.stringify(projected))
        .toBe(text.replaceAll(" ",""));
    }
  }
});

test("typed projections retain requested and required choice fields using the pinned shape", () => {
  const fields = new Set(["value"]);
  addProjectionFields("Observation", fields);
  for (const key of ["valueQuantity","valueString","code","status","implicitRules"])
    expect(fields.has(key)).toBeTrue();
  expect(fields.has("note")).toBeFalse();
  const patient = new Set<string>();
  addProjectionFields("Patient", patient);
  expect(patient.has("active")).toBeTrue();
  const mandatory = new Set<string>();
  addProjectionFields("MedicationRequest", mandatory);
  expect(mandatory.has("medicationReference")).toBeTrue();
  expect(mandatory.has("medicationCodeableConcept")).toBeTrue();
});
