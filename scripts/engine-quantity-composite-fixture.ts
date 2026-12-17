// Run from quantity-composite.test.ts in a temporary tree with its own generated candidate r4.json
// enabling all 32 quantity-bearing FHIR R4.0.1 composite SearchParameter assignments.
import { SQL } from "bun";
import { EXT_ACTION } from "../src/blocks/checklist";
import { verifyIndex } from "../src/engine/archive";
import { capability } from "../src/engine/capability";
import { transaction } from "../src/engine/commit";
import { rebuildGeneration, rollbackGeneration } from "../src/engine/generations";
import { generation } from "../src/engine/metadata";
import { plan } from "../src/engine/query";
import { UCUM_SYSTEM as U } from "../src/engine/search/quantity";
import { filterQuery, idsOf, searchClient } from "../src/engine/search/search-fixture";
import { Engine, initialize, seed, type Access } from "../src/engine/store";
import { parseResource, validateResource } from "../src/engine/wire";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Error("Assertion failed: " + msg);
}
function assertEq<T>(actual: T, expected: T, label: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw Error(`Assertion failed (${label}):\n  actual:   ${a}\n  expected: ${e}`);
}

const dsn = process.env.ENGINE_TEST_DB!;
const base = "http://localhost/fhir";
const pub: Access = { actor: "viewer", epoch: "1", scopes: ["public"] };
const staff: Access = { actor: "staff", epoch: "1", scopes: ["public", "restricted"] };
const writer = { actor: "editor", scope: "public" };
const defaultGen = process.argv[2]!;
assert(generation !== defaultGen, "candidate r4.json must produce a distinct generation fingerprint");

