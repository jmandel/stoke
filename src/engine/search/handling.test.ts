import { searchFixture, base, idsOf as matchIds } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { seed, type Access } from "../store";
import { validateResource } from "../wire";

const dsn = process.env.ENGINE_TEST_DB;

describe.skipIf(!dsn)("R4-007 Search handling preferences (Prefer: handling=lenient / strict)", () => {
  const reader = searchFixture();
  const { req } = reader;
  const publicGrant: Access = { actor: "pref-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "pref-admin", epoch: "1", scopes: ["public", "private"] };

  function outcomeWarnings(body: any): any[] {
    return (body.entry ?? [])
      .filter((e: any) => e.search?.mode === "outcome")
      .map((e: any) => e.resource);
  }

  beforeAll(async () => {
    await seed(reader.db, [
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-1",
          active: true,
          name: [{ family: "Mandel", given: ["Josh"] }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-2",
          active: true,
          name: [{ family: "Mandel", given: ["Alex"] }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-3",
          active: false,
          name: [{ family: "Smith", given: ["Sam"] }],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "p-secret",
          active: true,
          name: [{ family: "Mandel", given: ["Hidden"] }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-1",
          status: "requested",
          intent: "order",
          owner: { reference: "Practitioner/p-1" },
        },
      },
    ]);
  });

  test("defaults to strict, honors Prefer: handling=strict and unrecognized Prefer values, and ignores unknown params under handling=lenient", async () => {
    // 1. Default (no Prefer), Prefer: handling=strict, and unrecognized Prefer values reject unknown params with 400.
    for (const prefer of [
      undefined,
      "handling=strict",
      "respond-async",
      "handling=bogus",
      "handling=strict, handling=lenient", // RFC 7240: first instance wins
    ]) {
      for (const method of ["GET", "POST"] as const) {
        const res = await req(publicGrant, method, "Practitioner", "family=Mandel&bogus=1", prefer);
        expect(res.status, `${method} prefer=${prefer}`).toBe(400);
        expect(res.body.resourceType).toBe("OperationOutcome");
      }
    }

    // Valid search with explicit handling=strict acknowledges Preference-Applied; default omits it.
    const strictOk = await req(publicGrant, "GET", "Practitioner", "family=Mandel&_sort=_id", "handling=strict");
    expect(strictOk.status).toBe(200);
    expect(strictOk.headers.get("preference-applied")).toBe("handling=strict");
    expect(matchIds(strictOk.body)).toEqual(["p-1", "p-2"]);
    expect(outcomeWarnings(strictOk.body)).toEqual([]);

    const defaultOk = await req(publicGrant, "GET", "Practitioner", "family=Mandel&_sort=_id");
    expect(defaultOk.status).toBe(200);
    expect(defaultOk.headers.get("preference-applied")).toBeNull();

    // 2. Prefer: handling=lenient (including case-insensitive, quoted, multi-directive, first-wins)
    for (const prefer of [
      "handling=lenient",
      'HANDLING="lenient"',
      'respond-async, handling=lenient; foo=bar',
      'other="a,b", handling=lenient, handling=strict',
    ]) {
      for (const method of ["GET", "POST"] as const) {
        const res = await req(
          publicGrant,
          method,
          "Practitioner",
          "family=Mandel&bogus=1&bogus=2&other-unknown:exact=x&_bogus=9&unknown.family=y&empty-unknown=&_sort=_id",
          prefer
        );
        expect(res.status, `${method} prefer=${prefer}`).toBe(200);
        expect(res.headers.get("preference-applied")).toBe("handling=lenient");
        validateResource(res.body);
        expect(res.body.total).toBe(2);
        expect(matchIds(res.body)).toEqual(["p-1", "p-2"]);

        // Ignored parameters MUST NOT appear in self link!
        const selfUrl = new URL(res.body.link.find((l: any) => l.relation === "self").url);
        expect(selfUrl.searchParams.get("family")).toBe("Mandel");
        expect(selfUrl.searchParams.get("_sort")).toBe("_id");
        for (const ignored of ["bogus", "other-unknown:exact", "_bogus", "unknown.family", "empty-unknown"]) {
          expect(selfUrl.searchParams.has(ignored), `self should omit ${ignored}`).toBe(false);
        }

        // Warning OperationOutcome entry is wire-valid and reports deduplicated ignored names.
        const outcomes = outcomeWarnings(res.body);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0].resourceType).toBe("OperationOutcome");
        expect(outcomes[0].issue[0].severity).toBe("warning");
        expect(outcomes[0].issue[0].code).toBe("not-supported");
        expect(outcomes[0].issue[0].diagnostics).toBe(
          "Ignored unsupported search parameter(s): bogus, other-unknown:exact, _bogus, unknown.family, empty-unknown"
        );
      }
    }

    // 3. Lenient with zero matches STILL emits wire-valid Bundle with total=0 and outcome entry!
    const zeroRes = await req(
      publicGrant,
      "GET",
      "Practitioner",
      "family=Nobody&bogus=1",
      "handling=lenient"
    );
    expect(zeroRes.status).toBe(200);
    validateResource(zeroRes.body);
    expect(zeroRes.body.total).toBe(0);
    expect(matchIds(zeroRes.body)).toEqual([]);
    expect(outcomeWarnings(zeroRes.body)).toHaveLength(1);

    // 4. Lenient with ALL parameters ignored falls back cleanly to unfiltered idScan (preserving RLS!)
    const allIgnoredPub = await req(publicGrant, "GET", "Practitioner", "bogus=1", "handling=lenient");
    expect(allIgnoredPub.status).toBe(200);
    validateResource(allIgnoredPub.body);
    expect(allIgnoredPub.body.total).toBe(3);
    expect(matchIds(allIgnoredPub.body)).toEqual(["p-1", "p-2", "p-3"]);
    expect(allIgnoredPub.body.link.find((l: any) => l.relation === "self").url).toBe(`${base}/Practitioner`);
    expect(outcomeWarnings(allIgnoredPub.body)).toHaveLength(1);

    const allIgnoredAdmin = await req(allGrant, "GET", "Practitioner", "bogus=1", "handling=lenient");
    expect(allIgnoredAdmin.body.total).toBe(4);
    expect(matchIds(allIgnoredAdmin.body)).toEqual(["p-1", "p-2", "p-3", "p-secret"]);

    // 5. Lenient with _summary=count omits ignored params from self link and returns accurate total without entries.
    const countRes = await req(
      publicGrant,
      "GET",
      "Practitioner",
      "family=Mandel&bogus=1&_summary=count",
      "handling=lenient"
    );
    expect(countRes.status).toBe(200);
    expect(countRes.headers.get("preference-applied")).toBe("handling=lenient");
    expect(countRes.body.total).toBe(2);
    expect(countRes.body.entry).toBeUndefined();
    const countSelf = new URL(countRes.body.link.find((l: any) => l.relation === "self").url);
    expect(countSelf.searchParams.has("bogus")).toBe(false);

    // 6. Lenient with _elements preserves warning OperationOutcome entry and wire validity.
    const elemRes = await req(
      publicGrant,
      "GET",
      "Practitioner",
      "family=Mandel&bogus=1&_elements=name&_sort=_id",
      "handling=lenient"
    );
    expect(elemRes.status).toBe(200);
    validateResource(elemRes.body);
    expect(matchIds(elemRes.body)).toEqual(["p-1", "p-2"]);
    expect(outcomeWarnings(elemRes.body)).toHaveLength(1);

    // 7. Lenient pagination (continuation cursor) works cleanly across pages.
    const p1 = await req(
      publicGrant,
      "GET",
      "Practitioner",
      "bogus=1&_sort=_id&_count=2",
      "handling=lenient"
    );
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(3);
    expect(matchIds(p1.body)).toEqual(["p-1", "p-2"]);
    const nextUrl = p1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeDefined();
    expect(new URL(nextUrl).searchParams.has("bogus")).toBe(false);
    const p2Res = await reader.engine.handle(new Request(nextUrl), publicGrant);
    expect(p2Res.status).toBe(200);
    const p2Body = await p2Res.json();
    validateResource(p2Body);
    expect(matchIds(p2Body)).toEqual(["p-3"]);
    expect(outcomeWarnings(p2Body)).toHaveLength(1);
  });

  test("unsupported modifiers, invalid controls, malformed syntax/values on known params still fail with 400 under handling=lenient, and batch respects Prefer", async () => {
    const mustFail: [string, string][] = [
      // Unsupported modifiers on known parameters (MUST fail even under lenient!)
      ["Practitioner", "family:below=Mandel"],
      ["Practitioner", "family:bogus=Mandel"],
      ["Practitioner", "family:bogus="],
      ["Practitioner", "family:=Mandel"],
      ["Practitioner", "family:exact:exact=Mandel"],
      ["Practitioner", "active:text=true"],
      ["Task", "status:contains=req"],
      ["Task", "owner:invalid=p-1"],
      // Malformed modifier syntax on unknown parameters
      ["Practitioner", "bogus:=1"],
      ["Practitioner", "bogus:a:b=1"],
      // Invalid controls & special parameters
      ["Practitioner", "_count:bad=1"],
      ["Practitioner", "_filter:bad=1"],
      ["Task", "_text:bad=one"],
      ["Task", "_has=one"],
      ["Task", "bogus..name=one"],
      ["Practitioner", "_count=abc"],
      ["Practitioner", "_count=5000"],
      ["Practitioner", "_count=1&_count=2"],
      ["Practitioner", "_offset=-1"],
      ["Practitioner", "_sort=bogus"],
      ["Practitioner", "_summary=invalid"],
      ["Practitioner", "_total=invalid"],
      ["Practitioner", "_elements=123bad"],
      ["Task", "_include=Task:bogus"],
      ["Task", "_include:bogus=Task:owner"],
      ["Practitioner", "_filter=bogus eq 1"],
      ["Binary", "_text=hello"],
      ["Task", "_content=hello"],
      ["Practitioner", "_has:Task:owner:bogus=1"],
      // Invalid chains on known reference parameters
      ["Task", "owner:Bogus.family=Mandel"],
      ["Task", "owner:Practitioner.bogus=1"],
      ["Task", "owner.name=Mandel"],
      // Malformed values on known parameters
      ["Task", "authored-on=not-a-date"],
      ["Task", "rank=not-a-number"],
      ["Practitioner", "active=urn:example|true"],
      ["DocumentReference", "location:below=urn:oid:1.2.3"],
    ];

    for (const [type, query] of mustFail) {
      for (const method of ["GET", "POST"] as const) {
        const res = await req(publicGrant, method, type, query, "handling=lenient");
        expect(res.status, `lenient ${method} ${type}?${query}`).toBe(400);
        expect(res.body.resourceType).toBe("OperationOutcome");
      }
    }

    // Batch honors Prefer: handling=lenient for unknown params while still failing entry-level unsupported modifiers.
    const batchRes = await reader.engine.handle(
      new Request(base, {
        method: "POST",
        headers: {
          "content-type": "application/fhir+json",
          prefer: "handling=lenient",
        },
        body: JSON.stringify({
          resourceType: "Bundle",
          type: "batch",
          entry: [
            { request: { method: "GET", url: "Practitioner?family=Mandel&bogus=1&_sort=_id" } },
            { request: { method: "GET", url: "Practitioner?family:below=Mandel" } },
          ],
        }),
      }),
      publicGrant
    );
    expect(batchRes.status).toBe(200);
    expect(batchRes.headers.get("preference-applied")).toBe("handling=lenient");
    const batchBody = (await batchRes.json()) as any;
    expect(batchBody.entry[0].response.status).toBe("200 OK");
    expect(matchIds(batchBody.entry[0].resource)).toEqual(["p-1", "p-2"]);
    expect(outcomeWarnings(batchBody.entry[0].resource)).toHaveLength(1);
    expect(batchBody.entry[1].response.status).toBe("400");
    expect(batchBody.entry[1].response.outcome.resourceType).toBe("OperationOutcome");
  });
});
