import { beforeAll, describe, expect, test } from "bun:test";
import { seed, type Access } from "../store";
import { transaction } from "../commit";
import { base, idsOf, searchFixture } from "./search-fixture";

describe.skipIf(!process.env.ENGINE_TEST_DB)("R4-212 List membership", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "list-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "list-admin", epoch: "1", scopes: ["public", "private"] };
  const allGrantRevokedEpoch: Access = { actor: "list-admin", epoch: "2", scopes: ["public"] };
  const delegatedListOnly: Access = {
    actor: "list-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["List/list-secret"],
  };
  const delegatedItemOnly: Access = {
    actor: "list-item-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Task/t-priv"],
  };
  const writer = { actor: "list-writer", scope: "public" };

  beforeAll(async () => {
    const task = (id: string, status: string, owner?: string) => ({
      resourceType: "Task",
      id,
      status,
      intent: "order",
      ...(owner ? { owner: { reference: owner } } : {}),
    });

    const list = (id: string, refs: string[]) => ({
      resourceType: "List",
      id,
      status: "current",
      mode: "working",
      entry: refs.map((reference) => ({ item: { reference } })),
    });

    await seed(reader.db, [
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-1",
          name: [{ family: "Mandel" }],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "p-priv",
          name: [{ family: "Secret" }],
        },
      },
      { scope: "public", resource: task("t-1", "requested", "Practitioner/p-1") },
      { scope: "public", resource: task("t-2", "completed", "Practitioner/p-1") },
      { scope: "public", resource: task("t-ver", "requested") },
      { scope: "public", resource: task("t-abs", "requested") },
      { scope: "public", resource: task("t-ext-decoy", "requested") },
      { scope: "public", resource: task("t-only-b", "requested") },
      { scope: "public", resource: task("t-unlisted", "requested") },
      { scope: "private", resource: task("t-priv", "requested") },

      // Public List A: mixed public/private Tasks, Practitioner, duplicate ref, versioned ref,
      // same-server absolute URL, external URL decoy.
      {
        scope: "public",
        resource: list("list-a", [
          "Task/t-1",
          "Task/t-1",
          "Task/t-2",
          "Task/t-ver/_history/1",
          `${base}/Task/t-abs`,
          "https://other.example/fhir/Task/t-ext-decoy",
          "Task/t-priv",
          "Practitioner/p-1",
          "Practitioner/p-priv",
        ]),
      },
      // Public List B: overlaps with List A on t-2 and t-priv, plus unique t-only-b.
      {
        scope: "public",
        resource: list("list-b", ["Task/t-2", "Task/t-only-b", "Task/t-priv"]),
      },
      // Private List: references public t-1, t-2, and private t-priv.
      {
        scope: "private",
        resource: list("list-secret", ["Task/t-1", "Task/t-2", "Task/t-priv"]),
      },
      // Public List that will be deleted to verify deleted lists produce no matches.
      {
        scope: "public",
        resource: list("list-del", ["Task/t-1"]),
      },
      { scope: "public", resource: {
        resourceType: "List", id: "changes", mode: "changes", status: "current",
        entry: [
          { item: { reference: "Task/t-1" }, deleted: true },
          { item: { reference: "Task/t-2" }, deleted: false },
          { item: { reference: "Task/t-ver" } },
          { item: { reference: "Task/t-unlisted/_history/1/extra" } },
          { item: { reference: base + "-elsewhere/Task/t-ext-decoy" } },
          { item: { display: "No reference" } },
        ],
      } },
    ]);
  });

  test("removed entries and malformed version suffixes do not confer membership", async () => {
    expect(await matchIds(publicGrant, "Task", "_list=changes&_sort=_id")).toEqual(["t-2", "t-ver"]);
  });

  test("resolves visible List membership with type scoping, deduplication, versioned/local URLs, and hidden entry isolation", async () => {
    // Public reader sees only visible Tasks in list-a (deduplicated, versioned + local absolute matched, external & private excluded).
    for (const sort of ["_sort=_id", "_sort=-modified"]) {
      const ids = (await matchIds(publicGrant, "Task", `_list=list-a&${sort}`)).sort();
      expect(ids).toEqual(["t-1", "t-2", "t-abs", "t-ver"]);
    }
    expect((await req(publicGrant, "GET", "Task", "_list=list-a&_summary=count")).body.total).toBe(4);

    // Same List searched by Practitioner type returns only visible Practitioners in list-a.
    expect(await matchIds(publicGrant, "Practitioner", "_list=list-a&_sort=_id")).toEqual(["p-1"]);
    expect(await matchIds(allGrant, "Practitioner", "_list=list-a&_sort=_id")).toEqual(["p-1", "p-priv"]);

    // Admin and item-delegated reader see t-priv in public list-a.
    expect(await matchIds(allGrant, "Task", "_list=list-a&_sort=_id")).toEqual([
      "t-1",
      "t-2",
      "t-abs",
      "t-priv",
      "t-ver",
    ]);
    expect(await matchIds(delegatedItemOnly, "Task", "_list=list-a&_sort=_id")).toEqual([
      "t-1",
      "t-2",
      "t-abs",
      "t-priv",
      "t-ver",
    ]);

    // Hidden List returns 0 matches (indistinguishable from nonexistent List) for public reader!
    expect(await matchIds(publicGrant, "Task", "_list=list-secret&_sort=_id")).toEqual([]);
    expect((await req(publicGrant, "GET", "Task", "_list=list-secret&_summary=count")).body.total).toBe(0);
    expect(await matchIds(publicGrant, "Task", "_list=no-such-list&_sort=_id")).toEqual([]);

    // Delegated reader granted List/list-secret sees ONLY public entries (t-1, t-2), NOT t-priv!
    expect(await matchIds(delegatedListOnly, "Task", "_list=list-secret&_sort=_id")).toEqual(["t-1", "t-2"]);
    // Admin sees all 3 entries in List/list-secret.
    expect(await matchIds(allGrant, "Task", "_list=list-secret&_sort=_id")).toEqual(["t-1", "t-2", "t-priv"]);
  });

  test("batch checks both grants and rejects an over-budget entry independently", async () => {
    const queries = ["_list=list-secret", "_list=list-b&_sort=_id", Array(66).fill("_list=list-a").join("&")];
    const response = await reader.engine.handle(new Request(base, {
      method: "POST", headers: { "content-type": "application/fhir+json" },
      body: JSON.stringify({
        resourceType: "Bundle", type: "batch",
        entry: queries.map(q => ({request: {method: "GET", url: "Task?" + q}})),
      }),
    }), publicGrant);
    expect(response.status).toBe(200);
    const { entry } = await response.json() as any;
    expect(idsOf(entry[0].resource)).toEqual([]);
    expect(idsOf(entry[1].resource)).toEqual(["t-2", "t-only-b"]);
    expect(entry[2].response.status).toBe("422");
  });

  test("combine visible lists by intersection and union", async () => {
    // Multiple lists: repeated _list = AND, comma = OR.
    expect(await matchIds(publicGrant, "Task", "_list=list-a&_list=list-b&_sort=_id")).toEqual(["t-2"]);
    expect(await matchIds(allGrant, "Task", "_list=list-a&_list=list-b&_sort=_id")).toEqual(["t-2", "t-priv"]);
    expect(await matchIds(publicGrant, "Task", "_list=list-a,list-b&_sort=_id")).toEqual([
      "t-1",
      "t-2",
      "t-abs",
      "t-only-b",
      "t-ver",
    ]);

    // Mixed visible + hidden list: AND yields empty; OR yields only visible list's visible items.
    expect(await matchIds(publicGrant, "Task", "_list=list-a&_list=list-secret&_sort=_id")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "_list=list-b,list-secret&_sort=_id")).toEqual(["t-2", "t-only-b"]);
  });

  test("revocation invalidates continuation", async () => {
    const p1 = await req(allGrant, "GET", "Task", "_list=list-secret&_sort=_id&_count=1");
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(3);
    expect(p1.body.entry.map((e: any) => e.resource.id)).toEqual(["t-1"]);
    const nextUrl = p1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeDefined();

    // Continuation succeeds for same authorized grant...
    const p2Ok = await reader.engine.handle(new Request(nextUrl), allGrant);
    expect(p2Ok.status).toBe(200);
    expect((await p2Ok.json()).entry.map((e: any) => e.resource.id)).toEqual(["t-2"]);

    // ...and returns 410 Gone after List access is revoked (new epoch / stripped scope).
    const p2Revoked = await reader.engine.handle(new Request(nextUrl), allGrantRevokedEpoch);
    expect(p2Revoked.status).toBe(410);
    expect((await p2Revoked.json()).resourceType).toBe("OperationOutcome");
    expect(await matchIds(allGrantRevokedEpoch, "Task", "_list=list-secret&_sort=_id")).toEqual([]);
  });

  test("deleted lists stop matching", async () => {
    expect(await matchIds(publicGrant, "Task", "_list=list-del")).toEqual(["t-1"]);
    await transaction(reader.db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "DELETE", url: "List/list-del" } }],
    });
    expect(await matchIds(publicGrant, "Task", "_list=list-del")).toEqual([]);
  });

  test("combine membership with filters, includes and a bounded preview", async () => {
    expect(await matchIds(publicGrant, "Task", "_list=list-a&status=completed&_sort=_id")).toEqual(["t-2"]);
    expect(
      await matchIds(
        publicGrant,
        "Task",
        "_list=list-a&_filter=" + encodeURIComponent("status eq requested") + "&_sort=_id"
      )
    ).toEqual(["t-1", "t-abs", "t-ver"]);
    const withInclude = await req(publicGrant, "GET", "Task", "_list=list-a&status=completed&_include=Task:owner");
    expect(withInclude.status).toBe(200);
    expect(
      withInclude.body.entry.map((e: any) => `${e.search.mode}:${e.resource.resourceType}/${e.resource.id}`)
    ).toEqual(["match:Task/t-2", "include:Practitioner/p-1"]);
    expect(
      await matchIds(publicGrant, "Task", "_list=list-a&_sort=-modified&_maxresults=2&_count=2&_total=none")
    ).toHaveLength(2);
    expect(await matchIds(publicGrant, "Task", "_list=list-a&_list=list-b&_sort=_id", "POST")).toEqual(["t-2"]);
  });

  test("ignore empty values and reject malformed membership queries even under lenient handling", async () => {
    const emptyRes = await req(publicGrant, "GET", "Task", "_list=&_id=t-1");
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.entry.map((e: any) => e.resource.id)).toEqual(["t-1"]);
    expect(new URL(emptyRes.body.link.find((l: any) => l.relation === "self").url).searchParams.has("_list")).toBe(false);

    // Invalid _list values and modifiers return 400 OperationOutcome (even under Prefer: handling=lenient).
    for (const bad of [
      "_list=" + Array(1001).fill("x").join(","),
      "_list=List/list-a",
      "_list=bad/id",
      "_list=list-a,,list-b",
      "_list=has%20space",
      "_list:not=list-a",
      "_list:missing=true",
      "_sort=_list",
    ]) {
      for (const prefer of [undefined, "handling=lenient"]) {
        const res = await req(publicGrant, "GET", "Task", bad, prefer);
        expect(res.status, `Task?${bad} prefer=${prefer}`).toBe(400);
        expect(res.body.resourceType).toBe("OperationOutcome");
      }
    }
  });
});
