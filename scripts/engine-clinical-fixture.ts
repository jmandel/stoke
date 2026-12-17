// Run from clinical-extractors.test.ts in a temporary tree with its own generated registry.
import { SQL } from "bun";
import { verifyIndex } from "../src/engine/archive";
import { capability } from "../src/engine/capability";
import { transaction } from "../src/engine/commit";
import { rebuildGeneration } from "../src/engine/generations";
import { extractLocated, generation } from "../src/engine/metadata";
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
assert(generation !== defaultGen, "candidate clinical r4.json must produce a distinct generation fingerprint");

// 1. Wire-valid CapabilityStatement advertises newly enabled Q2 families
const cap = capability();
validateResource(cap);
const patCap = cap.rest[0].resource.find((r) => r.type === "Patient")!;
for (const name of ["family", "given", "name", "birthdate", "gender", "address", "email", "phone", "telecom"]) {
  assert(patCap.searchParam.some((p) => p.name === name), `Patient.${name} advertised`);
}
const obsCap = cap.rest[0].resource.find((r) => r.type === "Observation")!;
for (const name of ["patient", "combo-value-concept", "value-date", "value-string"]) {
  assert(obsCap.searchParam.some((p) => p.name === name), `Observation.${name} advertised`);
}

// 2. Native FHIRPath union deduplication on AuditEvent.patient (same-root resolve() union)
const auditDup = {
  resourceType: "AuditEvent",
  id: "ae-dup",
  type: { code: "rest" },
  recorded: "2026-06-01T00:00:00Z",
  agent: [
    { who: { reference: "Patient/p-match" }, requestor: true },
    { who: { reference: "Practitioner/pr-1" }, requestor: false },
  ],
  source: { observer: { reference: "Device/d1" } },
  entity: [
    { what: { reference: "Patient/p-match" } },
    { what: { reference: "Patient/p-other" } },
  ],
};
const auditLocated = extractLocated(auditDup).filter((r) => r.code === "patient");
eq(
  auditLocated.map((r) => r.value),
  ["Patient/p-match", "Patient/p-other"],
  "AuditEvent.patient deduplicates repeated Patient across union branches"
);

const dbName = "q2_clin_" + crypto.randomUUID().replaceAll("-", "");
const admin = new SQL(dsn);
await admin.unsafe("create database " + dbName);
const url = new URL(dsn);
url.pathname = "/" + dbName;
const db = new SQL(url.href, { max: 4 });

