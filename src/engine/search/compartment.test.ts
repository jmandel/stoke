import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { transaction } from "../commit";
import { Engine, initialize, seed, type Access } from "../store";
import { practitionerCompartmentTypes, practitionerCompartmentUrl } from "./compartment";

const dsn = process.env.ENGINE_TEST_DB;

describe.skipIf(!dsn)("R4-215 Practitioner compartment", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const publicGrant: Access = { actor: "comp-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "comp-admin", epoch: "1", scopes: ["public", "private"] };
  const delegatedGrant: Access = {
    actor: "comp-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Practitioner/p1", "Appointment/a-priv"],
  };

  async function req(
    grant: Access,
    method: "GET" | "POST",
    relPath: string,
    query = ""
  ): Promise<{ status: number; body: any }> {
    const request =
      method === "GET"
        ? new Request(query ? `${base}/${relPath}?${query}` : `${base}/${relPath}`)
        : new Request(`${base}/${relPath}/_search`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: query,
          });
    const res = await engine.handle(request, grant);
    return { status: res.status, body: await res.json() };
  }

  async function matchKeys(
    grant: Access,
    relPath: string,
    query = "_sort=_id",
    method: "GET" | "POST" = "GET"
  ) {
    const { status, body } = await req(grant, method, relPath, query);
    expect(status, `${method} ${relPath}?${query}`).toBe(200);
    return (body.entry ?? [])
      .filter((e: any) => e.search?.mode === "match")
      .map((e: any) => `${e.resource.resourceType}/${e.resource.id}`);
  }

  beforeAll(async () => {
    const url = new URL(dsn!);
    const admin = new SQL(dsn!);
    dbName = "comp_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await admin.unsafe("create database " + dbName);
    } finally {
      await admin.close();
    }
    url.pathname = "/" + dbName;
    db = new SQL(url.href);
    await initialize(db);
    engine = new Engine(db, base);

    await seed(db, [
      // Practitioners: p1 (public), p2 (public), p-deleted (public -> deleted), p-secret (private)
      { scope: "public", resource: { resourceType: "Practitioner", id: "p1", active: true } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "p2", active: true } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "p-deleted", active: true } },
      { scope: "private", resource: { resourceType: "Practitioner", id: "p-secret", active: true } },
      { scope: "public", resource: { resourceType: "Organization", id: "org1", name: "Org One" } },

      // 1. Appointment (actor) — p1 (versioned ref), p2, private p1, and public pointing to p-secret
      {
        scope: "public",
        resource: {
          resourceType: "Appointment",
          id: "a-p1",
          status: "booked",
          participant: [{ actor: { reference: "Practitioner/p1/_history/1" }, status: "accepted" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Appointment",
          id: "a-p2",
          status: "booked",
          participant: [{ actor: { reference: "Practitioner/p2" }, status: "accepted" }],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Appointment",
          id: "a-priv",
          status: "booked",
          participant: [{ actor: { reference: "Practitioner/p1" }, status: "accepted" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Appointment",
          id: "a-points-secret",
          status: "booked",
          participant: [{ actor: { reference: "Practitioner/p-secret" }, status: "accepted" }],
        },
      },

      // 2. Basic (author) — absolute local URL reference
      {
        scope: "public",
        resource: {
          resourceType: "Basic",
          id: "b-p1",
          code: { text: "b1" },
          author: { reference: `${base}/Practitioner/p1` },
        },
      },

      // 3. Communication (sender, recipient)
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "c-send",
          status: "completed",
          sender: { reference: "Practitioner/p1" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "c-recv",
          status: "in-progress",
          recipient: [{ reference: "Practitioner/p1" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "c-p2",
          status: "completed",
          sender: { reference: "Practitioner/p2" },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Communication",
          id: "c-priv",
          status: "completed",
          sender: { reference: "Practitioner/p1" },
        },
      },

      // 4. Composition (subject, author, attester)
      {
        scope: "public",
        resource: {
          resourceType: "Composition",
          id: "comp-auth",
          status: "final",
          type: { text: "note" },
          date: "2026-01-01",
          author: [{ reference: "Practitioner/p1" }],
          title: "By p1",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Composition",
          id: "comp-att",
          status: "final",
          type: { text: "note" },
          date: "2026-01-02",
          author: [{ reference: "Practitioner/p2" }],
          attester: [{ mode: "professional", party: { reference: "Practitioner/p1" } }],
          title: "Attested by p1",
        },
      },

      // 5. Group (member)
      {
        scope: "public",
        resource: {
          resourceType: "Group",
          id: "g-p1",
          type: "practitioner",
          actual: true,
          member: [{ entity: { reference: "Practitioner/p1" } }],
        },
      },

      // 6. List (source)
      {
        scope: "public",
        resource: {
          resourceType: "List",
          id: "l-p1",
          status: "current",
          mode: "working",
          source: { reference: "Practitioner/p1" },
        },
      },

      // 7. PractitionerRole (practitioner)
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-p1",
          practitioner: { reference: "Practitioner/p1" },
          organization: { reference: "Organization/org1" },
        },
      },

      // 8. Provenance (agent)
      {
        scope: "public",
        resource: {
          resourceType: "Provenance",
          id: "prov-p1",
          target: [{ reference: "Appointment/a-p1" }],
          recorded: "2026-01-01T00:00:00Z",
          agent: [{ who: { reference: "Practitioner/p1" } }],
        },
      },

      // 9. QuestionnaireResponse (author, source)
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-src",
          status: "completed",
          source: { reference: "Practitioner/p1" },
        },
      },

      // Omitted types (DocumentReference and Task) referencing p1 — must NOT appear in * or type routes
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-p1",
          status: "requested",
          intent: "order",
          owner: { reference: "Practitioner/p1" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "DocumentReference",
          id: "doc-p1",
          status: "current",
          author: [{ reference: "Practitioner/p1" }],
          content: [{ attachment: { contentType: "text/plain" } }],
        },
      },
    ]);

    await transaction(db, { actor: "comp-seed", scope: "public" }, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "DELETE", url: "Practitioner/p-deleted" } }],
    });
    await seed(db, [
      {
        scope: "public",
        resource: {
          resourceType: "Appointment",
          id: "a-points-deleted",
          status: "booked",
          participant: [{ actor: { reference: "Practitioner/p-deleted" }, status: "accepted" }],
        },
      },
    ]);
  });

  afterAll(async () => {
    await db?.close();
    const admin = new SQL(dsn!);
    try {
      await admin.unsafe("drop database if exists " + dbName);
    } finally {
      await admin.close();
    }
  });

  test("advertises Practitioner compartment and resolves all 10 exposed types + wildcard * on GET and POST", async () => {
    const meta = await (await engine.handle(new Request(`${base}/metadata`), publicGrant)).json() as any;
    expect(meta.rest[0].compartment).toEqual([practitionerCompartmentUrl]);
    expect(practitionerCompartmentTypes.length).toBe(10);

    // Every exposed type for Practitioner/p1
    expect(await matchKeys(publicGrant, "Practitioner/p1/Appointment")).toEqual(["Appointment/a-p1"]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/Appointment", "_sort=_id", "POST")).toEqual(["Appointment/a-p1"]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/Basic")).toEqual(["Basic/b-p1"]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/Communication")).toEqual(["Communication/c-recv", "Communication/c-send"]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/Communication", "status=completed&_sort=_id", "POST")).toEqual([
      "Communication/c-send",
    ]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/Composition")).toEqual([
      "Composition/comp-att",
      "Composition/comp-auth",
    ]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/Group")).toEqual(["Group/g-p1"]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/List")).toEqual(["List/l-p1"]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/Practitioner")).toEqual(["Practitioner/p1"]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/PractitionerRole")).toEqual(["PractitionerRole/pr-p1"]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/Provenance")).toEqual(["Provenance/prov-p1"]);
    expect(await matchKeys(publicGrant, "Practitioner/p1/QuestionnaireResponse")).toEqual(["QuestionnaireResponse/qr-src"]);

    // Wildcard * returns all 12 visible compartment members (never Task or DocumentReference or private resources)
    const expectedAllPublicP1 = [
      "Appointment/a-p1",
      "Basic/b-p1",
      "Communication/c-recv",
      "Communication/c-send",
      "Composition/comp-att",
      "Composition/comp-auth",
      "Group/g-p1",
      "List/l-p1",
      "Practitioner/p1",
      "PractitionerRole/pr-p1",
      "Provenance/prov-p1",
      "QuestionnaireResponse/qr-src",
    ];
    const starGet = await matchKeys(publicGrant, "Practitioner/p1/*", "_sort=_id", "GET");
    const starPost = await matchKeys(publicGrant, "Practitioner/p1/*", "_sort=_id", "POST");
    expect(starGet.sort()).toEqual(expectedAllPublicP1);
    expect(starPost.sort()).toEqual(expectedAllPublicP1);

    // Wildcard * combined with _type filter
    expect(
      (await matchKeys(publicGrant, "Practitioner/p1/*", "_type=Appointment,List&_sort=_id")).sort()
    ).toEqual(["Appointment/a-p1", "List/l-p1"]);
  });

  test("enforces independent RLS, non-disclosure for hidden/deleted owners, pagination binding, and rejects unsupported compartments", async () => {
    // allGrant sees private members a-priv and c-priv; publicGrant never sees them
    expect(await matchKeys(allGrant, "Practitioner/p1/Appointment")).toEqual(["Appointment/a-p1", "Appointment/a-priv"]);
    expect(await matchKeys(allGrant, "Practitioner/p1/Communication")).toEqual([
      "Communication/c-priv",
      "Communication/c-recv",
      "Communication/c-send",
    ]);

    // Delegated reader sees explicitly granted Appointment/a-priv, but NOT Communication/c-priv
    // (proving compartment membership NEVER confers visibility!)
    expect(await matchKeys(delegatedGrant, "Practitioner/p1/Appointment")).toEqual(["Appointment/a-p1", "Appointment/a-priv"]);
    expect(await matchKeys(delegatedGrant, "Practitioner/p1/Communication")).toEqual([
      "Communication/c-recv",
      "Communication/c-send",
    ]);

    // Hidden owner (p-secret), deleted owner (p-deleted), and nonexistent owner (p-missing)
    // all return identical 200 total=0 under publicGrant — zero existence disclosure!
    for (const id of ["p-secret", "p-deleted", "p-missing"]) {
      const res = await req(publicGrant, "GET", `Practitioner/${id}/Appointment`);
      expect(res.status, id).toBe(200);
      expect(res.body.total, id).toBe(0);
      expect(res.body.entry ?? [], id).toEqual([]);
    }
    // allGrant CAN see Appointment/a-points-secret inside Practitioner/p-secret's compartment
    expect(await matchKeys(allGrant, "Practitioner/p-secret/Appointment")).toEqual(["Appointment/a-points-secret"]);

    // Pagination + self/next links + cursor bound to exact compartment endpoint
    const p1 = await req(publicGrant, "GET", "Practitioner/p1/Communication", "_sort=_id&_count=1");
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(2);
    expect(p1.body.entry.map((e: any) => e.resource.id)).toEqual(["c-recv"]);
    const selfUrl = p1.body.link.find((l: any) => l.relation === "self")?.url;
    const nextUrl = p1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(selfUrl).toContain("/Practitioner/p1/Communication?");
    expect(nextUrl).toContain("/Practitioner/p1/Communication?_cursor=");

    const p2Res = await engine.handle(new Request(nextUrl), publicGrant);
    expect(p2Res.status).toBe(200);
    const p2 = (await p2Res.json()) as any;
    expect(p2.entry.map((e: any) => e.resource.id)).toEqual(["c-send"]);

    // Replaying p1's cursor on /Communication or /Practitioner/p2/Communication MUST fail!
    const cursorToken = new URL(nextUrl).searchParams.get("_cursor")!;
    const replayType = await req(publicGrant, "GET", "Communication", `_cursor=${encodeURIComponent(cursorToken)}`);
    expect(replayType.status).toBe(410);
    const replayOther = await req(
      publicGrant,
      "GET",
      "Practitioner/p2/Communication",
      `_cursor=${encodeURIComponent(cursorToken)}`
    );
    expect(replayOther.status).toBe(410);

    // A wildcard must not silently underreport an unindexed compartment member.
    for (const method of ["GET", "POST"] as const) {
      const unsupported = await req(publicGrant, method, "Practitioner/p1/*", "_type=Appointment,DocumentReference");
      expect(unsupported.status).toBe(400);
      const bounded = await req(publicGrant, method, "Practitioner/p1/Appointment", "_total=accurate&_count=1&_maxresults=1");
      expect(bounded.body.total).toBe(1);
      expect(bounded.body.entry[0].resource.id).toBe("a-p1");
    }
    // Unsupported compartments (Group/Stoke spaces, Patient) and omitted member types (Task, DocumentReference) -> 400
    for (const [method, badPath] of [
      ["GET", "Group/g-p1/Task"],
      ["POST", "Group/g-p1/Communication"],
      ["GET", "Patient/pat1/Appointment"],
      ["GET", "Practitioner/p1/Task"],
      ["POST", "Practitioner/p1/Task"],
      ["GET", "Practitioner/p1/DocumentReference"],
    ] as const) {
      const bad = await req(publicGrant, method, badPath);
      expect(bad.status, `${method} ${badPath}`).toBe(400);
      expect(bad.body.resourceType).toBe("OperationOutcome");
    }
  });
});
