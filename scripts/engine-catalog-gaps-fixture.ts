// Run from catalog-gaps.test.ts in a temporary tree with its own generated registry.
// Verifies Q6 residual catalog-gap families end-to-end on PG16:
//   - Choice dates: CarePlan.activity-date, Immunization.date, Procedure.date (+ CarePlan.date)
//   - Typed R4.0.1 extensions: DiagnosticReport.assessed-condition, Observation.gene-identifier
//   - Phonetic matching: Patient, Person, Practitioner, RelatedPerson, Organization, InsurancePlan
//   - Special geospatial search: Location.near
//   - Residual non-direct deferred scalars: InsurancePlan.name, Patient.deceased,
//     ActivityDefinition.composed-of, ConceptMap.source/source-uri, MessageHeader.event

import { SQL } from "bun";
import { verifyIndex } from "../src/engine/archive";
import { capability } from "../src/engine/capability";
import { transaction } from "../src/engine/commit";
import { rebuildGeneration } from "../src/engine/generations";
import { generation } from "../src/engine/metadata";
import { Engine, initialize, seed } from "../src/engine/store";
import { validateResource } from "../src/engine/wire";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Error("Assertion failed: " + msg);
}
function eq(actual: unknown, expected: unknown, msg: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw Error(`Assertion failed (${msg}): expected ${e}, got ${a}`);
}

const dsn = process.env.ENGINE_TEST_DB!;
const base = "http://localhost/fhir";
const publicGrant = { actor: "viewer", epoch: "1", scopes: ["public"] };
const allGrant = { actor: "admin", epoch: "1", scopes: ["public", "private"] };
const defaultGen = process.argv[2]!;
assert(generation !== defaultGen, "candidate Q6 r4.json must produce a distinct generation fingerprint");

const EXT_ASSESSED = "http://hl7.org/fhir/StructureDefinition/DiagnosticReport-geneticsAssessedCondition";
const EXT_GENE = "http://hl7.org/fhir/StructureDefinition/observation-geneticsGene";

// 1. Candidate CapabilityStatement wire-valid & advertises Q6 params (not missing/mismatched ones)
const cap = capability();
validateResource(cap);
const paramNames = (type: string) =>
  (cap.rest[0].resource.find((r) => r.type === type)?.searchParam ?? []).map((p) => p.name);
assert(paramNames("CarePlan").includes("activity-date"), "CarePlan.activity-date advertised");
assert(paramNames("Immunization").includes("date"), "Immunization.date advertised");
assert(paramNames("Procedure").includes("date"), "Procedure.date advertised");
assert(paramNames("DiagnosticReport").includes("assessed-condition"), "DiagnosticReport.assessed-condition advertised");
assert(paramNames("Observation").includes("gene-identifier"), "Observation.gene-identifier advertised");
assert(paramNames("Location").includes("near"), "Location.near advertised");
const nearMeta = cap.rest[0].resource
  .find((r) => r.type === "Location")
  ?.searchParam.find((p) => p.name === "near");
eq(nearMeta?.type, "special", "Location.near type=special");
for (const t of ["Patient", "Person", "Practitioner", "RelatedPerson", "Organization", "InsurancePlan"]) {
  const ph = cap.rest[0].resource.find((r) => r.type === t)?.searchParam.find((p) => p.name === "phonetic");
  assert(ph, `${t}.phonetic advertised`);
  assert(
    ph.documentation?.includes("exact Metaphone code equality (not original spelling or case)"),
    `${t}.phonetic documentation accurately describes :exact Metaphone equality`
  );
}
assert(!paramNames("Patient").includes("age"), "Patient.age not advertised");
assert(!paramNames("Patient").includes("birthOrderBoolean"), "Patient.birthOrderBoolean not advertised");
assert(!paramNames("Patient").includes("mothersMaidenName"), "Patient.mothersMaidenName not advertised");
assert(!paramNames("Device").includes("din"), "Device.din not advertised");

const dbName = "q6_gaps_" + crypto.randomUUID().replaceAll("-", "");
const admin = new SQL(dsn);
await admin.unsafe("create database " + dbName);
const url = new URL(dsn);
url.pathname = "/" + dbName;
const db = new SQL(url.href, { max: 4 });

