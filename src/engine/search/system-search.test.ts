import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Engine, initialize, seed, type Access } from "../store";
import { validateResource } from "../wire";

const dsn = process.env.ENGINE_TEST_DB;

describe.skipIf(!dsn)("R4-214 System search (base endpoint and _type)", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const publicGrant: Access = { actor: "sys-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "sys-admin", epoch: "1", scopes: ["public", "private"] };
  const delegatedGrant: Access = {
    actor: "sys-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Task/t-priv"],
  };

  async function req(
    grant: Access,
    method: "GET" | "POST",
    query: string,
    opts: { slash?: boolean; prefer?: string } = {}
  ): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = {};
    if (opts.prefer) headers["prefer"] = opts.prefer;
    const request =
      method === "GET"
        ? new Request(`${base}${opts.slash ? "/" : ""}${query ? "?" + query : ""}`, { headers })
        : new Request(`${base}/_search`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: query,
          });
    const res = await engine.handle(request, grant);
    return { status: res.status, body: await res.json() };
  }

  async function matchKeys(
    grant: Access,
    query: string,
    method: "GET" | "POST" = "GET"
  ) {
    const { status, body } = await req(grant, method, query);
    expect(status, `${method} /?${query}`).toBe(200);
    validateResource(body);
    return (body.entry ?? [])
      .filter((e: any) => e.search?.mode === "match")
      .map((e: any) => `${e.resource.resourceType}/${e.resource.id}`);
  }

  beforeAll(async () => {
    const url = new URL(dsn!);
    const admin = new SQL(dsn!);
    dbName = "sys_" + crypto.randomUUID().replaceAll("-", "");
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
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "shared-id",
          meta: {
            lastUpdated: "2026-01-10T00:00:00Z",
            tag: [{ system: "urn:t", code: "alpha" }],
            profile: ["http://example.org/p|1.0"],
            source: "https://src.example.org/app/org",
          },
          text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Ballot review org</div>' },
          name: "Alpha Org",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-1",
          meta: {
            lastUpdated: "2026-02-15T00:00:00Z",
            tag: [{ system: "urn:t", code: "beta" }],
            security: [{ system: "urn:sec", code: "label" }],
            source: "https://src.example.org/app/pract",
          },
          text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Quorum member</div>' },
          name: [{ family: "Mandel" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "shared-id",
          meta: {
            lastUpdated: "2026-02-15T00:00:00Z",
            tag: [{ system: "urn:t", code: "alpha" }],
            profile: ["http://example.org/p|1.0"],
            source: "https://src.example.org/other/task",
          },
          text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Ballot review quorum task</div>' },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "List",
          id: "mixed-list",
          meta: { lastUpdated: "2026-01-05T00:00:00Z" },
          status: "current",
          mode: "working",
          entry: [
            { item: { reference: "Organization/shared-id" } },
            { item: { reference: "Practitioner/p-1" } },
            { item: { reference: "Task/t-priv" } },
          ],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Task",
          id: "t-priv",
          meta: {
            lastUpdated: "2026-03-01T00:00:00Z",
            tag: [{ system: "urn:t", code: "alpha" }],
          },
          text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Secret ballot review</div>' },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "p-priv",
          meta: { lastUpdated: "2026-03-02T00:00:00Z" },
          name: [{ family: "Hidden" }],
        },
      },
    ]);
  });

  afterAll(async () => {
    await db?.close();
    if (dbName) {
      const admin = new SQL(dsn!);
      try {
        await admin.unsafe("drop database if exists " + dbName + " with (force)");
      } finally {
        await admin.close();
      }
    }
  });

  test("supports GET base and POST /_search with _type, common parameters, mixed-type ordering, RLS, and pagination", async () => {
    // 1. Unfiltered GET /fhir and GET /fhir/ return all visible resources in deterministic key order
    const allPub = await matchKeys(publicGrant, "");
    expect(allPub).toEqual([
      "List/mixed-list",
      "Organization/shared-id",
      "Practitioner/p-1",
      "Task/shared-id",
    ]);
    const slashRes = await req(publicGrant, "GET", "", { slash: true });
    expect(slashRes.status).toBe(200);
    expect(slashRes.body.total).toBe(4);

    // 2. _type filtering: single, comma OR, repeated AND, GET & POST parity
    expect(await matchKeys(publicGrant, "_type=Task")).toEqual(["Task/shared-id"]);
    expect(await matchKeys(publicGrant, "_type=Task,Organization")).toEqual([
      "Organization/shared-id",
      "Task/shared-id",
    ]);
    expect(await matchKeys(publicGrant, "_type=Task,Organization", "POST")).toEqual([
      "Organization/shared-id",
      "Task/shared-id",
    ]);
    expect(await matchKeys(publicGrant, "_type=Task,Organization&_type=Organization,Practitioner")).toEqual([
      "Organization/shared-id",
    ]);
    expect(await matchKeys(publicGrant, "_type=Task&_type=Practitioner")).toEqual([]);

    // 3. Common parameters across mixed types
    expect(await matchKeys(publicGrant, "_id=shared-id")).toEqual([
      "Organization/shared-id",
      "Task/shared-id",
    ]);
    expect(await matchKeys(publicGrant, "_tag=urn:t|alpha")).toEqual([
      "Organization/shared-id",
      "Task/shared-id",
    ]);
    expect(await matchKeys(publicGrant, "_profile=http://example.org/p|1.0")).toEqual([
      "Organization/shared-id",
      "Task/shared-id",
    ]);
    expect(await matchKeys(publicGrant, "_security=urn:sec|label")).toEqual(["Practitioner/p-1"]);
    expect(await matchKeys(publicGrant, "_source:below=https://src.example.org/app")).toEqual([
      "Organization/shared-id",
      "Practitioner/p-1",
    ]);
    expect(await matchKeys(publicGrant, "_text=quorum")).toEqual([
      "Practitioner/p-1",
      "Task/shared-id",
    ]);
    expect(await matchKeys(publicGrant, '_text="ballot review"')).toEqual([
      "Organization/shared-id",
      "Task/shared-id",
    ]);
    expect(await matchKeys(publicGrant, "_list=mixed-list")).toEqual([
      "Organization/shared-id",
      "Practitioner/p-1",
    ]);
    expect(
      await matchKeys(
        publicGrant,
        "_filter=" + encodeURIComponent("_tag eq urn:t|alpha and _lastUpdated ge 2026-02-01")
      )
    ).toEqual(["Task/shared-id"]);

    // 4. Deterministic mixed-type ordering on _lastUpdated with key tie-breaking (p-1 and Task/shared-id share 2026-02-15)
    expect(await matchKeys(publicGrant, "_sort=-_lastUpdated")).toEqual([
      "Practitioner/p-1",
      "Task/shared-id",
      "Organization/shared-id",
      "List/mixed-list",
    ]);
    expect(await matchKeys(publicGrant, "_sort=_lastUpdated")).toEqual([
      "List/mixed-list",
      "Organization/shared-id",
      "Practitioner/p-1",
      "Task/shared-id",
    ]);
    expect(await matchKeys(publicGrant, "_sort=-_id")).toEqual([
      "Task/shared-id",
      "Practitioner/p-1",
      "Organization/shared-id",
      "List/mixed-list",
    ]);

    // 5. Mixed-type RLS: public vs delegated vs admin
    expect(await matchKeys(delegatedGrant, "_type=Task,Practitioner")).toEqual([
      "Practitioner/p-1",
      "Task/shared-id",
      "Task/t-priv",
    ]);
    expect(await matchKeys(allGrant, "_type=Task,Practitioner")).toEqual([
      "Practitioner/p-1",
      "Practitioner/p-priv",
      "Task/shared-id",
      "Task/t-priv",
    ]);
    expect(await matchKeys(delegatedGrant, "_list=mixed-list")).toEqual([
      "Organization/shared-id",
      "Practitioner/p-1",
      "Task/t-priv",
    ]);

    // 6. Summary & elements on system search
    const sumCount = await req(publicGrant, "GET", "_type=Task,Organization&_summary=count");
    expect(sumCount.status).toBe(200);
    expect(sumCount.body.total).toBe(2);
    expect(sumCount.body.entry).toBeUndefined();

    const sumTrue = await req(publicGrant, "GET", "_type=Task,Organization&_summary=true");
    expect(sumTrue.status).toBe(200);
    validateResource(sumTrue.body);
    expect(sumTrue.body.entry.every((e: any) => e.resource.text === undefined)).toBe(true);

    // 7. Pagination across mixed types uses base URL cursor (NOT /Resource)
    const p1 = await req(publicGrant, "GET", "_type=Organization,Practitioner,Task&_sort=_id&_count=2");
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(3);
    const nextUrl = p1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeDefined();
    expect(new URL(nextUrl).pathname).toBe("/fhir");
    const p2Res = await engine.handle(new Request(nextUrl), publicGrant);
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json();
    validateResource(p2);
    expect(
      [...p1.body.entry, ...p2.entry].map((e: any) => `${e.resource.resourceType}/${e.resource.id}`)
    ).toEqual(["Organization/shared-id", "Practitioner/p-1", "Task/shared-id"]);
  });

  test("system and compartment searches enforce the portable filter profile, including cursors", async () => {
    const headers = { prefer: "filter-profile=r4" };
    for (const route of ["", "/Practitioner/p-1/*"]) {
      const path = base + route + "?_filter=_id+exact+p-1";
      expect((await engine.handle(new Request(path, { headers }), publicGrant)).status).toBe(400);
      expect((await engine.handle(new Request(path), publicGrant)).status).toBe(200);
    }
    const first = await req(publicGrant, "GET", "_filter=_id+exact+shared-id&_count=1");
    const next = first.body.link.find((l: any) => l.relation === "next").url;
    expect((await engine.handle(new Request(next, { headers }), publicGrant)).status).toBe(400);
    expect((await engine.handle(new Request(next), allGrant)).status).toBe(410);
  });

  test("preserves POST /fhir batch Bundle handling and rejects invalid _type, /Resource, and type-specific params", async () => {
    // POST /fhir JSON batch Bundle continues working unchanged!
    const batchRes = await engine.handle(
      new Request(base, {
        method: "POST",
        headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({
          resourceType: "Bundle",
          type: "batch",
          entry: [{ request: { method: "GET", url: "Task?_id=shared-id" } }],
        }),
      }),
      publicGrant
    );
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as any;
    expect(batchBody.type).toBe("batch-response");
    expect(batchBody.entry[0].response.status).toBe("200 OK");

    // GET /fhir/Resource pseudo-type MUST fail with 400!
    const pseudo = await engine.handle(new Request(`${base}/Resource?_id=shared-id`), publicGrant);
    expect(pseudo.status).toBe(400);

    // Type-level search with _type MUST fail with 400!
    const typeOnType = await engine.handle(new Request(`${base}/Task?_type=Task`), publicGrant);
    expect(typeOnType.status).toBe(400);

    // Invalid system search parameters return 400 OperationOutcome!
    for (const bad of [
      "_type=Bogus",
      "_type=Resource",
      "_type=",
      "_type=Task,,Practitioner",
      "_type:not=Task",
      "status=requested",
      "_type=Task&status=requested",
      "family=Mandel",
      "_filter=" + encodeURIComponent("status eq requested"),
      "_include=Task:owner",
      "_revinclude=*",
      "_content=quorum",
      "issue-discovery=quorum",
      "_facet=status",
    ]) {
      const res = await req(publicGrant, "GET", bad);
      expect(res.status, `/?${bad}`).toBe(400);
      expect(res.body.resourceType).toBe("OperationOutcome");
    }

    // Under Prefer: handling=lenient, type-specific params are ignored with warning, while invalid _type still returns 400!
    const lenientOk = await req(publicGrant, "GET", "_type=Task&status=requested", {
      prefer: "handling=lenient",
    });
    expect(lenientOk.status).toBe(200);
    validateResource(lenientOk.body);
    expect(lenientOk.body.total).toBe(1);
    expect(lenientOk.body.entry.some((e: any) => e.search?.mode === "outcome")).toBe(true);
    expect((await req(publicGrant, "GET", "_type=Bogus", { prefer: "handling=lenient" })).status).toBe(400);
    expect((await req(publicGrant, "GET", "_type:not=Task", { prefer: "handling=lenient" })).status).toBe(400);
  });
});
