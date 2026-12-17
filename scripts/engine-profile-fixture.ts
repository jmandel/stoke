// Run from src/engine/metadata/profile.test.ts in a temporary candidate source
// tree with its own generated r4.json. Verifies either "minimal" or "broad".
import { SQL } from "bun";
import { verifyIndex } from "../src/engine/archive";
import { capability } from "../src/engine/capability";
import { transaction } from "../src/engine/commit";
import { rebuildGeneration } from "../src/engine/generations";
import { generation } from "../src/engine/metadata";
import { practitionerCompartmentTypes } from "../src/engine/search/compartment";
import { Engine, initialize, seed } from "../src/engine/store";
import { validateResource } from "../src/engine/wire";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Error("Assertion failed: " + msg);
}

const mode = process.argv[2] as "minimal" | "broad" | "owner";
const defaultGen = process.argv[3]!;
const dsn = process.env.ENGINE_TEST_DB!;
const base = "http://localhost/fhir";
const publicGrant = { actor: "viewer", epoch: "1", scopes: ["public"] };
const allGrant = { actor: "admin", epoch: "1", scopes: ["public", "private"] };

assert(mode === "minimal" || mode === "broad" || mode === "owner", "Unrecognized profile mode");
assert(generation !== defaultGen, `${mode} profile must produce a distinct generation fingerprint`);

const cap = capability();
validateResource(cap);