try {
  await initialize(db);
  const fixtures: Array<{ resource: any; scope: string }> = [
    // Choice dates: CarePlan (Timing, Period closed, Period open-end, string non-date)
    {
      scope: "public",
      resource: {
        resourceType: "CarePlan",
        id: "cp-timing",
        status: "active",
        intent: "plan",
        subject: { reference: "Patient/p-smith" },
        period: { start: "2026-01-01", end: "2026-12-31" },
        activity: [
          {
            detail: {
              status: "scheduled",
              scheduledTiming: {
                event: ["2026-06-10", "2026-06-20"],
              },
            },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "CarePlan",
        id: "cp-period",
        status: "active",
        intent: "plan",
        subject: { reference: "Patient/p-smith" },
        activity: [
          {
            detail: {
              status: "scheduled",
              scheduledPeriod: { start: "2026-07-01", end: "2026-07-15" },
            },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "CarePlan",
        id: "cp-string",
        status: "active",
        intent: "plan",
        subject: { reference: "Patient/p-smith" },
        activity: [
          {
            detail: {
              status: "scheduled",
              scheduledString: "Every morning after breakfast",
            },
          },
        ],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "CarePlan",
        id: "cp-priv",
        status: "active",
        intent: "plan",
        subject: { reference: "Patient/p-smith" },
        activity: [
          {
            detail: {
              status: "scheduled",
              scheduledPeriod: { start: "2026-06-15" },
            },
          },
        ],
      },
    },

    // Choice dates: Immunization (occurrenceDateTime, occurrenceString, private dateTime)
    {
      scope: "public",
      resource: {
        resourceType: "Immunization",
        id: "imm-dt-1",
        status: "completed",
        vaccineCode: { coding: [{ system: "http://hl7.org/fhir/sid/cvx", code: "207" }] },
        patient: { reference: "Patient/p-smith" },
        occurrenceDateTime: "2026-04-10",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Immunization",
        id: "imm-dt-2",
        status: "completed",
        vaccineCode: { coding: [{ system: "http://hl7.org/fhir/sid/cvx", code: "208" }] },
        patient: { reference: "Patient/p-smith" },
        occurrenceDateTime: "2026-08-20",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Immunization",
        id: "imm-str",
        status: "completed",
        vaccineCode: { coding: [{ system: "http://hl7.org/fhir/sid/cvx", code: "141" }] },
        patient: { reference: "Patient/p-smith" },
        occurrenceString: "Childhood vaccination before 2005",
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Immunization",
        id: "imm-priv",
        status: "completed",
        vaccineCode: { coding: [{ system: "http://hl7.org/fhir/sid/cvx", code: "207" }] },
        patient: { reference: "Patient/p-smith" },
        occurrenceDateTime: "2026-04-12",
      },
    },

    // Choice dates: Procedure (dateTime, Period, string, Age, Range, private)
    {
      scope: "public",
      resource: {
        resourceType: "Procedure",
        id: "proc-dt",
        status: "completed",
        subject: { reference: "Patient/p-smith" },
        performedDateTime: "2026-05-05T10:00:00Z",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Procedure",
        id: "proc-period",
        status: "completed",
        subject: { reference: "Patient/p-smith" },
        performedPeriod: { start: "2026-05-10", end: "2026-05-20" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Procedure",
        id: "proc-string",
        status: "completed",
        subject: { reference: "Patient/p-smith" },
        performedString: "Performed in adolescence",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Procedure",
        id: "proc-age",
        status: "completed",
        subject: { reference: "Patient/p-smith" },
        performedAge: { value: 14, unit: "a", system: "http://unitsofmeasure.org", code: "a" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Procedure",
        id: "proc-range",
        status: "completed",
        subject: { reference: "Patient/p-smith" },
        performedRange: {
          low: { value: 10, unit: "a" },
          high: { value: 12, unit: "a" },
        },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Procedure",
        id: "proc-priv",
        status: "completed",
        subject: { reference: "Patient/p-smith" },
        performedDateTime: "2026-05-06",
      },
    },

    // Typed extensions: Condition + DiagnosticReport.assessed-condition
    {
      scope: "public",
      resource: {
        resourceType: "Condition",
        id: "cond-brca1",
        code: { coding: [{ system: "http://snomed.info/sct", code: "brca1", display: "BRCA1 susceptibility" }] },
        subject: { reference: "Patient/p-smith" },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Condition",
        id: "cond-priv",
        code: { coding: [{ system: "http://snomed.info/sct", code: "brca1", display: "Hidden BRCA1" }] },
        subject: { reference: "Patient/p-smith" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "DiagnosticReport",
        id: "dr-brca1",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "55233-1" }] },
        extension: [
          {
            url: EXT_ASSESSED,
            valueReference: {
              reference: "Condition/cond-brca1",
              identifier: { system: "urn:cond-id", value: "CID-1" },
            },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "DiagnosticReport",
        id: "dr-ref-priv-cond",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "55233-1" }] },
        extension: [{ url: EXT_ASSESSED, valueReference: { reference: "Condition/cond-priv" } }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "DiagnosticReport",
        id: "dr-display-only",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "55233-1" }] },
        extension: [{ url: EXT_ASSESSED, valueReference: { display: "Pending confirmation" } }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "DiagnosticReport",
        id: "dr-no-ext",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "55233-1" }] },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "DiagnosticReport",
        id: "dr-priv",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "55233-1" }] },
        extension: [{ url: EXT_ASSESSED, valueReference: { reference: "Condition/cond-brca1" } }],
      },
    },

    // Typed extensions: Observation.gene-identifier (CodeableConcept)
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-brca1",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "48018-6" }] },
        extension: [
          {
            url: EXT_GENE,
            valueCodeableConcept: {
              text: "Breast cancer gene 1",
              coding: [{ system: "http://www.genenames.org", code: "HGNC:1100", display: "BRCA1" }],
            },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-sysonly",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "48018-6" }] },
        extension: [
          {
            url: EXT_GENE,
            valueCodeableConcept: {
              coding: [{ system: "http://www.genenames.org" }],
            },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-textonly",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "48018-6" }] },
        extension: [
          {
            url: EXT_GENE,
            valueCodeableConcept: { text: "Unmapped gene text" },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-no-gene",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "48018-6" }] },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Observation",
        id: "obs-priv-gene",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "48018-6" }] },
        extension: [
          {
            url: EXT_GENE,
            valueCodeableConcept: {
              coding: [{ system: "http://www.genenames.org", code: "HGNC:1100", display: "BRCA1" }],
            },
          },
        ],
      },
    },

    // Phonetic: Patient (also tests Patient.deceased)
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "p-smith",
        name: [{ family: "Smith", given: ["John", "Stephen"] }],
        deceasedBoolean: false,
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "p-katherine",
        name: [{ family: "Müller", given: ["Katherine"] }],
        deceasedDateTime: "2025-11-01",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "p-oconnor",
        name: [{ family: "O'Connor", given: ["Philip"] }],
        deceasedBoolean: true,
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "p-digits",
        name: [{ text: "12345" }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "p-noname",
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Patient",
        id: "p-priv-smythe",
        name: [{ family: "Smythe", given: ["Jon"] }],
        deceasedBoolean: true,
      },
    },

    // Phonetic: Person, Practitioner, RelatedPerson, Organization, InsurancePlan (+ InsurancePlan.name)
    {
      scope: "public",
      resource: {
        resourceType: "Person",
        id: "per-1",
        name: [{ family: "Knight", given: ["Steven"] }],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Person",
        id: "per-priv",
        name: [{ family: "Night", given: ["Stephen"] }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Practitioner",
        id: "prac-1",
        name: [{ family: "Wright", given: ["Catherine"] }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "RelatedPerson",
        id: "rp-1",
        patient: { reference: "Patient/p-smith" },
        name: [{ family: "Smyth", given: ["Filip"] }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Organization",
        id: "org-1",
        name: "Philly Clinical Group",
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Organization",
        id: "org-priv",
        name: "Fily Hidden Clinic",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "InsurancePlan",
        id: "ip-1",
        name: "Katheryn Health",
        alias: ["Catherine Mutual", "Katheryn Health"],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "InsurancePlan",
        id: "ip-priv",
        name: "Catherine Private Plan",
      },
    },

    // Location.near (WGS84 positions, antimeridian, missing, private)
    {
      scope: "public",
      resource: {
        resourceType: "Location",
        id: "loc-boston",
        name: "Boston Hub",
        position: { latitude: 42.3601, longitude: -71.0589 },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Location",
        id: "loc-cambridge",
        name: "Cambridge Annex",
        position: { latitude: 42.3736, longitude: -71.1097 },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Location",
        id: "loc-providence",
        name: "Providence Clinic",
        position: { latitude: 41.824, longitude: -71.4128 },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Location",
        id: "loc-antimeridian-e",
        name: "East Dateline",
        position: { latitude: 0.0, longitude: 179.95 },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Location",
        id: "loc-antimeridian-w",
        name: "West Dateline",
        position: { latitude: 0.0, longitude: -179.95 },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Location",
        id: "loc-no-pos",
        name: "Virtual Clinic",
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Location",
        id: "loc-priv",
        name: "Private Boston Lab",
        position: { latitude: 42.361, longitude: -71.0595 },
      },
    },

    // Residual non-direct deferred scalar spot checks
    {
      scope: "public",
      resource: {
        resourceType: "ActivityDefinition",
        id: "ad-comp",
        status: "active",
        relatedArtifact: [
          { type: "composed-of", resource: "http://example.org/fhir/Library/sub|1.0" },
          { type: "derived-from", resource: "http://example.org/fhir/Library/other|2.0" },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "ConceptMap",
        id: "cm-canonical",
        status: "active",
        sourceCanonical: "http://example.org/fhir/ValueSet/src|1.0",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "ConceptMap",
        id: "cm-uri",
        status: "active",
        sourceUri: "http://example.org/fhir/ValueSet/raw-src",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "MessageHeader",
        id: "mh-coding",
        eventCoding: { system: "http://example.org/events", code: "admit" },
        source: { endpoint: "https://example.org/src" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "MessageHeader",
        id: "mh-uri",
        eventUri: "http://example.org/events/discharge",
        source: { endpoint: "https://example.org/src" },
      },
    },
  ];
  await seed(db, fixtures);

  const engine = new Engine(db, base);

  async function searchIds(
    path: string,
    grant = publicGrant,
    method: "GET" | "POST" = "GET"
  ): Promise<{ ids: string[]; total?: number; next?: string; raw: any }> {
    let res: Response;
    if (method === "GET") {
      res = await engine.handle(new Request(`${base}/${path}`), grant);
    } else {
      const [type, qs = ""] = path.split("?");
      res = await engine.handle(
        new Request(`${base}/${type}/_search`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: qs,
        }),
        grant
      );
    }
    const body = (await res.json()) as any;
    assert(res.status === 200, `${method} ${path} expected 200, got ${res.status}: ${JSON.stringify(body)}`);
    const ids = (body.entry ?? [])
      .filter((e: any) => !e.search || e.search.mode === "match")
      .map((e: any) => e.resource.id)
      .sort();
    const next = body.link?.find((l: any) => l.relation === "next")?.url;
    return { ids, total: body.total, next, raw: body };
  }

  async function expectStatus(path: string, status: number, grant = publicGrant) {
    const res = await engine.handle(new Request(`${base}/${path}`), grant);
    const body = (await res.json()) as any;
    assert(res.status === status, `GET ${path} expected ${status}, got ${res.status}: ${JSON.stringify(body)}`);
    if (status >= 400) eq(body.resourceType, "OperationOutcome", `error body for ${path}`);
    return body;
  }

  // 2. Choice dates: CarePlan.activity-date, Immunization.date, Procedure.date
  eq((await searchIds("CarePlan?activity-date=2026-06")).ids, ["cp-timing"], "CarePlan Timing eq containment 2026-06 pub");
  eq((await searchIds("CarePlan?activity-date=2026-06", allGrant)).ids, ["cp-timing"], "CarePlan open-end Period excluded from eq 2026-06");
  eq(
    (await searchIds("CarePlan?activity-date=ge2026-06-01&activity-date=le2026-06-30")).ids,
    ["cp-timing"],
    "CarePlan overlap 2026-06 pub"
  );
  eq(
    (await searchIds("CarePlan?activity-date=ge2026-06-01&activity-date=le2026-06-30", allGrant)).ids,
    ["cp-priv", "cp-timing"],
    "CarePlan Timing+open-end Period overlap 2026-06 admin"
  );
  eq((await searchIds("CarePlan?activity-date=ge2026-07-01")).ids, ["cp-period"], "CarePlan Period ge");
  eq((await searchIds("CarePlan?activity-date:missing=true")).ids, ["cp-string"], "CarePlan string choice is missing date");
  eq((await searchIds("CarePlan?activity-date:missing=false")).ids, ["cp-period", "cp-timing"], "CarePlan non-missing date");
  eq((await searchIds("CarePlan?activity-date=2026-06", publicGrant, "POST")).ids, ["cp-timing"], "CarePlan POST parity");

  eq((await searchIds("Immunization?date=2026-04")).ids, ["imm-dt-1"], "Immunization dateTime pub");
  eq((await searchIds("Immunization?date=2026-04", allGrant)).ids, ["imm-dt-1", "imm-priv"], "Immunization dateTime admin");
  eq((await searchIds("Immunization?date=ge2026-05-01")).ids, ["imm-dt-2"], "Immunization ge");
  eq((await searchIds("Immunization?date:missing=true")).ids, ["imm-str"], "Immunization string choice is missing date");
  eq((await searchIds("Immunization?date:missing=false")).ids, ["imm-dt-1", "imm-dt-2"], "Immunization non-missing");

  eq((await searchIds("Procedure?date=2026-05")).ids, ["proc-dt", "proc-period"], "Procedure dateTime+Period pub");
  eq((await searchIds("Procedure?date=2026-05", allGrant)).ids, ["proc-dt", "proc-period", "proc-priv"], "Procedure admin");
  eq((await searchIds("Procedure?date=eb2026-05-08")).ids, ["proc-dt"], "Procedure eb");
  eq((await searchIds("Procedure?date=sa2026-05-08")).ids, ["proc-period"], "Procedure sa");
  eq(
    (await searchIds("Procedure?date:missing=true")).ids,
    ["proc-age", "proc-range", "proc-string"],
    "Procedure non-date choices (string/Age/Range) ignored without bogus @present"
  );
  eq((await searchIds("Procedure?date:missing=false")).ids, ["proc-dt", "proc-period"], "Procedure non-missing");
  const procP1 = await searchIds("Procedure?date=2026-05&_count=1&_total=accurate");
  eq(procP1.total, 2, "Procedure paging total pub");
  assert(procP1.next, "Procedure page 1 next link");
  const procP2 = (await (await engine.handle(new Request(procP1.next!), publicGrant)).json()) as any;
  eq(
    [...procP1.ids, ...procP2.entry.map((e: any) => e.resource.id)].sort(),
    ["proc-dt", "proc-period"],
    "Procedure paged union"
  );

  // 3. Typed extensions: DiagnosticReport.assessed-condition & Observation.gene-identifier
  eq((await searchIds("DiagnosticReport?assessed-condition=Condition/cond-brca1")).ids, ["dr-brca1"], "DR ext ref pub");
  eq((await searchIds("DiagnosticReport?assessed-condition=Condition/cond-brca1", allGrant)).ids, ["dr-brca1", "dr-priv"], "DR ext ref admin");
  eq((await searchIds("DiagnosticReport?assessed-condition:Condition=cond-brca1")).ids, ["dr-brca1"], "DR ext :Condition");
  eq((await searchIds("DiagnosticReport?assessed-condition:identifier=urn:cond-id|CID-1")).ids, ["dr-brca1"], "DR ext :identifier");
  eq((await searchIds("DiagnosticReport?assessed-condition:Condition.code=brca1")).ids, ["dr-brca1"], "DR ext typed chain pub (hidden cond-priv excluded)");
  eq(
    (await searchIds("DiagnosticReport?assessed-condition:Condition.code=brca1", allGrant)).ids,
    ["dr-brca1", "dr-priv", "dr-ref-priv-cond"],
    "DR ext typed chain admin"
  );
  await expectStatus("DiagnosticReport?assessed-condition.code=brca1", 400);
  eq((await searchIds("DiagnosticReport?assessed-condition:missing=true")).ids, ["dr-no-ext"], "DR ext :missing=true");
  eq(
    (await searchIds("DiagnosticReport?assessed-condition:missing=false")).ids,
    ["dr-brca1", "dr-display-only", "dr-ref-priv-cond"],
    "DR ext :missing=false includes display-only @present"
  );
  const drInc = await searchIds("DiagnosticReport?assessed-condition=Condition/cond-brca1&_include=DiagnosticReport:assessed-condition");
  const incIds = drInc.raw.entry.filter((e: any) => e.search?.mode === "include").map((e: any) => e.resource.id);
  eq(incIds, ["cond-brca1"], "DR ext _include Condition");
  eq((await searchIds("Condition?_has:DiagnosticReport:assessed-condition:status=final")).ids, ["cond-brca1"], "DR ext _has reverse chain");

  eq((await searchIds("Observation?gene-identifier=http://www.genenames.org|HGNC:1100")).ids, ["obs-brca1"], "Obs gene token pub");
  eq((await searchIds("Observation?gene-identifier=http://www.genenames.org|HGNC:1100", allGrant)).ids, ["obs-brca1", "obs-priv-gene"], "Obs gene token admin");
  eq((await searchIds("Observation?gene-identifier=HGNC:1100", publicGrant, "POST")).ids, ["obs-brca1"], "Obs gene POST parity");
  eq((await searchIds("Observation?gene-identifier=http://www.genenames.org|")).ids, ["obs-brca1", "obs-sysonly"], "Obs gene system-only");
  eq((await searchIds("Observation?gene-identifier:text=brca")).ids, ["obs-brca1"], "Obs gene :text display");
  eq((await searchIds("Observation?gene-identifier:text=breast")).ids, ["obs-brca1"], "Obs gene :text concept text");
  eq((await searchIds("Observation?gene-identifier:missing=true")).ids, ["obs-no-gene"], "Obs gene :missing=true");
  eq(
    (await searchIds("Observation?gene-identifier:missing=false")).ids,
    ["obs-brca1", "obs-sysonly", "obs-textonly"],
    "Obs gene :missing=false includes sys-only and text-only @present"
  );

  // 4. Phonetic matching across ALL 6 resource types
  eq((await searchIds("Patient?phonetic=Smyth")).ids, ["p-smith"], "Patient phonetic Smyth -> Smith pub");
  eq((await searchIds("Patient?phonetic=Smyth", allGrant)).ids, ["p-priv-smythe", "p-smith"], "Patient phonetic Smyth admin");
  eq((await searchIds("Patient?phonetic=Katheryn")).ids, ["p-katherine"], "Patient phonetic Katheryn -> Katherine");
  eq((await searchIds("Patient?phonetic=Miller")).ids, ["p-katherine"], "Patient phonetic Miller -> Müller (NFD accent fold)");
  eq((await searchIds("Patient?phonetic=Steven")).ids, ["p-smith"], "Patient phonetic Steven -> Stephen");
  eq((await searchIds("Patient?phonetic=Filip")).ids, ["p-oconnor"], "Patient phonetic Filip -> Philip");
  eq((await searchIds("Patient?phonetic=OConnor")).ids, ["p-oconnor"], "Patient phonetic OConnor -> O'Connor (apostrophe fold)");
  eq((await searchIds("Patient?phonetic=Jon Smyth")).ids, ["p-smith"], "Patient phonetic multi-word Jon Smyth");
  eq((await searchIds("Patient?phonetic=Jon Miller")).ids, [], "Patient phonetic crossed multi-word 0");
  eq((await searchIds("Patient?phonetic=Kath")).ids, ["p-katherine"], "Patient phonetic prefix Kath");
  eq((await searchIds("Patient?phonetic:exact=Kath")).ids, [], "Patient phonetic :exact Kath excludes Katherine");
  eq((await searchIds("Patient?phonetic:exact=Katheryn")).ids, ["p-katherine"], "Patient phonetic :exact Katheryn matches Katherine");
  eq((await searchIds("Patient?phonetic=Smyth,Filip")).ids, ["p-oconnor", "p-smith"], "Patient phonetic comma OR");
  eq((await searchIds("Patient?phonetic=Smyth,Filip", publicGrant, "POST")).ids, ["p-oconnor", "p-smith"], "Patient phonetic POST parity");
  eq((await searchIds("Patient?phonetic=12345")).ids, [], "Patient phonetic non-alphabetic returns 0");
  eq((await searchIds("Patient?phonetic:missing=true")).ids, ["p-noname"], "Patient phonetic :missing=true");
  eq(
    (await searchIds("Patient?phonetic:missing=false")).ids,
    ["p-digits", "p-katherine", "p-oconnor", "p-smith"],
    "Patient phonetic :missing=false includes digit-only name @present"
  );
  eq(
    (await searchIds("Patient?_filter=" + encodeURIComponent('phonetic eq "Smyth"'))).ids,
    ["p-smith"],
    "Patient phonetic _filter eq"
  );
  await expectStatus("Patient?_filter=" + encodeURIComponent('phonetic gt "A"'), 400);

  const phP1 = await searchIds("Patient?phonetic=Smyth,Filip&_count=1&_total=accurate");
  eq(phP1.total, 2, "Phonetic paging total");
  assert(phP1.next, "Phonetic paging next link");
  const phP2 = (await (await engine.handle(new Request(phP1.next!), publicGrant)).json()) as any;
  eq(
    [...phP1.ids, ...phP2.entry.map((e: any) => e.resource.id)].sort(),
    ["p-oconnor", "p-smith"],
    "Phonetic paged union"
  );

  eq((await searchIds("Person?phonetic=Night")).ids, ["per-1"], "Person phonetic pub");
  eq((await searchIds("Person?phonetic=Night", allGrant)).ids, ["per-1", "per-priv"], "Person phonetic admin");
  eq((await searchIds("Practitioner?phonetic=Right")).ids, ["prac-1"], "Practitioner phonetic Right -> Wright");
  eq((await searchIds("RelatedPerson?phonetic=Smith")).ids, ["rp-1"], "RelatedPerson phonetic Smith -> Smyth");
  eq((await searchIds("Organization?phonetic=Fily")).ids, ["org-1"], "Organization phonetic pub");
  eq((await searchIds("Organization?phonetic=Fily", allGrant)).ids, ["org-1", "org-priv"], "Organization phonetic admin");
  eq((await searchIds("InsurancePlan?phonetic=Catherine")).ids, ["ip-1"], "InsurancePlan phonetic pub");
  eq((await searchIds("InsurancePlan?phonetic=Catherine", allGrant)).ids, ["ip-1", "ip-priv"], "InsurancePlan phonetic admin");

  // 5. Location.near (special WGS84 Haversine geospatial search)
  eq((await searchIds("Location?near=42.3601|-71.0589")).ids, ["loc-boston", "loc-cambridge"], "Location.near default 10km pub");
  eq(
    (await searchIds("Location?near=42.3601|-71.0589", allGrant)).ids,
    ["loc-boston", "loc-cambridge", "loc-priv"],
    "Location.near default 10km admin"
  );
  eq((await searchIds("Location?near=42.3601|-71.0589|1|km")).ids, ["loc-boston"], "Location.near 1km");
  eq((await searchIds("Location?near=42.3601|-71.0589|5")).ids, ["loc-boston", "loc-cambridge"], "Location.near default units km");
  eq((await searchIds("Location?near=42.3601|-71.0589|100|km")).ids, ["loc-boston", "loc-cambridge", "loc-providence"], "Location.near 100km");
  eq((await searchIds("Location?near=42.3601|-71.0589|3|[mi_us]")).ids, ["loc-boston", "loc-cambridge"], "Location.near 3 [mi_us]");
  eq((await searchIds("Location?near=42.3601|-71.0589|2|[mi_us]")).ids, ["loc-boston"], "Location.near 2 [mi_us]");
  eq((await searchIds("Location?near=42.3601|-71.0589|4500|m")).ids, ["loc-boston", "loc-cambridge"], "Location.near 4500m");
  eq((await searchIds("Location?near=42.3601|-71.0589|4000|m")).ids, ["loc-boston"], "Location.near 4000m");
  eq(
    (await searchIds("Location?near=0|179.95|15|km")).ids,
    ["loc-antimeridian-e", "loc-antimeridian-w"],
    "Location.near antimeridian ±180 wrap-around"
  );
  eq(
    (await searchIds("Location?near=42.3601|-71.0589|1|km,41.824|-71.4128|1|km")).ids,
    ["loc-boston", "loc-providence"],
    "Location.near comma OR"
  );
  eq(
    (await searchIds("Location?near=42.3601|-71.0589|5|km&near=42.3736|-71.1097|1|km")).ids,
    ["loc-cambridge"],
    "Location.near repeated AND"
  );
  eq((await searchIds("Location?near=42.3601|-71.0589|5|km", publicGrant, "POST")).ids, ["loc-boston", "loc-cambridge"], "Location.near POST parity");
  eq((await searchIds("Location?near:missing=true")).ids, ["loc-no-pos"], "Location.near :missing=true");
  eq(
    (await searchIds("Location?near:missing=false")).ids,
    ["loc-antimeridian-e", "loc-antimeridian-w", "loc-boston", "loc-cambridge", "loc-providence"],
    "Location.near :missing=false"
  );
  eq(
    (await searchIds("Location?_filter=" + encodeURIComponent("near pr false"))).ids,
    ["loc-no-pos"],
    "Location.near _filter pr false"
  );
  const locP1 = await searchIds("Location?near=42.3601|-71.0589|10|km&_count=1&_total=accurate");
  eq(locP1.total, 2, "Location.near paging total pub (hides loc-priv)");
  assert(locP1.next, "Location.near next link");
  const locP2 = (await (await engine.handle(new Request(locP1.next!), publicGrant)).json()) as any;
  eq(
    [...locP1.ids, ...locP2.entry.map((e: any) => e.resource.id)].sort(),
    ["loc-boston", "loc-cambridge"],
    "Location.near paged union"
  );
  for (const bad of [
    "Location?near=95|-71|5|km",
    "Location?near=42|190|5|km",
    "Location?near=42|-71|-5|km",
    "Location?near=42|-71|5|parsecs",
    "Location?near=42|-71||km",
    "Location?near=42",
    "Location?near:exact=42|-71|5|km",
    "Location?_sort=near",
    "Location?_filter=" + encodeURIComponent('near eq "42|-71|5|km"'),
  ]) {
    await expectStatus(bad, 400);
  }

  // 6. Residual non-direct deferred scalar spot checks
  eq((await searchIds("InsurancePlan?name=Catherine")).ids, ["ip-1"], "InsurancePlan.name (unprefixed name|alias)");
  eq((await searchIds("Patient?deceased=true")).ids, ["p-katherine", "p-oconnor"], "Patient.deceased=true (boolean + dateTime)");
  eq((await searchIds("Patient?deceased=false")).ids, ["p-digits", "p-noname", "p-smith"], "Patient.deceased=false (false + absent)");
  await expectStatus("Patient?deceased=urn:sys|true", 400);
  eq((await searchIds("ActivityDefinition?composed-of=http://example.org/fhir/Library/sub|1.0")).ids, ["ad-comp"], "ActivityDefinition.composed-of canonical where");
  eq((await searchIds("ActivityDefinition?composed-of=http://example.org/fhir/Library/other|2.0")).ids, [], "ActivityDefinition.composed-of wrong type excluded");
  eq((await searchIds("ConceptMap?source=http://example.org/fhir/ValueSet/src|1.0")).ids, ["cm-canonical"], "ConceptMap.source as canonical");
  eq((await searchIds("ConceptMap?source-uri=http://example.org/fhir/ValueSet/raw-src")).ids, ["cm-uri"], "ConceptMap.source-uri as uri");
  eq((await searchIds("MessageHeader?event=http://example.org/events|admit")).ids, ["mh-coding"], "MessageHeader.event Coding");
  eq((await searchIds("MessageHeader?event=http://example.org/events/discharge")).ids, ["mh-uri"], "MessageHeader.event uri");

  // 7. Live transaction writes + verifyIndex + stale-generation 503 -> rebuildGeneration(db) -> 200
  await transaction(
    db,
    { scope: "public", actor: "editor" },
    {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: "Location/loc-live" },
          resource: {
            resourceType: "Location",
            id: "loc-live",
            name: "Live Back Bay",
            position: { latitude: 42.3503, longitude: -71.081 },
          },
        },
        {
          request: { method: "PUT", url: "Procedure/proc-live" },
          resource: {
            resourceType: "Procedure",
            id: "proc-live",
            status: "completed",
            subject: { reference: "Patient/p-smith" },
            performedDateTime: "2026-09-01",
          },
        },
      ],
    }
  );
  eq((await searchIds("Location?near=42.3503|-71.081|0.5|km")).ids, ["loc-live"], "Live tx Location.near");
  eq((await searchIds("Procedure?date=2026-09")).ids, ["proc-live"], "Live tx Procedure.date");
  await verifyIndex(db);

  // Simulate stale generation -> 503 -> online rebuild -> 200
  await db`update index_build set definition = ${defaultGen}`;
  await expectStatus("Location?near=42.3601|-71.0589|5|km", 503);
  const rebuilt = await rebuildGeneration(db);
  eq(rebuilt.generation, generation, "rebuildGeneration restored candidate generation");
  eq((await searchIds("Location?near=42.3503|-71.081|0.5|km")).ids, ["loc-live"], "Post-rebuild Location.near");
  await verifyIndex(db);

  console.log(JSON.stringify({ ok: true, generation }));
} finally {
  await db.close();
  await admin.unsafe("drop database if exists " + dbName + " with (force)");
  await admin.close();
}
