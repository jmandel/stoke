import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { extract } from "../metadata";
import { Engine, initialize, seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;

describe("R4-109 Remaining catalog extraction (unit)", () => {
  test("extracts Basic.patient, Device, Library, List, MeasureReport, and Subscription parameters cleanly", () => {
    expect(
      extract({
        resourceType: "Basic",
        code: { text: "flag" },
        subject: { reference: "Patient/p-1" },
      }).filter((t) => t.code === "patient")
    ).toEqual([{ code: "patient", type: "reference", value: "Patient/p-1" }]);

    // Basic with non-Patient subject must NOT emit patient
    expect(
      extract({
        resourceType: "Basic",
        code: { text: "flag" },
        subject: { reference: "Task/t-1" },
      }).filter((t) => t.code === "patient")
    ).toEqual([]);

    expect(
      extract({
        resourceType: "Device",
        deviceName: [{ name: "Infusion Pump 3000", type: "user-friendly-name" }],
        type: { coding: [{ system: "urn:dev", code: "pump", display: "Smart Pump" }], text: "Clinical Pump" },
        owner: { reference: "Organization/org-1" },
      })
    ).toEqual(
      expect.arrayContaining([
        { code: "device-name", type: "string", value: "Infusion Pump 3000" },
        { code: "device-name", type: "string", value: "Smart Pump" },
        { code: "device-name", type: "string", value: "Clinical Pump" },
        { code: "organization", type: "reference", value: "Organization/org-1" },
      ])
    );

    expect(
      extract({
        resourceType: "Library",
        status: "active",
        type: { coding: [{ system: "urn:lib", code: "logic-library" }] },
        topic: [{ coding: [{ system: "urn:topic", code: "terminology" }] }],
        relatedArtifact: [
          { type: "depends-on", resource: "https://hl7.org/fhir/Library/FHIRHelpers|4.0.1" },
          { type: "citation", resource: "https://hl7.org/fhir/Library/Ignored|1.0" },
        ],
      })
    ).toEqual(
      expect.arrayContaining([
        { code: "type", type: "token", system: "urn:lib", value: "logic-library" },
        { code: "topic", type: "token", system: "urn:topic", value: "terminology" },
        { code: "depends-on", type: "reference", value: "https://hl7.org/fhir/Library/FHIRHelpers|4.0.1" },
      ])
    );

    expect(
      extract({
        resourceType: "Subscription",
        status: "active",
        reason: "Alerts",
        criteria: "Task?status=requested",
        contact: [{ system: "email", value: "sub@example.org" }],
        channel: { type: "rest-hook", endpoint: "https://hooks.example.org/fhir", payload: "application/fhir+json" },
      })
    ).toEqual(
      expect.arrayContaining([
        { code: "contact", type: "token", value: "sub@example.org" },
        { code: "payload", type: "token", value: "application/fhir+json" },
        { code: "url", type: "uri", value: "https://hooks.example.org/fhir" },
      ])
    );
  });
});

describe.skipIf(!dsn)("R4-109 Remaining Catalog HTTP, Modifiers & RLS (PG16)", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const pub: Access = { actor: "cat-pub", epoch: "1", scopes: ["public"] };
  const priv: Access = { actor: "cat-priv", epoch: "1", scopes: ["public", "private"] };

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
    dbName = "r4_109_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await admin.unsafe(`create database ${dbName}`);
    await admin.close();
    const u = new URL(dsn!);
    u.pathname = "/" + dbName;
    db = new SQL(u.toString());
    await initialize(db);
    engine = new Engine(db, base);

    await seed(db, [
      { scope: "public", resource: { resourceType: "Patient", id: "p1", name: [{ family: "Pat" }] } },
      { scope: "public", resource: { resourceType: "Organization", id: "org-1", name: "MedTech Labs" } },
      { scope: "public", resource: { resourceType: "Task", id: "t-1", status: "completed", intent: "order" } },
      // Basic
      { scope: "public", resource: { resourceType: "Basic", id: "b-pat", code: { text: "cohort" }, subject: { reference: "Patient/p1" } } },
      { scope: "public", resource: { resourceType: "Basic", id: "b-task", code: { text: "tracker" }, subject: { reference: "Task/t-1" } } },
      { scope: "private", resource: { resourceType: "Basic", id: "b-priv", code: { text: "secret" }, subject: { reference: "Patient/p1" } } },
      // Device
      {
        scope: "public",
        resource: {
          resourceType: "Device",
          id: "dev-1",
          status: "active",
          deviceName: [{ name: "VitalSense Pro", type: "user-friendly-name" }],
          type: { coding: [{ system: "urn:dev", code: "mon", display: "Telemetry Monitor" }] },
          owner: { reference: "Organization/org-1" },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Device",
          id: "dev-priv",
          status: "active",
          deviceName: [{ name: "VitalSense Secret", type: "user-friendly-name" }],
          owner: { reference: "Organization/org-1" },
        },
      },
      // Library
      {
        scope: "public",
        resource: {
          resourceType: "Library",
          id: "lib-1",
          status: "active",
          type: { coding: [{ system: "urn:lib", code: "logic-library", display: "Logic Library" }] },
          topic: [{ coding: [{ system: "urn:topic", code: "quality", display: "Quality Measures" }] }],
          relatedArtifact: [{ type: "depends-on", resource: "https://hl7.org/fhir/Library/FHIRHelpers|4.0.1" }],
        },
      },
      // List (empty list with emptyReason & notes)
      {
        scope: "public",
        resource: {
          resourceType: "List",
          id: "list-empty",
          status: "current",
          mode: "working",
          note: [{ text: "No open ballot blockers remaining" }],
          emptyReason: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/list-empty-reason", code: "nilknown", display: "Nil Known" }] },
        },
      },
      // MeasureReport
      {
        scope: "public",
        resource: {
          resourceType: "MeasureReport",
          id: "mr-1",
          status: "complete",
          type: "summary",
          measure: "https://hl7.org/fhir/Measure/ballot-sla|1.0",
          period: { start: "2026-07-01", end: "2026-09-30" },
          evaluatedResource: [{ reference: "Task/t-1" }],
        },
      },
      // Subscription
      {
        scope: "public",
        resource: {
          resourceType: "Subscription",
          id: "sub-1",
          status: "active",
          reason: "Webhook notifications",
          criteria: "Task?status=requested",
          contact: [{ system: "email", value: "webhooks@hl7.org" }],
          channel: { type: "rest-hook", endpoint: "https://hooks.hl7.org/stoke/v2", payload: "application/fhir+json" },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Subscription",
          id: "sub-priv",
          status: "active",
          reason: "Private security webhook",
          criteria: "Task?status=requested",
          contact: [{ system: "email", value: "secops@private.internal" }],
          channel: { type: "rest-hook", endpoint: "https://hooks.hl7.org/stoke/private", payload: "application/fhir+json" },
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

  test("Basic, Device, Library, List, MeasureReport, and Subscription parameters work across GET/POST, modifiers, and RLS", async () => {
    // Basic.patient
    expect(ids((await req(pub, "/Basic?patient=Patient/p1&_total=accurate")).body)).toEqual(["b-pat"]);
    expect(ids((await req(pub, "/Basic?patient:missing=true")).body)).toEqual(["b-task"]);
    expect(ids((await req(priv, "/Basic?patient=Patient/p1&_sort=_id")).body)).toEqual(["b-pat", "b-priv"]);

    // Device device-name (matches deviceName.name AND type.display) + organization chain
    expect(ids((await req(pub, "/Device?device-name=VitalSense")).body)).toEqual(["dev-1"]);
    expect(ids((await req(pub, "/Device?device-name=Telemetry")).body)).toEqual(["dev-1"]);
    expect(ids((await req(pub, "/Device?organization.name=MedTech")).body)).toEqual(["dev-1"]);
    expect(ids((await req(priv, "/Device?organization=Organization/org-1&_sort=_id")).body)).toEqual(["dev-1", "dev-priv"]);

    // Library type, topic, depends-on (canonical url|version + :below)
    expect(ids((await req(pub, "/Library?type=urn:lib|logic-library&topic=urn:topic|quality")).body)).toEqual(["lib-1"]);
    expect(ids((await req(pub, "/Library?depends-on=https://hl7.org/fhir/Library/FHIRHelpers|4.0.1")).body)).toEqual(["lib-1"]);
    expect(ids((await req(pub, "/Library?depends-on:below=https://hl7.org/fhir/Library/FHIRHelpers|4.0")).body)).toEqual(["lib-1"]);

    // List notes & empty-reason
    expect(ids((await req(pub, "/List?notes:contains=ballot%20blockers&empty-reason=nilknown")).body)).toEqual(["list-empty"]);

    // MeasureReport evaluated-resource & period
    expect(ids((await req(pub, "/MeasureReport?evaluated-resource=Task/t-1&period=sa2026-06-30")).body)).toEqual(["mr-1"]);
    expect(ids((await req(pub, "/MeasureReport?period=eb2026-07-01")).body)).toEqual([]);

    // Subscription contact (bare ContactPoint token + R4-005 pipe rejection), payload, url (:below/:above), RLS
    expect(ids((await req(pub, "/Subscription?contact=webhooks@hl7.org&payload=application/fhir%2Bjson")).body)).toEqual(["sub-1"]);
    expect(ids((await postForm(pub, "Subscription", { contact: "webhooks@hl7.org", url: "https://hooks.hl7.org/stoke/v2" })).body)).toEqual(["sub-1"]);
    expect(ids((await req(pub, "/Subscription?url:below=https://hooks.hl7.org/stoke")).body)).toEqual(["sub-1"]);
    // R4-005 pipe syntax rejected on Subscription.contact
    expect((await req(pub, "/Subscription?contact=email|webhooks@hl7.org")).status).toBe(400);
    // Private Subscription isolated from public
    expect(ids((await req(pub, "/Subscription?contact=secops@private.internal")).body)).toEqual([]);
    expect(ids((await req(priv, "/Subscription?url:below=https://hooks.hl7.org/stoke&_sort=_id")).body)).toEqual([
      "sub-1",
      "sub-priv",
    ]);
  });
});
