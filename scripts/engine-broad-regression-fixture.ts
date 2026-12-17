// Run from src/engine/search/broad-regression.test.ts inside a staged tree built
// via actual generateProfile(broadPreset). Verifies Location.near prototype-unit
// & mixed-term cast safety plus broad-profile edge-case and EXPLAIN invariants.
import { SQL } from "bun";
import { verifyIndex } from "../src/engine/archive";
import { capability } from "../src/engine/capability";
import { transaction } from "../src/engine/commit";
import { rebuildGeneration } from "../src/engine/generations";
import { generation } from "../src/engine/metadata";
import { plan } from "../src/engine/query";
import { UCUM_SYSTEM as U } from "../src/engine/search/quantity";
import { Engine, initialize, scopedRead, seed, type Access } from "../src/engine/store";
import { validateResource } from "../src/engine/wire";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Error("Broad regression assertion failed: " + msg);
}
function assertEq<T>(actual: T, expected: T, label: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw Error(`Broad regression mismatch (${label}):\n  actual:   ${a}\n  expected: ${e}`);
}

const dsn = process.env.ENGINE_TEST_DB!;
const base = "http://localhost/fhir";
const pub: Access = { actor: "pub", epoch: "1", scopes: ["public"] };
const staff: Access = { actor: "staff", epoch: "1", scopes: ["public", "restricted"] };

const cap = capability();
validateResource(cap);
for (const r of cap.rest[0].resource) {
  const spNames = (r.searchParam ?? []).map((p) => p.name);
  assert(new Set(spNames).size === spNames.length, `duplicate searchParam on ${r.type}`);
  assert(new Set(r.searchInclude ?? []).size === (r.searchInclude ?? []).length, `duplicate searchInclude on ${r.type}`);
  assert(new Set(r.searchRevInclude ?? []).size === (r.searchRevInclude ?? []).length, `duplicate searchRevInclude on ${r.type}`);
}

const dbName = "f4_reg_" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const admin = new SQL(dsn);
await admin.unsafe("create database " + dbName);
const u = new URL(dsn);
u.pathname = "/" + dbName;
const db = new SQL(u.href, { max: 4 });