const CONTEXT_TYPES = [
  // 15 single-base context-type-quantity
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
  // 14 conformance multi-base context-type-quantity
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

const CTX_SYS = "http://terminology.hl7.org/CodeSystem/usage-context-type";
const LOINC = "http://loinc.org";

function uq(value: number, code: string, extra: Record<string, any> = {}) {
  return { value, code, system: U, ...extra };
}

function makeContextResource(type: (typeof CONTEXT_TYPES)[number], id: string, useContext: any[]) {
  const ref = { reference: "Group/g1" };
  const extras: Record<string, Record<string, any>> = {
    ActivityDefinition: { status: "active" },
    ChargeItemDefinition: { url: `https://example.org/cid/${id}`, status: "active" },
    EffectEvidenceSynthesis: { status: "active", population: ref, exposure: ref, exposureAlternative: ref, outcome: ref },
    EventDefinition: { status: "active", trigger: [{ type: "named-event", name: "ev" }] },
    Evidence: { status: "active", exposureBackground: ref },
    EvidenceVariable: { status: "active", characteristic: [{ definitionCodeableConcept: { text: "c" } }] },
    ExampleScenario: { status: "active" },
    Library: { status: "active", type: { coding: [{ code: "logic-library" }] } },
    Measure: { status: "active" },
    PlanDefinition: { status: "active" },
    Questionnaire: { status: "active" },
    ResearchDefinition: { status: "active", population: ref },
    ResearchElementDefinition: { status: "active", type: "population", characteristic: [{ definitionCodeableConcept: { text: "c" } }] },
    RiskEvidenceSynthesis: { status: "active", population: ref, outcome: ref },
    TestScript: { url: `https://example.org/ts/${id}`, name: id, status: "active" },
    CapabilityStatement: { status: "active", date: "2026-01-01", kind: "instance", fhirVersion: "4.0.1", format: ["json"] },
    CodeSystem: { status: "active", content: "not-present" },
    CompartmentDefinition: { url: `https://example.org/cd/${id}`, name: id, status: "active", code: "Patient", search: false },
    ConceptMap: { status: "active" },
    GraphDefinition: { name: id, status: "active", start: "Patient" },
    ImplementationGuide: { url: `https://example.org/ig/${id}`, name: id, status: "active", packageId: "example.ig", fhirVersion: ["4.0.1"] },
    MessageDefinition: { status: "active", date: "2026-01-01", eventUri: "urn:example:ev" },
    NamingSystem: { name: id, status: "active", kind: "codesystem", date: "2026-01-01", uniqueId: [{ type: "uri", value: `urn:ns:${id}` }] },
    OperationDefinition: { name: id, status: "active", kind: "operation", code: "op", system: true, type: false, instance: false },
    SearchParameter: { url: `https://example.org/sp/${id}`, name: id, status: "active", description: "d", code: "c", base: ["Patient"], type: "token" },
    StructureDefinition: { url: `https://example.org/sd/${id}`, name: id, status: "active", kind: "resource", abstract: false, type: "Patient" },
    StructureMap: { url: `https://example.org/sm/${id}`, name: id, status: "active", group: [{ name: "g", typeMode: "none", input: [{ name: "s", mode: "source" }], rule: [{ name: "r", source: [{ context: "s" }] }] }] },
    TerminologyCapabilities: { status: "active", date: "2026-01-01", kind: "instance" },
    ValueSet: { status: "active" },
  };
  return { resourceType: type, id, ...extras[type], useContext };
}

// 1. CapabilityStatement wire-validity & advertisement of all 32 quantity-bearing composites
const cap = capability();
validateResource(cap);
let advertisedQtyComposites = 0;
for (const type of CONTEXT_TYPES) {
  const sp = cap.rest[0].resource.find((r) => r.type === type)?.searchParam.find((p) => p.name === "context-type-quantity");
  assert(sp?.type === "composite", `${type}.context-type-quantity advertised as composite`);
  assert(sp?.documentation.includes("context-type:token$context-quantity:quantity"), `${type}.context-type-quantity docs accurate`);
  advertisedQtyComposites++;
}
for (const [code, doc] of [
  ["code-value-quantity", "code:token$value-quantity:quantity"],
  ["component-code-value-quantity", "component-code:token$component-value-quantity:quantity"],
  ["combo-code-value-quantity", "combo-code:token$combo-value-quantity:quantity"],
] as const) {
  const sp = cap.rest[0].resource.find((r) => r.type === "Observation")?.searchParam.find((p) => p.name === code);
  assert(sp?.type === "composite", `Observation.${code} advertised as composite`);
  assert(sp?.documentation.includes(doc), `Observation.${code} docs accurate`);
  advertisedQtyComposites++;
}
assertEq(advertisedQtyComposites, 32, "all 32 quantity-bearing composites advertised");

// 2. Single-join SQL verification for 120 comma alternatives on quantity composite
const many120 = Array.from({ length: 120 }, (_, i) => `c-${i}$${i}|${U}|g`).join(",");
const q120 = plan("Observation", new URLSearchParams({ "component-code-value-quantity": many120 }));
assert((q120.sql.match(/\bexists\s*\(/gi) ?? []).length === 1, "120 quantity composite OR alternatives must compile to 1 EXISTS");
assert(q120.sql.includes("join term t1 on t1.key=t0.key and t1.occurrence=t0.occurrence"), "quantity composite uses single JOIN");

// 3. Reject malformed arity, bad quantities, escapes, modifiers, _sort, and _filter
for (const bad of [
  "8480-6", "8480-6$", "$120", "a$1$2", "8480-6$120,only-one",
  "8480-6$bogus", "8480-6$120||", "8480-6$120|" + U + "|", "8480-6$120|a|b|c",
  "8480-6$1e1000", "8480-6$120\\z", "a|b|c$120",
]) {
  let threw = false;
  try { plan("Observation", new URLSearchParams({ "component-code-value-quantity": bad })); } catch { threw = true; }
  assert(threw, "Expected 400 for malformed quantity composite: " + bad);
}
for (const badParams of [
  { "component-code-value-quantity:missing": "true" },
  { "component-code-value-quantity:not": "8480-6$120" },
  { _sort: "component-code-value-quantity" },
  { _filter: 'component-code-value-quantity eq "8480-6$120"' },
] as Record<string, string>[]) {
  let threw = false;
  try { plan("Observation", new URLSearchParams(badParams)); } catch { threw = true; }
  assert(threw, "Expected rejection for " + JSON.stringify(badParams));
}

const dbName = "qcomp_cand_" + crypto.randomUUID().replaceAll("-", "");
const admin = new SQL(dsn);
await admin.unsafe("create database " + dbName);
const url = new URL(dsn);
url.pathname = "/" + dbName;
const db = new SQL(url.href, { max: 4 });

try {
  await initialize(db);
  const engine = new Engine(db, base);
  const client = searchClient(() => engine);

  // Advertised empty-DB probes across all 32 quantity-bearing composites (GET/POST plain 200 & :invalid-probe 400)
  const all32Probes: [string, string][] = [
    ...CONTEXT_TYPES.map((t): [string, string] => [t, "context-type-quantity"]),
    ["Observation", "code-value-quantity"],
    ["Observation", "component-code-value-quantity"],
    ["Observation", "combo-code-value-quantity"],
  ];
  for (const [kind, code] of all32Probes) {
    for (const method of ["GET", "POST"] as const) {
      const ok = await client.req(pub, method, kind, `${code}=${encodeURIComponent("probe$5|" + U + "|mg")}`);
      assert(ok.status === 200 && ok.body.resourceType === "Bundle", `${method} ${kind}?${code} empty 200`);
      const bad = await client.req(pub, method, kind, `${code}:invalid-probe=${encodeURIComponent("probe$5|" + U + "|mg")}`);
      assert(bad.status === 400 && bad.body.resourceType === "OperationOutcome", `${method} ${kind}?${code}:invalid-probe 400`);
    }
  }

  // Build fixtures: 29 context-type-quantity families (3 resources each = 87) + deep Library/Questionnaire edge cases + Observation suite + R149 retained
  const fixtures: { scope: string; resource: any }[] = [];

  for (const type of CONTEXT_TYPES) {
    const slug = type.toLowerCase();
    fixtures.push(
      {
        scope: "public",
        resource: makeContextResource(type, `${slug}-match`, [
          { code: { system: CTX_SYS, code: "age" }, valueRange: { low: uq(18, "a"), high: uq(65, "a") } },
          { code: { system: CTX_SYS, code: "dose" }, valueQuantity: uq(500, "mg", { unit: "milligrams" }) },
          { code: { system: CTX_SYS, code: "focus" }, valueCodeableConcept: { coding: [{ code: "cardio" }] } },
        ]),
      },
      {
        scope: "public",
        resource: makeContextResource(type, `${slug}-nonmatch`, [
          { code: { system: CTX_SYS, code: "age" }, valueRange: { low: uq(5, "a"), high: uq(12, "a") } },
          { code: { system: CTX_SYS, code: "dose" }, valueQuantity: uq(100, "mg") },
        ]),
      },
      {
        scope: "restricted",
        resource: makeContextResource(type, `${slug}-hidden`, [
          { code: { system: CTX_SYS, code: "age" }, valueRange: { low: uq(18, "a"), high: uq(65, "a") } },
          { code: { system: CTX_SYS, code: "dose" }, valueQuantity: uq(500, "mg") },
        ]),
      }
    );
  }

  // Deep Library & Questionnaire edge-case fixtures (mixed ranges, open bounds, reversed/incompatible, affine temp, comparators, escapes, system-only token)
  fixtures.push(
    {
      scope: "public",
      resource: makeContextResource("Library", "lib-edge", [
        { code: { system: CTX_SYS, code: "mixed-mass" }, valueRange: { low: uq(500, "mg"), high: uq(1, "g") } },
        { code: { system: CTX_SYS, code: "mixed-temp" }, valueRange: { low: uq(20, "Cel"), high: uq(77, "[degF]") } },
        { code: { system: CTX_SYS, code: "open-high" }, valueRange: { low: uq(0.9, "g") } },
        { code: { system: CTX_SYS, code: "open-low" }, valueRange: { high: uq(10, "a") } },
        { code: { system: CTX_SYS, code: "under" }, valueQuantity: uq(1, "g", { comparator: "<" }) },
        { code: { system: CTX_SYS, code: "at-most" }, valueQuantity: uq(1, "g", { comparator: "<=" }) },
        { code: { system: CTX_SYS, code: "over" }, valueQuantity: uq(1, "g", { comparator: ">" }) },
        { code: { system: CTX_SYS, code: "at-least" }, valueQuantity: uq(1, "g", { comparator: ">=" }) },
        { code: { system: CTX_SYS, code: "reversed" }, valueRange: { low: uq(1, "g"), high: uq(500, "mg") } },
        { code: { system: CTX_SYS, code: "incompat" }, valueRange: { low: uq(1, "mg"), high: uq(2, "mL") } },
        { code: { system: "urn:sys-only" }, valueQuantity: uq(5, "mg") },
        { code: { system: "urn:esc", code: "c,a$b|d" }, valueQuantity: { value: 42, system: "urn:score", code: "u$1,2|3" } },
      ]),
    },
    {
      scope: "public",
      resource: makeContextResource("Library", "lib-temp-cool", [
        { code: { system: CTX_SYS, code: "temp" }, valueQuantity: uq(20, "Cel") },
      ]),
    },
    {
      scope: "public",
      resource: makeContextResource("Library", "lib-temp-f", [
        { code: { system: CTX_SYS, code: "temp" }, valueQuantity: uq(68, "[degF]") },
      ]),
    },
    {
      scope: "public",
      resource: makeContextResource("Library", "lib-temp-warm", [
        { code: { system: CTX_SYS, code: "temp" }, valueQuantity: uq(45, "Cel") },
      ]),
    },
    {
      scope: "public",
      resource: makeContextResource("Questionnaire", "q-second-dose", [
        { code: { system: CTX_SYS, code: "dose" }, valueQuantity: uq(500000, "ug") },
      ]),
    }
  );

  // Observation fixtures covering code-value-quantity, component-code-value-quantity, and combo-code-value-quantity
  fixtures.push(
    // Blood pressure panels (mm[Hg] & kPa exact UCUM equivalence: 120 mm[Hg] = 15.99864 kPa, 80 mm[Hg] = 10.66576 kPa)
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-bp-normal",
        status: "final",
        code: { coding: [{ system: LOINC, code: "85354-9" }] },
        component: [
          { code: { coding: [{ system: LOINC, code: "8480-6" }] }, valueQuantity: uq(120, "mm[Hg]") },
          { code: { coding: [{ system: LOINC, code: "8462-4" }] }, valueQuantity: uq(80, "mm[Hg]") },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-bp-kpa",
        status: "final",
        code: { coding: [{ system: LOINC, code: "85354-9" }] },
        component: [
          { code: { coding: [{ system: LOINC, code: "8480-6" }] }, valueQuantity: uq(15.99864, "kPa") },
          { code: { coding: [{ system: LOINC, code: "8462-4" }] }, valueQuantity: uq(10.66576, "kPa") },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-bp-high",
        status: "final",
        code: { coding: [{ system: LOINC, code: "85354-9" }] },
        component: [
          { code: { coding: [{ system: LOINC, code: "8480-6" }] }, valueQuantity: uq(160, "mm[Hg]") },
          { code: { coding: [{ system: LOINC, code: "8462-4" }] }, valueQuantity: uq(100, "mm[Hg]") },
        ],
      },
    },
    {
      scope: "restricted",
      resource: {
        resourceType: "Observation",
        id: "obs-bp-hidden",
        status: "final",
        code: { coding: [{ system: LOINC, code: "85354-9" }] },
        component: [
          { code: { coding: [{ system: LOINC, code: "8480-6" }] }, valueQuantity: uq(120, "mm[Hg]") },
          { code: { coding: [{ system: LOINC, code: "8462-4" }] }, valueQuantity: uq(80, "mm[Hg]") },
        ],
      },
    },
    // Top-level code-value-quantity: mass kg <-> g, affine temperature Cel <-> [degF] <-> K, comparator, SampledData, ExactNumber
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-mass-kg",
        status: "final",
        code: { coding: [{ system: LOINC, code: "29463-7" }] },
        valueQuantity: uq(70, "kg"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-mass-g",
        status: "final",
        code: { coding: [{ system: LOINC, code: "29463-7" }] },
        valueQuantity: uq(70000, "g"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-temp-c",
        status: "final",
        code: { coding: [{ system: LOINC, code: "8310-5" }] },
        valueQuantity: uq(37, "Cel"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-temp-f",
        status: "final",
        code: { coding: [{ system: LOINC, code: "8310-5" }] },
        valueQuantity: uq(98.6, "[degF]"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-temp-warm",
        status: "final",
        code: { coding: [{ system: LOINC, code: "8310-5" }] },
        valueQuantity: uq(45, "Cel"),
      },
    },
    {
      scope: "restricted",
      resource: {
        resourceType: "Observation",
        id: "obs-temp-hidden",
        status: "final",
        code: { coding: [{ system: LOINC, code: "8310-5" }] },
        valueQuantity: uq(37, "Cel"),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-less",
        status: "final",
        code: { coding: [{ system: LOINC, code: "assay" }] },
        valueQuantity: uq(1, "g", { comparator: "<" }),
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-sampled",
        status: "final",
        code: { coding: [{ system: LOINC, code: "ecg" }] },
        valueSampledData: { origin: { value: 0 }, period: 10, dimensions: 1, data: "1 2 3" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-comp-sampled",
        status: "final",
        code: { coding: [{ system: LOINC, code: "85354-9" }] },
        component: [
          {
            code: { coding: [{ system: LOINC, code: "ecg-comp" }] },
            valueSampledData: { origin: { value: 0 }, period: 5, dimensions: 1, data: "4 5 6" },
          },
          {
            code: { coding: [{ system: LOINC, code: "8480-6" }] },
            valueQuantity: uq(120, "mm[Hg]"),
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-comp-sampled-only",
        status: "final",
        code: { coding: [{ system: LOINC, code: "ecg-panel" }] },
        component: [
          {
            code: { coding: [{ system: LOINC, code: "ecg-comp" }] },
            valueSampledData: { origin: { value: 0 }, period: 5, dimensions: 1, data: "7 8 9" },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-empty-qty",
        status: "final",
        code: { coding: [{ system: LOINC, code: "empty-q" }] },
        valueQuantity: { unit: "mg" },
      },
    },
    {
      scope: "public",
      resource: parseResource(
        '{"resourceType":"Observation","id":"obs-exact","status":"final","code":{"coding":[{"system":"http://loinc.org","code":"prec"}]},"valueQuantity":{"value":5.400000000000000001,"system":"http://unitsofmeasure.org","code":"mg"}}'
      ),
    },
    // Multi-level Observation for combo-code-value-quantity (top-level + 2 components)
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-mixed-combo",
        status: "final",
        code: { coding: [{ system: LOINC, code: "panel-top" }] },
        valueQuantity: uq(20, "Cel"),
        component: [
          { code: { coding: [{ system: LOINC, code: "sub-mass" }] }, valueQuantity: uq(1, "kg") },
          { code: { coding: [{ system: LOINC, code: "sub-len" }] }, valueQuantity: uq(12, "[in_i]") },
        ],
      },
    },
    // Retained R149 coexistence: Group.characteristic-value, DocumentReference @repeat, Composition.action-owner-state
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

  const qParam = (name: string, val: string, extra = "_sort=_id") =>
    `${name}=${encodeURIComponent(val)}&${extra}`;

  // 4. Verify ALL 29/29 context-type-quantity types: positive UCUM, crossed=0, non-quantity=0, RLS
  for (const type of CONTEXT_TYPES) {
    const slug = type.toLowerCase();
    const expectedDose = type === "Questionnaire" ? ["q-second-dose", `${slug}-match`] : [`${slug}-match`];
    assertEq(
      await client.matchIds(pub, type, qParam("context-type-quantity", `${CTX_SYS}|dose$0.50|${U}|g`)),
      expectedDose,
      `${type} positive UCUM dose 500mg -> 0.50g`
    );
    assertEq(
      await client.matchIds(pub, type, qParam("context-type-quantity", `age$ge20|${U}|a`)),
      [`${slug}-match`],
      `${type} positive Range age ge 20a`
    );
    assertEq(
      await client.matchIds(pub, type, qParam("context-type-quantity", `age$0.50|${U}|g`)),
      [],
      `${type} crossed age$dose = 0`
    );
    assertEq(
      await client.matchIds(pub, type, qParam("context-type-quantity", `dose$ge20|${U}|a`)),
      [],
      `${type} crossed dose$age = 0`
    );
    assertEq(
      await client.matchIds(pub, type, qParam("context-type-quantity", `focus$0.50|${U}|g`)),
      [],
      `${type} non-quantity useContext = 0`
    );
    assertEq(
      await client.matchIds(staff, type, qParam("context-type-quantity", `age$ge20|${U}|a`)),
      [`${slug}-hidden`, `${slug}-match`],
      `${type} staff sees restricted match`
    );
  }

  // 5. Deep context-type-quantity edge cases (mixed/open/reversed/incompatible ranges, comparators, affine temp ap, escapes, system-only, continuation GET/POST)
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `mixed-mass$ge0.75|${U}|g`)), ["lib-edge"], "mixed-unit mass Range");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", "mixed-mass$lt10")), [], "mixed-unit mass Range excludes unitless");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `mixed-temp$ge22|${U}|Cel`)), ["lib-edge"], "mixed affine temp Range [20 Cel, 77 degF]");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `mixed-temp$gt25|${U}|Cel`)), [], "mixed affine temp Range upper bound exact");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `open-high$sa0.8|${U}|g`)), ["lib-edge"], "open-high Range sa");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `open-low$eb11|${U}|a`)), ["lib-edge"], "open-low Range eb");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `under$ge1|${U}|g`)), [], "comparator <1g excludes ge1g");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `under$eb1|${U}|g`)), ["lib-edge"], "comparator <1g matches eb1g");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `at-most$ge1|${U}|g`)), ["lib-edge"], "comparator <=1g matches ge1g");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `over$sa1|${U}|g`)), ["lib-edge"], "comparator >1g matches sa1g");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `at-least$sa1|${U}|g`)), [], "comparator >=1g excludes sa1g");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `reversed$gt0.1|${U}|g`)), [], "reversed Range = 0");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `incompat$gt0.1|${U}|g`)), [], "incompatible Range = 0");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `urn:sys-only|$5|${U}|mg`)), ["lib-edge"], "system-only token in quantity composite");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `urn:esc|c\\,a\\$b\\|d$42|urn:score|u\\$1\\,2\\|3`)), ["lib-edge"], "escaped delimiters in token & quantity code");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `temp$ap20|${U}|Cel`)), ["lib-temp-cool", "lib-temp-f"], "affine ap in stated Cel excludes warm 45 Cel");
  assertEq(await client.matchIds(pub, "Library", qParam("context-type-quantity", `temp$ap68|${U}|[degF]`)), ["lib-temp-cool", "lib-temp-f"], "affine ap in [degF]");

  // Questionnaire continuation & GET/POST & only allowlist
  for (const method of ["GET", "POST"] as const) {
    const p1 = await client.req(pub, method, "Questionnaire", qParam("context-type-quantity", `dose$0.50|${U}|g`, "_sort=_id&_count=1&_total=accurate"));
    assert(p1.status === 200 && p1.body.total === 2, `Questionnaire ${method} total=2`);
    assertEq(idsOf(p1.body), ["q-second-dose"], `Questionnaire ${method} page 1`);
    const next = p1.body.link.find((l: any) => l.relation === "next").url;
    const p2 = (await (await engine.handle(new Request(next), pub)).json()) as any;
    assertEq(idsOf(p2), ["questionnaire-match"], `Questionnaire ${method} page 2`);
    assertEq(
      await client.matchIds({ ...staff, only: ["Questionnaire/questionnaire-match"] }, "Questionnaire", qParam("context-type-quantity", `dose$0.50|${U}|g`), method),
      ["q-second-dose", "questionnaire-match"],
      `Questionnaire ${method} only narrows restricted`
    );
  }

  // 6. Observation.component-code-value-quantity (BP mm[Hg] <-> kPa, crossed=0, AND, OR, incompatible dim=0, RLS, GET/POST)
  assertEq(await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `${LOINC}|8480-6$120.0|${U}|mm[Hg]`)), ["obs-bp-kpa", "obs-bp-normal", "obs-comp-sampled"], "BP systolic mm[Hg] <-> kPa (incl. sibling SampledData component)");
  assertEq(await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `${LOINC}|8480-6$ge15.998|${U}|kPa`)), ["obs-bp-high", "obs-bp-kpa", "obs-bp-normal", "obs-comp-sampled"], "BP systolic ge kPa");
  assertEq(await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `8480-6$80|${U}|mm[Hg]`)), [], "BP crossed systolic=80 -> 0");
  assertEq(await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `8462-4$120|${U}|mm[Hg]`)), [], "BP crossed diastolic=120 -> 0");
  assertEq(await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `8480-6$120|${U}|g`)), [], "BP incompatible dimension -> 0");
  const bpAnd = `component-code-value-quantity=${encodeURIComponent(`8480-6$ge120|${U}|mm[Hg]`)}&component-code-value-quantity=${encodeURIComponent(`8462-4$le80|${U}|mm[Hg]`)}&_sort=_id`;
  assertEq(await client.matchIds(pub, "Observation", bpAnd), ["obs-bp-kpa", "obs-bp-normal"], "BP repeated AND correlates each component separately");
  assertEq(await client.matchIds(pub, "Observation", bpAnd, "POST"), ["obs-bp-kpa", "obs-bp-normal"], "BP repeated AND POST parity");
  assertEq(
    await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `8480-6$ge155|${U}|mm[Hg],8462-4$le80|${U}|mm[Hg]`)),
    ["obs-bp-high", "obs-bp-kpa", "obs-bp-normal"],
    "BP comma OR"
  );
  assertEq(await client.matchIds(staff, "Observation", qParam("component-code-value-quantity", `8480-6$120.0|${U}|mm[Hg]`)), ["obs-bp-hidden", "obs-bp-kpa", "obs-bp-normal", "obs-comp-sampled"], "BP RLS staff");

  // 7. Observation.code-value-quantity (kg <-> g, Cel <-> [degF] <-> K, ap, comparator, ExactNumber, SampledData non-match & no bogus @present)
  assertEq(await client.matchIds(pub, "Observation", qParam("code-value-quantity", `29463-7$70000|${U}|g`)), ["obs-mass-g", "obs-mass-kg"], "mass kg <-> g");
  assertEq(await client.matchIds(pub, "Observation", qParam("code-value-quantity", `8310-5$310.15|${U}|K`)), ["obs-temp-c", "obs-temp-f"], "temp Cel/[degF] -> K");
  assertEq(await client.matchIds(pub, "Observation", qParam("code-value-quantity", `8310-5$98.6|${U}|[degF]`)), ["obs-temp-c", "obs-temp-f"], "temp Cel -> [degF]");
  assertEq(await client.matchIds(pub, "Observation", qParam("code-value-quantity", `8310-5$ap37|${U}|Cel`)), ["obs-temp-c", "obs-temp-f"], "temp ap in Cel excludes warm 45 Cel");
  assertEq(await client.matchIds(staff, "Observation", qParam("code-value-quantity", `8310-5$37.0|${U}|Cel`)), ["obs-temp-c", "obs-temp-f", "obs-temp-hidden"], "temp RLS staff");
  assertEq(await client.matchIds(pub, "Observation", qParam("code-value-quantity", `assay$ge1|${U}|g`)), [], "Obs comparator <1g excludes ge1g");
  assertEq(await client.matchIds(pub, "Observation", qParam("code-value-quantity", `assay$eb1|${U}|g`)), ["obs-less"], "Obs comparator <1g matches eb1g");
  assertEq(await client.matchIds(pub, "Observation", qParam("code-value-quantity", `prec$5.400000000000000001|${U}|mg`)), ["obs-exact"], "Obs ExactNumber precision");
  assertEq(await client.matchIds(pub, "Observation", qParam("code-value-quantity", `ecg$0`)), [], "Obs SampledData never falsely matches code-value-quantity");
  assertEq(await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `ecg-comp$0`)), [], "Obs SampledData never falsely matches component-code-value-quantity");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `ecg$0`)), [], "Obs SampledData never falsely matches combo-code-value-quantity");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `ecg-comp$0`)), [], "Obs component SampledData never falsely matches combo-code-value-quantity");

  // Scalar Observation.*-value-quantity with SampledData skipped cleanly (no numeric match AND no bogus @present; real empty Quantity still emits @present)
  assert(!(await client.matchIds(pub, "Observation", "value-quantity=gt-1000&_sort=_id")).includes("obs-sampled"), "scalar value-quantity never matches SampledData");
  assertEq(
    await client.matchIds(pub, "Observation", "value-quantity:missing=true&_sort=_id"),
    ["obs-bp-high", "obs-bp-kpa", "obs-bp-normal", "obs-comp-sampled", "obs-comp-sampled-only", "obs-sampled"],
    "value-quantity:missing=true includes SampledData (no bogus @present) and excludes obs-empty-qty"
  );
  assert((await client.matchIds(pub, "Observation", "value-quantity:missing=false&_sort=_id")).includes("obs-empty-qty"), "value-quantity:missing=false includes real empty Quantity @present");
  assert(!(await client.matchIds(pub, "Observation", "value-quantity:missing=false&_sort=_id")).includes("obs-sampled"), "value-quantity:missing=false excludes SampledData");
  assertEq(
    await client.matchIds(pub, "Observation", filterQuery("value-quantity pr false")),
    ["obs-bp-high", "obs-bp-kpa", "obs-bp-normal", "obs-comp-sampled", "obs-comp-sampled-only", "obs-sampled"],
    "_filter value-quantity pr false matches SampledData and excludes obs-empty-qty"
  );
  assertEq(
    await client.matchIds(pub, "Observation", qParam("component-value-quantity", `120.0|${U}|mm[Hg]`)),
    ["obs-bp-kpa", "obs-bp-normal", "obs-comp-sampled"],
    "scalar component-value-quantity extracts sibling Quantity alongside SampledData"
  );
  assert((await client.matchIds(pub, "Observation", "component-value-quantity:missing=true&_sort=_id")).includes("obs-comp-sampled-only"), "component-value-quantity:missing=true includes SampledData-only component");
  assert(!(await client.matchIds(pub, "Observation", "component-value-quantity:missing=true&_sort=_id")).includes("obs-comp-sampled"), "component-value-quantity:missing=true excludes Observation with Quantity component");
  assertEq(
    await client.matchIds(pub, "Observation", "combo-value-quantity:missing=true&_sort=_id"),
    ["obs-comp-sampled-only", "obs-sampled"],
    "combo-value-quantity:missing=true matches ONLY SampledData-only Observations (excludes obs-empty-qty and obs-comp-sampled)"
  );

  // 8. Observation.combo-code-value-quantity (top-level + multi-component without cross-contamination)
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `8310-5$37.0|${U}|Cel`)), ["obs-temp-c", "obs-temp-f"], "combo matches top-level");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `8480-6$120.0|${U}|mm[Hg]`)), ["obs-bp-kpa", "obs-bp-normal", "obs-comp-sampled"], "combo matches component-level");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `panel-top$68.0|${U}|[degF]`)), ["obs-mixed-combo"], "combo mixed top");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `sub-mass$1000|${U}|g`)), ["obs-mixed-combo"], "combo mixed comp 0");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `sub-len$30.48|${U}|cm`)), ["obs-mixed-combo"], "combo mixed comp 1");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `panel-top$1000|${U}|g`)), [], "combo crossed top-code + comp-val = 0");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `sub-mass$20|${U}|Cel`)), [], "combo crossed comp-code + top-val = 0");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `sub-mass$30.48|${U}|cm`)), [], "combo crossed comp0 + comp1 = 0");
  assertEq(await client.matchIds(pub, "Observation", qParam("combo-code-value-quantity", `85354-9$120|${U}|mm[Hg]`)), [], "combo BP header code + component val = 0");

  // 9. EXPLAIN (format json) single-join check for 120 OR alternatives (0 SubPlans!)
  const explainRows = await db.unsafe(`explain (format json) ${q120.sql}`, q120.values);
  assert(!JSON.stringify(explainRows).includes('"SubPlan"'), "EXPLAIN for 120 quantity composite alternatives must contain 0 SubPlans");

  // 10. Malformed HTTP 400 OperationOutcome
  const badHttp = await client.req(pub, "GET", "Observation", qParam("component-code-value-quantity", "8480-6$120||"));
  assert(badHttp.status === 400 && badHttp.body.resourceType === "OperationOutcome", "malformed quantity composite returns 400 OperationOutcome");

  // 11. Retained R149 composites & @repeat coexistence
  assertEq(await client.matchIds(pub, "Group", "characteristic-value=eligible%24true&_sort=_id"), [], "Group cross = 0");
  assertEq(await client.matchIds(pub, "Group", "characteristic-value=eligible%24false&_sort=_id"), ["grp-1"], "Group same = 1");
  assertEq(await client.matchIds(pub, "DocumentReference", "_filter=" + encodeURIComponent("relatesTo[code eq replaces].target re DocumentReference/one")), ["doc-1"], "DocRef @repeat match");
  assertEq(await client.matchIds(pub, "DocumentReference", "_filter=" + encodeURIComponent("relatesTo[code eq replaces].target re DocumentReference/two")), [], "DocRef @repeat cross = 0");
  assertEq(await client.matchIds(pub, "Composition", "action-owner-state=Practitioner%2Falice%24true&_sort=_id"), [], "Composition cross = 0");
  assertEq(await client.matchIds(pub, "Composition", "action-owner-state=Practitioner%2Falice%24false&_sort=_id"), ["comp-1"], "Composition same = 1");

  // 12. Stale gen 15 -> 503 -> rebuildGeneration(db) -> verifyIndex(db) -> live transaction write + rebuildGeneration with concurrent edit + rollback
  await db`update index_build set definition=${defaultGen}`;
  assert((await client.req(pub, "GET", "Observation", qParam("component-code-value-quantity", `8480-6$120|${U}|mm[Hg]`))).status === 503, "stale gen returns 503");
  const rebuilt = await rebuildGeneration(db);
  assert(rebuilt.generation === generation && rebuilt.heads === fixtures.length, "rebuildGeneration backfilled all heads");
  await verifyIndex(db);
  assertEq(await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `8480-6$120.0|${U}|mm[Hg]`)), ["obs-bp-kpa", "obs-bp-normal", "obs-comp-sampled"], "post-rebuild BP works");

  let didLiveWrite = false;
  await rebuildGeneration(db, {
    batchSize: 8,
    async onBatch() {
      if (didLiveWrite) return;
      didLiveWrite = true;
      await transaction(db, writer, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Observation/obs-bp-live" },
            resource: {
              resourceType: "Observation",
              id: "obs-bp-live",
              status: "final",
              code: { coding: [{ system: LOINC, code: "85354-9" }] },
              component: [
                { code: { coding: [{ system: LOINC, code: "8480-6" }] }, valueQuantity: uq(120, "mm[Hg]") },
                { code: { coding: [{ system: LOINC, code: "8462-4" }] }, valueQuantity: uq(75, "mm[Hg]") },
              ],
            },
          },
        ],
      });
    },
  });
  assert(didLiveWrite, "live transaction executed during rebuildGeneration");
  await verifyIndex(db);
  assertEq(await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `8480-6$120.0|${U}|mm[Hg]`)), ["obs-bp-kpa", "obs-bp-live", "obs-bp-normal", "obs-comp-sampled"], "live BP composite indexed during rebuild");
  await rollbackGeneration(db);
  await verifyIndex(db);
  assertEq(await client.matchIds(pub, "Observation", qParam("component-code-value-quantity", `8480-6$120.0|${U}|mm[Hg]`)), ["obs-bp-kpa", "obs-bp-live", "obs-bp-normal", "obs-comp-sampled"], "rollback preserves live BP composite");

  console.log("QUANTITY_COMPOSITES_OK");
} finally {
  await db.close();
  await admin.unsafe("drop database if exists " + dbName + " with (force)");
  await admin.close();
}
