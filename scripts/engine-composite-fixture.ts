// Run from composite.test.ts in a temporary tree with its own generated registry
// enabling ALL 38 deferred non-quantity R4.0.1 composite SearchParameter assignments.
import { SQL } from "bun";
import { EXT_ACTION } from "../src/blocks/checklist";
import { verifyIndex } from "../src/engine/archive";
import { capability } from "../src/engine/capability";
import { transaction } from "../src/engine/commit";
import { rebuildGeneration } from "../src/engine/generations";
import { generation, parametersFor } from "../src/engine/metadata";
import { plan } from "../src/engine/query";
import { Engine, initialize, seed } from "../src/engine/store";
import { validateResource } from "../src/engine/wire";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Error("Assertion failed: " + msg);
}
function eq(actual: unknown, expected: unknown, msg: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw Error(`Assertion failed (${msg}): expected ${b}, got ${a}`);
}

const dsn = process.env.ENGINE_TEST_DB!;
const base = "http://localhost/fhir";
const publicGrant = { actor: "viewer", epoch: "1", scopes: ["public"] };
const allGrant = { actor: "admin", epoch: "1", scopes: ["public", "private"] };
const defaultGen = process.argv[2]!;
assert(generation !== defaultGen, "candidate r4.json must produce a distinct generation fingerprint");

// All 29 resource types carrying core `context-type-value` (15 single-base + 14 conformance multi-base)
const contextTypeValueTypes = [
  "ActivityDefinition",
  "ChargeItemDefinition",
  "EffectEvidenceSynthesis",
  "EventDefinition",
  "Evidence",
  "EvidenceVariable",
  "ExampleScenario",
  "Library",
  "Measure",
  "PlanDefinition",
  "Questionnaire",
  "ResearchDefinition",
  "ResearchElementDefinition",
  "RiskEvidenceSynthesis",
  "TestScript",
  "CapabilityStatement",
  "CodeSystem",
  "CompartmentDefinition",
  "ConceptMap",
  "GraphDefinition",
  "ImplementationGuide",
  "MessageDefinition",
  "NamingSystem",
  "OperationDefinition",
  "SearchParameter",
  "StructureDefinition",
  "StructureMap",
  "TerminologyCapabilities",
  "ValueSet",
] as const;

