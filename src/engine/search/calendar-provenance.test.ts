import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { extract } from "../metadata";
import { Engine, initialize, seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;

describe("R4-107 Appointment & Provenance extraction (unit)", () => {
  test("extracts Appointment practitioner/location strictly by target type plus service-type", () => {
    const appt = {
      resourceType: "Appointment",
      status: "booked",
      serviceType: [{ coding: [{ system: "urn:svc", code: "wgm", display: "Working Group Call" }] }],
      start: "2026-09-14T14:00:00Z",
      end: "2026-09-14T15:30:00Z",
      participant: [
        { actor: { reference: "Practitioner/p-chair" }, status: "accepted" },
        { actor: { reference: "Location/room-ballroom" }, status: "accepted" },
        { actor: { reference: "Group/wg-fhiri" }, status: "accepted" },
      ],
    };
    const terms = extract(appt);
    expect(terms.filter((t) => t.code === "practitioner")).toEqual([
      { code: "practitioner", type: "reference", value: "Practitioner/p-chair" },
    ]);
    expect(terms.filter((t) => t.code === "location")).toEqual([
      { code: "location", type: "reference", value: "Location/room-ballroom" },
    ]);
    expect(terms.filter((t) => t.code === "actor").map((t) => t.value).sort()).toEqual([
      "Group/wg-fhiri",
      "Location/room-ballroom",
      "Practitioner/p-chair",
    ]);
    expect(terms.filter((t) => t.code === "service-type")).toEqual([
      { code: "service-type", type: "token", system: "urn:svc", value: "wgm" },
    ]);
  });

  test("extracts Provenance when (occurredDateTime only), location, and signature-type", () => {
    const provDt = {
      resourceType: "Provenance",
      target: [{ reference: "Task/t-1" }],
      occurredDateTime: "2026-09-14T15:00:00-05:00",
      recorded: "2026-09-14T20:05:00Z",
      location: { reference: "Location/room-ballroom" },
      agent: [{ who: { reference: "Practitioner/p-chair" } }],
      signature: [
        {
          type: [{ system: "urn:iso-astm:E1762-95:2013", code: "1.2.840.10065.1.12.1.1", display: "Author's Signature" }],
          when: "2026-09-14T20:05:00Z",
          who: { reference: "Practitioner/p-chair" },
        },
      ],
    };
    expect(extract(provDt)).toEqual(
      expect.arrayContaining([
        { code: "when", type: "date", value: "2026-09-14T15:00:00-05:00" },
        { code: "location", type: "reference", value: "Location/room-ballroom" },
        {
          code: "signature-type",
          type: "token",
          system: "urn:iso-astm:E1762-95:2013",
          value: "1.2.840.10065.1.12.1.1",
        },
      ])
    );

    // Provenance.when is strictly (Provenance.occurred as dateTime); occurredPeriod does not emit `when`.
    const provPeriod = {
      resourceType: "Provenance",
      target: [{ reference: "Task/t-1" }],
      occurredPeriod: { start: "2026-09-14", end: "2026-09-15" },
      recorded: "2026-09-15T20:05:00Z",
      agent: [{ who: { reference: "Practitioner/p-chair" } }],
    };
    expect(extract(provPeriod).filter((t) => t.code === "when")).toEqual([]);
  });
});

describe.skipIf(!dsn)("R4-107 Calendar & Provenance HTTP, Sealed Records & RLS (PG16)", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const pub: Access = { actor: "cal-pub", epoch: "1", scopes: ["public"] };
  const priv: Access = { actor: "cal-priv", epoch: "1", scopes: ["public", "private"] };
  const del: Access = {
    actor: "cal-del",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Appointment/appt-sealed", "Provenance/prov-sealed"],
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
    dbName = "r4_107_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await admin.unsafe(`create database ${dbName}`);
    await admin.close();
    const u = new URL(dsn!);
    u.pathname = "/" + dbName;
    db = new SQL(u.toString());
    await initialize(db);
    engine = new Engine(db, base);

    await seed(db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "p-chair", name: [{ family: "Bender" }] } },
      { scope: "public", resource: { resourceType: "Location", id: "loc-zoom", name: "Zoom Room A" } },
      { scope: "private", resource: { resourceType: "Location", id: "loc-sealed", name: "Boardroom Sealed" } },
      { scope: "public", resource: { resourceType: "Group", id: "wg-fhiri", type: "practitioner", actual: true, name: "FHIR-I" } },
      { scope: "public", resource: { resourceType: "Task", id: "t-1", status: "completed", intent: "order" } },
      // Public calendar appointment
      {
        scope: "public",
        resource: {
          resourceType: "Appointment",
          id: "appt-pub",
          status: "booked",
          serviceType: [{ coding: [{ system: "urn:hl7:svc", code: "wg-call", display: "Weekly WG Call" }] }],
          start: "2026-09-14T15:00:00Z",
          end: "2026-09-14T16:00:00Z",
          participant: [
            { actor: { reference: "Practitioner/p-chair", identifier: { system: "urn:staff", value: "CHAIR-1" } }, status: "accepted" },
            { actor: { reference: "Location/loc-zoom", identifier: { system: "urn:room", value: "ZOOM-A" } }, status: "accepted" },
            { actor: { reference: "Group/wg-fhiri" }, status: "accepted" },
          ],
        },
      },
      // Sealed/restricted calendar record (private scope)
      {
        scope: "private",
        resource: {
          resourceType: "Appointment",
          id: "appt-sealed",
          status: "booked",
          serviceType: [{ coding: [{ system: "urn:hl7:svc", code: "exec-review", display: "Executive Sealed Review" }] }],
          start: "2026-09-14T17:00:00Z",
          end: "2026-09-14T18:00:00Z",
          participant: [
            { actor: { reference: "Practitioner/p-chair" }, status: "accepted" },
            { actor: { reference: "Location/loc-sealed" }, status: "accepted" },
          ],
        },
      },
      // Public Provenance with occurredDateTime
      {
        scope: "public",
        resource: {
          resourceType: "Provenance",
          id: "prov-pub",
          target: [{ reference: "Task/t-1" }],
          occurredDateTime: "2026-09-14T10:30:00-05:00", // 15:30:00Z
          recorded: "2026-09-14T15:35:00Z",
          location: { reference: "Location/loc-zoom", identifier: { system: "urn:room", value: "ZOOM-A" } },
          agent: [{ who: { reference: "Practitioner/p-chair" } }],
          signature: [
            {
              type: [{ system: "urn:sig", code: "author", display: "Author Approval" }],
              when: "2026-09-14T15:35:00Z",
              who: { reference: "Practitioner/p-chair" },
            },
          ],
        },
      },
      // Sealed Provenance (private scope)
      {
        scope: "private",
        resource: {
          resourceType: "Provenance",
          id: "prov-sealed",
          target: [{ reference: "Task/t-1" }],
          occurredDateTime: "2026-09-14T17:30:00Z",
          recorded: "2026-09-14T17:35:00Z",
          location: { reference: "Location/loc-sealed" },
          agent: [{ who: { reference: "Practitioner/p-chair" } }],
          signature: [
            {
              type: [{ system: "urn:sig", code: "co-sign", display: "Board Co-Sign" }],
              when: "2026-09-14T17:35:00Z",
              who: { reference: "Practitioner/p-chair" },
            },
          ],
        },
      },
    ]);
  });

  afterAll(async () => {
    await db?.close();
    if (dbName) {
      const admin = new SQL(dsn!);
      await admin.unsafe(`drop database if exists ${dbName} with (force)`);
      await admin.close();
    }
  });

  test("Appointment practitioner, location, and service-type support chains, includes, GET/POST, and sealed-record RLS", async () => {
    expect(ids((await req(pub, "/Appointment?practitioner=Practitioner/p-chair&_total=accurate")).body)).toEqual(["appt-pub"]);
    expect(ids((await postForm(pub, "Appointment", { practitioner: "p-chair" })).body)).toEqual(["appt-pub"]);
    expect(ids((await req(pub, "/Appointment?practitioner.family=Bender")).body)).toEqual(["appt-pub"]);
    expect(ids((await req(pub, "/Appointment?practitioner:identifier=urn:staff|CHAIR-1")).body)).toEqual(["appt-pub"]);

    expect(ids((await req(pub, "/Appointment?location=Location/loc-zoom")).body)).toEqual(["appt-pub"]);
    expect(ids((await req(pub, "/Appointment?location:identifier=urn:room|ZOOM-A")).body)).toEqual(["appt-pub"]);
    expect(ids((await req(pub, "/Appointment?service-type=urn:hl7:svc|wg-call")).body)).toEqual(["appt-pub"]);
    expect(ids((await req(pub, "/Appointment?service-type:text=Weekly")).body)).toEqual(["appt-pub"]);

    // Include Location & Practitioner from Appointment
    const rInc = await req(pub, "/Appointment?location=Location/loc-zoom&_include=Appointment:location&_include=Appointment:practitioner");
    expect(rInc.body.entry.map((e: any) => `${e.resource.resourceType}/${e.resource.id}`).sort()).toEqual([
      "Appointment/appt-pub",
      "Location/loc-zoom",
      "Practitioner/p-chair",
    ]);

    // Sealed Appointment strictly hidden from public across matches, counts, and service-type/location probes
    expect(ids((await req(pub, "/Appointment?service-type=urn:hl7:svc|exec-review&_total=accurate")).body)).toEqual([]);
    expect((await req(pub, "/Appointment?location=Location/loc-sealed&_summary=count")).body.total).toBe(0);

    // Authorized priv & delegated grants see sealed Appointment
    for (const grant of [priv, del]) {
      expect(ids((await req(grant, "/Appointment?practitioner=Practitioner/p-chair&_sort=_id")).body)).toEqual([
        "appt-pub",
        "appt-sealed",
      ]);
      expect(ids((await req(grant, "/Appointment?service-type=urn:hl7:svc|exec-review")).body)).toEqual(["appt-sealed"]);
    }
  });

  test("Provenance when (TZ offset + prefixes), location, and signature-type work with RLS and GET/POST", async () => {
    // 10:30:00-05:00 == 15:30:00Z
    expect(ids((await req(pub, "/Provenance?when=eq2026-09-14T15:30:00Z")).body)).toEqual(["prov-pub"]);
    expect(ids((await req(pub, "/Provenance?when=ge2026-09-14T15:00:00Z&when=le2026-09-14T16:00:00Z")).body)).toEqual([
      "prov-pub",
    ]);
    expect(ids((await postForm(pub, "Provenance", { location: "Location/loc-zoom", "signature-type": "urn:sig|author" })).body)).toEqual([
      "prov-pub",
    ]);
    expect(ids((await req(pub, "/Provenance?signature-type:text=Author")).body)).toEqual(["prov-pub"]);
    expect(ids((await req(pub, "/Provenance?location:identifier=urn:room|ZOOM-A")).body)).toEqual(["prov-pub"]);

    // Sealed Provenance hidden from public, visible to priv & del
    expect(ids((await req(pub, "/Provenance?signature-type=urn:sig|co-sign")).body)).toEqual([]);
    expect(ids((await req(pub, "/Provenance?when=gt2026-09-14T16:00:00Z")).body)).toEqual([]);

    for (const grant of [priv, del]) {
      expect(ids((await req(grant, "/Provenance?when=gt2026-09-14T16:00:00Z")).body)).toEqual(["prov-sealed"]);
      expect(ids((await req(grant, "/Provenance?signature-type=urn:sig|co-sign")).body)).toEqual(["prov-sealed"]);
      expect(ids((await req(grant, "/Provenance?location=Location/loc-sealed")).body)).toEqual(["prov-sealed"]);
    }
  });
});
