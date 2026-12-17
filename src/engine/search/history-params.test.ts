import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { extract, indexTermsWithPresence, preCatalogGeneration } from "../metadata";
import { rebuildGeneration } from "../generations";
import { Engine, initialize, seed, type Access } from "../store";
import { transaction } from "../commit";

const dsn = process.env.ENGINE_TEST_DB;

describe("R4-105 Task & Composition history extraction (unit)", () => {
  test("extracts Task period, encounter, and Patient-only Task.for (incl. versioned, contained, typed logical)", () => {
    const tPat = {
      resourceType: "Task",
      status: "in-progress",
      intent: "order",
      for: { reference: "Patient/p-1/_history/2" },
      encounter: { reference: "Encounter/e-1" },
      executionPeriod: { start: "2026-09-14T09:00:00-05:00", end: "2026-09-18T17:00:00-05:00" },
    };
    const termsPat = extract(tPat);
    expect(termsPat).toEqual(
      expect.arrayContaining([
        { code: "patient", type: "reference", value: "Patient/p-1/_history/2" },
        { code: "subject", type: "reference", value: "Patient/p-1/_history/2" },
        { code: "encounter", type: "reference", value: "Encounter/e-1" },
        { code: "period", type: "date", value: "2026-09-14T09:00:00-05:00/2026-09-18T17:00:00-05:00" },
      ])
    );

    // Non-Patient Task.for must NOT emit patient (only subject)
    const tGroup = {
      resourceType: "Task",
      status: "requested",
      intent: "order",
      for: { reference: "Group/wg-fhiri" },
    };
    const termsGroup = extract(tGroup);
    expect(termsGroup.filter((t) => t.code === "patient")).toEqual([]);
    expect(termsGroup.filter((t) => t.code === "subject")).toEqual([
      { code: "subject", type: "reference", value: "Group/wg-fhiri" },
    ]);

    // Contained Patient and identifier-only Reference with type="Patient" emit patient
    const tContained = {
      resourceType: "Task",
      status: "requested",
      intent: "order",
      contained: [{ resourceType: "Patient", id: "c-pat" }],
      for: { reference: "#c-pat" },
    };
    expect(extract(tContained).filter((t) => t.code === "patient")).toEqual([
      { code: "patient", type: "reference", value: "#c-pat" },
    ]);

    const tLogicalPat = {
      resourceType: "Task",
      status: "requested",
      intent: "order",
      for: { type: "Patient", identifier: { system: "urn:mrn", value: "MRN-99" } },
    };
    const logicalOut = indexTermsWithPresence(tLogicalPat);
    expect(logicalOut.extras).toEqual(
      expect.arrayContaining([{ code: "@ref-id:patient", type: "token", system: "urn:mrn", value: "MRN-99" }])
    );
  });

  test("extracts Composition period and multi-entry relatesTo (related-id and related-ref without singleton 'as' error)", () => {
    const comp = {
      resourceType: "Composition",
      status: "final",
      type: { text: "meeting-minutes" },
      date: "2026-09-18T12:00:00Z",
      author: [{ reference: "Practitioner/p1" }],
      title: "WGM Minutes",
      event: [
        { period: { start: "2026-09-14T14:00:00Z", end: "2026-09-14T15:30:00Z" } },
        { period: { start: "2026-09-15T14:00:00Z" } },
      ],
      relatesTo: [
        { code: "replaces", targetIdentifier: { system: "urn:doc", value: "DOC-100" } },
        { code: "transforms", targetIdentifier: { system: "urn:doc-sys-only" } },
        { code: "appends", targetReference: { reference: "Composition/c-prev/_history/1" } },
        { code: "signs", targetReference: { reference: "Composition/c-base" } },
      ],
    };
    const { terms, systemTokens } = indexTermsWithPresence(comp);
    expect(terms).toEqual(
      expect.arrayContaining([
        { code: "period", type: "date", value: "2026-09-14T14:00:00Z/2026-09-14T15:30:00Z" },
        { code: "period", type: "date", value: "2026-09-15T14:00:00Z/" },
        { code: "related-id", type: "token", system: "urn:doc", value: "DOC-100" },
        { code: "related-ref", type: "reference", value: "Composition/c-prev/_history/1" },
        { code: "related-ref", type: "reference", value: "Composition/c-base" },
      ])
    );
    expect(systemTokens).toEqual(
      expect.arrayContaining([{ code: "@system", type: "token", value: "related-id", system: "urn:doc-sys-only" }])
    );
  });
});