function makeContextResource(type: (typeof contextTypeValueTypes)[number], id: string, useContext: any[]) {
  const baseObj: Record<string, any> = { resourceType: type, id, status: "active", useContext };
  switch (type) {
    case "ChargeItemDefinition":
      return { ...baseObj, url: `http://example.invalid/${type}/${id}` };
    case "EffectEvidenceSynthesis":
      return {
        ...baseObj,
        population: { reference: "EvidenceVariable/p" },
        exposure: { reference: "EvidenceVariable/e" },
        exposureAlternative: { reference: "EvidenceVariable/ea" },
        outcome: { reference: "EvidenceVariable/o" },
      };
    case "EventDefinition":
      return { ...baseObj, trigger: [{ type: "named-event", name: "ev" }] };
    case "Evidence":
      return { ...baseObj, exposureBackground: { reference: "EvidenceVariable/p" } };
    case "EvidenceVariable":
      return { ...baseObj, characteristic: [{ definitionCodeableConcept: { coding: [{ code: "c" }] } }] };
    case "Library":
      return { ...baseObj, type: { coding: [{ code: "logic-library" }] } };
    case "ResearchDefinition":
      return { ...baseObj, population: { reference: "ResearchElementDefinition/p" } };
    case "ResearchElementDefinition":
      return {
        ...baseObj,
        type: "population",
        characteristic: [{ definitionCodeableConcept: { coding: [{ code: "c" }] } }],
      };
    case "RiskEvidenceSynthesis":
      return {
        ...baseObj,
        population: { reference: "EvidenceVariable/p" },
        outcome: { reference: "EvidenceVariable/o" },
      };
    case "TestScript":
      return { ...baseObj, url: `http://example.invalid/${type}/${id}`, name: id };
    case "CapabilityStatement":
      return { ...baseObj, date: "2026-06-01", kind: "instance", fhirVersion: "4.0.1", format: ["json"] };
    case "CodeSystem":
      return { ...baseObj, content: "complete" };
    case "CompartmentDefinition":
      return { ...baseObj, url: `http://example.invalid/${type}/${id}`, name: id, code: "Patient", search: true };
    case "GraphDefinition":
      return { ...baseObj, name: id, start: "Patient" };
    case "ImplementationGuide":
      return {
        ...baseObj,
        url: `http://example.invalid/${type}/${id}`,
        name: id,
        packageId: `org.example.${id}`,
        fhirVersion: ["4.0.1"],
      };
    case "MessageDefinition":
      return { ...baseObj, date: "2026-06-01", eventCoding: { system: "http://example.invalid/ev", code: "ping" } };
    case "NamingSystem":
      return {
        ...baseObj,
        name: id,
        kind: "identifier",
        date: "2026-06-01",
        uniqueId: [{ type: "uri", value: `urn:example:${id}` }],
      };
    case "OperationDefinition":
      return { ...baseObj, name: id, kind: "operation", code: "op", system: false, type: true, instance: false };
    case "SearchParameter":
      return {
        ...baseObj,
        url: `http://example.invalid/${type}/${id}`,
        name: id,
        description: "Test SP",
        code: "test-sp",
        base: ["Patient"],
        type: "string",
      };
    case "StructureDefinition":
      return {
        ...baseObj,
        url: `http://example.invalid/${type}/${id}`,
        name: id,
        kind: "resource",
        abstract: false,
        type: "Patient",
      };
    case "StructureMap":
      return {
        ...baseObj,
        url: `http://example.invalid/${type}/${id}`,
        name: id,
        group: [
          {
            name: "g",
            typeMode: "none",
            input: [{ name: "src", mode: "source" }],
            rule: [{ name: "r", source: [{ context: "src" }] }],
          },
        ],
      };
    case "TerminologyCapabilities":
      return { ...baseObj, date: "2026-06-01", kind: "instance" };
    default:
      return baseObj;
  }
}

// 1. Wire-valid CapabilityStatement advertises ALL 40 composites (38 deferred + Group.characteristic-value + Composition.action-owner-state)
const cap = capability();
validateResource(cap);
let advertisedComposites = 0;
for (const res of cap.rest[0].resource) {
  for (const p of res.searchParam) {
    if (p.type === "composite") advertisedComposites++;
  }
}
eq(advertisedComposites, 40, "CapabilityStatement advertises all 38 deferred + 2 baseline composites");
assert(
  !parametersFor("DocumentReference").some((p) => p.code === "relationship"),
  "DocumentReference.relationship remains quarantined"
);

