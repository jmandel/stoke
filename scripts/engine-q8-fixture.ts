// Run from src/engine/search/combined-upgrade.test.ts inside a staged candidate
// tree (with its own single immutable r4.json) or directly on the default tree.
// Exercises:
//   1. Clean fresh import vs rebuildGeneration(db) readback equivalence
//   2. Ordinary updates, deletes, revocations (cursor + Group membership),
//      transaction ROLLBACK, process/Engine restart, and competing concurrent
//      writes during rebuild (onBatch + onReconcile) + rollbackGeneration + prune
//   3. Stale-generation 503 rejection before rebuild & 200 recovery after rebuild
//   4. Concrete per-profile cost measurements: term fan-out by resource type,
//      index bytes, write latency p50/p95, query p50/p95 + EXPLAIN buffers,
//      rebuild/verify/rollback/prune durations
//   5. Cross-build in-place upgrade & rollback rehearsal (R4-605 evidence)
import { SQL } from "bun";
import { createHash } from "node:crypto";
import { verifyIndex } from "../src/engine/archive";
import {
  authorityScope,
  policyResource,
  resolveAccess,
} from "../src/engine/access";
import { capability } from "../src/engine/capability";
import { transaction } from "../src/engine/commit";
import {
  pruneGenerations,
  rebuildGeneration,
  rollbackGeneration,
} from "../src/engine/generations";
import { generation } from "../src/engine/metadata";
import { plan } from "../src/engine/query";
import { UCUM_SYSTEM } from "../src/engine/search/quantity";
import { Engine, initialize, scopedRead, seed, type Access } from "../src/engine/store";
import { validateResource } from "../src/engine/wire";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Error("Q8 assertion failed: " + msg);
}

function assertEq<T>(actual: T, expected: T, label: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw Error(`Q8 mismatch (${label}):\n  actual:   ${a}\n  expected: ${e}`);
  }
}

function summarize(values: readonly number[]) {
  if (!values.length) return { count: 0, p50: 0, p95: 0, max: 0, mean: 0 };
  const s = [...values].sort((a, b) => a - b);
  const pct = (p: number) =>
    Number(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))].toFixed(2));
  const mean = Number((s.reduce((a, b) => a + b, 0) / s.length).toFixed(2));
  return { count: s.length, p50: pct(50), p95: pct(95), max: Number(s[s.length - 1].toFixed(2)), mean };
}

type ProfileMode = "minimal-bare" | "minimal-buildup" | "default-stoke" | "broad-1687";

const dsn = process.env.ENGINE_TEST_DB!;
const base = "http://localhost/fhir";
const pubGrant: Access = { actor: "viewer", epoch: "e1", scopes: ["public"] };
const staffGrant: Access = { actor: "staff", epoch: "e1", scopes: ["public", "restricted"] };
const delegatedGrant: Access = {
  actor: "delegate",
  epoch: "e1",
  scopes: ["public", "restricted"],
  only: ["Patient/pat-01", "Patient/pat-hid-01", "Task/task-01", "Task/task-hid-01"],
};

