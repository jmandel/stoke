import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { extract, parametersFor } from "../metadata";
import { Engine, initialize, seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;

describe("R4-106 Communication & DocumentReference extraction (unit)", () => {
  test("extracts Communication based-on, medium, instantiates-uri and DocumentReference format, period, relation, relatesto, security-label", () => {
    const comm = {
      resourceType: "Communication",
      status: "completed",
      basedOn: [{ reference: "Task/t-1" }],
      instantiatesUri: ["https://hl7.org/workflows/ballot/comment-sync"],
      medium: [
        {
          coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-ParticipationMode", code: "EMAILWRIT", display: "email" }],
          text: "Zulip / Email Bridge",
        },
      ],
    };
    expect(extract(comm)).toEqual(
      expect.arrayContaining([
        { code: "based-on", type: "reference", value: "Task/t-1" },
        { code: "instantiates-uri", type: "uri", value: "https://hl7.org/workflows/ballot/comment-sync" },
        {
          code: "medium",
          type: "token",
          system: "http://terminology.hl7.org/CodeSystem/v3-ParticipationMode",
          value: "EMAILWRIT",
        },
      ])
    );

    const doc = {
      resourceType: "DocumentReference",
      status: "current",
      securityLabel: [
        { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-Confidentiality", code: "R", display: "restricted" }] },
      ],
      relatesTo: [{ code: "replaces", target: { reference: "DocumentReference/doc-old" } }],
      content: [
        {
          attachment: { contentType: "application/pdf", url: "https://files.example.org/spec.pdf" },
          format: { system: "urn:ihe:iti:xds-sd:pdf:2008", code: "urn:ihe:iti:xds-sd:pdf:2008", display: "IHE PDF" },
        },
      ],
      context: { period: { start: "2026-08-01", end: "2026-08-31" } },
    };
    expect(extract(doc)).toEqual(
      expect.arrayContaining([
        { code: "security-label", type: "token", system: "http://terminology.hl7.org/CodeSystem/v3-Confidentiality", value: "R" },
        { code: "relation", type: "token", value: "replaces" },
        { code: "relatesto", type: "reference", value: "DocumentReference/doc-old" },
        { code: "format", type: "token", system: "urn:ihe:iti:xds-sd:pdf:2008", value: "urn:ihe:iti:xds-sd:pdf:2008" },
        { code: "period", type: "date", value: "2026-08-01/2026-08-31" },
      ])
    );

    // Pinned R4.0.1 DocumentReference.relationship composite has swapped code/target paths; stays unadvertised.
    expect(parametersFor("DocumentReference").some((p) => p.code === "relationship")).toBe(false);
  });
});

describe.skipIf(!dsn)("R4-106 Communications & Attachments HTTP, Linked Issues & Restricted Attachments (PG16)", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const pub: Access = { actor: "cd-pub", epoch: "1", scopes: ["public"] };
  const priv: Access = { actor: "cd-priv", epoch: "1", scopes: ["public", "private"] };
  const del: Access = {
    actor: "cd-del",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["DocumentReference/doc-priv"],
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
    dbName = "r4_106_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await admin.unsafe(`create database ${dbName}`);
    await admin.close();
    const u = new URL(dsn!);
    u.pathname = "/" + dbName;
    db = new SQL(u.toString());
    await initialize(db);
    engine = new Engine(db, base);

    await seed(db, [
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-issue-1",
          status: "in-progress",
          intent: "order",
          description: "Ballot attachment reconciliation",
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Task",
          id: "t-issue-priv",
          status: "in-progress",
          intent: "order",
          description: "Private security issue",
        },
      },
      // Communications: public linked to public Task, public with different medium/uri, private linked to private Task
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "comm-zulip",
          status: "completed",
          basedOn: [{ reference: "Task/t-issue-1", identifier: { system: "urn:jira", value: "FHIR-50001" } }],
          instantiatesUri: ["https://hl7.org/workflows/zulip/thread-import"],
          medium: [{ coding: [{ system: "urn:medium", code: "zulip", display: "Zulip Chat" }] }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "comm-email",
          status: "completed",
          instantiatesUri: ["https://hl7.org/workflows/email/digest"],
          medium: [{ coding: [{ system: "urn:medium", code: "email", display: "Email List" }] }],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Communication",
          id: "comm-priv",
          status: "completed",
          basedOn: [{ reference: "Task/t-issue-priv" }],
          instantiatesUri: ["https://hl7.org/workflows/zulip/private-thread"],
          medium: [{ coding: [{ system: "urn:medium", code: "zulip", display: "Zulip Chat" }] }],
        },
      },
      // DocumentReferences: v1 draft, v2 public replacing v1 linked to Task, private restricted attachment replacing v1
      {
        scope: "public",
        resource: {
          resourceType: "DocumentReference",
          id: "doc-v1",
          status: "superseded",
          description: "Original Draft Spec PDF",
          securityLabel: [{ coding: [{ system: "urn:sec", code: "N", display: "Normal" }] }],
          content: [
            {
              attachment: { contentType: "application/pdf" },
              format: { system: "urn:format", code: "pdf-a1", display: "PDF/A-1" },
            },
          ],
          context: { period: { start: "2026-01-01", end: "2026-03-31" }, related: [{ reference: "Task/t-issue-1" }] },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "DocumentReference",
          id: "doc-v2",
          status: "current",
          description: "Final Published Spec PDF",
          securityLabel: [{ coding: [{ system: "urn:sec", code: "N", display: "Normal" }] }],
          relatesTo: [{ code: "replaces", target: { reference: "DocumentReference/doc-v1" } }],
          content: [
            {
              attachment: { contentType: "application/pdf" },
              format: { system: "urn:format", code: "pdf-a2", display: "PDF/A-2" },
            },
          ],
          context: { period: { start: "2026-04-01", end: "2026-06-30" }, related: [{ reference: "Task/t-issue-1" }] },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "DocumentReference",
          id: "doc-priv",
          status: "current",
          description: "Restricted Security Addendum",
          securityLabel: [{ coding: [{ system: "urn:sec", code: "R", display: "Restricted" }] }],
          relatesTo: [{ code: "appends", target: { reference: "DocumentReference/doc-v1" } }],
          content: [
            {
              attachment: { contentType: "application/pdf" },
              format: { system: "urn:format", code: "pdf-a2", display: "PDF/A-2" },
            },
          ],
          context: { period: { start: "2026-05-01" }, related: [{ reference: "Task/t-issue-1" }] },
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

  test("Communication based-on, medium, and instantiates-uri support chains, URI hierarchy, GET/POST, and RLS", async () => {
    expect(ids((await req(pub, "/Communication?based-on=Task/t-issue-1&_total=accurate")).body)).toEqual(["comm-zulip"]);
    expect(ids((await postForm(pub, "Communication", { "based-on": "Task/t-issue-1" })).body)).toEqual(["comm-zulip"]);
    expect(ids((await req(pub, "/Communication?based-on:identifier=urn:jira|FHIR-50001")).body)).toEqual(["comm-zulip"]);
    expect(ids((await req(pub, "/Communication?based-on:Task.status=in-progress")).body)).toEqual(["comm-zulip"]);

    expect(ids((await req(pub, "/Communication?medium=urn:medium|zulip")).body)).toEqual(["comm-zulip"]);
    expect(ids((await req(pub, "/Communication?medium:text=Email")).body)).toEqual(["comm-email"]);

    expect(ids((await req(pub, "/Communication?instantiates-uri=https://hl7.org/workflows/zulip/thread-import")).body)).toEqual([
      "comm-zulip",
    ]);
    expect(ids((await req(pub, "/Communication?instantiates-uri:below=https://hl7.org/workflows/zulip")).body)).toEqual([
      "comm-zulip",
    ]);

    // Private Communication hidden from public, visible to priv
    expect(ids((await req(pub, "/Communication?based-on=Task/t-issue-priv")).body)).toEqual([]);
    expect(ids((await req(priv, "/Communication?medium=urn:medium|zulip&_sort=_id")).body)).toEqual([
      "comm-priv",
      "comm-zulip",
    ]);
  });

  test("DocumentReference format, period, relation, relatesto, and security-label isolate restricted attachments", async () => {
    // Public sees only doc-v1/doc-v2, never restricted doc-priv
    expect(ids((await req(pub, "/DocumentReference?format=urn:format|pdf-a2&_total=accurate")).body)).toEqual(["doc-v2"]);
    expect(ids((await postForm(pub, "DocumentReference", { format: "urn:format|pdf-a2" })).body)).toEqual(["doc-v2"]);
    expect(ids((await req(pub, "/DocumentReference?format:text=PDF/A-1")).body)).toEqual(["doc-v1"]);

    expect(ids((await req(pub, "/DocumentReference?security-label=urn:sec|R&_total=accurate")).body)).toEqual([]);
    expect(ids((await req(pub, "/DocumentReference?security-label=urn:sec|N&_sort=_id")).body)).toEqual([
      "doc-v1",
      "doc-v2",
    ]);

    // Period interval queries: sa/eb/ge/le
    expect(ids((await req(pub, "/DocumentReference?period=sa2026-03-31")).body)).toEqual(["doc-v2"]);
    expect(ids((await req(pub, "/DocumentReference?period=eb2026-04-01")).body)).toEqual(["doc-v1"]);

    // relation + relatesto + forward chain + _include + _revinclude
    expect(ids((await req(pub, "/DocumentReference?relation=replaces&relatesto=DocumentReference/doc-v1")).body)).toEqual([
      "doc-v2",
    ]);
    expect(ids((await req(pub, "/DocumentReference?relatesto.description=Original")).body)).toEqual(["doc-v2"]);
    const rInc = await req(pub, "/DocumentReference?_id=doc-v2&_include=DocumentReference:relatesto");
    expect(rInc.body.entry.map((e: any) => e.resource.id)).toEqual(["doc-v2", "doc-v1"]);
    // Public _revinclude on doc-v1 must NOT leak private doc-priv!
    const rRevPub = await req(pub, "/DocumentReference?_id=doc-v1&_revinclude=DocumentReference:relatesto");
    expect(rRevPub.body.entry.map((e: any) => e.resource.id)).toEqual(["doc-v1", "doc-v2"]);

    // Authorized priv & delegated grants see restricted doc-priv cleanly
    for (const grant of [priv, del]) {
      expect(ids((await req(grant, "/DocumentReference?security-label=urn:sec|R&_total=accurate")).body)).toEqual([
        "doc-priv",
      ]);
      expect(ids((await req(grant, "/DocumentReference?format=urn:format|pdf-a2&_sort=_id")).body)).toEqual([
        "doc-priv",
        "doc-v2",
      ]);
      expect(ids((await req(grant, "/DocumentReference?period=gt2030-01-01")).body)).toEqual(["doc-priv"]);
      const rRevAuth = await req(grant, "/DocumentReference?_id=doc-v1&_revinclude=DocumentReference:relatesto");
      expect(rRevAuth.body.entry.map((e: any) => e.resource.id).sort()).toEqual(["doc-priv", "doc-v1", "doc-v2"]);
    }

    // DocumentReference.relationship remains unadvertised (400)
    expect((await req(pub, "/DocumentReference?relationship=replaces$DocumentReference/doc-v1")).status).toBe(400);
  });
});