describe.skipIf(!dsn)("R4-105 Issue & Page History HTTP, Meeting Boundaries, Linked Versions & RLS (PG16)", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const pub: Access = { actor: "hist-pub", epoch: "1", scopes: ["public"] };
  const priv: Access = { actor: "hist-priv", epoch: "1", scopes: ["public", "private"] };
  const del: Access = {
    actor: "hist-del",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Composition/c-priv", "Task/t-priv"],
  };

  async function req(grant: Access, path: string, init?: RequestInit) {
    const res = await engine.handle(new Request(base + path, init), grant);
    return { status: res.status, body: (await res.json()) as any };
  }

  async function postForm(grant: Access, type: string, params: Record<string, string>) {
    return req(grant, `/${type}/_search`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });
  }

  const ids = (b: any) => (b.entry ?? []).map((e: any) => e.resource.id);

  beforeAll(async () => {
    const admin = new SQL(dsn!);
    dbName = "r4_105_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await admin.unsafe(`create database ${dbName}`);
    await admin.close();
    const u = new URL(dsn!);
    u.pathname = "/" + dbName;
    db = new SQL(u.toString());
    await initialize(db);
    engine = new Engine(db, base);

    await seed(db, [
      { scope: "public", resource: { resourceType: "Patient", id: "pat-1", name: [{ family: "Rivera" }] } },
      { scope: "private", resource: { resourceType: "Patient", id: "pat-priv", name: [{ family: "SecretPat" }] } },
      { scope: "public", resource: { resourceType: "Encounter", id: "enc-1", status: "finished", class: { code: "AMB" } } },
      { scope: "public", resource: { resourceType: "Group", id: "grp-1", type: "practitioner", actual: true, name: "FHIR-I" } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "prac-1", name: [{ family: "Chair" }] } },
      // Versioned Composition base (create v1, then update to v2 so linked v1 version is tested)
      {
        scope: "public",
        resource: {
          resourceType: "Composition",
          id: "c-base",
          status: "preliminary",
          type: { text: "minutes" },
          date: "2026-09-01T10:00:00Z",
          author: [{ reference: "Practitioner/prac-1" }],
          title: "Sept 1 Draft Minutes",
          event: [{ period: { start: "2026-09-01T14:00:00Z", end: "2026-09-01T15:00:00Z" } }],
        },
      },
      // Composition referencing v1 of c-base + multi-entry relatesTo (Identifier + Reference) + WGM meeting period with TZ offset
      {
        scope: "public",
        resource: {
          resourceType: "Composition",
          id: "c-wgm",
          status: "final",
          type: { text: "minutes" },
          date: "2026-09-18T18:00:00Z",
          author: [{ reference: "Practitioner/prac-1" }],
          title: "WGM Q3 Monday Minutes",
          event: [
            { period: { start: "2026-09-14T09:00:00-05:00", end: "2026-09-14T10:30:00-05:00" } },
          ],
          relatesTo: [
            {
              code: "replaces",
              targetIdentifier: {
                type: { coding: [{ system: "urn:idtype", code: "CONF", display: "Confluence Page" }] },
                system: "urn:confluence",
                value: "cf-513542178",
              },
            },
            { code: "appends", targetReference: { reference: "Composition/c-base/_history/1" } },
          ],
        },
      },
      // Composition with open-end ongoing meeting series period
      {
        scope: "public",
        resource: {
          resourceType: "Composition",
          id: "c-ongoing",
          status: "final",
          type: { text: "minutes" },
          date: "2026-10-01T12:00:00Z",
          author: [{ reference: "Practitioner/prac-1" }],
          title: "Ongoing Fall Calls",
          event: [{ period: { start: "2026-10-01T00:00:00Z" } }],
          relatesTo: [{ code: "appends", targetReference: { reference: "Composition/c-base" } }],
        },
      },
      // Private Composition with overlapping meeting period and private link
      {
        scope: "private",
        resource: {
          resourceType: "Composition",
          id: "c-priv",
          status: "final",
          type: { text: "minutes" },
          date: "2026-09-14T15:00:00Z",
          author: [{ reference: "Practitioner/prac-1" }],
          title: "Private Executive Session",
          event: [{ period: { start: "2026-09-14T14:00:00Z", end: "2026-09-14T15:30:00Z" } }],
          relatesTo: [
            { code: "replaces", targetIdentifier: { system: "urn:confluence", value: "cf-513542178" } },
            { code: "appends", targetReference: { reference: "Composition/c-base/_history/1" } },
          ],
        },
      },
      // Public Tasks: one for Patient + Encounter + closed Period; one for Group + open-start Period
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-pat",
          status: "in-progress",
          intent: "order",
          for: { reference: "Patient/pat-1" },
          encounter: { reference: "Encounter/enc-1", identifier: { system: "urn:enc", value: "ENC-42" } },
          executionPeriod: { start: "2026-09-14T14:00:00Z", end: "2026-09-18T22:00:00Z" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-grp",
          status: "requested",
          intent: "order",
          for: { reference: "Group/grp-1" },
          executionPeriod: { end: "2026-09-10T23:59:59Z" },
        },
      },
      // Private Task pointing to private Patient + same Encounter + overlapping Period
      {
        scope: "private",
        resource: {
          resourceType: "Task",
          id: "t-priv",
          status: "in-progress",
          intent: "order",
          for: { reference: "Patient/pat-priv" },
          encounter: { reference: "Encounter/enc-1" },
          executionPeriod: { start: "2026-09-14T14:00:00Z", end: "2026-09-18T22:00:00Z" },
        },
      },
    ]);

    // Update c-base to v2 so c-wgm's versioned link to Composition/c-base/_history/1 points to historical v1
    await transaction(
      db,
      { actor: "hist-writer", scope: "public" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Composition/c-base" },
            resource: {
              resourceType: "Composition",
              id: "c-base",
              status: "final",
              type: { text: "minutes" },
              date: "2026-09-02T10:00:00Z",
              author: [{ reference: "Practitioner/prac-1" }],
              title: "Sept 1 Final Approved Minutes",
              event: [{ period: { start: "2026-09-01T14:00:00Z", end: "2026-09-01T15:00:00Z" } }],
            },
          },
        ],
      }
    );
  });

  afterAll(async () => {
    await db?.close();
    if (dbName) {
      const admin = new SQL(dsn!);
      await admin.unsafe(`drop database if exists ${dbName} with (force)`);
      await admin.close();
    }
  });

  test("Task period, encounter, and patient support Period prefixes, chains, includes, GET/POST, and RLS", async () => {
    // Task.patient matches Patient/pat-1 and NEVER matches Group/grp-1
    const rPat = await req(pub, "/Task?patient=Patient/pat-1&_total=accurate");
    expect(rPat.status).toBe(200);
    expect(ids(rPat.body)).toEqual(["t-pat"]);
    expect(rPat.body.total).toBe(1);

    const rPatPost = await postForm(pub, "Task", { patient: "pat-1", _total: "accurate" });
    expect(ids(rPatPost.body)).toEqual(["t-pat"]);

    expect(ids((await req(pub, "/Task?patient:missing=true")).body)).toEqual(["t-grp"]);
    expect(ids((await req(pub, "/Task?patient:missing=false")).body)).toEqual(["t-pat"]);

    // Task.encounter with :identifier and _include
    const rEnc = await req(pub, "/Task?encounter=Encounter/enc-1&_include=Task:encounter&_total=accurate");
    expect(rEnc.status).toBe(200);
    expect(rEnc.body.total).toBe(1);
    expect(rEnc.body.entry.map((e: any) => `${e.resource.resourceType}/${e.resource.id}`)).toEqual([
      "Task/t-pat",
      "Encounter/enc-1",
    ]);
    expect(ids((await req(pub, "/Task?encounter:identifier=urn:enc|ENC-42")).body)).toEqual(["t-pat"]);

    // Task.period: closed vs open-start intervals across ge/le/sa/eb/eq
    expect(ids((await req(pub, "/Task?period=ge2026-09-14&_sort=_id")).body)).toEqual(["t-pat"]);
    expect(ids((await req(pub, "/Task?period=le2026-09-10&_sort=_id")).body)).toEqual(["t-grp"]);
    expect(ids((await req(pub, "/Task?period=sa2026-09-10&_sort=_id")).body)).toEqual(["t-pat"]);
    expect(ids((await req(pub, "/Task?period=eb2026-09-14&_sort=_id")).body)).toEqual(["t-grp"]);
    // Open-start t-grp ends 2026-09-10, so lt2020 matches t-grp (starts at -infinity)!
    expect(ids((await req(pub, "/Task?period=lt2020-01-01")).body)).toEqual(["t-grp"]);

    // Private Task hidden from public, visible to priv & del
    expect(ids((await req(pub, "/Task?patient=Patient/pat-priv")).body)).toEqual([]);
    expect(ids((await req(priv, "/Task?encounter=Encounter/enc-1&_sort=_id")).body)).toEqual(["t-pat", "t-priv"]);
    expect(ids((await req(del, "/Task?period=ge2026-09-14&_sort=_id")).body)).toEqual(["t-pat", "t-priv"]);
  });

  test("Composition period (meeting boundaries), related-id, and related-ref (linked versions + includes) work with RLS", async () => {
    // Meeting boundary with -05:00 offset: 09:00-05:00 == 14:00Z .. 15:30Z
    expect(ids((await req(pub, "/Composition?period=eq2026-09-14")).body)).toEqual(["c-wgm"]);
    expect(ids((await req(pub, "/Composition?period=ge2026-09-14T15:00:00Z&period=le2026-09-14T14:30:00Z")).body)).toEqual([
      "c-wgm",
    ]);
    expect(ids((await req(pub, "/Composition?period=sa2026-09-14T15:30:00Z")).body)).toEqual(["c-ongoing"]);
    expect(ids((await req(pub, "/Composition?period=eb2026-09-14T14:00:00Z")).body)).toEqual(["c-base"]);
    // Open-end c-ongoing extends to +infinity
    expect(ids((await req(pub, "/Composition?period=gt2030-01-01")).body)).toEqual(["c-ongoing"]);

    // related-id: exact, :of-type, :text, GET & POST
    expect(ids((await req(pub, "/Composition?related-id=urn:confluence|cf-513542178")).body)).toEqual(["c-wgm"]);
    expect(ids((await postForm(pub, "Composition", { "related-id": "cf-513542178" })).body)).toEqual(["c-wgm"]);
    expect(ids((await req(pub, "/Composition?related-id:of-type=urn:idtype|CONF|cf-513542178")).body)).toEqual([
      "c-wgm",
    ]);
    expect(ids((await req(pub, "/Composition?related-id:text=Confluence")).body)).toEqual(["c-wgm"]);

    // related-ref: matches linked version, supports forward chain, _include (returns historical v1!), _revinclude
    expect(ids((await req(pub, "/Composition?related-ref=Composition/c-base/_history/1")).body)).toEqual(["c-wgm"]);
    expect(ids((await req(pub, "/Composition?related-ref=Composition/c-base&_sort=_id")).body)).toEqual([
      "c-ongoing",
      "c-wgm",
    ]);
    // Forward chain against linked versioned Composition evaluates current target (R4-002) with warning outcome
    const rChainCur = await req(pub, "/Composition?related-ref.title=Sept%201%20Final&_sort=_id");
    expect(rChainCur.status).toBe(200);
    expect(rChainCur.body.entry.filter((e: any) => e.search?.mode === "match").map((e: any) => e.resource.id)).toEqual([
      "c-ongoing",
      "c-wgm",
    ]);
    expect(rChainCur.body.entry.some((e: any) => e.resource.resourceType === "OperationOutcome")).toBe(true);
    // _include=Composition:related-ref returns historical v1 of c-base
    const rInc = await req(pub, "/Composition?related-id=cf-513542178&_include=Composition:related-ref");
    expect(rInc.status).toBe(200);
    const incComp = rInc.body.entry.find((e: any) => e.search?.mode === "include")?.resource;
    expect(incComp?.id).toBe("c-base");
    expect(incComp?.meta?.versionId).toBe("1");
    expect(incComp?.title).toBe("Sept 1 Draft Minutes");

    // _revinclude=Composition:related-ref from c-base (at v2) finds unversioned c-ongoing (never c-priv or stale v1-only link)
    const rRev = await req(pub, "/Composition?_id=c-base&_revinclude=Composition:related-ref");
    expect(rRev.body.entry.map((e: any) => e.resource.id)).toEqual(["c-base", "c-ongoing"]);

    // _filter + pagination + RLS
    const rPriv = await req(
      priv,
      `/Composition?_filter=${encodeURIComponent('related-id eq "urn:confluence|cf-513542178"')}&_sort=_id&_count=1&_total=accurate`
    );
    expect(rPriv.body.total).toBe(2);
    expect(ids(rPriv.body)).toEqual(["c-priv"]);
    const nextUrl = rPriv.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeTruthy();
    const rPage2 = await req(priv, nextUrl.slice(base.length));
    expect(ids(rPage2.body)).toEqual(["c-wgm"]);

    // Stale generation refuses with 503 until rebuildGeneration backfills
    await db`update index_build set definition=${preCatalogGeneration}`;
    expect((await req(pub, "/Composition?related-id=cf-513542178")).status).toBe(503);
    await rebuildGeneration(db);
    expect(ids((await req(pub, "/Composition?related-id=cf-513542178")).body)).toEqual(["c-wgm"]);
  });
});