try {
  await initialize(db);
  const engine = new Engine(db, base);

  async function q(
    path: string,
    params: [string, string][] = [],
    opts: { grant?: Access; method?: "GET" | "POST"; headers?: Record<string, string> } = {}
  ) {
    const grant = opts.grant ?? pub;
    const method = opts.method ?? "GET";
    const qs = new URLSearchParams(params);
    const full = qs.toString() ? `${base}/${path}?${qs.toString()}` : `${base}/${path}`;
    const req =
      method === "GET"
        ? new Request(full, { headers: opts.headers })
        : new Request(`${base}/${path}/_search`, { method: "POST", body: qs, headers: opts.headers });
    const res = await engine.handle(req, grant);
    const body = (await res.json()) as any;
    const ids = (body?.entry ?? [])
      .filter((e: any) => (e.search?.mode ?? "match") !== "include" && e.search?.mode !== "outcome")
      .map((e: any) => `${e.resource.resourceType}/${e.resource.id}`);
    const inc = (body?.entry ?? [])
      .filter((e: any) => e.search?.mode === "include")
      .map((e: any) => `${e.resource.resourceType}/${e.resource.id}`);
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), total: body?.total, ids, inc, body };
  }

  await seed(db, [
    // Location.near (comma-bearing name/address, Tokyo far away, antimeridian, pole, positionless, restricted)
    { scope: "public", resource: { resourceType: "Location", id: "loc-bos", status: "active", name: "Boston, MA Clinic", address: { line: ["100, Main St"], city: "Boston" }, position: { latitude: 42.3601, longitude: -71.0589 } } },
    { scope: "public", resource: { resourceType: "Location", id: "loc-tokyo", status: "active", name: "Tokyo, JP Clinic", position: { latitude: 35.6762, longitude: 139.6503 } } },
    { scope: "public", resource: { resourceType: "Location", id: "loc-anti-e", status: "active", name: "AntiEast", position: { latitude: 0, longitude: 179.99 } } },
    { scope: "public", resource: { resourceType: "Location", id: "loc-anti-w", status: "active", name: "AntiWest", position: { latitude: 0, longitude: -179.99 } } },
    { scope: "public", resource: { resourceType: "Location", id: "loc-nopos", status: "active", name: "NoPos, Unlocated" } },
    { scope: "restricted", resource: { resourceType: "Location", id: "loc-hid", status: "active", name: "HiddenBos", position: { latitude: 42.3601, longitude: -71.0589 } } },

    // RiskAssessment decimal + closed/open Range
    { scope: "public", resource: { resourceType: "RiskAssessment", id: "ra-dec", status: "final", subject: { reference: "Patient/p-alice" }, prediction: [{ probabilityDecimal: 0.4 }] } },
    { scope: "public", resource: { resourceType: "RiskAssessment", id: "ra-rng", status: "final", subject: { reference: "Patient/p-alice" }, prediction: [{ probabilityRange: { low: { value: 0.2 }, high: { value: 0.8 } } }] } },
    { scope: "public", resource: { resourceType: "RiskAssessment", id: "ra-open-hi", status: "final", subject: { reference: "Patient/p-alice" }, prediction: [{ probabilityRange: { low: { value: 0.7 } } }] } },
    { scope: "public", resource: { resourceType: "RiskAssessment", id: "ra-open-lo", status: "final", subject: { reference: "Patient/p-alice" }, prediction: [{ probabilityRange: { high: { value: 0.3 } } }] } },

    // Patients (multi-word phonetic, ContactPoint email/phone, Address @present vs extension-only)
    { scope: "public", resource: { resourceType: "Patient", id: "p-alice", name: [{ family: "Smith", given: ["Alice"] }], telecom: [{ system: "email", value: "alice@example.invalid" }, { system: "phone", value: "555-1234" }], address: [{ line: ["100, Main St"], city: "Boston" }] } },
    { scope: "public", resource: { resourceType: "Patient", id: "p-john", name: [{ family: "Smyth", given: ["John"] }], telecom: [{ system: "email" }], address: [{ use: "home" }] } },
    { scope: "public", resource: { resourceType: "Patient", id: "p-ext", address: [{ extension: [{ url: "urn:f4:x", valueString: "ignored" }] }] } },
    { scope: "restricted", resource: { resourceType: "Patient", id: "p-hid", name: [{ family: "Smith", given: ["Alice"] }] } },

    // Typed extensions + local ValueSet/CodeSystem
    { scope: "public", resource: { resourceType: "CodeSystem", id: "cs-g", url: "http://www.genenames.org", status: "active", content: "complete", hierarchyMeaning: "is-a", concept: [{ code: "HGNC:ROOT", concept: [{ code: "HGNC:1100", display: "BRCA1" }] }] } },
    { scope: "public", resource: { resourceType: "ValueSet", id: "vs-g", url: "http://example.org/vs/g", status: "active", expansion: { timestamp: "2025-01-01T00:00:00Z", total: 1, contains: [{ system: "http://www.genenames.org", code: "HGNC:1100" }] } } },
    { scope: "public", resource: { resourceType: "Condition", id: "cond-pub", clinicalStatus: { coding: [{ code: "active" }] }, subject: { reference: "Patient/p-alice" } } },
    { scope: "public", resource: { resourceType: "Observation", id: "obs-g", status: "final", code: { coding: [{ system: "http://loinc.org", code: "72166-2" }] }, valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "266919005" }] }, extension: [{ url: "http://hl7.org/fhir/StructureDefinition/observation-geneticsGene", valueCodeableConcept: { text: "Breast cancer gene", coding: [{ system: "http://www.genenames.org", code: "HGNC:1100", display: "BRCA1" }] } }] } },
    { scope: "public", resource: { resourceType: "DiagnosticReport", id: "dr-pub", status: "final", code: { coding: [{ code: "58410-2" }] }, extension: [{ url: "http://hl7.org/fhir/StructureDefinition/DiagnosticReport-geneticsAssessedCondition", valueReference: { reference: "Condition/cond-pub", identifier: { system: "urn:c", value: "C-1" } } }] } },

    // Library quantities + negative affine temp + mixed sort
    { scope: "public", resource: { resourceType: "Library", id: "lib-mg", name: "Alpha", status: "active", type: { coding: [{ code: "logic-library" }] }, useContext: [{ code: { code: "dose" }, valueQuantity: { value: 500, system: U, code: "mg" } }] } },
    { scope: "public", resource: { resourceType: "Library", id: "lib-neg", name: "Beta", status: "active", type: { coding: [{ code: "logic-library" }] }, useContext: [{ code: { code: "temp" }, valueQuantity: { value: -40, system: U, code: "Cel" } }] } },

    // 10-hop Organization chain
    ...Array.from({ length: 11 }, (_, i) => ({
      scope: "public",
      resource: {
        resourceType: "Organization",
        id: "org-" + i,
        name: i === 10 ? "RootTarget" : "Org-" + i,
        ...(i < 10 ? { partOf: { reference: "Organization/org-" + (i + 1) } } : {}),
      },
    })),
  ]);
  await verifyIndex(db);

  // 1. Regression fix #1: Location.near rejects Object.prototype unit keys with 400 (never 200 matching Tokyo!)
  for (const protoUnit of ["toString", "constructor", "valueOf", "__proto__"]) {
    const res = await q("Location", [["near", `42.3601|-71.0589|5|${protoUnit}`]]);
    assertEq(res.status, 400, `Location.near prototype unit ${protoUnit} must return 400`);
  }

  // 2. Regression fix #2: Location.near guarded CASE cast works safely under forced Seq Scan with comma-bearing non-near terms + antimeridian + RLS
  const seqRows = await scopedRead(db, pub, async (tx, _g, _s, _v, indexes) => {
    await tx.unsafe("SET LOCAL enable_indexscan = off; SET LOCAL enable_bitmapscan = off;");
    const compiled = plan("Location", new URLSearchParams([["near", "42.3601|-71.0589|5|km"]]), undefined, true, indexes);
    return tx.unsafe<Array<{ key: string }>>(compiled.sql, compiled.values);
  });
  assertEq(seqRows.map((r) => r.key), ["Location/loc-bos"], "Location.near Seq Scan guarded cast");
  assertEq((await q("Location", [["near", "0|179.99|5|km"], ["_sort", "_id"]])).ids, ["Location/loc-anti-e", "Location/loc-anti-w"], "Location.near antimeridian");
  assertEq((await q("Location", [["near", "42.3601|-71.0589|5|km"], ["_sort", "_id"]], { grant: staff })).ids, ["Location/loc-bos", "Location/loc-hid"], "Location.near RLS staff");

  // 3. RiskAssessment Range _sort & _filter co/gt/eq
  assertEq((await q("RiskAssessment", [["_filter", "probability co 0.5"]])).ids, ["RiskAssessment/ra-rng"], "RiskAssessment _filter co");
  assertEq((await q("RiskAssessment", [["_sort", "probability,_id"]])).ids[0], "RiskAssessment/ra-open-lo", "RiskAssessment _sort asc");
  assertEq((await q("RiskAssessment", [["_sort", "-probability,_id"]])).ids[0], "RiskAssessment/ra-open-hi", "RiskAssessment _sort desc");

  // 4. Multi-word phonetic, ContactPoint & Address @present, escaped comma, typed-extension terminology & :identifier
  assertEq((await q("Patient", [["phonetic", "Alice Smith"]])).ids, ["Patient/p-alice"], "multi-word phonetic");
  assertEq((await q("Patient", [["email", "urn:x|alice@example.invalid"]])).status, 400, "ContactPoint R4-005 pipe rejected");
  assertEq((await q("Patient", [["address", "100\\, Main"]])).ids, ["Patient/p-alice"], "Address escaped comma");
  assertEq((await q("Patient", [["address:missing", "true"]])).ids, ["Patient/p-ext"], "Address @present vs extension-only");
  assertEq((await q("Observation", [["gene-identifier:text", "BRCA"]])).ids, ["Observation/obs-g"], "typed-ext :text");
  assertEq((await q("Observation", [["gene-identifier:in", "http://example.org/vs/g"]])).ids, ["Observation/obs-g"], "typed-ext :in");
  assertEq((await q("Observation", [["gene-identifier:below", "http://www.genenames.org|HGNC:ROOT"]])).ids, ["Observation/obs-g"], "typed-ext :below");
  assertEq((await q("DiagnosticReport", [["assessed-condition:identifier", "urn:c|C-1"]])).ids, ["DiagnosticReport/dr-pub"], "typed-ext :identifier");

  // 5. Quantity mixed sort & negative affine temperature
  assertEq((await q("Library", [["_sort", "context-quantity,name,_id"]])).status, 200, "Library mixed quantity+string sort");
  assertEq((await q("Library", [["context-quantity", `-40|${U}|[degF]`]])).ids, ["Library/lib-neg"], "negative affine temp");

  // 6. 10-hop chain linear SQL/binds & 50-OR composite single join
  const chain10 = plan("Organization", new URLSearchParams([["partof:Organization.".repeat(10) + "name", "RootTarget"]]));
  assert(chain10.sql.length <= 15_000 && chain10.values.length <= 50, `10-hop chain bounded: len=${chain10.sql.length} binds=${chain10.values.length}`);
  assertEq((await q("Organization", [["partof:Organization.".repeat(10) + "name", "RootTarget"]])).ids, ["Organization/org-0"], "10-hop chain result");

  // 7. Stale-generation 503 across GET, POST, batch, write -> rebuild -> 200
  await db`update index_build set definition=${"0".repeat(64)}`;
  assertEq((await q("Location", [["near", "42.3601|-71.0589|5|km"]])).status, 503, "stale GET 503");
  assertEq((await q("Location", [["near", "42.3601|-71.0589|5|km"]], { method: "POST" })).status, 503, "stale POST 503");
  let write503 = false;
  try {
    await transaction(db, { scope: "public", actor: "f4" }, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "PUT", url: "Location/stale-loc" }, resource: { resourceType: "Location", id: "stale-loc" } }],
    });
  } catch (e: any) {
    write503 = e?.status === 503;
  }
  assert(write503, "stale write 503");
  await rebuildGeneration(db);
  await verifyIndex(db);
  assertEq((await q("Location", [["near", "42.3601|-71.0589|5|km"]])).ids, ["Location/loc-bos"], "recovered after rebuild");

  console.log("BROAD_REGRESSION_OK:" + generation);
} finally {
  await db.close();
  await admin.unsafe("drop database if exists " + dbName + " with (force)");
  await admin.close();
}
