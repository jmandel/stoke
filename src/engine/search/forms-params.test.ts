import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { extract } from "../metadata";
import { Engine, initialize, seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;
const IS_SUBJECT_EXT = "http://hl7.org/fhir/StructureDefinition/questionnaireresponse-isSubject";

describe("R4-108 Questionnaire & QuestionnaireResponse extraction (unit)", () => {
  test("extracts Questionnaire description, effective Period, publisher and QuestionnaireResponse based-on, item-subject", () => {
    const q = {
      resourceType: "Questionnaire",
      url: "https://hl7.org/fhir/Questionnaire/pub-req",
      version: "2.0.0",
      status: "active",
      publisher: "HL7 FHIR Management Group",
      description: "Publication Request approval checklist",
      effectivePeriod: { start: "2026-01-01", end: "2026-12-31" },
    };
    expect(extract(q)).toEqual(
      expect.arrayContaining([
        { code: "publisher", type: "string", value: "HL7 FHIR Management Group" },
        { code: "description", type: "string", value: "Publication Request approval checklist" },
        { code: "effective", type: "date", value: "2026-01-01/2026-12-31" },
      ])
    );

    const qr = {
      resourceType: "QuestionnaireResponse",
      status: "completed",
      basedOn: [{ reference: "ServiceRequest/sr-1" }, { reference: "CarePlan/cp-1" }],
      item: [
        {
          linkId: "subj",
          extension: [{ url: IS_SUBJECT_EXT, valueBoolean: true }],
          answer: [{ valueReference: { reference: "Patient/p-target" } }, { valueString: "ignored-string" }],
        },
        {
          linkId: "other-ref",
          answer: [{ valueReference: { reference: "Patient/p-not-subject" } }],
        },
      ],
    };
    const qrTerms = extract(qr);
    expect(qrTerms.filter((t) => t.code === "based-on")).toEqual([
      { code: "based-on", type: "reference", value: "ServiceRequest/sr-1" },
      { code: "based-on", type: "reference", value: "CarePlan/cp-1" },
    ]);
    // Only item carrying questionnaireresponse-isSubject emits item-subject; non-extension item is excluded
    expect(qrTerms.filter((t) => t.code === "item-subject")).toEqual([
      { code: "item-subject", type: "reference", value: "Patient/p-target" },
    ]);
  });
});

describe.skipIf(!dsn)("R4-108 Forms Discovery & Response Tracing HTTP, Mixed Versions & RLS (PG16)", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const pub: Access = { actor: "form-pub", epoch: "1", scopes: ["public"] };
  const priv: Access = { actor: "form-priv", epoch: "1", scopes: ["public", "private"] };
  const del: Access = {
    actor: "form-del",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Questionnaire/q-priv", "QuestionnaireResponse/qr-priv"],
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
    dbName = "r4_108_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await admin.unsafe(`create database ${dbName}`);
    await admin.close();
    const u = new URL(dsn!);
    u.pathname = "/" + dbName;
    db = new SQL(u.toString());
    await initialize(db);
    engine = new Engine(db, base);

    await seed(db, [
      { scope: "public", resource: { resourceType: "Patient", id: "pat-1", name: [{ family: "Chen" }] } },
      { scope: "private", resource: { resourceType: "Patient", id: "pat-priv", name: [{ family: "HiddenPat" }] } },
      { scope: "public", resource: { resourceType: "ServiceRequest", id: "sr-1", status: "active", intent: "order", subject: { reference: "Patient/pat-1" } } },
      { scope: "private", resource: { resourceType: "ServiceRequest", id: "sr-priv", status: "active", intent: "order", subject: { reference: "Patient/pat-priv" } } },
      // Mixed Questionnaire versions (v1 retired 2024, v2 active 2026+, v3 private draft)
      {
        scope: "public",
        resource: {
          resourceType: "Questionnaire",
          id: "q-v1",
          url: "https://hl7.org/fhir/Questionnaire/stu-pub-request",
          version: "1.0.0",
          status: "retired",
          publisher: "HL7 FHIR Management Group",
          description: "Legacy STU publication request checklist",
          effectivePeriod: { start: "2024-01-01", end: "2024-12-31" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Questionnaire",
          id: "q-v2",
          url: "https://hl7.org/fhir/Questionnaire/stu-pub-request",
          version: "2.0.0",
          status: "active",
          publisher: "HL7 FHIR Management Group",
          description: "Current STU publication request checklist with QA gate",
          effectivePeriod: { start: "2026-01-01" },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Questionnaire",
          id: "q-priv",
          url: "https://hl7.org/fhir/Questionnaire/stu-pub-request",
          version: "3.0.0-draft",
          status: "draft",
          publisher: "HL7 Security Committee",
          description: "Private security publication review checklist",
          effectivePeriod: { start: "2026-06-01", end: "2027-06-01" },
        },
      },
      // QuestionnaireResponses tracing back to ServiceRequest and item-subject across mixed versions & scopes
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-v1",
          status: "completed",
          questionnaire: "https://hl7.org/fhir/Questionnaire/stu-pub-request|1.0.0",
          basedOn: [{ reference: "ServiceRequest/sr-1", identifier: { system: "urn:req", value: "REQ-100" } }],
          item: [
            {
              linkId: "s1",
              extension: [{ url: IS_SUBJECT_EXT, valueBoolean: true }],
              answer: [{ valueReference: { reference: "Patient/pat-1", identifier: { system: "urn:mrn", value: "MRN-1" } } }],
            },
          ],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-v2-no-ext",
          status: "completed",
          questionnaire: "https://hl7.org/fhir/Questionnaire/stu-pub-request|2.0.0",
          item: [
            {
              linkId: "s1",
              answer: [{ valueReference: { reference: "Patient/pat-1" } }],
            },
          ],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-priv",
          status: "in-progress",
          questionnaire: "https://hl7.org/fhir/Questionnaire/stu-pub-request|3.0.0-draft",
          basedOn: [{ reference: "ServiceRequest/sr-priv" }],
          item: [
            {
              linkId: "s1",
              extension: [{ url: IS_SUBJECT_EXT, valueBoolean: true }],
              answer: [{ valueReference: { reference: "Patient/pat-priv" } }],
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

  test("Questionnaire description, effective, and publisher filter mixed versions with RLS and GET/POST", async () => {
    expect(ids((await req(pub, "/Questionnaire?publisher=HL7&_sort=_id")).body)).toEqual(["q-v1", "q-v2"]);
    expect(ids((await postForm(pub, "Questionnaire", { publisher: "HL7 FHIR", description: "Current STU" })).body)).toEqual([
      "q-v2",
    ]);
    expect(ids((await req(pub, "/Questionnaire?description:contains=QA%20gate")).body)).toEqual(["q-v2"]);

    // Effective period separates 2024 retired v1 from 2026+ open-ended v2
    expect(ids((await req(pub, "/Questionnaire?effective=sa2025-01-01")).body)).toEqual(["q-v2"]);
    expect(ids((await req(pub, "/Questionnaire?effective=eb2025-01-01")).body)).toEqual(["q-v1"]);
    expect(ids((await req(pub, "/Questionnaire?effective=gt2030-01-01")).body)).toEqual(["q-v2"]);
    expect(ids((await req(pub, "/Questionnaire?url=https://hl7.org/fhir/Questionnaire/stu-pub-request|2.0.0&effective=ge2026-01-01")).body)).toEqual([
      "q-v2",
    ]);

    // Private v3 draft hidden from public, visible to priv & del
    expect(ids((await req(pub, "/Questionnaire?publisher=HL7%20Security")).body)).toEqual([]);
    for (const grant of [priv, del]) {
      expect(ids((await req(grant, "/Questionnaire?publisher=HL7%20Security")).body)).toEqual(["q-priv"]);
      expect(ids((await req(grant, "/Questionnaire?description:contains=Private%20security")).body)).toEqual(["q-priv"]);
    }
  });

  test("QuestionnaireResponse based-on and item-subject trace responses to requests and subjects with RLS", async () => {
    expect(ids((await req(pub, "/QuestionnaireResponse?based-on=ServiceRequest/sr-1&_total=accurate")).body)).toEqual(["qr-v1"]);
    expect(ids((await postForm(pub, "QuestionnaireResponse", { "based-on": "ServiceRequest/sr-1" })).body)).toEqual(["qr-v1"]);
    expect(ids((await req(pub, "/QuestionnaireResponse?based-on:identifier=urn:req|REQ-100")).body)).toEqual(["qr-v1"]);

    // item-subject matches ONLY qr-v1 (with isSubject extension), NEVER qr-v2-no-ext!
    expect(ids((await req(pub, "/QuestionnaireResponse?item-subject=Patient/pat-1")).body)).toEqual(["qr-v1"]);
    expect(ids((await req(pub, "/QuestionnaireResponse?item-subject:Patient=pat-1")).body)).toEqual(["qr-v1"]);
    expect(ids((await req(pub, "/QuestionnaireResponse?item-subject:identifier=urn:mrn|MRN-1")).body)).toEqual(["qr-v1"]);
    expect(ids((await req(pub, "/QuestionnaireResponse?item-subject:missing=true")).body)).toEqual(["qr-v2-no-ext"]);

    // _include on both based-on and item-subject
    const rInc = await req(
      pub,
      "/QuestionnaireResponse?based-on=ServiceRequest/sr-1&_include=QuestionnaireResponse:based-on&_include=QuestionnaireResponse:item-subject"
    );
    expect(rInc.body.entry.map((e: any) => `${e.resource.resourceType}/${e.resource.id}`).sort()).toEqual([
      "Patient/pat-1",
      "QuestionnaireResponse/qr-v1",
      "ServiceRequest/sr-1",
    ]);

    // Private response hidden from public, visible to priv & del
    expect(ids((await req(pub, "/QuestionnaireResponse?based-on=ServiceRequest/sr-priv")).body)).toEqual([]);
    expect(ids((await req(pub, "/QuestionnaireResponse?item-subject=Patient/pat-priv")).body)).toEqual([]);
    for (const grant of [priv, del]) {
      expect(ids((await req(grant, "/QuestionnaireResponse?based-on=ServiceRequest/sr-priv")).body)).toEqual(["qr-priv"]);
      expect(ids((await req(grant, "/QuestionnaireResponse?item-subject=Patient/pat-priv")).body)).toEqual(["qr-priv"]);
    }
  });
});