const dbName = `prof_${mode}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const admin = new SQL(dsn);
await admin.unsafe("create database " + dbName);
const url = new URL(dsn);
url.pathname = "/" + dbName;
const db = new SQL(url.href, { max: 4 });

try {
  await initialize(db);
  const engine = new Engine(db, base);

  async function req(
    path: string,
    params: [string, string][] = [],
    grant = publicGrant,
    method: "GET" | "POST" = "GET"
  ) {
    const qs = new URLSearchParams(params);
    const full = qs.toString() ? `${base}/${path}?${qs.toString()}` : `${base}/${path}`;
    const r =
      method === "GET"
        ? new Request(full)
        : new Request(`${base}/${path}/_search`, { method: "POST", body: qs });
    const res = await engine.handle(r, grant);
    return { status: res.status, body: (await res.json()) as any };
  }

  async function followNext(nextUrl: string, grant = publicGrant) {
    const res = await engine.handle(new Request(nextUrl), grant);
    return { status: res.status, body: (await res.json()) as any };
  }

  const idsOf = (body: any) => (body.entry ?? []).map((e: any) => e.resource.id);

  if (mode === "owner") {
    assert(practitionerCompartmentTypes.join() === "Practitioner", "only owner installed");
    await seed(db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "pr-1" } },
      { scope: "private", resource: { resourceType: "Practitioner", id: "pr-2" } },
    ]);
    for (const method of ["GET", "POST"] as const) {
      for (const id of ["pr-1", "pr-2", "missing"]) {
        const result = await req("Practitioner/" + id + "/*", [], publicGrant, method);
        assert(result.status === 200 && idsOf(result.body).join() === (id === "pr-1" ? id : ""), "wildcard owner visibility");
      }
    }
  } else if (mode === "minimal") {
    // Verify CapabilityStatement reflects minimal build-up without Stoke custom params
    const devCap = cap.rest[0].resource.find((r) => r.type === "Device")!;
    const taskCap = cap.rest[0].resource.find((r) => r.type === "Task")!;
    assert(devCap.searchParam.some((p) => p.name === "manufacturer"), "Device.manufacturer advertised");
    assert(devCap.searchParam.some((p) => p.name === "patient"), "Device.patient advertised");
    assert(!taskCap.searchParam.some((p) => p.name === "status"), "Task.status not advertised in minimal");
    assert(!taskCap.searchParam.some((p) => p.name === "summary"), "Stoke custom Task.summary not advertised");
    assert(
      JSON.stringify(practitionerCompartmentTypes) === JSON.stringify(["List", "Practitioner"]),
      "Practitioner compartment narrowed dynamically to complete types: " + JSON.stringify(practitionerCompartmentTypes)
    );

    await seed(db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "pr-1", name: [{ family: "Nolan" }] } },
      { scope: "public", resource: { resourceType: "Patient", id: "pat-1", name: [{ family: "Rivera" }], birthDate: "1985-04-10", gender: "female" } },
      { scope: "public", resource: { resourceType: "Patient", id: "pat-2", name: [{ family: "Stone" }], birthDate: "1992-08-20", gender: "male" } },
      { scope: "private", resource: { resourceType: "Patient", id: "pat-hid", name: [{ family: "Rivera" }], birthDate: "1985-04-10", gender: "female" } },
      { scope: "public", resource: { resourceType: "Device", id: "dev-1", manufacturer: "Acme", patient: { reference: "Patient/pat-1" } } },
      { scope: "public", resource: { resourceType: "Device", id: "dev-other", manufacturer: "OtherCorp", patient: { reference: "Patient/pat-2" } } },
      { scope: "private", resource: { resourceType: "Device", id: "dev-hid", manufacturer: "Acme", patient: { reference: "Patient/pat-hid" } } },
      {
        scope: "public",
        resource: {
          resourceType: "List",
          id: "list-1",
          status: "current",
          mode: "working",
          source: { reference: "Practitioner/pr-1" },
          entry: [
            { item: { reference: "Patient/pat-1" } },
            { item: { reference: "Patient/pat-2" }, deleted: true },
            { item: { reference: "Patient/pat-hid" } },
          ],
        },
      },
      { scope: "public", resource: { resourceType: "Task", id: "t-1", status: "requested", intent: "order" } },
    ]);

    // Live transaction write on minimal build
    await transaction(
      db,
      { scope: "public", actor: "editor" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Device/dev-2" },
            resource: { resourceType: "Device", id: "dev-2", manufacturer: "Acme", patient: { reference: "Patient/pat-2" } },
          },
        ],
      }
    );
    await verifyIndex(db);

    // Match, nonmatch, hidden RLS, counts & continuation page 1 -> page 2 (GET & POST)
    const p1 = await req("Device", [["manufacturer", "Acme"], ["_sort", "_id"], ["_count", "1"]]);
    assert(p1.status === 200 && p1.body.total === 2, "minimal Device public total=2");
    assert(JSON.stringify(idsOf(p1.body)) === JSON.stringify(["dev-1"]), "minimal Device page 1=[dev-1]");
    const nextLink = p1.body.link.find((l: any) => l.relation === "next")?.url;
    assert(nextLink, "minimal Device page 1 has next link");
    const p2 = await followNext(nextLink);
    assert(p2.status === 200 && JSON.stringify(idsOf(p2.body)) === JSON.stringify(["dev-2"]), "minimal Device page 2=[dev-2]");
    const postCheck = await req("Device", [["manufacturer", "Acme"], ["_sort", "_id"]], publicGrant, "POST");
    assert(postCheck.status === 200 && JSON.stringify(idsOf(postCheck.body)) === JSON.stringify(["dev-1", "dev-2"]), "minimal POST parity");
    const allDev = await req("Device", [["manufacturer", "Acme"], ["_sort", "_id"]], allGrant);
    assert(allDev.body.total === 3 && JSON.stringify(idsOf(allDev.body)) === JSON.stringify(["dev-1", "dev-2", "dev-hid"]), "minimal RLS hidden match");

    // Chain, include, _list, sorting, compartment & workbench guards
    const chainPub = await req("Device", [["patient:Patient.name", "Rivera"], ["_sort", "_id"]]);
    assert(JSON.stringify(idsOf(chainPub.body)) === JSON.stringify(["dev-1"]), "minimal chain public=[dev-1]");
    const chainAll = await req("Device", [["patient:Patient.name", "Rivera"], ["_sort", "_id"]], allGrant);
    assert(JSON.stringify(idsOf(chainAll.body)) === JSON.stringify(["dev-1", "dev-hid"]), "minimal chain all=[dev-1,dev-hid]");
    const inc = await req("Device", [["_id", "dev-1"], ["_include", "Device:patient:Patient"]]);
    assert(inc.body.entry.some((e: any) => e.resource.resourceType === "Patient" && e.resource.id === "pat-1"), "minimal _include returns pat-1");
    const listRes = await req("Patient", [["_list", "list-1"], ["_sort", "_id"]]);
    assert(JSON.stringify(idsOf(listRes.body)) === JSON.stringify(["pat-1"]), "minimal _list excludes deleted & hidden");
    const sortPat = await req("Patient", [["_sort", "birthdate,_id"]]);
    assert(JSON.stringify(idsOf(sortPat.body)) === JSON.stringify(["pat-1", "pat-2"]), "minimal sort birthdate");

    // Compartment: List works, omitted Appointment returns 400 (not silent 0)
    const compList = await req("Practitioner/pr-1/List");
    assert(compList.status === 200 && JSON.stringify(idsOf(compList.body)) === JSON.stringify(["list-1"]), "minimal Practitioner/List works");
    const compAppt = await req("Practitioner/pr-1/Appointment");
    assert(compAppt.status === 400, "minimal Practitioner/Appointment rejected 400");

    // Uninstalled Task param & uninstalled workbench sort cleanly return 400
    assert((await req("Task", [["status", "requested"]])).status === 400, "uninstalled Task.status returns 400");
    assert((await req("Task/$or", [["branch", "Task?_id=t-1"], ["_sort", "modified"]])).status === 400, "uninstalled workbench sort returns 400");
    assert((await req("Task/$or", [["branch", "Task?_id=t-1"], ["_sort", "-_lastUpdated"]])).status === 200, "minimal workbench _lastUpdated sort returns 200");

    // Stale generation -> 503 -> rebuildGeneration -> verifyIndex -> 200
    await db`update index_build set definition=${defaultGen}`;
    assert((await req("Device", [["manufacturer", "Acme"]])).status === 503, "minimal stale generation returns 503");
    const rebuilt = await rebuildGeneration(db);
    assert(rebuilt.generation === generation, "minimal rebuild restores candidate generation");
    await verifyIndex(db);
    const afterRebuild = await req("Device", [["manufacturer", "Acme"], ["_sort", "_id"]]);
    assert(afterRebuild.status === 200 && JSON.stringify(idsOf(afterRebuild.body)) === JSON.stringify(["dev-1", "dev-2"]), "minimal search recovers 200 after rebuild");
    console.log("PROFILE_MINIMAL_OK:" + generation);
  } else {
    // Broad profile (configs/broad.json: 1,531 core assignments, custom: false, Practitioner.address-* excluded)
    const pracCap = cap.rest[0].resource.find((r) => r.type === "Practitioner")!;
    const obsCap = cap.rest[0].resource.find((r) => r.type === "Observation")!;
    const taskCap = cap.rest[0].resource.find((r) => r.type === "Task")!;
    assert(!pracCap.searchParam.some((p) => p.name === "address-city"), "Practitioner.address-city excluded in broad");
    assert(obsCap.searchParam.some((p) => p.name === "code-value-concept"), "Observation.code-value-concept advertised in broad");
    assert(!taskCap.searchParam.some((p) => p.name === "summary"), "Stoke custom Task.summary excluded when custom=false");
    assert(practitionerCompartmentTypes.length === 10, "broad retains all 10 verified Practitioner compartment types");

    await seed(db, [
      { scope: "public", resource: { resourceType: "Patient", id: "pat-1", name: [{ family: "Garcia" }], birthDate: "1980-01-15", deceasedBoolean: true } },
      { scope: "public", resource: { resourceType: "Patient", id: "pat-nonmatch", name: [{ family: "Chen" }], birthDate: "1995-03-02", deceasedBoolean: false } },
      { scope: "private", resource: { resourceType: "Patient", id: "pat-hid", name: [{ family: "Garcia" }], birthDate: "1982-05-11", deceasedBoolean: true } },
      { scope: "public", resource: { resourceType: "Device", id: "dev-1", manufacturer: "BroadMed" } },
      { scope: "public", resource: { resourceType: "Device", id: "dev-2", manufacturer: "OtherMed" } },
      { scope: "private", resource: { resourceType: "Device", id: "dev-hid", manufacturer: "BroadMed" } },
      {
        scope: "public",
        resource: {
          resourceType: "Observation",
          id: "obs-1",
          status: "final",
          code: { coding: [{ system: "http://loinc.org", code: "72166-2" }] },
          valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "266919005" }] },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Observation",
          id: "obs-nonmatch",
          status: "final",
          code: { coding: [{ system: "http://loinc.org", code: "72166-2" }] },
          valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "999999" }] },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Observation",
          id: "obs-hid",
          status: "final",
          code: { coding: [{ system: "http://loinc.org", code: "72166-2" }] },
          valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "266919005" }] },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Library",
          id: "lib-v1",
          url: "http://example.org/Library/broad",
          version: "1.2",
          status: "active",
          type: { coding: [{ code: "logic-library" }] },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Library",
          id: "lib-v2",
          url: "http://example.org/Library/broad",
          version: "2.0",
          status: "active",
          type: { coding: [{ code: "logic-library" }] },
        },
      },
    ]);

    // Live transaction write on broad profile
    await transaction(
      db,
      { scope: "public", actor: "editor" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Patient/pat-2" },
            resource: { resourceType: "Patient", id: "pat-2", name: [{ family: "Garcia" }], birthDate: "1988-09-09", deceasedBoolean: false },
          },
        ],
      }
    );
    await verifyIndex(db);

    // Continuation paging + RLS + GET/POST on broad Patient
    const p1 = await req("Patient", [["name", "Garcia"], ["_sort", "_id"], ["_count", "1"]]);
    assert(p1.status === 200 && p1.body.total === 2 && JSON.stringify(idsOf(p1.body)) === JSON.stringify(["pat-1"]), "broad Patient page 1");
    const p2 = await followNext(p1.body.link.find((l: any) => l.relation === "next").url);
    assert(p2.status === 200 && JSON.stringify(idsOf(p2.body)) === JSON.stringify(["pat-2"]), "broad Patient page 2");
    const patAll = await req("Patient", [["name", "Garcia"], ["_sort", "_id"]], allGrant);
    assert(patAll.body.total === 3 && JSON.stringify(idsOf(patAll.body)) === JSON.stringify(["pat-1", "pat-2", "pat-hid"]), "broad Patient RLS");
    const dec = await req("Patient", [["deceased", "true"], ["_sort", "_id"]]);
    assert(JSON.stringify(idsOf(dec.body)) === JSON.stringify(["pat-1"]), "broad Patient.deceased=true");

    // Broad composite, canonical definition version, and Device.manufacturer GET/POST
    const obsPub = await req("Observation", [["code-value-concept", "72166-2$266919005"], ["_sort", "_id"]]);
    assert(obsPub.status === 200 && JSON.stringify(idsOf(obsPub.body)) === JSON.stringify(["obs-1"]), "broad Observation composite public");
    const obsAll = await req("Observation", [["code-value-concept", "72166-2$266919005"], ["_sort", "_id"]], allGrant);
    assert(obsAll.body.total === 2 && JSON.stringify(idsOf(obsAll.body)) === JSON.stringify(["obs-1", "obs-hid"]), "broad Observation composite RLS");
    const lib = await req("Library", [["url:below", "http://example.org/Library/broad|1"]]);
    assert(lib.status === 200 && JSON.stringify(idsOf(lib.body)) === JSON.stringify(["lib-v1"]), "broad Library canonical url:below");
    const devPost = await req("Device", [["manufacturer", "BroadMed"]], publicGrant, "POST");
    assert(devPost.status === 200 && JSON.stringify(idsOf(devPost.body)) === JSON.stringify(["dev-1"]), "broad Device POST");

    // Excluded / blocked / custom-off rejections
    assert((await req("Practitioner", [["address-city", "Boston"]])).status === 400, "excluded Practitioner.address-city returns 400");
    assert((await req("Practitioner", [["telecom", "555-0100"]])).status === 400, "excluded Practitioner.telecom returns 400");
    assert((await req("ChargeItem", [["price-override", "5"]])).status === 400, "blocked ChargeItem.price-override returns 400");
    assert((await req("Task", [["summary", "hello"]])).status === 400, "custom-off Task.summary returns 400");

    // Stale generation -> 503 -> rebuildGeneration -> verifyIndex -> 200
    await db`update index_build set definition=${defaultGen}`;
    assert((await req("Patient", [["name", "Garcia"]])).status === 503, "broad stale generation returns 503");
    const rebuilt = await rebuildGeneration(db);
    assert(rebuilt.generation === generation, "broad rebuild restores candidate generation");
    await verifyIndex(db);
    const afterRebuild = await req("Patient", [["name", "Garcia"], ["_sort", "_id"]]);
    assert(afterRebuild.status === 200 && JSON.stringify(idsOf(afterRebuild.body)) === JSON.stringify(["pat-1", "pat-2"]), "broad search recovers 200 after rebuild");
    console.log("PROFILE_BROAD_OK:" + generation);
  }
} finally {
  await db.close();
  await admin.unsafe("drop database if exists " + dbName + " with (force)");
  await admin.close();
}