try {
  await initialize(db);
  const fixtures = [
    // --- Organization (Address + existing name/partof) ---
    {
      scope: "public",
      resource: {
        resourceType: "Organization",
        id: "org-boston",
        active: true,
        name: "Synthetic Health Boston",
        address: [{ line: ["400 Synthetic Way"], city: "Boston", state: "MA", postalCode: "02115", country: "US" }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Organization",
        id: "org-seattle",
        active: true,
        name: "Synthetic Health Seattle",
        address: [{ line: ["900 Rain Ave"], city: "Seattle", state: "WA", postalCode: "98101", country: "US" }],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Organization",
        id: "org-hidden",
        active: true,
        name: "Hidden Boston Clinic",
        address: [{ city: "Boston", state: "MA", postalCode: "02115" }],
      },
    },
    // --- Practitioner (synthetic private contacts in candidate profile only) ---
    {
      scope: "public",
      resource: {
        resourceType: "Practitioner",
        id: "pr-match",
        active: true,
        name: [{ family: "Syntheticdoc", given: ["Ada"] }],
        telecom: [
          { system: "email", value: "ada.synth@example.invalid" },
          { system: "phone", value: "555-0101" },
        ],
        address: [{ line: ["10 Lab Plaza"], city: "Cambridge", district: "Middlesex", state: "MA", postalCode: "02139" }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Practitioner",
        id: "pr-other",
        active: true,
        name: [{ family: "Otherdoc", given: ["Ben"] }],
        telecom: [{ system: "email" }], // value-less ContactPoint -> @present only!
        address: [{ use: "work" }], // use-only Address -> @present only!
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Practitioner",
        id: "pr-hidden",
        active: true,
        name: [{ family: "Syntheticdoc", given: ["Hidden"] }],
        telecom: [{ system: "email", value: "ada.synth@example.invalid" }],
        address: [{ city: "Cambridge" }],
      },
    },
    // --- Patient (Address, ContactPoint, demographics, identifier, organization) ---
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "p-match",
        active: true,
        identifier: [
          {
            type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MR" }] },
            system: "urn:synth:mrn",
            value: "MRN-100",
          },
        ],
        name: [{ family: "Alder", given: ["Sam"] }],
        gender: "female",
        birthDate: "1985-03-20",
        telecom: [
          { system: "email", value: "sam.alder@example.invalid" },
          { system: "phone", value: "555-0199" },
        ],
        address: [
          {
            text: "22 Beacon St, Boston MA",
            line: ["22 Beacon St", "Apt 4B"],
            city: "Boston",
            district: "Suffolk",
            state: "MA",
            postalCode: "02108",
            country: "US",
          },
        ],
        managingOrganization: { reference: "Organization/org-boston" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "p-match-2",
        active: true,
        name: [{ family: "Alder", given: ["Jordan"] }],
        gender: "male",
        birthDate: "1988-09-10",
        address: [{ city: "Boston", state: "MA", postalCode: "02116" }],
        managingOrganization: { reference: "Organization/org-boston" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "p-other",
        active: false,
        name: [{ family: "Birch", given: ["Pat"] }],
        gender: "other",
        birthDate: "1999-12-01",
        address: [{ use: "home" }], // use-only Address -> @present, missing=false!
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "p-no-addr",
        active: true,
        name: [{ family: "Cedar", given: ["Lee"] }],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Patient",
        id: "p-hidden",
        active: true,
        name: [{ family: "Alder", given: ["Secret"] }],
        gender: "female",
        birthDate: "1985-03-20",
        telecom: [{ system: "email", value: "sam.alder@example.invalid" }],
        address: [{ city: "Boston", state: "MA" }],
        managingOrganization: { reference: "Organization/org-boston" },
      },
    },
    // --- Encounter (clinical-patient union, Encounter.practitioner resolve(), period date) ---
    {
      scope: "public",
      resource: {
        resourceType: "Encounter",
        id: "enc-match",
        status: "finished",
        class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB" },
        type: [{ coding: [{ system: "http://snomed.info/sct", code: "185349003" }] }],
        subject: { reference: "Patient/p-match" },
        participant: [
          { individual: { reference: "Practitioner/pr-match" } },
          { individual: { reference: "RelatedPerson/rp-1" } }, // wrong type -> ignored by practitioner
        ],
        period: { start: "2026-05-01T09:00:00Z", end: "2026-05-01T10:00:00Z" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Encounter",
        id: "enc-group",
        status: "finished",
        class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "IMP" },
        subject: { reference: "Group/g-wrong" }, // mixed target type: NOT a Patient!
        period: { start: "2026-02-01", end: "2026-02-03" },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Encounter",
        id: "enc-hidden",
        status: "finished",
        class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB" },
        subject: { reference: "Patient/p-match" },
        participant: [{ individual: { reference: "Practitioner/pr-match" } }],
        period: { start: "2026-05-01T09:00:00Z", end: "2026-05-01T10:00:00Z" },
      },
    },
    // --- Condition (clinical-patient union, named onset/abatement choices) ---
    {
      scope: "public",
      resource: {
        resourceType: "Condition",
        id: "cond-dt",
        clinicalStatus: {
          coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-clinical", code: "active" }],
        },
        verificationStatus: {
          coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-ver-status", code: "confirmed" }],
        },
        code: { coding: [{ system: "http://snomed.info/sct", code: "38341003", display: "Hypertension" }] },
        subject: { reference: "Patient/p-match" },
        encounter: { reference: "Encounter/enc-match" },
        onsetDateTime: "2025-04-10",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Condition",
        id: "cond-period",
        clinicalStatus: {
          coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-clinical", code: "resolved" }],
        },
        code: { coding: [{ system: "http://snomed.info/sct", code: "44054006" }] },
        subject: { reference: "Patient/p-match/_history/1" }, // versioned reference!
        onsetPeriod: { start: "2024-01-01", end: "2024-06-30" },
        abatementPeriod: { start: "2025-01-01", end: "2025-03-01" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Condition",
        id: "cond-group",
        code: { coding: [{ system: "http://snomed.info/sct", code: "38341003" }] },
        subject: { reference: "Group/g-wrong" }, // wrong target type for patient!
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Condition",
        id: "cond-hidden",
        clinicalStatus: {
          coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-clinical", code: "active" }],
        },
        code: { coding: [{ system: "http://snomed.info/sct", code: "38341003" }] },
        subject: { reference: "Patient/p-match" },
        onsetDateTime: "2025-04-10",
      },
    },
    // --- Observation (clinical-patient union, typed logical ref, contained ref, remote URL, repeated choices) ---
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-multi-comp",
        status: "final",
        category: [
          { coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "exam" }] },
        ],
        code: { coding: [{ system: "http://loinc.org", code: "panel-eval" }] },
        subject: { reference: "Patient/p-match" },
        encounter: { reference: "Encounter/enc-match" },
        effectiveDateTime: "2026-05-01T09:30:00Z",
        component: [
          {
            code: { coding: [{ system: "http://loinc.org", code: "c1" }] },
            valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "finding-a" }] },
          },
          {
            code: { coding: [{ system: "http://loinc.org", code: "c2" }] },
            valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "finding-b" }] },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-logical-ref",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "logical-1" }] },
        subject: {
          type: "http://hl7.org/fhir/StructureDefinition/Patient",
          identifier: { system: "urn:synth:mrn", value: "MRN-LOGICAL" },
        },
        effectivePeriod: { start: "2026-06-01", end: "2026-06-15" },
        valuePeriod: { start: "2026-06-02", end: "2026-06-05" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-remote-and-text",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "remote-1" }] },
        subject: { reference: "https://remote.example.invalid/fhir/Patient/ext-9" },
        valueCodeableConcept: { text: "Elevated reading" }, // matches Observation.value-string via .text!
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-contained-pat",
        status: "final",
        contained: [{ resourceType: "Patient", id: "local-p" }],
        code: { coding: [{ system: "http://loinc.org", code: "cont-1" }] },
        subject: { reference: "#local-p" },
        valueString: "Literal observation note",
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-wrong-target",
        status: "final",
        contained: [{ resourceType: "Group", id: "local-g", type: "person", actual: true }],
        code: { coding: [{ system: "http://loinc.org", code: "wrong-1" }] },
        subject: { reference: "#local-g" }, // wrong contained target type -> NOT indexed for patient!
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-wrong-remote",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "wrong-2" }] },
        subject: { reference: "https://remote.example.invalid/fhir/Group/ext-g" }, // wrong remote target type!
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Observation",
        id: "obs-hidden",
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "panel-eval" }] },
        subject: { reference: "Patient/p-match" },
        component: [
          {
            code: { coding: [{ system: "http://loinc.org", code: "c1" }] },
            valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "finding-a" }] },
          },
          {
            code: { coding: [{ system: "http://loinc.org", code: "c2" }] },
            valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "finding-b" }] },
          },
        ],
      },
    },
    // --- Bundle.composition / Bundle.message (valid alternate entry[0].resource types) ---
    {
      scope: "public",
      resource: {
        resourceType: "Bundle",
        id: "b-doc-1",
        type: "document",
        entry: [
          {
            fullUrl: "http://localhost/fhir/Composition/comp-doc-1",
            resource: {
              resourceType: "Composition",
              id: "comp-doc-1",
              status: "final",
              type: { coding: [{ code: "summary" }] },
              date: "2026-05-01T00:00:00Z",
              author: [{ reference: "Practitioner/pr-match" }],
              title: "Discharge Summary",
            },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Bundle",
        id: "b-msg-1",
        type: "message",
        entry: [
          {
            fullUrl: "http://localhost/fhir/MessageHeader/mh-1",
            resource: {
              resourceType: "MessageHeader",
              id: "mh-1",
              eventCoding: { system: "http://example.invalid/events", code: "notify" },
              source: { endpoint: "http://example.invalid/src" },
            },
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Bundle",
        id: "b-coll-other",
        type: "collection",
        entry: [
          {
            fullUrl: "http://localhost/fhir/Patient/p-match",
            resource: { resourceType: "Patient", id: "p-match" },
          },
        ],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Bundle",
        id: "b-doc-hidden",
        type: "document",
        entry: [
          {
            fullUrl: "http://localhost/fhir/Composition/comp-doc-1",
            resource: {
              resourceType: "Composition",
              id: "comp-doc-1",
              status: "final",
              type: { coding: [{ code: "summary" }] },
              date: "2026-05-01T00:00:00Z",
              author: [{ reference: "Practitioner/pr-match" }],
              title: "Private Summary",
            },
          },
        ],
      },
    },
    // --- Consent.source-reference (Reference vs Attachment alternate branch) ---
    {
      scope: "public",
      resource: {
        resourceType: "Consent",
        id: "con-ref",
        status: "active",
        scope: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/consentscope", code: "patient-privacy" }] },
        category: [{ coding: [{ system: "http://loinc.org", code: "59284-0" }] }],
        sourceReference: { reference: "DocumentReference/doc-signed-1" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Consent",
        id: "con-att",
        status: "active",
        scope: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/consentscope", code: "patient-privacy" }] },
        category: [{ coding: [{ system: "http://loinc.org", code: "59284-0" }] }],
        sourceAttachment: { contentType: "application/pdf", url: "https://example.invalid/signed.pdf" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Consent",
        id: "con-disp-ref",
        status: "active",
        scope: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/consentscope", code: "patient-privacy" }] },
        category: [{ coding: [{ system: "http://loinc.org", code: "59284-0" }] }],
        sourceReference: { display: "Signed paper consent on file" },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Consent",
        id: "con-hidden",
        status: "active",
        scope: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/consentscope", code: "patient-privacy" }] },
        category: [{ coding: [{ system: "http://loinc.org", code: "59284-0" }] }],
        sourceReference: { reference: "DocumentReference/doc-signed-1" },
      },
    },
    // --- RiskAssessment.probability (decimal vs closed/open Range alternate branch) ---
    {
      scope: "public",
      resource: {
        resourceType: "RiskAssessment",
        id: "ra-dec",
        status: "final",
        subject: { reference: "Patient/p-match" },
        prediction: [{ probabilityDecimal: 0.75 }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "RiskAssessment",
        id: "ra-range-closed",
        status: "final",
        subject: { reference: "Patient/p-match" },
        prediction: [{ probabilityRange: { low: { value: 0.2 }, high: { value: 0.5 } } }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "RiskAssessment",
        id: "ra-range-open-hi",
        status: "final",
        subject: { reference: "Patient/p-match" },
        prediction: [{ probabilityRange: { low: { value: 0.85 } } }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "RiskAssessment",
        id: "ra-range-open-lo",
        status: "final",
        subject: { reference: "Patient/p-match" },
        prediction: [{ probabilityRange: { high: { value: 0.1 } } }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "RiskAssessment",
        id: "ra-missing",
        status: "final",
        subject: { reference: "Patient/p-match" },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "RiskAssessment",
        id: "ra-hidden",
        status: "final",
        subject: { reference: "Patient/p-match" },
        prediction: [{ probabilityDecimal: 0.75 }],
      },
    },
  ];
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

  // 3. Stale generation 503 -> rebuildGeneration(db) -> verifyIndex(db)
  await db`update index_build set definition=${defaultGen}`;
  eq((await search("Patient", [["family", "Alder"]])).status, 503, "stale generation rejected");
  const rebuilt = await rebuildGeneration(db);
  assert(rebuilt.generation === generation && rebuilt.heads === fixtures.length, "rebuildGeneration succeeded");
  await verifyIndex(db);

  // 4. Patient: Address, ContactPoint, demographics, pagination (_count=1 + next link), GET/POST, RLS
  const patPage1 = await search("Patient", [
    ["address", "Boston"],
    ["_sort", "_id"],
    ["_count", "1"],
    ["_total", "accurate"],
  ]);
  eq(patPage1.status, 200, "Patient address page 1 status");
  eq(patPage1.body.total, 2, "Patient address count excludes private p-hidden and non-Boston");
  eq(idsOf(patPage1.body), ["p-match"], "Patient address page 1 id");
  const nextLink = patPage1.body.link.find((l: any) => l.relation === "next")?.url;
  assert(nextLink, "Patient address page 1 has next cursor");
  const patPage2 = await (await engine.handle(new Request(nextLink), publicGrant)).json();
  eq(idsOf(patPage2), ["p-match-2"], "Patient address page 2 id");

  // Address :contains, :exact, :missing (use-only p-other is NOT missing; p-no-addr IS missing)
  eq(idsOf((await search("Patient", [["address:contains", "Apt 4B"]])).body), ["p-match"], "Address :contains line");
  eq(idsOf((await search("Patient", [["address:exact", "02108"]])).body), ["p-match"], "Address :exact postalCode");
  eq(idsOf((await search("Patient", [["address:missing", "true"], ["_sort", "_id"]])).body), ["p-no-addr"], "Address :missing=true excludes use-only p-other");
  eq((await search("Patient", [["address", "Boston"]], allGrant)).body.total, 3, "Patient address RLS");

  // ContactPoint: email, phone, telecom, GET/POST parity, R4-005 pipe rejection 400
  const emailGet = await search("Patient", [["email", "sam.alder@example.invalid"]]);
  const emailPost = await search("Patient", [["email", "sam.alder@example.invalid"]], publicGrant, "POST");
  eq(idsOf(emailGet.body), ["p-match"], "Patient email GET");
  eq(idsOf(emailPost.body), ["p-match"], "Patient email POST");
  eq(idsOf((await search("Patient", [["phone", "555-0199"]])).body), ["p-match"], "Patient phone");
  eq(idsOf((await search("Patient", [["telecom", "555-0199"]])).body), ["p-match"], "Patient telecom");
  eq((await search("Patient", [["email", "email|sam.alder@example.invalid"]])).status, 400, "ContactPoint pipe syntax rejected 400");
  eq((await search("Patient", [["email", "sam.alder@example.invalid"]], allGrant)).body.total, 2, "Patient email RLS");

  // Identifier :of-type + demographics + managingOrganization
  eq(
    idsOf((await search("Patient", [["identifier:of-type", "http://terminology.hl7.org/CodeSystem/v2-0203|MR|MRN-100"]])).body),
    ["p-match"],
    "Patient identifier :of-type"
  );
  eq(
    idsOf((await search("Patient", [["birthdate", "ge1985-01-01"], ["birthdate", "le1985-12-31"], ["gender", "female"], ["organization", "Organization/org-boston"]])).body),
    ["p-match"],
    "Patient demographics + organization"
  );

  // 5. Organization & Practitioner (Address + synthetic private contacts)
  eq(idsOf((await search("Organization", [["address", "Boston"]])).body), ["org-boston"], "Organization.address");
  eq((await search("Organization", [["address", "Boston"]], allGrant)).body.total, 2, "Organization.address RLS");
  eq(idsOf((await search("Practitioner", [["email", "ada.synth@example.invalid"]])).body), ["pr-match"], "Practitioner.email");
  eq(idsOf((await search("Practitioner", [["email:missing", "false"], ["_sort", "_id"]])).body), ["pr-match", "pr-other"], "Practitioner.email:missing=false includes value-less @present");
  eq(idsOf((await search("Practitioner", [["address", "Middlesex"]])).body), ["pr-match"], "Practitioner.address district");
  eq((await search("Practitioner", [["email", "ada.synth@example.invalid"]], allGrant)).body.total, 2, "Practitioner.email RLS");

  // 6. Observation: clinical-patient union (local, logical, remote, contained, wrong-type nonmatches), repeated choices
  eq(idsOf((await search("Observation", [["patient", "Patient/p-match"]])).body), ["obs-multi-comp"], "Observation.patient local match");
  eq((await search("Observation", [["patient", "Patient/p-match"]], allGrant)).body.total, 2, "Observation.patient RLS");
  eq(
    idsOf((await search("Observation", [["patient:identifier", "urn:synth:mrn|MRN-LOGICAL"]])).body),
    ["obs-logical-ref"],
    "Observation.patient typed logical reference :identifier"
  );
  eq(
    idsOf((await search("Observation", [["patient", "https://remote.example.invalid/fhir/Patient/ext-9"]])).body),
    ["obs-remote-and-text"],
    "Observation.patient remote URL literal without remote lookup"
  );
  eq(
    idsOf((await search("Observation", [["patient", "https://remote.example.invalid/fhir/Group/ext-g"]])).body),
    [],
    "Observation.patient rejects wrong-type remote Group URL"
  );
  eq(
    idsOf((await search("Observation", [["patient:missing", "true"], ["_sort", "_id"]])).body),
    ["obs-wrong-remote", "obs-wrong-target"],
    "Observation.patient:missing=true matches wrong-type contained & remote Group targets"
  );
  // Repeated `(path as Type)` cast: Observation.combo-value-concept on 2-component Observation!
  eq(
    idsOf((await search("Observation", [["combo-value-concept", "http://snomed.info/sct|finding-a"], ["combo-value-concept", "http://snomed.info/sct|finding-b"]])).body),
    ["obs-multi-comp"],
    "Observation.combo-value-concept handles multiple repeating components"
  );
  eq(
    idsOf((await search("Observation", [["value-date", "2026-06"]])).body),
    ["obs-logical-ref"],
    "Observation.value-date Period eq containment"
  );
  eq(
    idsOf((await search("Observation", [["value-date", "ge2026-06-03"], ["value-date", "le2026-06-03"]])).body),
    ["obs-logical-ref"],
    "Observation.value-date Period overlap"
  );
  eq(
    idsOf((await search("Observation", [["value-string", "Elevated"]])).body),
    ["obs-remote-and-text"],
    "Observation.value-string matches CodeableConcept.text branch"
  );
  eq(
    idsOf((await search("Observation", [["value-string", "Literal"]])).body),
    ["obs-contained-pat"],
    "Observation.value-string matches valueString branch"
  );

  // 7. Condition & Encounter: clinical-patient union, versioned ref, Encounter.practitioner, named Period/dateTime choices
  eq(
    idsOf((await search("Condition", [["patient", "Patient/p-match"], ["_sort", "_id"]])).body),
    ["cond-dt", "cond-period"],
    "Condition.patient matches local + versioned reference and excludes Group target"
  );
  eq((await search("Condition", [["patient", "Patient/p-match"]], allGrant)).body.total, 3, "Condition.patient RLS");
  eq(
    idsOf((await search("Condition", [["onset-date", "2024"]])).body),
    ["cond-period"],
    "Condition.onset-date Period eq containment"
  );
  eq(
    idsOf((await search("Condition", [["onset-date", "ge2024-03-15"], ["onset-date", "le2024-03-15"]])).body),
    ["cond-period"],
    "Condition.onset-date Period overlap"
  );
  eq(idsOf((await search("Condition", [["abatement-date", "ge2025-02-01"]])).body), ["cond-period"], "Condition.abatement-date Period");

  eq(
    idsOf((await search("Encounter", [["patient", "Patient/p-match"], ["practitioner", "Practitioner/pr-match"], ["date", "2026-05-01"]])).body),
    ["enc-match"],
    "Encounter patient + practitioner resolve() + period date"
  );
  eq((await search("Encounter", [["patient", "Patient/p-match"]], allGrant)).body.total, 2, "Encounter RLS");
  eq(idsOf((await search("Encounter", [["patient:missing", "true"]])).body), ["enc-group"], "Encounter Group subject excluded from patient");

  // 8. Bundle.composition & Bundle.message (valid alternate entry[0].resource branches)
  eq(idsOf((await search("Bundle", [["composition", "Composition/comp-doc-1"]])).body), ["b-doc-1"], "Bundle.composition matches document bundle");
  eq((await search("Bundle", [["composition", "Composition/comp-doc-1"]], allGrant)).body.total, 2, "Bundle.composition RLS");
  eq(idsOf((await search("Bundle", [["composition:missing", "true"], ["_sort", "_id"]])).body), ["b-coll-other", "b-msg-1"], "Bundle.composition:missing=true excludes doc bundle and includes message/collection");
  eq(idsOf((await search("Bundle", [["message", "MessageHeader/mh-1"]])).body), ["b-msg-1"], "Bundle.message matches message bundle");
  eq(idsOf((await search("Bundle", [["message:missing", "true"], ["_sort", "_id"]])).body), ["b-coll-other", "b-doc-1"], "Bundle.message:missing=true excludes message bundle and includes doc/collection");

  // 9. Consent.source-reference (Reference vs Attachment alternate branch)
  eq(idsOf((await search("Consent", [["source-reference", "DocumentReference/doc-signed-1"]])).body), ["con-ref"], "Consent.source-reference matches sourceReference");
  eq((await search("Consent", [["source-reference", "DocumentReference/doc-signed-1"]], allGrant)).body.total, 2, "Consent.source-reference RLS");
  eq(idsOf((await search("Consent", [["source-reference:missing", "true"]])).body), ["con-att"], "Consent.source-reference:missing=true matches sourceAttachment (no bogus @present) and excludes display-only sourceReference");
  eq(idsOf((await search("Consent", [["source-reference:missing", "false"], ["_sort", "_id"]])).body), ["con-disp-ref", "con-ref"], "Consent.source-reference:missing=false includes display-only Reference");

  // 10. RiskAssessment.probability (decimal vs closed/open Range alternate branches, prefixes, _filter co/ne, _sort, :missing, GET/POST, RLS)
  eq(
    idsOf((await search("RiskAssessment", [["probability", "ge0.4"], ["_sort", "_id"]])).body),
    ["ra-dec", "ra-range-closed", "ra-range-open-hi"],
    "RiskAssessment.probability ge0.4"
  );
  eq(
    idsOf((await search("RiskAssessment", [["probability", "le0.3"], ["_sort", "_id"]])).body),
    ["ra-range-closed", "ra-range-open-lo"],
    "RiskAssessment.probability le0.3"
  );
  eq(
    idsOf((await search("RiskAssessment", [["probability", "gt0.6"], ["_sort", "_id"]])).body),
    ["ra-dec", "ra-range-open-hi"],
    "RiskAssessment.probability gt0.6"
  );
  eq(
    idsOf((await search("RiskAssessment", [["probability", "lt0.15"], ["_sort", "_id"]])).body),
    ["ra-range-open-lo"],
    "RiskAssessment.probability lt0.15"
  );
  eq(
    idsOf((await search("RiskAssessment", [["probability", "0.75"]])).body),
    ["ra-dec"],
    "RiskAssessment.probability eq 0.75 matches decimal only"
  );
  eq(
    idsOf((await search("RiskAssessment", [["probability", "ap0.48"], ["_sort", "_id"]])).body),
    ["ra-range-closed"],
    "RiskAssessment.probability ap0.48 overlaps [0.2, 0.5]"
  );
  eq(
    idsOf((await search("RiskAssessment", [["_filter", "probability co 0.35"], ["_sort", "_id"]])).body),
    ["ra-range-closed"],
    "RiskAssessment.probability _filter co 0.35 contained in [0.2, 0.5]"
  );
  eq(
    idsOf((await search("RiskAssessment", [["probability:missing", "true"]])).body),
    ["ra-missing"],
    "RiskAssessment.probability:missing=true"
  );
  eq(
    idsOf((await search("RiskAssessment", [["_sort", "probability,_id"]])).body),
    ["ra-range-open-lo", "ra-range-closed", "ra-dec", "ra-range-open-hi", "ra-missing"],
    "RiskAssessment _sort=probability ascending orders open-lo < closed < dec < open-hi < missing"
  );
  eq(
    idsOf((await search("RiskAssessment", [["_sort", "-probability,_id"]])).body),
    ["ra-range-open-hi", "ra-dec", "ra-range-closed", "ra-range-open-lo", "ra-missing"],
    "RiskAssessment _sort=-probability descending orders open-hi > dec > closed > open-lo > missing"
  );
  eq((await search("RiskAssessment", [["probability", "0.75"]], allGrant)).body.total, 2, "RiskAssessment.probability RLS");

  // 11. Live transaction write exercises Q2 extractors + verifyIndex(db)
  await transaction(
    db,
    { scope: "public", actor: "editor" },
    {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: "Patient/p-tx" },
          resource: {
            resourceType: "Patient",
            id: "p-tx",
            name: [{ family: "Alder", given: ["Tx"] }],
            address: [{ city: "Portland", state: "OR" }],
            telecom: [{ system: "email", value: "tx@example.invalid" }],
          },
        },
      ],
    }
  );
  await verifyIndex(db);
  eq(idsOf((await search("Patient", [["address", "Portland"], ["email", "tx@example.invalid"]])).body), ["p-tx"], "live transaction write indexed Address + ContactPoint");

  console.log("Q2_CLINICAL_OK");
} finally {
  await db.close();
  await admin.unsafe("drop database if exists " + dbName + " with (force)");
  await admin.close();
}