// 2. Single-join SQL verification for 120 comma alternatives (2-comp) and 50 comma alternatives (3-comp)
const many2 = Array.from({ length: 120 }, (_, i) => `c-${i}$v-${i}`).join(",");
const q2 = plan("Observation", new URLSearchParams({ "component-code-value-concept": many2 }));
eq((q2.sql.match(/\bexists\s*\(/gi) ?? []).length, 1, "2-comp 120 OR alternatives must use exactly 1 EXISTS");
assert(q2.sql.includes("join term t1 on t1.key=t0.key and t1.occurrence=t0.occurrence"), "2-comp uses single JOIN");

const many3 = Array.from({ length: 50 }, (_, i) => `${i + 1}$ge${i * 10}$le${i * 10 + 5}`).join(",");
const q3 = plan("MolecularSequence", new URLSearchParams({ "referenceseqid-variant-coordinate": many3 }));
eq((q3.sql.match(/\bexists\s*\(/gi) ?? []).length, 1, "3-comp 50 OR alternatives must use exactly 1 EXISTS");
assert(q3.sql.includes("join term t2 on t2.key=t0.key and t2.occurrence=t0.occurrence"), "3-comp uses single JOIN");

// Reject invalid modifiers, _sort, _filter, malformed arity, and bad escapes
for (const bad of ["only-one", "a$", "$b", "a$b$c", "a$b,c", "a$bad\\z"]) {
  let threw = false;
  try { plan("Observation", new URLSearchParams({ "combo-code-value-concept": bad })); } catch { threw = true; }
  assert(threw, "Expected 400 for malformed composite: " + bad);
}
for (const badParams of [
  { "combo-code-value-concept:missing": "true" },
  { "combo-code-value-concept:not": "a$b" },
  { _sort: "combo-code-value-concept" },
  { _filter: "combo-code-value-concept eq a" },
] as Record<string, string>[]) {
  let threw = false;
  try { plan("Observation", new URLSearchParams(badParams)); } catch { threw = true; }
  assert(threw, "Expected rejection for " + JSON.stringify(badParams));
}

const dbName = "comp_q5a_" + crypto.randomUUID().replaceAll("-", "");
const admin = new SQL(dsn);
await admin.unsafe("create database " + dbName);
const url = new URL(dsn);
url.pathname = "/" + dbName;
const db = new SQL(url.href, { max: 4 });

try {
  await initialize(db);

  const ucMatch1 = [
    {
      code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "focus" },
      valueCodeableConcept: {
        coding: [
          { system: "http://snomed.info/sct", code: "cardio" },
          { system: "urn:sys-only-uc" },
        ],
      },
    },
    {
      code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "venue" },
      valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "inpatient" }] },
    },
    {
      code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "age" },
      valueQuantity: { value: 30, unit: "a", system: "http://unitsofmeasure.org", code: "a" },
    },
  ];
  const ucMatch2 = [
    {
      code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "focus" },
      valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "cardio" }] },
    },
  ];
  const ucCrossed = [
    {
      code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "focus" },
      valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "oncology" }] },
    },
    {
      code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "venue" },
      valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "cardio" }] },
    },
  ];

  const fixtures: Array<{ scope: string; resource: any }> = [];

  // Family A: populate ALL 29 context-type-value resource types (2 public matches, 1 visible crossed nonmatch, 1 private hidden match)
  for (const type of contextTypeValueTypes) {
    const slug = type.toLowerCase();
    fixtures.push(
      { scope: "public", resource: makeContextResource(type, `${slug}-m1`, ucMatch1) },
      { scope: "public", resource: makeContextResource(type, `${slug}-m2`, ucMatch2) },
      { scope: "public", resource: makeContextResource(type, `${slug}-x`, ucCrossed) },
      { scope: "private", resource: makeContextResource(type, `${slug}-hid`, ucMatch2) }
    );
  }

  // Family B: ALL 5 Observation non-quantity composites (incl. combo-code-value-concept with top-level + multiple components!)
  fixtures.push(
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-combo-1",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "panel-top" }] },
        valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "top-val" }] },
        component: [
          {
            code: { coding: [{ system: "http://loinc.org", code: "c-alpha" }] },
            valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "pos" }] },
          },
          {
            code: { coding: [{ system: "http://loinc.org", code: "c-beta" }] },
            valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "neg" }] },
          },
          {
            code: { coding: [{ system: "http://loinc.org", code: "c-str" }] },
            valueString: "not-a-concept",
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-combo-2",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "panel-other" }] },
        component: [
          {
            code: { coding: [{ system: "http://loinc.org", code: "c-alpha" }] },
            valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "pos" }] },
          },
        ],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Observation",
        id: "obs-combo-hid",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "panel-top" }] },
        valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "top-val" }] },
        component: [
          {
            code: { coding: [{ system: "http://loinc.org", code: "c-alpha" }] },
            valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "pos" }] },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-concept-esc",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "72166-2" }] },
        valueCodeableConcept: {
          coding: [
            { system: "http://snomed.info/sct", code: "266919005" },
            { system: "urn:esc", code: "red,$|val" },
            { system: "urn:system-only-comp" },
          ],
          text: "Concept text should not match code-value-string",
        },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-date-dt",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "1111-1" }] },
        valueDateTime: "2026-06-15T10:00:00Z",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-date-period",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "1111-1" }] },
        valuePeriod: { start: "2026-07-01", end: "2026-07-31" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-date-open",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "1111-1" }] },
        valuePeriod: { start: "2026-09-01" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-str-esc",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "2222-2" }] },
        valueString: "Price $5,000 | net \\ gross",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-no-value",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "72166-2" }] },
      },
    }
  );

  // Family C: ALL 4 MolecularSequence 3-component composites (chromosome + referenceseqid × window + %resource variant)
  fixtures.push(
    {
      scope: "public",
      resource: {
        resourceType: "MolecularSequence",
        id: "ms-1",
        coordinateSystem: 0,
        referenceSeq: {
          chromosome: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/chromosome-human", code: "2" }] },
          referenceSeqId: { coding: [{ system: "http://www.ncbi.nlm.nih.gov/nuccore", code: "NC_000002.12" }] },
          windowStart: 1000,
          windowEnd: 2000,
        },
        variant: [
          { start: 1100, end: 1110 },
          { start: 1800, end: 1820 },
          { start: 1900 }, // missing end -> incomplete occurrence!
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "MolecularSequence",
        id: "ms-2",
        coordinateSystem: 0,
        referenceSeq: {
          chromosome: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/chromosome-human", code: "2" }] },
          referenceSeqId: { coding: [{ system: "http://www.ncbi.nlm.nih.gov/nuccore", code: "NC_000002.12" }] },
          windowStart: 1000,
          windowEnd: 2000,
        },
        variant: [{ start: 1100, end: 1110 }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "MolecularSequence",
        id: "ms-other",
        coordinateSystem: 0,
        referenceSeq: {
          chromosome: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/chromosome-human", code: "7" }] },
          windowStart: 5000,
          windowEnd: 6000,
        },
        variant: [{ start: 5100, end: 5120 }],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "MolecularSequence",
        id: "ms-hid",
        coordinateSystem: 0,
        referenceSeq: {
          chromosome: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/chromosome-human", code: "2" }] },
          referenceSeqId: { coding: [{ system: "http://www.ncbi.nlm.nih.gov/nuccore", code: "NC_000002.12" }] },
          windowStart: 1000,
          windowEnd: 2000,
        },
        variant: [{ start: 1100, end: 1110 }],
      },
    }
  );

  // Family D: Retained R149 Group.characteristic-value, DocumentReference @repeat, Composition.action-owner-state
  fixtures.push(
    {
      scope: "public",
      resource: {
        resourceType: "Group",
        id: "grp-1",
        type: "practitioner",
        actual: false,
        characteristic: [
          { code: { coding: [{ code: "eligible" }] }, valueBoolean: false, exclude: false },
          { code: { coding: [{ code: "other" }] }, valueBoolean: true, exclude: false },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "DocumentReference",
        id: "doc-1",
        status: "current",
        content: [{ attachment: { url: "urn:file" } }],
        relatesTo: [
          { code: "replaces", target: { reference: "DocumentReference/one" } },
          { code: "appends", target: { reference: "DocumentReference/two" } },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Composition",
        id: "comp-1",
        status: "final",
        type: { coding: [{ code: "page" }] },
        date: "2026-06-01T00:00:00Z",
        author: [{ reference: "Practitioner/alice" }],
        title: "Notes",
        extension: [
          {
            url: EXT_ACTION,
            extension: [
              { url: "owner", valueReference: { reference: "Practitioner/alice" } },
              { url: "done", valueBoolean: false },
            ],
          },
          {
            url: EXT_ACTION,
            extension: [
              { url: "owner", valueReference: { reference: "Practitioner/bob" } },
              { url: "done", valueBoolean: true },
            ],
          },
        ],
      },
    }
  );

  await seed(db, fixtures);

  const engine = new Engine(db, base);
  async function search(
    path: string,
    params: [string, string][],
    grant = publicGrant,
    method: "GET" | "POST" = "GET"
  ) {
    const qs = new URLSearchParams(params);
    const req =
      method === "GET"
        ? new Request(`${base}/${path}?${qs.toString()}`)
        : new Request(`${base}/${path}/_search`, { method: "POST", body: qs });
    const res = await engine.handle(req, grant);
    return { status: res.status, body: (await res.json()) as any };
  }
  const idsOf = (body: any) => (body.entry ?? []).map((e: any) => e.resource.id);

  // 3. Simulate stale generation -> 503 -> online rebuildGeneration(db) -> verifyIndex(db) -> 200
  await db`update index_build set definition=${defaultGen}`;
  eq((await search("Library", [["context-type-value", "focus$cardio"]])).status, 503, "stale generation must return 503");
  const rebuilt = await rebuildGeneration(db);
  assert(rebuilt.generation === generation && rebuilt.heads === fixtures.length, "rebuildGeneration backfills candidate generation");
  await verifyIndex(db);

  // 4. Verify EVERY SINGLE ONE of all 29 context-type-value types!
  for (const type of contextTypeValueTypes) {
    const slug = type.toLowerCase();
    const pos = await search(type, [
      ["context-type-value", "focus$http://snomed.info/sct|cardio"],
      ["_sort", "_id"],
      ["_total", "accurate"],
    ]);
    eq(pos.status, 200, `${type}.context-type-value status`);
    eq(pos.body.total, 2, `${type}.context-type-value public total`);
    eq(idsOf(pos.body), [`${slug}-m1`, `${slug}-m2`], `${type}.context-type-value positive IDs`);

    const crossed = await search(type, [["context-type-value", "focus$http://snomed.info/sct|inpatient"]]);
    eq(crossed.body.total, 0, `${type}.context-type-value crossed pair = 0`);

    const missingVal = await search(type, [["context-type-value", "age$30"]]);
    eq(missingVal.body.total, 0, `${type}.context-type-value non-concept value = 0`);

    const sysOnly = await search(type, [["context-type-value", "focus$urn:sys-only-uc|"]]);
    eq(idsOf(sysOnly.body), [`${slug}-m1`], `${type}.context-type-value system-only token`);

    const priv = await search(type, [["context-type-value", "focus$http://snomed.info/sct|cardio"]], allGrant);
    eq(priv.body.total, 3, `${type}.context-type-value RLS total`);
  }

  // Continuation paging + GET/POST parity on both single-base (ActivityDefinition) and multi-base (CodeSystem)
  for (const type of ["ActivityDefinition", "CodeSystem"] as const) {
    const slug = type.toLowerCase();
    const p1 = await search(type, [
      ["context-type-value", "focus$http://snomed.info/sct|cardio"],
      ["_sort", "_id"],
      ["_count", "1"],
      ["_total", "accurate"],
    ]);
    eq(p1.body.total, 2, `${type} page 1 total`);
    eq(idsOf(p1.body), [`${slug}-m1`], `${type} page 1 ID`);
    const nextUrl = p1.body.link.find((l: any) => l.relation === "next")?.url;
    assert(nextUrl, `${type} page 1 next cursor`);
    const p2 = await (await engine.handle(new Request(nextUrl), publicGrant)).json();
    eq(idsOf(p2), [`${slug}-m2`], `${type} page 2 ID`);

    const post = await search(
      type,
      [["context-type-value", "focus$http://snomed.info/sct|cardio"], ["_sort", "_id"]],
      publicGrant,
      "POST"
    );
    eq(idsOf(post.body), [`${slug}-m1`, `${slug}-m2`], `${type} POST parity`);
  }

  // 5. Family B: ALL 5 Observation non-quantity composites (incl. combo-code-value-concept multi-component!)
  // 5a. combo-code-value-concept
  eq(idsOf((await search("Observation", [["combo-code-value-concept", "panel-top$top-val"]])).body), ["obs-combo-1"], "combo top-level match");
  eq(idsOf((await search("Observation", [["combo-code-value-concept", "c-alpha$pos"], ["_sort", "_id"]])).body), ["obs-combo-1", "obs-combo-2"], "combo component match");
  eq((await search("Observation", [["combo-code-value-concept", "panel-top$pos"]])).body.total, 0, "combo crossed top code + component val = 0");
  eq((await search("Observation", [["combo-code-value-concept", "c-alpha$top-val"]])).body.total, 0, "combo crossed component code + top val = 0");
  eq((await search("Observation", [["combo-code-value-concept", "c-alpha$neg"]])).body.total, 0, "combo crossed component[0] + component[1] = 0");
  eq((await search("Observation", [["combo-code-value-concept", "c-str$not-a-concept"]])).body.total, 0, "combo missing concept value = 0");
  eq(
    idsOf((await search("Observation", [["combo-code-value-concept", "c-alpha$pos"], ["combo-code-value-concept", "c-beta$neg"]])).body),
    ["obs-combo-1"],
    "combo repeated AND across two components"
  );
  eq((await search("Observation", [["combo-code-value-concept", "c-alpha$pos"]], allGrant)).body.total, 3, "combo RLS total");
  // Pagination on combo-code-value-concept
  const comboP1 = await search("Observation", [
    ["combo-code-value-concept", "c-alpha$pos"],
    ["_sort", "_id"],
    ["_count", "1"],
    ["_total", "accurate"],
  ]);
  eq(idsOf(comboP1.body), ["obs-combo-1"], "combo page 1");
  const comboNext = comboP1.body.link.find((l: any) => l.relation === "next")?.url;
  assert(comboNext, "combo next cursor");
  eq(idsOf(await (await engine.handle(new Request(comboNext), publicGrant)).json()), ["obs-combo-2"], "combo page 2");

  // 5b. component-code-value-concept (GET/POST, crossed, OR, RLS)
  eq((await search("Observation", [["component-code-value-concept", "c-alpha$neg"]])).body.total, 0, "component crossed = 0");
  const compGet = await search("Observation", [["component-code-value-concept", "http://loinc.org|c-alpha$http://snomed.info/sct|pos"], ["_sort", "_id"]]);
  const compPost = await search("Observation", [["component-code-value-concept", "http://loinc.org|c-alpha$http://snomed.info/sct|pos"], ["_sort", "_id"]], publicGrant, "POST");
  eq(idsOf(compGet.body), ["obs-combo-1", "obs-combo-2"], "component GET");
  eq(idsOf(compPost.body), ["obs-combo-1", "obs-combo-2"], "component POST");
  eq(idsOf((await search("Observation", [["component-code-value-concept", "c-alpha$neg,c-beta$neg"]])).body), ["obs-combo-1"], "component comma OR");
  eq((await search("Observation", [["component-code-value-concept", "c-alpha$pos"]], allGrant)).body.total, 3, "component RLS");

  // 5c. code-value-concept (system|code, escaped delimiters in token, system-only)
  eq(idsOf((await search("Observation", [["code-value-concept", "72166-2$http://snomed.info/sct|266919005"]])).body), ["obs-concept-esc"], "code-value-concept");
  eq(idsOf((await search("Observation", [["code-value-concept", "72166-2$urn:esc|red\\,\\$\\|val"]])).body), ["obs-concept-esc"], "code-value-concept escaped token");
  eq(idsOf((await search("Observation", [["code-value-concept", "72166-2$urn:system-only-comp|"]])).body), ["obs-concept-esc"], "code-value-concept system-only");

  // 5d. code-value-date (DateTime, closed Period, open-ended Period, prefixes)
  eq(idsOf((await search("Observation", [["code-value-date", "1111-1$2026-06-15"]])).body), ["obs-date-dt"], "code-value-date DateTime");
  eq(idsOf((await search("Observation", [["code-value-date", "1111-1$2026-07"]])).body), ["obs-date-period"], "code-value-date Period eq containment");
  eq(idsOf((await search("Observation", [["code-value-date", "1111-1$ge2026-09-15"]])).body), ["obs-date-open"], "code-value-date open-ended Period");
  eq(idsOf((await search("Observation", [["code-value-date", "1111-1$eb2026-07-01"]])).body), ["obs-date-dt"], "code-value-date eb prefix");

  // 5e. code-value-string (escaped delimiters; valueCodeableConcept.text must NOT match!)
  eq(idsOf((await search("Observation", [["code-value-string", "2222-2$Price \\$5\\,000 \\| net \\\\ gross"]])).body), ["obs-str-esc"], "code-value-string escaping");
  eq((await search("Observation", [["code-value-string", "72166-2$Concept"]])).body.total, 0, "code-value-string excludes CodeableConcept.text");

  // 6. Family C: ALL 4 MolecularSequence 3-component composites (window + %resource variant for both chromosome and referenceseqid!)
  eq(idsOf((await search("MolecularSequence", [["chromosome-window-coordinate", "2$le1000$ge2000"], ["_sort", "_id"]])).body), ["ms-1", "ms-2"], "chromosome-window-coordinate");
  eq(idsOf((await search("MolecularSequence", [["chromosome-variant-coordinate", "2$1100$1110"], ["_sort", "_id"]])).body), ["ms-1", "ms-2"], "chromosome-variant-coordinate");
  eq((await search("MolecularSequence", [["chromosome-variant-coordinate", "2$1100$1820"]])).body.total, 0, "chromosome-variant crossed = 0");
  eq((await search("MolecularSequence", [["chromosome-variant-coordinate", "2$1900$ge0"]])).body.total, 0, "chromosome-variant missing end = 0");
  eq(
    idsOf((await search("MolecularSequence", [["chromosome-variant-coordinate", "2$1100$1110"], ["chromosome-variant-coordinate", "2$1800$1820"]])).body),
    ["ms-1"],
    "chromosome-variant repeated AND across two variants"
  );

  eq(
    idsOf((await search("MolecularSequence", [["referenceseqid-window-coordinate", "http://www.ncbi.nlm.nih.gov/nuccore|NC_000002.12$le1000$ge2000"], ["_sort", "_id"]])).body),
    ["ms-1", "ms-2"],
    "referenceseqid-window-coordinate"
  );
  eq(
    idsOf((await search("MolecularSequence", [["referenceseqid-variant-coordinate", "NC_000002.12$1100$1110"], ["_sort", "_id"]])).body),
    ["ms-1", "ms-2"],
    "referenceseqid-variant-coordinate"
  );
  eq((await search("MolecularSequence", [["referenceseqid-variant-coordinate", "NC_000002.12$1100$1820"]])).body.total, 0, "referenceseqid-variant crossed = 0");
  eq((await search("MolecularSequence", [["referenceseqid-variant-coordinate", "NC_000002.12$1100$1110"]], allGrant)).body.total, 3, "referenceseqid-variant RLS");
  // Continuation page + POST parity on 3-component composite
  const msP1 = await search("MolecularSequence", [
    ["referenceseqid-variant-coordinate", "NC_000002.12$1100$1110"],
    ["_sort", "_id"],
    ["_count", "1"],
    ["_total", "accurate"],
  ]);
  eq(idsOf(msP1.body), ["ms-1"], "MolecularSequence page 1");
  const msNext = msP1.body.link.find((l: any) => l.relation === "next")?.url;
  assert(msNext, "MolecularSequence next cursor");
  eq(idsOf(await (await engine.handle(new Request(msNext), publicGrant)).json()), ["ms-2"], "MolecularSequence page 2");
  eq(
    idsOf((await search("MolecularSequence", [["referenceseqid-variant-coordinate", "NC_000002.12$1100$1110"], ["_sort", "_id"]], publicGrant, "POST")).body),
    ["ms-1", "ms-2"],
    "MolecularSequence POST parity"
  );

  // 7. Family D: Coexistence with Group.characteristic-value, DocumentReference @repeat, Composition.action-owner-state
  eq((await search("Group", [["characteristic-value", "eligible$true"]])).body.total, 0, "Group cross = 0");
  eq((await search("Group", [["characteristic-value", "eligible$false"]])).body.total, 1, "Group same = 1");
  eq((await search("DocumentReference", [["_filter", "relatesTo[code eq replaces].target re DocumentReference/one"]])).body.total, 1, "DocRef @repeat match");
  eq((await search("DocumentReference", [["_filter", "relatesTo[code eq replaces].target re DocumentReference/two"]])).body.total, 0, "DocRef @repeat cross = 0");
  eq((await search("Composition", [["action-owner-state", "Practitioner/alice$true"]])).body.total, 0, "action-owner-state cross = 0");
  eq((await search("Composition", [["action-owner-state", "Practitioner/alice$false"]])).body.total, 1, "action-owner-state same = 1");

  // 8. Live transaction writes across all three generalized composite families + verifyIndex(db)
  await transaction(
    db,
    { scope: "public", actor: "editor" },
    {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: "Library/lib-tx" },
          resource: makeContextResource("Library", "lib-tx", [
            {
              code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "focus" },
              valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "neuro" }] },
            },
          ]),
        },
        {
          request: { method: "PUT", url: "Observation/obs-tx" },
          resource: {
            resourceType: "Observation",
            id: "obs-tx",
            status: "final",
            code: { coding: [{ system: "http://loinc.org", code: "tx-panel" }] },
            component: [
              {
                code: { coding: [{ system: "http://loinc.org", code: "tx-c" }] },
                valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "tx-v" }] },
              },
            ],
          },
        },
        {
          request: { method: "PUT", url: "MolecularSequence/ms-tx" },
          resource: {
            resourceType: "MolecularSequence",
            id: "ms-tx",
            coordinateSystem: 0,
            referenceSeq: {
              referenceSeqId: { coding: [{ system: "http://www.ncbi.nlm.nih.gov/nuccore", code: "NC_000009.12" }] },
              windowStart: 300,
              windowEnd: 400,
            },
            variant: [{ start: 310, end: 320 }],
          },
        },
      ],
    }
  );
  await verifyIndex(db);
  eq(idsOf((await search("Library", [["context-type-value", "focus$neuro"]])).body), ["lib-tx"], "tx Library match");
  eq(idsOf((await search("Observation", [["combo-code-value-concept", "tx-c$tx-v"]])).body), ["obs-tx"], "tx Observation combo match");
  eq(idsOf((await search("MolecularSequence", [["referenceseqid-variant-coordinate", "NC_000009.12$310$320"]])).body), ["ms-tx"], "tx MolecularSequence match");

  // 9. EXPLAIN single-join verification on PG16 for 120 comma alternatives (2-comp) & 50 comma alternatives (3-comp): 0 SubPlans!
  const explain2 = await db.unsafe(`explain (format json) ${q2.sql}`, q2.values);
  assert(!JSON.stringify(explain2).includes('"SubPlan"'), "EXPLAIN 2-comp 120 OR alternatives must contain 0 SubPlans");
  const explain3 = await db.unsafe(`explain (format json) ${q3.sql}`, q3.values);
  assert(!JSON.stringify(explain3).includes('"SubPlan"'), "EXPLAIN 3-comp 50 OR alternatives must contain 0 SubPlans");

  // 10. Malformed composite HTTP 400 OperationOutcome
  const badRes = await search("Observation", [["combo-code-value-concept", "c-alpha"]]);
  assert(badRes.status === 400 && badRes.body.resourceType === "OperationOutcome", "malformed composite returns 400 OperationOutcome");

  console.log("CANDIDATE_OK");
} finally {
  await db.close();
  await admin.unsafe("drop database if exists " + dbName + " with (force)");
  await admin.close();
}