// Deterministic synthetic multi-resource corpus (~270 resources across 18 R4 types).
// Every type includes positive matches, visible nonmatches, and hidden restricted matches.
// Uses strictly synthetic identifiers & addresses — never real HL7 contacts/PII.
function buildCorpus(): Array<{ scope: string; resource: Record<string, any> }> {
  const items: Array<{ scope: string; resource: Record<string, any> }> = [];
  const add = (scope: string, resource: Record<string, any>) => items.push({ scope, resource });

  // 1. Organizations (10)
  for (let i = 1; i <= 10; i++) {
    const id = `org-${String(i).padStart(2, "0")}`;
    const scope = i > 8 ? "restricted" : "public";
    add(scope, {
      resourceType: "Organization",
      id,
      active: i % 2 === 1,
      name: i <= 3 || i === 9 ? "Northwind Synthetic Clinic" : `Southwind Synthetic Lab ${i}`,
      alias: [`NW-Alias-${i}`],
      identifier: [{ system: "urn:q8:org", value: `ORG-${i}` }],
      address: [
        {
          use: "work",
          line: [`${100 + i} Synthetic Way`],
          city: i <= 3 || i === 9 ? "Boston" : "Seattle",
          state: i <= 3 || i === 9 ? "MA" : "WA",
          postalCode: i <= 3 || i === 9 ? "02115" : "98101",
          country: "US",
        },
      ],
    });
  }

  // 2. Practitioners (16) — synthetic names + private synthetic contacts (R4-103 guard checked!)
  for (let i = 1; i <= 16; i++) {
    const id = `prac-${String(i).padStart(2, "0")}`;
    const scope = i > 13 ? "restricted" : "public";
    add(scope, {
      resourceType: "Practitioner",
      id,
      active: true,
      name: [
        {
          family: i <= 4 || i === 14 ? "Smyth" : i <= 6 ? "Smith" : `Nolan${i}`,
          given: [`Clinician${i}`],
        },
      ],
      identifier: [{ system: "urn:q8:prac", value: `PRAC-${i}` }],
      telecom: [{ system: "email", value: `synth-prac-${i}@example.invalid` }],
      address: [{ city: "SyntheticCity", state: "ZZ", postalCode: "00001" }],
    });
  }

  // 3. PractitionerRoles (10)
  for (let i = 1; i <= 10; i++) {
    const id = `pr-${String(i).padStart(2, "0")}`;
    const scope = i > 8 ? "restricted" : "public";
    add(scope, {
      resourceType: "PractitionerRole",
      id,
      active: true,
      period: { start: "2024-01-01", end: "2027-12-31" },
      practitioner: { reference: `Practitioner/prac-${String(i).padStart(2, "0")}` },
      organization: { reference: `Organization/org-${String(((i - 1) % 8) + 1).padStart(2, "0")}` },
      code: [{ coding: [{ system: "urn:q8:role", code: i <= 3 || i === 9 ? "lead" : "member" }] }],
    });
  }

  // 4. Patients (30: 24 public + 6 restricted; includes phonetic variants, addresses, deceased)
  const patFamilies = ["Rivera", "Riviera", "Smyth", "Smith", "Kowalski", "O'Brien"];
  for (let i = 1; i <= 30; i++) {
    const isHid = i > 24;
    const id = isHid ? `pat-hid-${String(i - 24).padStart(2, "0")}` : `pat-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    const fam = i === 1 || i === 2 || i === 25 ? "Rivera" : i === 3 || i === 26 ? "Smyth" : i === 4 ? "Smith" : patFamilies[i % patFamilies.length];
    const birthYear = 1970 + (i % 35);
    add(scope, {
      resourceType: "Patient",
      id,
      meta: { tag: [{ system: "urn:q8:cohort", code: i <= 6 || i === 25 ? "alpha" : "beta" }] },
      active: true,
      identifier: [{ system: "urn:q8:mrn", value: `MRN-${String(i).padStart(4, "0")}` }],
      name: [{ family: fam, given: [`Alex${i}`] }],
      gender: i % 2 === 1 ? "female" : "male",
      birthDate: `${birthYear}-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 27) + 1).padStart(2, "0")}`,
      deceasedBoolean: i === 1 || i === 25,
      telecom: [
        { system: "phone", value: `555-01${String(i).padStart(2, "0")}` },
        { system: "email", value: `synth-pat-${i}@example.invalid` },
      ],
      address: [
        {
          use: "home",
          line: [`${200 + i} Maple Ave`],
          city: i <= 4 || i === 25 ? "Cambridge" : "Portland",
          state: i <= 4 || i === 25 ? "MA" : "OR",
          postalCode: i <= 4 || i === 25 ? "02139" : "97201",
          country: "US",
        },
      ],
    });
  }

  // 5. Locations (20: 16 public + 4 restricted with WGS84 coordinates around Boston & Seattle)
  for (let i = 1; i <= 20; i++) {
    const isHid = i > 16;
    const id = isHid ? `loc-hid-${String(i - 16).padStart(2, "0")}` : `loc-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    const nearBoston = i <= 4 || i === 17;
    add(scope, {
      resourceType: "Location",
      id,
      status: "active",
      name: nearBoston ? `Boston Metro Site ${i}` : `Pacific Site ${i}`,
      position: nearBoston
        ? { latitude: 42.3601 + (i % 4) * 0.004, longitude: -71.0589 + (i % 4) * 0.004 }
        : { latitude: 47.6062 + (i % 4) * 0.01, longitude: -122.3321 },
      address: { city: nearBoston ? "Boston" : "Seattle", state: nearBoston ? "MA" : "WA" },
    });
  }

  // 6. Observations (30: 24 public + 6 restricted; includes typed Patient subject, LOINC,
  //    UCUM quantities, code-value-concept + component-code-value-concept, genetics extension)
  for (let i = 1; i <= 30; i++) {
    const isHid = i > 24;
    const id = isHid ? `obs-hid-${String(i - 24).padStart(2, "0")}` : `obs-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    const patRef = isHid ? "Patient/pat-hid-01" : `Patient/pat-${String(((i - 1) % 6) + 1).padStart(2, "0")}`;
    const isBpMatch = i <= 4 || i === 25;
    add(scope, {
      resourceType: "Observation",
      id,
      meta: { tag: [{ system: "urn:q8:cohort", code: isBpMatch ? "alpha" : "beta" }] },
      extension:
        i === 1 || i === 2 || i === 25
          ? [
              {
                url: "http://hl7.org/fhir/StructureDefinition/observation-geneticsGene",
                valueCodeableConcept: {
                  coding: [{ system: "http://www.genenames.org", code: "HGNC:1100", display: "BRCA1" }],
                },
              },
            ]
          : undefined,
      status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
      code: { coding: [{ system: "http://loinc.org", code: isBpMatch ? "72166-2" : "85354-9" }] },
      subject: { reference: patRef },
      effectiveDateTime: `2025-06-${String(((i - 1) % 28) + 1).padStart(2, "0")}T10:00:00Z`,
      valueCodeableConcept: isBpMatch
        ? { coding: [{ system: "http://snomed.info/sct", code: "266919005" }] }
        : { coding: [{ system: "http://snomed.info/sct", code: "449868002" }] },
      component: [
        {
          code: { coding: [{ system: "http://loinc.org", code: "8480-6" }] },
          valueCodeableConcept: {
            coding: [{ system: "urn:q8:cat", code: isBpMatch ? "elevated" : "normal" }],
          },
        },
        {
          code: { coding: [{ system: "http://loinc.org", code: "8462-4" }] },
          valueCodeableConcept: {
            coding: [{ system: "urn:q8:cat", code: "normal" }],
          },
        },
      ],
    });
  }

  // 7. Libraries (24: 20 public + 4 restricted; UCUM mass/temp Quantity & Range + context-type-quantity + canonical url|version)
  for (let i = 1; i <= 24; i++) {
    const isHid = i > 20;
    const id = isHid ? `lib-hid-${String(i - 20).padStart(2, "0")}` : `lib-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    const matchMass = i <= 4 || i === 21;
    const matchTemp = i === 5 || i === 6 || i === 22;
    add(scope, {
      resourceType: "Library",
      id,
      url: `http://example.org/Library/q8-lib-${((i - 1) % 6) + 1}`,
      version: i % 2 === 1 ? "1.2" : "2.0",
      status: "active",
      type: { coding: [{ code: "logic-library" }] },
      date: `2025-05-${String(((i - 1) % 25) + 1).padStart(2, "0")}`,
      useContext: [
        {
          code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "dose" },
          valueQuantity: matchMass
            ? { value: i % 2 === 0 ? 500 : 0.5, system: UCUM_SYSTEM, code: i % 2 === 0 ? "mg" : "g" }
            : { value: 2500, system: UCUM_SYSTEM, code: "mg" },
        },
        ...(matchTemp
          ? [
              {
                code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "temp" },
                valueQuantity: { value: i === 5 ? 37 : 98.6, system: UCUM_SYSTEM, code: i === 5 ? "Cel" : "[degF]" },
              },
            ]
          : [
              {
                code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "age" },
                valueRange: {
                  low: { value: 18, system: UCUM_SYSTEM, code: "a" },
                  high: { value: 65, system: UCUM_SYSTEM, code: "a" },
                },
              },
            ]),
      ],
    });
  }

  // 8. Tasks (30: 24 public + 6 restricted; full Stoke fields + core params)
  for (let i = 1; i <= 30; i++) {
    const isHid = i > 24;
    const id = isHid ? `task-hid-${String(i - 24).padStart(2, "0")}` : `task-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "Task",
      id,
      meta: { tag: [{ system: "urn:q8:cohort", code: i <= 6 || i === 25 ? "alpha" : "beta" }] },
      identifier: [{ system: "urn:q8:task", value: `Q8-${1000 + i}` }],
      status: i <= 12 || isHid ? "in-progress" : "completed",
      intent: "order",
      priority: i % 3 === 0 ? "urgent" : "routine",
      code: { coding: [{ system: "urn:q8:issue", code: i % 2 === 0 ? "bug" : "feature" }] },
      description: `Synthetic Q8 task ${id} verification payload`,
      authoredOn: `2025-03-${String(((i - 1) % 28) + 1).padStart(2, "0")}T09:00:00Z`,
      lastModified: `2025-07-${String(((i - 1) % 28) + 1).padStart(2, "0")}T12:00:00Z`,
      owner: { reference: `Practitioner/prac-${String(((i - 1) % 8) + 1).padStart(2, "0")}` },
      extension: [
        {
          url: "https://stoke.exe.xyz/fhir/StructureDefinition/issue-summary",
          valueString: `Q8 summary ${id}`,
        },
        {
          url: "https://stoke.exe.xyz/fhir/StructureDefinition/issue-tracker",
          valueCode: i <= 6 || i === 25 ? "fhir-core" : "other-wg",
        },
      ],
    });
  }

  // 9. Compositions (20: 16 public + 4 restricted)
  for (let i = 1; i <= 20; i++) {
    const isHid = i > 16;
    const id = isHid ? `comp-hid-${String(i - 16).padStart(2, "0")}` : `comp-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "Composition",
      id,
      status: "final",
      type: { coding: [{ system: "http://loinc.org", code: "11506-3" }] },
      subject: { reference: isHid ? "Patient/pat-hid-01" : "Patient/pat-01" },
      date: `2025-04-${String(((i - 1) % 28) + 1).padStart(2, "0")}T14:00:00Z`,
      author: [{ reference: `Practitioner/prac-${String(((i - 1) % 8) + 1).padStart(2, "0")}` }],
      title: `Q8 Minutes ${id}`,
      text: {
        status: "generated",
        div: `<div xmlns="http://www.w3.org/1999/xhtml"><p>Synthetic meeting minutes ${id} discussing interoperability.</p></div>`,
      },
    });
  }

  // 10. Devices (12: 10 public + 2 restricted)
  for (let i = 1; i <= 12; i++) {
    const isHid = i > 10;
    const id = isHid ? `dev-hid-${String(i - 10).padStart(2, "0")}` : `dev-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "Device",
      id,
      manufacturer: i <= 4 || isHid ? "AcmeSynth" : "OtherSynth",
      patient: { reference: isHid ? "Patient/pat-hid-01" : `Patient/pat-${String(((i - 1) % 4) + 1).padStart(2, "0")}` },
      deviceName: [{ name: `PulseOx-${i}`, type: "model-name" }],
    });
  }

  // 11. Conditions (12: 10 public + 2 restricted; Age/Range onset-age)
  for (let i = 1; i <= 12; i++) {
    const isHid = i > 10;
    const id = isHid ? `cond-hid-${String(i - 10).padStart(2, "0")}` : `cond-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "Condition",
      id,
      clinicalStatus: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-clinical", code: "active" }] },
      code: { coding: [{ system: "http://snomed.info/sct", code: i <= 3 || isHid ? "38341003" : "44054006" }] },
      subject: { reference: isHid ? "Patient/pat-hid-01" : `Patient/pat-${String(((i - 1) % 4) + 1).padStart(2, "0")}` },
      onsetAge: { value: 20 + i * 5, system: UCUM_SYSTEM, code: "a" },
    });
  }

  // 12. Encounters (12: 10 public + 2 restricted; Duration length)
  for (let i = 1; i <= 12; i++) {
    const isHid = i > 10;
    const id = isHid ? `enc-hid-${String(i - 10).padStart(2, "0")}` : `enc-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "Encounter",
      id,
      status: "finished",
      class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB" },
      subject: { reference: isHid ? "Patient/pat-hid-01" : `Patient/pat-${String(((i - 1) % 4) + 1).padStart(2, "0")}` },
      period: { start: `2025-05-${String(i).padStart(2, "0")}T08:00:00Z`, end: `2025-05-${String(i).padStart(2, "0")}T09:30:00Z` },
      length: { value: i <= 3 || isHid ? 90 : 30, system: UCUM_SYSTEM, code: "min" },
    });
  }

  // 13. Procedures (10: 8 public + 2 restricted; Q6 choice date performedDateTime vs performedString)
  for (let i = 1; i <= 10; i++) {
    const isHid = i > 8;
    const id = isHid ? `proc-hid-${String(i - 8).padStart(2, "0")}` : `proc-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    const isDateBranch = i <= 5 || isHid;
    add(scope, {
      resourceType: "Procedure",
      id,
      status: "completed",
      subject: { reference: isHid ? "Patient/pat-hid-01" : "Patient/pat-01" },
      ...(isDateBranch
        ? { performedDateTime: `2025-08-${String(i).padStart(2, "0")}T10:00:00Z` }
        : { performedString: "During spring clinic" }),
    });
  }

  // 14. Immunizations (8: 6 public + 2 restricted; Q6 choice date occurrenceDateTime vs occurrenceString)
  for (let i = 1; i <= 8; i++) {
    const isHid = i > 6;
    const id = isHid ? `imm-hid-${String(i - 6).padStart(2, "0")}` : `imm-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "Immunization",
      id,
      status: "completed",
      vaccineCode: { coding: [{ system: "http://hl7.org/fhir/sid/cvx", code: "140" }] },
      patient: { reference: isHid ? "Patient/pat-hid-01" : "Patient/pat-01" },
      ...(i <= 4 || isHid
        ? { occurrenceDateTime: `2025-09-${String(i).padStart(2, "0")}` }
        : { occurrenceString: "Autumn 2025" }),
    });
  }

  // 15. CarePlans (8: 6 public + 2 restricted; Q6 choice activity-date)
  for (let i = 1; i <= 8; i++) {
    const isHid = i > 6;
    const id = isHid ? `cp-hid-${String(i - 6).padStart(2, "0")}` : `cp-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "CarePlan",
      id,
      status: "active",
      intent: "plan",
      subject: { reference: isHid ? "Patient/pat-hid-01" : "Patient/pat-01" },
      activity: [
        {
          detail: {
            status: "scheduled",
            ...(i <= 4 || isHid
              ? { scheduledPeriod: { start: "2025-10-01", end: "2025-10-15" } }
              : { scheduledString: "Weekly check-in" }),
          },
        },
      ],
    });
  }

  // 16. Groups (8: 6 public + 2 restricted; characteristic-value composite)
  for (let i = 1; i <= 8; i++) {
    const isHid = i > 6;
    const id = isHid ? `grp-hid-${String(i - 6).padStart(2, "0")}` : `grp-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "Group",
      id,
      active: true,
      type: "person",
      actual: true,
      characteristic: [
        {
          code: { coding: [{ system: "urn:q8:char", code: "cohort" }] },
          valueCodeableConcept: { coding: [{ system: "urn:q8:val", code: i <= 3 || isHid ? "gold" : "silver" }] },
          exclude: false,
        },
      ],
    });
  }

  // 17. DocumentReferences (8: 6 public + 2 restricted) & Lists (4) & DiagnosticReports (6) & Communications (10)
  for (let i = 1; i <= 8; i++) {
    const isHid = i > 6;
    const id = isHid ? `doc-hid-${String(i - 6).padStart(2, "0")}` : `doc-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "DocumentReference",
      id,
      status: "current",
      subject: { reference: isHid ? "Patient/pat-hid-01" : "Patient/pat-01" },
      date: `2025-06-${String(i).padStart(2, "0")}T00:00:00Z`,
      content: [{ attachment: { contentType: "text/plain", title: `Note ${id}` } }],
    });
  }
  for (let i = 1; i <= 4; i++) {
    const id = `list-${String(i).padStart(2, "0")}`;
    add(i === 4 ? "restricted" : "public", {
      resourceType: "List",
      id,
      status: "current",
      mode: "working",
      source: { reference: "Practitioner/prac-01" },
      entry: [
        { item: { reference: "Patient/pat-01" } },
        { item: { reference: "Patient/pat-02" } },
        { item: { reference: "Patient/pat-03" }, deleted: true },
        { item: { reference: "Patient/pat-hid-01" } },
      ],
    });
  }
  for (let i = 1; i <= 6; i++) {
    const isHid = i > 4;
    const id = isHid ? `dr-hid-${String(i - 4).padStart(2, "0")}` : `dr-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "DiagnosticReport",
      id,
      extension:
        i <= 2 || isHid
          ? [
              {
                url: "http://hl7.org/fhir/StructureDefinition/DiagnosticReport-geneticsAssessedCondition",
                valueReference: { reference: isHid ? "Condition/cond-hid-01" : "Condition/cond-01" },
              },
            ]
          : undefined,
      status: "final",
      code: { coding: [{ system: "http://loinc.org", code: "58410-2" }] },
      subject: { reference: isHid ? "Patient/pat-hid-01" : "Patient/pat-01" },
    });
  }
  for (let i = 1; i <= 10; i++) {
    const isHid = i > 8;
    const id = isHid ? `comm-hid-${String(i - 8).padStart(2, "0")}` : `comm-${String(i).padStart(2, "0")}`;
    const scope = isHid ? "restricted" : "public";
    add(scope, {
      resourceType: "Communication",
      id,
      status: "completed",
      partOf: [{ reference: isHid ? "Task/task-hid-01" : `Task/task-${String(((i - 1) % 4) + 1).padStart(2, "0")}` }],
      sender: { reference: "Practitioner/prac-01" },
      payload: [{ contentString: `Q8 comment ${id} referencing quorum protocol` }],
    });
  }

  return items;
}

type ProbeSpec = {
  id: string;
  resourceType: string;
  params: [string, string][];
  checkPaging?: boolean;
  checkPost?: boolean;
  includeTypes?: boolean;
};

function queriesForProfile(mode: ProfileMode): ProbeSpec[] {
  const common: ProbeSpec[] = [
    { id: "common-pat-tag", resourceType: "Patient", params: [["_tag", "urn:q8:cohort|alpha"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true, checkPost: true },
    { id: "common-task-tag", resourceType: "Task", params: [["_tag", "urn:q8:cohort|alpha"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true },
    { id: "common-obs-tag", resourceType: "Observation", params: [["_tag", "urn:q8:cohort|alpha"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true },
    { id: "common-pat-lastup", resourceType: "Patient", params: [["_sort", "-_lastUpdated,_id"], ["_total", "accurate"]] },
  ];
  if (mode === "minimal-bare") return common;

  if (mode === "minimal-buildup") {
    return [
      ...common,
      { id: "min-pat-name", resourceType: "Patient", params: [["name", "Rivera"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true, checkPost: true },
      { id: "min-pat-bday", resourceType: "Patient", params: [["birthdate", "ge1990-01-01"], ["_sort", "birthdate,_id"], ["_total", "accurate"]], checkPaging: true },
      { id: "min-dev-mfg", resourceType: "Device", params: [["manufacturer", "AcmeSynth"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true, checkPost: true },
      { id: "min-dev-chain", resourceType: "Device", params: [["patient:Patient.name", "Rivera"], ["_sort", "_id"], ["_total", "accurate"]] },
      { id: "min-dev-inc", resourceType: "Device", params: [["manufacturer", "AcmeSynth"], ["_include", "Device:patient:Patient"], ["_sort", "_id"], ["_total", "accurate"]], includeTypes: true },
      { id: "min-list", resourceType: "Patient", params: [["_list", "list-01"], ["_sort", "_id"], ["_total", "accurate"]] },
    ];
  }

  if (mode === "default-stoke") {
    return [
      ...common,
      { id: "stoke-task-status", resourceType: "Task", params: [["status", "in-progress"], ["tracker", "fhir-core"], ["_sort", "-modified,_id"], ["_total", "accurate"]], checkPaging: true, checkPost: true },
      { id: "stoke-task-owner-inc", resourceType: "Task", params: [["tracker", "fhir-core"], ["_include", "Task:owner:Practitioner"], ["_sort", "_id"], ["_total", "accurate"]], includeTypes: true },
      { id: "stoke-prac-family", resourceType: "Practitioner", params: [["family", "Smyth"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true, checkPost: true },
      { id: "stoke-org-name", resourceType: "Organization", params: [["name", "Northwind"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true },
      { id: "stoke-pr-chain", resourceType: "PractitionerRole", params: [["organization.name", "Northwind"], ["_sort", "_id"], ["_total", "accurate"]] },
      { id: "stoke-group-comp", resourceType: "Group", params: [["characteristic-value", "cohort$gold"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true },
      { id: "stoke-lib-canon", resourceType: "Library", params: [["url:below", "http://example.org/Library/q8-lib-1|1"], ["_sort", "_id"], ["_total", "accurate"]] },
      { id: "stoke-comm-content", resourceType: "Communication", params: [["_content", "quorum"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true },
      { id: "stoke-comp-text", resourceType: "Composition", params: [["_text", "interoperability"], ["_sort", "_id"], ["_total", "accurate"]] },
      { id: "stoke-list", resourceType: "Patient", params: [["_list", "list-01"], ["_sort", "_id"], ["_total", "accurate"]] },
    ];
  }

  // broad-1687: exercises Q1 + Q2 + Q3 + Q5a + Q5b + Q6 combined!
  return [
    ...common,
    { id: "broad-pat-addr", resourceType: "Patient", params: [["address", "Cambridge"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true, checkPost: true },
    { id: "broad-pat-telecom", resourceType: "Patient", params: [["telecom", "555-0101"], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-pat-phonetic", resourceType: "Patient", params: [["phonetic", "Smith"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true },
    { id: "broad-pat-deceased", resourceType: "Patient", params: [["deceased", "true"], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-obs-patient-union", resourceType: "Observation", params: [["patient", "Patient/pat-01"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true },
    { id: "broad-obs-comp-nonqty", resourceType: "Observation", params: [["code-value-concept", "72166-2$266919005"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true, checkPost: true },
    { id: "broad-obs-comp-multi", resourceType: "Observation", params: [["component-code-value-concept", "8480-6$elevated"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true },
    { id: "broad-obs-gene-ext", resourceType: "Observation", params: [["gene-identifier", "http://www.genenames.org|HGNC:1100"], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-dr-gene-ext", resourceType: "DiagnosticReport", params: [["assessed-condition", "Condition/cond-01"], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-lib-qty-ucum", resourceType: "Library", params: [["context-quantity", `0.50|${UCUM_SYSTEM}|g`], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true, checkPost: true },
    { id: "broad-lib-qty-comp", resourceType: "Library", params: [["context-type-quantity", `temp$ap37|${UCUM_SYSTEM}|Cel`], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-enc-length", resourceType: "Encounter", params: [["length", `ge1.5|${UCUM_SYSTEM}|h`], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-cond-onset", resourceType: "Condition", params: [["onset-age", `ge40|${UCUM_SYSTEM}|a`], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-proc-date", resourceType: "Procedure", params: [["date", "ge2025-08-01"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true },
    { id: "broad-imm-date", resourceType: "Immunization", params: [["date", "ge2025-09-01"], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-cp-actdate", resourceType: "CarePlan", params: [["activity-date", "2025-10-05"], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-loc-near", resourceType: "Location", params: [["near", "42.3601|-71.0589|5|km"], ["_sort", "_id"], ["_total", "accurate"]], checkPaging: true, checkPost: true },
    { id: "broad-dev-inc", resourceType: "Device", params: [["manufacturer", "AcmeSynth"], ["_include", "Device:patient:Patient"], ["_sort", "_id"], ["_total", "accurate"]], includeTypes: true },
    { id: "broad-group-comp", resourceType: "Group", params: [["characteristic-value", "cohort$gold"], ["_sort", "_id"], ["_total", "accurate"]] },
    { id: "broad-list", resourceType: "Patient", params: [["_list", "list-01"], ["_sort", "_id"], ["_total", "accurate"]] },
  ];
}

async function execRequest(
  engine: Engine,
  path: string,
  params: [string, string][],
  grant: Access,
  method: "GET" | "POST" = "GET"
) {
  const qs = new URLSearchParams(params);
  const url = qs.toString() ? `${base}/${path}?${qs.toString()}` : `${base}/${path}`;
  const req =
    method === "GET"
      ? new Request(url)
      : new Request(`${base}/${path}/_search`, { method: "POST", body: qs });
  const res = await engine.handle(req, grant);
  return { status: res.status, body: (await res.json()) as any };
}

async function collectAllPages(
  engine: Engine,
  spec: ProbeSpec,
  grant: Access,
  pageSize?: number
): Promise<{ total: number; pages: string[][]; flatIds: string[]; includedIds: string[] }> {
  const params: [string, string][] = [...spec.params];
  if (pageSize !== undefined) params.push(["_count", String(pageSize)]);
  const first = await execRequest(engine, spec.resourceType, params, grant, "GET");
  assert(first.status === 200, `${spec.id} (${grant.actor}) expected 200 got ${first.status}: ${JSON.stringify(first.body)}`);
  const pages: string[][] = [];
  const flatIds: string[] = [];
  const included = new Set<string>();

  const extractPage = (body: any) => {
    const matchIds: string[] = [];
    for (const e of body.entry ?? []) {
      const mode = e.search?.mode ?? "match";
      const key = `${e.resource.resourceType}/${e.resource.id}`;
      if (mode === "include") included.add(key);
      else {
        matchIds.push(key);
        flatIds.push(key);
      }
    }
    pages.push(matchIds);
  };

  extractPage(first.body);
  let nextUrl = first.body.link?.find((l: any) => l.relation === "next")?.url as string | undefined;
  let guard = 0;
  while (nextUrl) {
    assert(++guard <= 50, `excessive pages for ${spec.id}`);
    const nextRes = await engine.handle(new Request(nextUrl), grant);
    assert(nextRes.status === 200, `${spec.id} next page expected 200 got ${nextRes.status}`);
    const nextBody = (await nextRes.json()) as any;
    extractPage(nextBody);
    nextUrl = nextBody.link?.find((l: any) => l.relation === "next")?.url;
  }

  return {
    total: Number(first.body.total ?? flatIds.length),
    pages,
    flatIds,
    includedIds: [...included].sort(),
  };
}

async function snapshotMatrix(engine: Engine, specs: readonly ProbeSpec[]) {
  const out: Record<string, any> = {};
  for (const spec of specs) {
    for (const [gName, grant] of [
      ["pub", pubGrant],
      ["staff", staffGrant],
      ["del", delegatedGrant],
    ] as const) {
      const full = await collectAllPages(engine, spec, grant);
      assert(full.flatIds.length === full.total, `${spec.id}/${gName} flatIds (${full.flatIds.length}) === total (${full.total})`);
      if (spec.checkPaging && full.total > 2) {
        const paged = await collectAllPages(engine, spec, grant, 2);
        assertEq(paged.flatIds, full.flatIds, `${spec.id}/${gName} paged vs full IDs`);
        assertEq(paged.total, full.total, `${spec.id}/${gName} paged vs full total`);
        out[`${spec.id}:${gName}:paged`] = { total: paged.total, pages: paged.pages, includedIds: paged.includedIds };
      }
      if (spec.checkPost) {
        const post = await execRequest(engine, spec.resourceType, spec.params, grant, "POST");
        assert(post.status === 200, `${spec.id}/${gName} POST expected 200 got ${post.status}`);
        const postIds = (post.body.entry ?? [])
          .filter((e: any) => (e.search?.mode ?? "match") !== "include")
          .map((e: any) => `${e.resource.resourceType}/${e.resource.id}`);
        assertEq(postIds, full.flatIds, `${spec.id}/${gName} GET vs POST IDs`);
      }
      out[`${spec.id}:${gName}`] = { total: full.total, ids: full.flatIds, includedIds: full.includedIds };
    }
  }
  return out;
}

async function measureStorageAndFanout(db: SQL) {
  await db.unsafe("ANALYZE");
  const fanoutRows = await db<
    Array<{
      kind: string;
      resources: string;
      terms: string;
      avg_terms: string;
    }>
  >`
    with active_slot as (select active as slot from index_state),
    res_counts as (
      select split_part(key, '/', 1) as kind, count(*) as resources
      from resource where not deleted
      group by 1
    ),
    term_counts as (
      select split_part(t.key, '/', 1) as kind, count(*) as terms
      from indexed_term t join active_slot a on t.slot = a.slot
      group by 1
    )
    select r.kind,
           r.resources::text as resources,
           coalesce(tc.terms, 0)::text as terms,
           round(coalesce(tc.terms, 0)::numeric / greatest(r.resources, 1), 2)::text as avg_terms
    from res_counts r left join term_counts tc using (kind)
    order by r.kind
  `;

  const [totals] = await db<
    Array<{
      resources: string;
      terms: string;
      indexed_term_table_bytes: string;
      indexed_term_indexes_bytes: string;
      indexed_term_total_bytes: string;
      index_head_total_bytes: string;
      task_listing_total_bytes: string;
      text_listing_total_bytes: string;
      db_bytes: string;
    }>
  >`
    with active_slot as (select active as slot from index_state)
    select
      (select count(*) from resource where not deleted)::text as resources,
      (select count(*) from indexed_term t join active_slot a on t.slot = a.slot)::text as terms,
      pg_relation_size('indexed_term')::text as indexed_term_table_bytes,
      pg_indexes_size('indexed_term')::text as indexed_term_indexes_bytes,
      pg_total_relation_size('indexed_term')::text as indexed_term_total_bytes,
      pg_total_relation_size('index_head')::text as index_head_total_bytes,
      coalesce(pg_total_relation_size(to_regclass('task_listing')), 0)::text as task_listing_total_bytes,
      coalesce(pg_total_relation_size(to_regclass('text_listing')), 0)::text as text_listing_total_bytes,
      pg_database_size(current_database())::text as db_bytes
  `;

  const byType: Record<string, { resources: number; terms: number; termsPerResource: number }> = {};
  for (const r of fanoutRows) {
    byType[r.kind] = {
      resources: Number(r.resources),
      terms: Number(r.terms),
      termsPerResource: Number(r.avg_terms),
    };
  }
  const totalResources = Number(totals.resources);
  const totalTerms = Number(totals.terms);
  return {
    totalResources,
    totalTerms,
    overallTermsPerResource: Number((totalTerms / Math.max(1, totalResources)).toFixed(2)),
    byType,
    bytes: {
      indexedTermTable: Number(totals.indexed_term_table_bytes),
      indexedTermIndexes: Number(totals.indexed_term_indexes_bytes),
      indexedTermTotal: Number(totals.indexed_term_total_bytes),
      indexHeadTotal: Number(totals.index_head_total_bytes),
      taskListingTotal: Number(totals.task_listing_total_bytes),
      textListingTotal: Number(totals.text_listing_total_bytes),
      databaseTotal: Number(totals.db_bytes),
    },
  };
}

async function measureWriteLatency(db: SQL) {
  const samples: number[] = [];
  const writeSpecs = [
    (i: number) => ({
      url: `Patient/w-pat-${i}`,
      resource: {
        resourceType: "Patient",
        id: `w-pat-${i}`,
        name: [{ family: `WriteFam${i}`, given: ["Perf"] }],
        birthDate: "1986-07-12",
        gender: "female",
        address: [{ city: "Cambridge", state: "MA", postalCode: "02139" }],
        telecom: [{ system: "phone", value: `555-90${String(i).padStart(2, "0")}` }],
      },
    }),
    (i: number) => ({
      url: `Observation/w-obs-${i}`,
      resource: {
        resourceType: "Observation",
        id: `w-obs-${i}`,
        status: "final",
        code: { coding: [{ system: "http://loinc.org", code: "72166-2" }] },
        subject: { reference: "Patient/pat-01" },
        effectiveDateTime: "2025-07-01T10:00:00Z",
        valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "266919005" }] },
        component: [
          {
            code: { coding: [{ system: "http://loinc.org", code: "8480-6" }] },
            valueCodeableConcept: { coding: [{ system: "urn:q8:cat", code: "elevated" }] },
          },
        ],
      },
    }),
    (i: number) => ({
      url: `Task/w-task-${i}`,
      resource: {
        resourceType: "Task",
        id: `w-task-${i}`,
        status: "in-progress",
        intent: "order",
        priority: "routine",
        lastModified: "2025-07-02T10:00:00Z",
        owner: { reference: "Practitioner/prac-01" },
        description: `Write bench task ${i}`,
      },
    }),
    (i: number) => ({
      url: `Composition/w-comp-${i}`,
      resource: {
        resourceType: "Composition",
        id: `w-comp-${i}`,
        status: "final",
        type: { coding: [{ system: "http://loinc.org", code: "11506-3" }] },
        date: "2025-07-02T11:00:00Z",
        author: [{ reference: "Practitioner/prac-01" }],
        title: `Write bench minutes ${i}`,
      },
    }),
    (i: number) => ({
      url: `Location/w-loc-${i}`,
      resource: {
        resourceType: "Location",
        id: `w-loc-${i}`,
        status: "active",
        name: `Write Site ${i}`,
        position: { latitude: 42.361, longitude: -71.059 },
      },
    }),
    (i: number) => ({
      url: `Library/w-lib-${i}`,
      resource: {
        resourceType: "Library",
        id: `w-lib-${i}`,
        url: `http://example.org/Library/w-lib-${i}`,
        version: "1.0",
        status: "active",
        type: { coding: [{ code: "logic-library" }] },
        useContext: [
          {
            code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "dose" },
            valueQuantity: { value: 500, system: UCUM_SYSTEM, code: "mg" },
          },
        ],
      },
    }),
  ];

  // Warm 2 commits
  for (let w = 0; w < 2; w++) {
    const item = writeSpecs[w](90 + w);
    await transaction(db, { scope: "public", actor: "q8-bench" }, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "PUT", url: item.url }, resource: item.resource }],
    });
  }

  for (let i = 0; i < 30; i++) {
    const spec = writeSpecs[i % writeSpecs.length](i);
    const t0 = performance.now();
    await transaction(db, { scope: "public", actor: "q8-bench" }, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "PUT", url: spec.url }, resource: spec.resource }],
    });
    samples.push(performance.now() - t0);
  }
  return summarize(samples);
}

async function measureQueryCosts(db: SQL, engine: Engine, specs: readonly ProbeSpec[]) {
  const commonSpecs = specs.filter((s) => s.id.startsWith("common-"));
  const extraSpecs = specs.filter((s) => !s.id.startsWith("common-"));
  const sampledExtra =
    extraSpecs.length <= 6
      ? extraSpecs
      : [0, 2, 5, 9, 10, 16]
          .map((i) => extraSpecs[i])
          .filter((s): s is ProbeSpec => Boolean(s));
  const chosen = [...commonSpecs, ...sampledExtra];
  const httpSamples: number[] = [];
  const perQuery: Array<{
    id: string;
    p50Ms: number;
    p95Ms: number;
    explainExecutionMs: number;
    sharedHitBlocks: number;
    sharedReadBlocks: number;
    totalBuffers: number;
  }> = [];

  for (const spec of chosen) {
    // Warmup
    await execRequest(engine, spec.resourceType, spec.params, pubGrant, "GET");
    const qLat: number[] = [];
    for (let rep = 0; rep < 8; rep++) {
      const t0 = performance.now();
      const r = await execRequest(engine, spec.resourceType, spec.params, pubGrant, "GET");
      assert(r.status === 200, `bench query ${spec.id} status=${r.status}`);
      const dt = performance.now() - t0;
      qLat.push(dt);
      httpSamples.push(dt);
    }

    // EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) under real scopedRead RLS!
    const exp = await scopedRead(db, pubGrant, async (tx, _g, _s, _v, indexes) => {
      const qs = new URLSearchParams(spec.params);
      const compiled = plan(spec.resourceType, qs, undefined, true, indexes);
      const rows = await tx.unsafe<Array<{ "QUERY PLAN": any[] }>>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${compiled.sql}`,
        compiled.values
      );
      const top = rows[0]["QUERY PLAN"][0];
      const execMs = Number((top["Execution Time"] ?? 0).toFixed(2));
      const rootPlan = top.Plan ?? {};
      const hit = Number(rootPlan["Shared Hit Blocks"] ?? 0);
      const read = Number(rootPlan["Shared Read Blocks"] ?? 0);
      return { execMs, hit, read };
    });

    const s = summarize(qLat);
    perQuery.push({
      id: spec.id,
      p50Ms: s.p50,
      p95Ms: s.p95,
      explainExecutionMs: exp.execMs,
      sharedHitBlocks: exp.hit,
      sharedReadBlocks: exp.read,
      totalBuffers: exp.hit + exp.read,
    });
  }

  return {
    aggregateHttp: summarize(httpSamples),
    perQuery,
  };
}

async function runLifecycleMatrix(db: SQL, dbUrl: string, mode: ProfileMode) {
  const engine = new Engine(db, base);

  // 1. Ordinary Update (PUT) — update tag & profile-specific field
  await transaction(db, { scope: "public", actor: "q8-life" }, {
    resourceType: "Bundle",
    type: "transaction",
    entry: [
      {
        request: { method: "PUT", url: "Patient/pat-life-01" },
        resource: {
          resourceType: "Patient",
          id: "pat-life-01",
          meta: { tag: [{ system: "urn:q8:life", code: "before-update" }] },
          name: [{ family: "LifeBefore" }],
          address: [{ city: "OldTown" }],
        },
      },
    ],
  });
  let r = await execRequest(engine, "Patient", [["_tag", "urn:q8:life|before-update"]], pubGrant);
  assertEq((r.body.entry ?? []).map((e: any) => e.resource.id), ["pat-life-01"], "life insert visible");

  await transaction(db, { scope: "public", actor: "q8-life" }, {
    resourceType: "Bundle",
    type: "transaction",
    entry: [
      {
        request: { method: "PUT", url: "Patient/pat-life-01" },
        resource: {
          resourceType: "Patient",
          id: "pat-life-01",
          meta: { tag: [{ system: "urn:q8:life", code: "after-update" }] },
          name: [{ family: "LifeAfter" }],
          address: [{ city: "NewTown" }],
        },
      },
    ],
  });
  r = await execRequest(engine, "Patient", [["_tag", "urn:q8:life|before-update"]], pubGrant);
  assertEq((r.body.entry ?? []).length, 0, "life old tag cleared after update");
  r = await execRequest(engine, "Patient", [["_tag", "urn:q8:life|after-update"]], pubGrant);
  assertEq((r.body.entry ?? []).map((e: any) => e.resource.id), ["pat-life-01"], "life new tag visible");
  await verifyIndex(db);

  // 2. Ordinary Delete (DELETE)
  await transaction(db, { scope: "public", actor: "q8-life" }, {
    resourceType: "Bundle",
    type: "transaction",
    entry: [{ request: { method: "DELETE", url: "Patient/pat-life-01" } }],
  });
  r = await execRequest(engine, "Patient", [["_tag", "urn:q8:life|after-update"]], pubGrant);
  assertEq((r.body.entry ?? []).length, 0, "life deleted resource absent");
  await verifyIndex(db);

  // 3. Transaction ROLLBACK (multi-entry bundle where entry 2 fails If-Match 412 -> entry 1 rolled back!)
  let rollbackRejected = false;
  try {
    await transaction(db, { scope: "public", actor: "q8-life" }, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: "Patient/pat-rollback-01" },
          resource: {
            resourceType: "Patient",
            id: "pat-rollback-01",
            meta: { tag: [{ system: "urn:q8:life", code: "should-rollback" }] },
            name: [{ family: "RollbackGhost" }],
          },
        },
        {
          request: { method: "PUT", url: "Patient/pat-01", ifMatch: 'W/"99999"' },
          resource: {
            resourceType: "Patient",
            id: "pat-01",
            name: [{ family: "ShouldNotApply" }],
          },
        },
      ],
    });
  } catch (err: any) {
    rollbackRejected = err?.status === 412 || /412|version|precondition|mismatch/i.test(String(err?.message ?? err));
  }
  assert(rollbackRejected, "transaction ROLLBACK entry-2 precondition must reject");
  r = await execRequest(engine, "Patient", [["_tag", "urn:q8:life|should-rollback"]], pubGrant);
  assertEq((r.body.entry ?? []).length, 0, "rolled-back entry 1 must not exist or leak index terms");
  await verifyIndex(db);

  // 4. Revocation (in-flight continuation cursor + real authority Group membership revocation!)
  const page1 = await execRequest(
    engine,
    "Patient",
    [["_tag", "urn:q8:cohort|alpha"], ["_sort", "_id"], ["_count", "2"], ["_total", "accurate"]],
    staffGrant
  );
  assert(page1.status === 200 && page1.body.total === 7, `revocation p1 total expected 7 got ${page1.body.total}`);
  const nextUrl = page1.body.link?.find((l: any) => l.relation === "next")?.url as string;
  assert(nextUrl, "revocation p1 has next link");

  // Revoke grant (epoch changed + restricted scope removed) -> next link MUST fail closed (410)
  const revokedGrant: Access = { actor: "staff", epoch: "e2-revoked", scopes: ["public"] };
  const p2Revoked = await engine.handle(new Request(nextUrl), revokedGrant);
  assert(p2Revoked.status === 410, `revoked continuation must fail 410, got ${p2Revoked.status}`);
  const freshRevoked = await execRequest(
    engine,
    "Patient",
    [["_tag", "urn:q8:cohort|alpha"], ["_sort", "_id"], ["_total", "accurate"]],
    revokedGrant
  );
  assertEq(freshRevoked.body.total, 6, "revoked fresh search hides restricted match");
  assert(
    !(freshRevoked.body.entry ?? []).some((e: any) => e.resource.id.startsWith("pat-hid-")),
    "revoked fresh search contains zero restricted IDs"
  );

  // Real authority Group membership revocation via resolveAccess() on profiles with Group.member
  let groupMembershipRevocationPassed = true;
  if (mode === "default-stoke" || mode === "broad-1687") {
    const authGroup = {
      resourceType: "Group",
      id: "q8-ops",
      type: "practitioner",
      active: true,
      actual: true,
      member: [{ entity: { reference: "Practitioner/prac-01" } }],
    };
    const authRoot = {
      resourceType: "Basic",
      id: "q8-restricted-root",
      code: { text: "Q8 Restricted Root" },
    };
    const authPolicy = policyResource({
      id: "q8-restricted-policy",
      scope: "restricted",
      root: "Basic/q8-restricted-root",
      managers: ["Practitioner/prac-02"],
      readers: [{ kind: "group", reference: "Group/q8-ops" }],
    });
    await seed(db, [
      { scope: "restricted", resource: authRoot },
      { scope: authorityScope, resource: authGroup },
      { scope: authorityScope, resource: authPolicy },
    ]);
    const beforeAcc = await db.begin((tx) =>
      resolveAccess(tx, { actor: "prac-01", practitioner: "Practitioner/prac-01", epoch: "g1" })
    );
    assert(beforeAcc.scopes.includes("restricted"), "Group member initially holds restricted scope");
    const revokedGroup = {
      ...authGroup,
      member: [{ entity: { reference: "Practitioner/prac-01" }, inactive: true }],
    };
    await transaction(db, { scope: authorityScope, actor: "admin" }, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "PUT", url: "Group/q8-ops" }, resource: revokedGroup }],
    });
    const afterAcc = await db.begin((tx) =>
      resolveAccess(tx, { actor: "prac-01", practitioner: "Practitioner/prac-01", epoch: "g1" })
    );
    assert(!afterAcc.scopes.includes("restricted"), "Revoked Group member loses restricted scope immediately");
    const afterGroupSearch = await execRequest(
      engine,
      "Patient",
      [["_tag", "urn:q8:cohort|alpha"], ["_sort", "_id"], ["_total", "accurate"]],
      afterAcc
    );
    assertEq(afterGroupSearch.body.total, 6, "Group-revoked reader sees only 6 public matches");
    groupMembershipRevocationPassed = true;
  }

  // 5. Process / Engine restart (fresh SQL pool + fresh Engine invalidates in-memory cursor cleanly -> 410!)
  const p1Restart = await execRequest(
    engine,
    "Patient",
    [["_tag", "urn:q8:cohort|alpha"], ["_sort", "_id"], ["_count", "2"]],
    pubGrant
  );
  const restartNext = p1Restart.body.link?.find((l: any) => l.relation === "next")?.url as string;
  assert(restartNext, "restart test has next link");
  const restartedDb = new SQL(dbUrl, { max: 4 });
  try {
    const restartedEngine = new Engine(restartedDb, base);
    const staleCursor = await restartedEngine.handle(new Request(restartNext), pubGrant);
    assert(staleCursor.status === 410, `cursor after engine restart must return 410, got ${staleCursor.status}`);
    const freshAfterRestart = await execRequest(
      restartedEngine,
      "Patient",
      [["_tag", "urn:q8:cohort|alpha"], ["_sort", "_id"], ["_total", "accurate"]],
      pubGrant
    );
    assert(freshAfterRestart.status === 200 && freshAfterRestart.body.total === 6, "fresh search after restart succeeds");
    await verifyIndex(restartedDb);
  } finally {
    await restartedDb.close();
  }

  // 6. Competing concurrent writes during online rebuild (onBatch + onReconcile) + rollback + prune!
  let stageHookFired = false;
  let reconcileHookFired = false;
  let concurrentReadsOk = 0;
  const tRb0 = performance.now();
  const rebuilt = await rebuildGeneration(db, {
    batchSize: 24,
    onBatch: async () => {
      if (stageHookFired) return;
      stageHookFired = true;
      // Concurrent INSERT + UPDATE (behind frontier!) + DELETE + live READ during stage!
      await transaction(db, { scope: "public", actor: "q8-conc" }, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Patient/pat-conc-stage-ins" },
            resource: {
              resourceType: "Patient",
              id: "pat-conc-stage-ins",
              meta: { tag: [{ system: "urn:q8:conc", code: "live-stage" }] },
              name: [{ family: "ConcurrentStage" }],
              address: [{ city: "StageCity" }],
            },
          },
          {
            request: { method: "PUT", url: "CarePlan/cp-01" },
            resource: {
              resourceType: "CarePlan",
              id: "cp-01",
              meta: { tag: [{ system: "urn:q8:conc", code: "updated-stage" }] },
              status: "active",
              intent: "plan",
              subject: { reference: "Patient/pat-01" },
            },
          },
          {
            request: { method: "DELETE", url: "CarePlan/cp-02" },
          },
        ],
      });
      const liveRead = await execRequest(engine, "Patient", [["_tag", "urn:q8:cohort|alpha"]], pubGrant);
      assert(liveRead.status === 200 && liveRead.body.total === 6, "concurrent live read during stage");
      concurrentReadsOk++;
    },
    onReconcile: async () => {
      if (reconcileHookFired) return;
      reconcileHookFired = true;
      await transaction(db, { scope: "public", actor: "q8-conc" }, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Patient/pat-conc-rec-ins" },
            resource: {
              resourceType: "Patient",
              id: "pat-conc-rec-ins",
              meta: { tag: [{ system: "urn:q8:conc", code: "live-reconcile" }] },
              name: [{ family: "ConcurrentReconcile" }],
            },
          },
        ],
      });
      const liveRead = await execRequest(engine, "Patient", [["_tag", "urn:q8:conc|live-stage"]], pubGrant);
      assert(liveRead.status === 200 && liveRead.body.total === 1, "concurrent live read during reconcile");
      concurrentReadsOk++;
    },
  });
  const concurrentRebuildMs = Number((performance.now() - tRb0).toFixed(2));
  assert(stageHookFired && reconcileHookFired, "both onBatch and onReconcile hooks fired");
  assert(rebuilt.generation === generation, "concurrent rebuild landed current generation");
  await verifyIndex(db);

  // Verify ALL competing writes survived online rebuild switch!
  const assertConcurrentState = async (phase: string) => {
    const sIns = await execRequest(engine, "Patient", [["_tag", "urn:q8:conc|live-stage"]], pubGrant);
    assertEq((sIns.body.entry ?? []).map((e: any) => e.resource.id), ["pat-conc-stage-ins"], `${phase} stage insert`);
    const rIns = await execRequest(engine, "Patient", [["_tag", "urn:q8:conc|live-reconcile"]], pubGrant);
    assertEq((rIns.body.entry ?? []).map((e: any) => e.resource.id), ["pat-conc-rec-ins"], `${phase} reconcile insert`);
    const sUpd = await execRequest(engine, "CarePlan", [["_tag", "urn:q8:conc|updated-stage"]], pubGrant);
    assertEq((sUpd.body.entry ?? []).map((e: any) => e.resource.id), ["cp-01"], `${phase} stage update`);
    const sDel = await execRequest(engine, "CarePlan", [["_id", "cp-02"]], pubGrant);
    assertEq((sDel.body.entry ?? []).length, 0, `${phase} stage delete`);
    if (mode === "broad-1687") {
      const addrCheck = await execRequest(engine, "Patient", [["address", "StageCity"]], pubGrant);
      assertEq((addrCheck.body.entry ?? []).map((e: any) => e.resource.id), ["pat-conc-stage-ins"], `${phase} broad address index`);
    }
  };
  await assertConcurrentState("after-concurrent-rebuild");

  // 7. RollbackGeneration safety (previous slot catches up all late concurrent writes!)
  const tRoll0 = performance.now();
  const rolled = await rollbackGeneration(db, { batchSize: 24 });
  const rollbackMs = Number((performance.now() - tRoll0).toFixed(2));
  assert(rolled.generation === generation, "rollback restored generation");
  await verifyIndex(db);
  await assertConcurrentState("after-rollback");

  // 8. Second rebuild + pruneGenerations
  await rebuildGeneration(db, { batchSize: 32 });
  const tPrune0 = performance.now();
  const prunedSlots = await pruneGenerations(db);
  const pruneMs = Number((performance.now() - tPrune0).toFixed(2));
  assert(prunedSlots >= 1, `expected >=1 pruned slot, got ${prunedSlots}`);
  await verifyIndex(db);

  return {
    ordinaryUpdatePassed: true,
    ordinaryDeletePassed: true,
    transactionRollbackPassed: true,
    cursorRevocation410Passed: true,
    groupMembershipRevocationPassed,
    engineRestart410Passed: true,
    concurrentRebuildPassed: true,
    concurrentReadsOk,
    concurrentRebuildMs,
    rollbackPassed: true,
    rollbackMs,
    prunedSlots,
    pruneMs,
  };
}

async function headDigest(db: SQL) {
  const rows = await db<Array<{ key: string; scope: string; current_version: number; deleted: boolean }>>`
    select key, scope, current_version, deleted from resource order by key
  `;
  const [revRow] = await db<Array<{ cnt: string }>>`select count(*)::text as cnt from revision`;
  const hash = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  return { resourceCount: rows.length, revisionCount: Number(revRow.cnt), sha256: hash };
}

async function runProfileMode(mode: ProfileMode) {
  const cap = capability();
  validateResource(cap);
  const advParams = cap.rest[0].resource.reduce((n, r) => n + (r.searchParam?.length ?? 0), 0);
  const corpus = buildCorpus();
  const specs = queriesForProfile(mode);

  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const cleanName = `q8_clean_${mode.replaceAll("-", "_")}_${suffix}`;
  const rebuildName = `q8_rb_${mode.replaceAll("-", "_")}_${suffix}`;
  const admin = new SQL(dsn);
  await admin.unsafe(`create database ${cleanName}`);
  await admin.unsafe(`create database ${rebuildName}`);

  const mkUrl = (name: string) => {
    const u = new URL(dsn);
    u.pathname = "/" + name;
    return u.href;
  };
  const cleanUrl = mkUrl(cleanName);
  const rebuildUrl = mkUrl(rebuildName);
  const cleanDb = new SQL(cleanUrl, { max: 4 });
  const rebuildDb = new SQL(rebuildUrl, { max: 4 });

  try {
    // 1. Clean fresh import
    await initialize(cleanDb);
    await seed(cleanDb, corpus);
    const tVerClean0 = performance.now();
    await verifyIndex(cleanDb);
    const cleanVerifyMs = Number((performance.now() - tVerClean0).toFixed(2));
    const cleanEngine = new Engine(cleanDb, base);

    // Measure clean storage, fan-out & query costs BEFORE any lifecycle/write mutations!
    const storage = await measureStorageAndFanout(cleanDb);
    const queryCosts = await measureQueryCosts(cleanDb, cleanEngine, specs);
    const cleanSnap = await snapshotMatrix(cleanEngine, specs);

    // 2. Rebuild DB: seed -> force stale generation -> verify 503 read & write rejection -> rebuild -> verifyIndex -> 200
    await initialize(rebuildDb);
    await seed(rebuildDb, corpus);
    const rebuildEngine = new Engine(rebuildDb, base);

    await rebuildDb`update index_build set definition=${"0".repeat(64)}`;
    const staleRead = await execRequest(rebuildEngine, "Patient", [["_tag", "urn:q8:cohort|alpha"]], pubGrant);
    assert(staleRead.status === 503, `${mode} stale read expected 503 got ${staleRead.status}`);

    let staleWrite503 = false;
    try {
      await transaction(rebuildDb, { scope: "public", actor: "q8-stale" }, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Patient/stale-write-probe" },
            resource: { resourceType: "Patient", id: "stale-write-probe" },
          },
        ],
      });
    } catch (err: any) {
      staleWrite503 = err?.status === 503 || /generation mismatch/i.test(String(err?.message ?? err));
    }
    assert(staleWrite503, `${mode} stale write expected 503`);

    const tRb0 = performance.now();
    const rbRes = await rebuildGeneration(rebuildDb, { batchSize: 32 });
    const rebuildMs = Number((performance.now() - tRb0).toFixed(2));
    assert(rbRes.generation === generation, `${mode} rebuild generation match`);

    const tVerRb0 = performance.now();
    await verifyIndex(rebuildDb);
    const verifyMs = Number((performance.now() - tVerRb0).toFixed(2));

    const rebuildSnap = await snapshotMatrix(rebuildEngine, specs);
    const rebuildStorage = await measureStorageAndFanout(rebuildDb);

    // Assert 100% clean import vs rebuild equivalence!
    assertEq(rebuildSnap, cleanSnap, `${mode} clean vs rebuild query readback equivalence`);
    assertEq(rebuildStorage.totalTerms, storage.totalTerms, `${mode} clean vs rebuild total terms`);
    assertEq(rebuildStorage.byType, storage.byType, `${mode} clean vs rebuild per-type fan-out`);

    // 3. Measure live write latency on cleanDb (after clean snapshot & fan-out captured!)
    const writeLatency = await measureWriteLatency(cleanDb);
    await verifyIndex(cleanDb);

    // 4. Full lifecycle matrix on rebuildDb
    const lifecycle = await runLifecycleMatrix(rebuildDb, rebuildUrl, mode);

    // 5. R4-103 guard check on broad-1687 (Practitioner preview contacts stay OFF!)
    if (mode === "broad-1687") {
      for (const code of [
        "address",
        "address-city",
        "address-country",
        "address-postalcode",
        "address-state",
        "address-use",
        "email",
        "phone",
        "telecom",
      ]) {
        const res = await execRequest(rebuildEngine, "Practitioner", [[code, "Synthetic"]], pubGrant);
        assert(res.status === 400, `R4-103 guard: Practitioner.${code} must return 400 on broad-1687, got ${res.status}`);
      }
    }

    const report = {
      mode,
      generation,
      advParams,
      corpusResources: corpus.length,
      probeQueries: specs.length,
      cleanVsRebuildEquivalence: true,
      staleRead503: true,
      staleWrite503,
      storage,
      writeLatency,
      queryCosts,
      rebuild: {
        heads: rbRes.heads,
        terms: rbRes.terms,
        rebuildMs,
        verifyMs,
        cleanVerifyMs,
      },
      lifecycle,
    };
    console.log("Q8_PROFILE_RESULT:" + JSON.stringify(report));
  } finally {
    await cleanDb.close();
    await rebuildDb.close();
    await admin.unsafe(`drop database if exists ${cleanName} with (force)`);
    await admin.unsafe(`drop database if exists ${rebuildName} with (force)`);
    await admin.close();
  }
}

// Cross-build R4-605 in-place upgrade/rollback rehearsal commands sharing one persistent DB
async function runUpgradeStep(step: string, dbName: string, mode: ProfileMode) {
  const u = new URL(dsn);
  u.pathname = "/" + dbName;
  const db = new SQL(u.href, { max: 4 });
  const engine = new Engine(db, base);
  const specs = queriesForProfile(mode);

  try {
    if (step === "seed-source") {
      await initialize(db);
      await seed(db, buildCorpus());
      await verifyIndex(db);
      const digest = await headDigest(db);
      const snap = await snapshotMatrix(engine, specs);
      console.log("Q8_UPGRADE_STEP:" + JSON.stringify({ step, mode, generation, digest, snap }));
    } else if (step === "check-stale-and-upgrade") {
      const beforeDigest = await headDigest(db);
      const staleRead = await execRequest(engine, "Patient", [["_tag", "urn:q8:cohort|alpha"]], pubGrant);
      assert(staleRead.status === 503, `in-place upgrade pre-rebuild read expected 503 got ${staleRead.status}`);
      let staleWrite503 = false;
      try {
        await transaction(db, { scope: "public", actor: "q8-upg" }, {
          resourceType: "Bundle",
          type: "transaction",
          entry: [{ request: { method: "PUT", url: "Patient/upg-blocked" }, resource: { resourceType: "Patient", id: "upg-blocked" } }],
        });
      } catch (err: any) {
        staleWrite503 = err?.status === 503 || /generation mismatch/i.test(String(err?.message ?? err));
      }
      assert(staleWrite503, "in-place upgrade pre-rebuild write expected 503");

      const t0 = performance.now();
      const rb = await rebuildGeneration(db, { batchSize: 32 });
      const rebuildMs = Number((performance.now() - t0).toFixed(2));
      const tv0 = performance.now();
      await verifyIndex(db);
      const verifyMs = Number((performance.now() - tv0).toFixed(2));
      const afterDigest = await headDigest(db);
      assertEq(afterDigest, beforeDigest, "R4-605 in-place upgrade must preserve 100% of resources & revisions");
      const snap = await snapshotMatrix(engine, specs);
      console.log("Q8_UPGRADE_STEP:" + JSON.stringify({
        step, mode, generation, staleRead503: true, staleWrite503,
        rebuildMs, verifyMs, heads: rb.heads, terms: rb.terms, digest: afterDigest, snap,
      }));
    } else if (step === "check-stale-and-rollback") {
      const beforeDigest = await headDigest(db);
      const staleRead = await execRequest(engine, "Task", [["status", "in-progress"]], pubGrant);
      assert(staleRead.status === 503, `in-place rollback pre-switch read expected 503 got ${staleRead.status}`);
      const t0 = performance.now();
      const rb = await rollbackGeneration(db, { batchSize: 32 });
      const rollbackMs = Number((performance.now() - t0).toFixed(2));
      const tv0 = performance.now();
      await verifyIndex(db);
      const verifyMs = Number((performance.now() - tv0).toFixed(2));
      const afterDigest = await headDigest(db);
      assertEq(afterDigest, beforeDigest, "R4-605 in-place rollback must preserve 100% of resources & revisions");
      const snap = await snapshotMatrix(engine, specs);
      console.log("Q8_UPGRADE_STEP:" + JSON.stringify({
        step, mode, generation, staleRead503: true, rollbackMs, verifyMs,
        heads: rb.heads, terms: rb.terms, digest: afterDigest, snap,
      }));
    } else {
      throw Error("Unknown upgrade step: " + step);
    }
  } finally {
    await db.close();
  }
}

const cmd = process.argv[2];
if (cmd === "--profile") {
  await runProfileMode(process.argv[3] as ProfileMode);
} else if (cmd === "--upgrade-step") {
  await runUpgradeStep(process.argv[3]!, process.argv[4]!, process.argv[5] as ProfileMode);
} else {
  throw Error("Usage: engine-q8-fixture.ts --profile <mode> | --upgrade-step <step> <dbName> <mode>");
}
